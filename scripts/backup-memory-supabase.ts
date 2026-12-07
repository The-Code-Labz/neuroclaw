// Local backup of the Supabase long-term memory tables (neuroclaw_kb).
//
// Why this exists: memory now lives on the self-hosted Supabase on a SEPARATE
// server reachable only via the HTTPS PostgREST gateway (no direct Postgres /
// pg_dump access from here). This script exports memory_index (incl. the 1536-d
// embedding vectors), memory_entities, and memory_relationships to local gzipped
// NDJSON so we hold a fresh, restorable snapshot we control — independent of
// whatever backup policy the remote box has. This is the ONLY local copy of
// that data; it is not a migration leftover, do not delete the mechanism.
//
// Run manually:  npx tsx scripts/backup-memory-supabase.ts
// Scheduled via: neuroclaw-memory-backup.timer (systemd, daily)
//
// Output:  backups/memory-export/<table>-<ts>.ndjson.gz  +  manifest-<ts>.json
//
// RETENTION HORIZON (named, documented — see docs/ops/backup-retention.md §9):
//   MEMORY_EXPORT_RETENTION_COUNT manifested snapshots are kept (default 14,
//   ~2 weeks of daily point-in-time copies). A manifest is only written after
//   every table dumps successfully, so rotation is keyed off manifests, not
//   raw files.
//
// 2026-12-06 incident (25 GB, no prune path): runs had been failing nightly
// since ~2026-11-21 (systemd TimeoutStartSec=1800 and/or Postgres statement
// timeout, both caused by memory_index outgrowing OFFSET-based `.range()`
// pagination — cost of an OFFSET page is O(offset), so total dump cost grew
// O(rows²)). `rotate()` ran only after a successful manifest write, so every
// failed night skipped pruning entirely — rotation code was correct and
// simply never reached. Fixed by: (1) keyset pagination (`id > lastId`,
// O(rows) total, fixes the root cause), (2) atomic `.part` → rename so a
// killed run can never leave a truncated file under a name that looks
// finished, (3) a trailing-median row-count floor so a short-but-intact
// response can't pass as a good export either, (4) pruning unconditionally
// in a `finally`, including an orphan sweep for files a failed run leaves
// with no manifest to ever claim them.

import 'dotenv/config';
import { createGzip } from 'node:zlib';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { getSupabase } from '../src/db/supabase';

const TABLES = ['memory_index', 'memory_entities', 'memory_relationships'] as const;
// Per-table request page size. memory_index rows carry the full 1536-d
// embedding (~19.5 KB/row as text) so its page must stay well under the
// gateway's ~8 MB response cap (200 ≈ 3.9 MB); the embedding-free tables can
// pull larger pages.
const PAGE_BY_TABLE: Record<string, number> = {
  memory_index: 200,
  memory_entities: 1000,
  memory_relationships: 1000,
};
const MAX_RETRY = 3;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Retention horizon for backups/memory-export/. Named + documented per
 *  docs/ops/backup-retention.md §9 — change the doc alongside this. */
const KEEP = Math.max(1, parseInt(process.env.MEMORY_BACKUP_KEEP || '14', 10) || 14);
const BACKUP_DIR = process.env.MEMORY_BACKUP_DIR || join(process.cwd(), 'backups', 'memory-export');

// A table that comes back at less than this fraction of its trailing median
// row count is treated as a truncated/failed export, not a genuine content
// change — see the 2026-12-03/04 incident in the module comment above.
const FLOOR_FRACTION = 0.5;
// How many prior manifests to sample for the trailing median.
const FLOOR_SAMPLE = 7;
// Files with no manifest to claim them (a run that died before the manifest
// write) are swept once they are older than this. Long enough to never touch
// an in-flight run (worst observed single-table runtime so far: ~30 min);
// short enough that a bad night's debris doesn't survive to the next review.
const ORPHAN_GRACE_HOURS = 6;

// Filesystem-safe ISO timestamp: 2026-06-25T23-59-59-123Z
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

interface Manifest { timestamp: string; counts: Record<string, number>; files: string[] }

