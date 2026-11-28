/**
 * READ-ONLY artefact generator for Jibril's step-2.1 row-by-row review.
 *
 * Dumps the COMPLETE rows for every step-2.1 archive-delete candidate — the
 * rows backfill-null-embedding-disposition.ts would hand to archiveForDelete.
 *
 * Predicate is NOT re-implemented here: `wantsReEmbed` is reproduced by
 * importing the real `decayClassFor` and the same 0.7 floor constant, so this
 * dump cannot silently diverge from what the backfill would actually select.
 *
 * Row payload uses the same shape as the fixed 2.2 archive path:
 *   to_jsonb(memory_index) minus the three vector columns, with scalar
 *   embedding provenance retained. Vectors are excluded because a 1024-dim
 *   literal per row is unreviewable noise, not because it is unavailable.
 *
 * No --apply path exists. Connection is default_transaction_read_only=on.
 */
import { Pool } from 'pg';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { decayClassFor } from '../src/memory/memory-scorer';

const RE_EMBED_IMPORTANCE_FLOOR = 0.7; // must match backfill-null-embedding-disposition.ts

const OUT_DIR = '/home/nclaw-workspaces/_shared/memory-phase2';

interface Candidate {
  id:         string;
  type:       string | null;
  importance: number;
  row:        Record<string, unknown>;
}

async function main(): Promise<void> {
  const connStr = process.env.MEMORY_PG_READONLY_URL;
  if (!connStr) {
    console.error('MEMORY_PG_READONLY_URL is not set.');
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: connStr,
    options: '-c default_transaction_read_only=on',
    max: 2,
  });

  let rows: Candidate[];
  try {
    const res = await pool.query<Candidate>(`
      select id,
             type,
             coalesce(importance, 0) as importance,
             to_jsonb(memory_index)
               - 'embedding'
               - 'embedding_openai_archive'
               - 'embedding_shadow' as row
      from memory_index
      where embedding is null
      order by type nulls first, importance desc, created_at asc
    `);
    rows = res.rows;
  } finally {
    await pool.end();
  }

  const wantsReEmbed = (r: Candidate) =>
    r.importance >= RE_EMBED_IMPORTANCE_FLOOR || decayClassFor(r.type) === 'exempt';

  const archiveCandidates = rows.filter(r => !wantsReEmbed(r));

  console.log(`null-embedding rows total:        ${rows.length}`);
  console.log(`re-embed / structural (retained): ${rows.length - archiveCandidates.length}`);
  console.log(`ARCHIVE-DELETE CANDIDATES:        ${archiveCandidates.length}\n`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file  = path.join(OUT_DIR, `null-embed-archive-candidates-${stamp}.jsonl`);

  const body = archiveCandidates.map(c => JSON.stringify({
    id: c.id,
    type: c.type,
    importance: c.importance,
    decay_class: decayClassFor(c.type),
    row: c.row,
  })).join('\n') + (archiveCandidates.length ? '\n' : '');

  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(file, body, 'utf8');

  const sha = createHash('sha256').update(body).digest('hex');
  await fs.writeFile(`${file}.sha256`, `${sha}  ${file}\n`, 'utf8');

  console.log(`manifest: ${file}`);
  console.log(`sha256:   ${sha}\n`);

  for (const c of archiveCandidates) {
    console.log('='.repeat(78));
    console.log(JSON.stringify({
      id: c.id,
      type: c.type,
      importance: c.importance,
      decay_class: decayClassFor(c.type),
      row: c.row,
    }, null, 2));
  }
}

main().catch(err => { console.error(err); process.exit(1); });
