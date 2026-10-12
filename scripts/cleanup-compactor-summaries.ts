/**
 * One-time backfill: collapse the compactor's duplicate session_summary rows.
 *
 * WHY A SCRIPT AND NOT A NIGHTLY STEP
 * -----------------------------------
 * Nothing in the system can reach these rows. All three automatic paths miss,
 * for three different reasons (measured 2026-10-12 on the live store, 364
 * session_summary rows / 268 auto_compact):
 *
 *   dedupe — matches on (type, title). Every compaction wrote a TIMESTAMPED
 *            title, so all 268 titles are unique by construction. Zero matches,
 *            ever, by design.
 *   prune  — predicate is importance < 0.4 AND salience < 0.2. The compactor
 *            writes importance 0.6, and initialSalience() put every row at
 *            0.54. 0 of 268 eligible. (It is also DREAM_PRUNE_DRY_RUN by
 *            default, so it would not delete even if one qualified.)
 *   decay  — a READ-time score multiplier in memory-scorer. It never deletes a
 *            row. "It will age out eventually" is simply false for this corpus.
 *
 * So these rows are permanent until something explicitly removes them. Hence a
 * script, run once, rather than a knob.
 *
 * WHAT IT KEEPS
 * -------------
 * The NEWEST row per session, because the compacted block is spliced into
 * history at index 1 and the next pass's cold range also starts at index 1 —
 * pass N's summariser input CONTAINS pass N-1's summary. Each summary already
 * supersedes its predecessor; the older rows are the same narrative stored
 * again, less complete. This is the same invariant upsertCompactionSummary
 * relies on, and reusing it here keeps the two consistent: after this runs
 * there is exactly one row per session, which is the state the upsert maintains.
 *
 * It also normalises the survivor's title to compactionSummaryTitle(). The
 * upsert keys on session_id, not title, so this is not required for
 * correctness — but leaving survivors under the old timestamped form means the
 * corpus carries two title conventions for one thing, and the next person to
 * write a title-keyed query silently misses them.
 *
 * WHAT IT WILL NOT TOUCH
 * ----------------------
 *  - Rows without the `auto_compact` tag. A manual save_session_summary carries
 *    no chaining guarantee, so collapsing those WOULD lose content.
 *  - Rows with a NULL session_id (119 live, all 2026-05-01..2026-07-08, zero
 *    since). There is no key to group them by, and inferring sessions from
 *    agent_id + timestamp proximity is a guess. A wrong guess here deletes a
 *    summary with no survivor.
 *  - Sessions with a single row. Nothing to collapse.
 *
 * SAFETY
 * ------
 * DRY RUN by default — pass --apply to delete. Matches the asymmetry the rest
 * of the memory system is built on (DREAM_PRUNE_DRY_RUN defaults true): a
 * surviving duplicate costs tokens, a wrongly-deleted memory is unrecoverable.
 * Every delete is archiveForDelete()'d first and FAILS CLOSED — an unrecordable
 * row is skipped, not deleted.
 *
 *   npx tsx scripts/cleanup-compactor-summaries.ts            # plan only
 *   npx tsx scripts/cleanup-compactor-summaries.ts --apply     # execute
 */
import { getMemoryStore } from '../src/memory/memory-store';
import { archiveForDelete } from '../src/memory/memory-archive';
import { compactionSummaryTitle } from '../src/memory/context-compactor';
import type { MemoryIndexRow } from '../src/memory/memory-service';

const APPLY = process.argv.includes('--apply');

/** Same tag test as the compactor's upsert. sqlite serialises tags as a JSON string. */
function isAutoCompact(row: { tags?: unknown }): boolean {
  const t = row.tags;
  const arr: unknown[] = Array.isArray(t)
    ? t
    : typeof t === 'string'
      ? (() => { try { const p = JSON.parse(t); return Array.isArray(p) ? p : []; } catch { return []; } })()
      : [];
  return arr.includes('auto_compact');
}

function ts(row: MemoryIndexRow): number {
  const raw = row.created_at ?? '';
  const t = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
  return Number.isFinite(t) ? t : 0;
}

async function main(): Promise<void> {
  const store = await getMemoryStore();

  const rows = await store.listMemoryIndex({ type: 'session_summary', limit: 10_000, order: 'asc' });
  const auto = rows.filter(isAutoCompact);
  const keyed = auto.filter(r => r.session_id);

  console.log(`session_summary rows:      ${rows.length}`);
  console.log(`  auto_compact:            ${auto.length}`);
  console.log(`  ...with a session key:   ${keyed.length}`);
  console.log(`  ...NULL session (skip):  ${auto.length - keyed.length}`);

  const bySession = new Map<string, MemoryIndexRow[]>();
  for (const r of keyed) {
    const k = r.session_id as string;
    if (!bySession.has(k)) bySession.set(k, []);
    bySession.get(k)!.push(r);
  }

  const groups = [...bySession.entries()]
    .filter(([, v]) => v.length > 1)
    .sort((a, b) => b[1].length - a[1].length);

  const redundant = groups.reduce((a, [, v]) => a + v.length - 1, 0);
  console.log(`\nsessions with >1 row:      ${groups.length} of ${bySession.size}`);
  console.log(`redundant rows:            ${redundant}`);
  console.log(`mode:                      ${APPLY ? 'APPLY (deleting)' : 'DRY RUN (no writes)'}\n`);

  if (!groups.length) { console.log('Nothing to collapse.'); return; }

  let deleted = 0, skipped = 0, retitled = 0;

  for (const [sessionId, rowsForSession] of groups) {
    // Newest wins — see WHAT IT KEEPS above.
    const sorted = [...rowsForSession].sort((a, b) => ts(a) - ts(b));
    const keep = sorted[sorted.length - 1];
    const drop = sorted.slice(0, -1);

    console.log(`session ${sessionId.slice(0, 8)}  ${rowsForSession.length} rows -> keep ${keep.id.slice(0, 8)} (${keep.created_at}), drop ${drop.length}`);

    for (const row of drop) {
      if (!APPLY) { deleted++; continue; }
      // Fail closed: a row we could not record is a row we must not delete.
      if (!await archiveForDelete(row, 'backfill', `compactor summary superseded by ${keep.id}`)) {
        console.log(`  ! archive refused ${row.id.slice(0, 8)} — NOT deleted`);
        skipped++;
        continue;
      }
      if (await store.deleteMemory(row.id)) deleted++;
      else { console.log(`  ! delete failed ${row.id.slice(0, 8)}`); skipped++; }
    }

    const want = compactionSummaryTitle(sessionId);
    if (keep.title !== want) {
      if (APPLY) await store.updateMemory(keep.id, { title: want });
      retitled++;
    }
  }

  console.log(`\n${APPLY ? 'deleted' : 'would delete'}: ${deleted}`);
  console.log(`${APPLY ? 'retitled' : 'would retitle'}: ${retitled} survivor(s)`);
  if (skipped) console.log(`skipped (archive/delete failed): ${skipped}`);
  if (!APPLY) console.log('\nDry run — re-run with --apply to execute.');
}

main().catch(err => { console.error(err); process.exit(1); });