async function listManifestFiles(): Promise<string[]> {
  const all = await readdir(BACKUP_DIR).catch(() => [] as string[]);
  return all.filter(f => f.startsWith('manifest-') && f.endsWith('.json')).sort();
}

// Trailing median row count per table over the last FLOOR_SAMPLE manifests
// that exist *before* this run. A read/parse failure on one old manifest must
// not take down tonight's backup, so it is skipped rather than thrown.
async function trailingMedianCounts(beforeTs: string): Promise<Record<string, number>> {
  const prior = (await listManifestFiles()).filter(f => f < `manifest-${beforeTs}.json`).slice(-FLOOR_SAMPLE);
  const perTable: Record<string, number[]> = {};
  for (const f of prior) {
    try {
      const m = JSON.parse(await readFile(join(BACKUP_DIR, f), 'utf8')) as Manifest;
      for (const [t, c] of Object.entries(m.counts)) (perTable[t] ??= []).push(c);
    } catch { /* unreadable/corrupt manifest — skip, don't block tonight's run */ }
  }
  const median: Record<string, number> = {};
  for (const [t, vals] of Object.entries(perTable)) {
    vals.sort((a, b) => a - b);
    median[t] = vals[Math.floor(vals.length / 2)];
  }
  return median;
}

// Stream all rows of `table` (keyset-paginated by id, ascending) into a
// gzipped NDJSON file. Writes to `${file}.part` and only renames to `file` on
// success, so a killed/errored run never leaves a truncated file under the
// name a human or `rotate()` would trust as complete.
//
// Keyset (`id > lastId`) replaces the previous `.range(from, to)` OFFSET
// pagination: an OFFSET page costs O(offset) to serve, so a full-table dump
// cost O(rows²) and got slower every single day the table grew — which is
// exactly what pushed this job past both the systemd and Postgres timeouts
// as memory_index crossed ~90k rows. Keyset pagination costs O(rows) total
// regardless of table size, via the primary-key index every table already
// has.
async function dumpTable(table: string, file: string, floor?: number): Promise<number> {
  const sb = getSupabase();
  const page = PAGE_BY_TABLE[table] ?? 500;
  const tmpFile = `${file}.part`;
  const gzip = createGzip();
  const out = createWriteStream(tmpFile);
  const sink = pipeline(gzip, out); // resolves when fully flushed to disk

  async function fetchPage(afterId: string | null): Promise<Record<string, unknown>[]> {
    for (let attempt = 1; ; attempt++) {
      try {
        let q = sb.from(table).select('*').order('id', { ascending: true }).limit(page);
        if (afterId !== null) q = q.gt('id', afterId);
        const res = await q;
        if (res.error) throw Object.assign(new Error(`${table}: ${res.error.message}`), { fatal: true });
        return (res.data ?? []) as Record<string, unknown>[];
      } catch (err) {
        if ((err as { fatal?: boolean }).fatal || attempt >= MAX_RETRY) throw err;
        await sleep(1000 * attempt);
      }
    }
  }

  let total = 0;
  let lastId: string | null = null;
  try {
    for (;;) {
      const data = await fetchPage(lastId);
      if (data.length === 0) break;
      for (const row of data) {
        if (!gzip.write(JSON.stringify(row) + '\n')) {
          await new Promise<void>(res => gzip.once('drain', res));
        }
      }
      total += data.length;
      const last = data[data.length - 1] as { id?: unknown };
      if (last.id === undefined) throw Object.assign(new Error(`${table}: row has no 'id' column — keyset pagination requires one`), { fatal: true });
      lastId = String(last.id);
    }
    gzip.end();
    await sink;

    if (floor !== undefined && total < floor) {
      // Stream completed without error but came back short — e.g. a silent
      // gateway/RLS hiccup, not a crash. Keep the evidence under `.part` for
      // inspection instead of either deleting it or finalizing it as good.
      throw new Error(`${table}: ${total} rows is below the ${Math.round(FLOOR_FRACTION * 100)}% trailing-median floor (${Math.ceil(floor)}) — refusing to finalize a suspect export; left at ${tmpFile}`);
    }
  } catch (err) {
    gzip.destroy();
    await sink.catch(() => {}); // swallow the abort from destroy()
    if (!(err as Error).message?.includes('refusing to finalize')) {
      // A genuine crash/error: the partial file is pure debris, not evidence.
      await rm(tmpFile, { force: true });
    }
    throw err;
  }

  await rename(tmpFile, file); // atomic: no reader ever sees a partial file under the final name
  return total;
}

// Keep only the newest KEEP *manifested* snapshots; delete older manifests +
// their files. Manifest-gated on purpose — a table file with no manifest was
// never a completed run and is not this function's job (see sweepOrphans).
async function rotate(): Promise<number> {
  const entries = await listManifestFiles();
  const stale = entries.slice(0, Math.max(0, entries.length - KEEP));
  let removed = 0;
  for (const manifest of stale) {
    const ts = manifest.slice('manifest-'.length, -'.json'.length);
    const all = await readdir(BACKUP_DIR);
    for (const f of all) {
      if (f.includes(ts)) { await rm(join(BACKUP_DIR, f), { force: true }); removed++; }
    }
  }
  return removed;
}

// Delete table-dump files (including stray `.part` leftovers) that have no
// manifest to ever claim them and are older than ORPHAN_GRACE_HOURS. This is
// the fix for the actual 2026-12-06 incident: nightly failures since
// 2026-11-21 meant most dumps never reached a manifest, so rotate() — gated
// on manifests existing at all — had nothing to act on and the directory
// grew without bound even though its rotation logic was never broken.
async function sweepOrphans(): Promise<number> {
  const all = await readdir(BACKUP_DIR);
  const manifestTimestamps = (await listManifestFiles()).map(f => f.slice('manifest-'.length, -'.json'.length));
  const cutoffMs = Date.now() - ORPHAN_GRACE_HOURS * 3_600_000;
  let removed = 0;
  for (const f of all) {
    if (f.startsWith('manifest-')) continue;
    if (manifestTimestamps.some(ts => f.includes(ts))) continue; // owned by rotate()
    const full = join(BACKUP_DIR, f);
    const st = await stat(full).catch(() => null);
    if (!st || st.mtimeMs > cutoffMs) continue; // too new — could be tonight's in-flight run
    await rm(full, { force: true });
    removed++;
  }
  return removed;
}

async function main(): Promise<void> {
  await mkdir(BACKUP_DIR, { recursive: true });
  const ts = stamp();
  const counts: Record<string, number> = {};
  const files: string[] = [];
  let failure: Error | null = null;

  console.log(`memory backup → ${BACKUP_DIR} (ts=${ts})`);
  try {
    const floor = await trailingMedianCounts(ts);
    for (const table of TABLES) {
      const name = `${table}-${ts}.ndjson.gz`;
      const tableFloor = floor[table] !== undefined ? floor[table] * FLOOR_FRACTION : undefined;
      const n = await dumpTable(table, join(BACKUP_DIR, name), tableFloor);
      counts[table] = n;
      files.push(name);
      console.log(`  ${table.padEnd(22)} ${n} rows → ${name}`);
    }

    const manifest = { timestamp: ts, schema: process.env.KB_DB_SCHEMA || 'neuroclaw_kb', counts, files };
    await writeFile(join(BACKUP_DIR, `manifest-${ts}.json`), JSON.stringify(manifest, null, 2));
    console.log(`✅ done: ${Object.entries(counts).map(([t, n]) => `${t}=${n}`).join(', ')}`);
  } catch (err) {
    failure = err as Error;
    console.error('❌ memory backup failed:', failure.message);
  } finally {
    // Prune unconditionally — a failed run must not block retention. Gating
    // this on success is exactly the bug that let 25 GB accumulate: nightly
    // failures since 2026-11-21 meant the old code's rotate() (called only
    // after a successful manifest write) effectively never ran again.
    const removedStale = await rotate();
    const removedOrphans = await sweepOrphans();
    console.log(`retention: removed ${removedStale} stale snapshot file(s), ${removedOrphans} orphaned/partial file(s); keeping newest ${KEEP} manifested`);
  }
  if (failure) process.exit(1);
}

main().catch(err => { console.error('❌ unexpected failure:', (err as Error).message); process.exit(1); });
