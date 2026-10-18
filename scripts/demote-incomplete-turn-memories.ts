/**
 * Retroactive backfill of the incomplete-turn policy (see src/memory/incomplete-turn.ts).
 *
 * WHAT THIS IS FOR
 * ----------------
 * The guard shipped in e21747cf stops NEW bail turns minting immortal memories.
 * It does nothing to rows already in the store. This applies the same policy
 * backwards, once.
 *
 * WHY DEMOTE AND NOT DELETE
 * -------------------------
 * The shipped guard demotes; a cleanup pass must not be HARSHER than the policy
 * it backfills, or the two disagree and the next person cannot tell which rule
 * was in force when a row was written. Demotion is also sufficient: decay is
 * 0.5^(ageDays/14) for 'episodic', so the youngest row here (2026-09-15) scores
 * ~0.045 of its current weight and the oldest (2026-07-08) ~0.007. That is
 * functional removal from retrieval while staying auditable and reversible —
 * the pre-state is archived, so a wrong call here is recoverable. A delete is
 * not.
 *
 * WHY AN EXPLICIT ID LIST AND NOT A LIVE PREDICATE
 * ------------------------------------------------
 * Running the predicate at apply-time would silently widen the blast radius if
 * the corpus shifted between review and execution. These 10 ids were read in
 * full and judged individually (every one is "agent hit an error and stopped",
 * no residual procedure). The predicate is still re-checked per row as a GUARD,
 * so a row that no longer matches is skipped rather than demoted on trust.
 *
 * WHY 'aborted by user' IS NOT IN THE SIGNATURE
 * ---------------------------------------------
 * Measured 2026-10-17: that string hits 65 rows, 55 of which are legitimate
 * procedural specs ABOUT the abort bug — they quote the error they classify
 * ("Tighten isTimeoutAbort() Classifier", "Claude Code Abort Fix Spec"). It is a
 * false-positive generator, not a signature. Only the extractor's own narration
 * paraphrases are used.
 *
 * NOTE ON THE LITERAL MARKERS: INCOMPLETE_TURN_MARKERS cannot be used here.
 * Those match the raw turn text; memory_index stores only title + summary, i.e.
 * the model's paraphrase of it. A literal-marker scan over the corpus returns 0.
 *
 * Usage:  npx tsx scripts/demote-incomplete-turn-memories.ts [--apply]
 *         (dry-run by default — this writes to permanent memory)
 */
import { getSupabase } from '../src/db/supabase';
import { archiveForDelete } from '../src/memory/memory-archive';
import { decayClassFor, timeDecayMultiplier } from '../src/memory/memory-scorer';
import {
  INCOMPLETE_TURN_TAG,
  INCOMPLETE_TURN_FALLBACK_TYPE,
} from '../src/memory/incomplete-turn';

/** Narration paraphrases the extractor writes after reading a bail turn. */
const NARRATION_SIGNATURE: readonly string[] = [
  'stopped early to report',
  'stopped to report this blocker',
  'stopping early to report',
  'stopped to report the issue',
];

/** Reviewed individually 2026-10-17. All `procedural` (decay-exempt = immortal). */
const TARGET_IDS: readonly string[] = [
  '8332f835-329f-472c-aeb9-95693c8899e6', // Handle file modification errors in NeuroClaw
  '3fa1a583-473e-4692-97d9-dd2ad71a8e62', // Fixing file modification error in routes.ts
  '733b1bb4-4c0b-457f-9c05-6a7099bdeff8', // Fixing tool input validation error
  '58fa9b9e-3a43-478e-be9d-75c8a6c8fc75', // Fixing Node.js TSX loader deprecation
  'fd9ccbd0-e017-4c30-a854-290caaceae92', // Fix SQLite table creation error
  '8ea25c6e-f418-4901-bb54-fe96e30db119', // Resume YouTube playlist audit after tool error
  '9f8f0579-a881-4975-8143-6f965671ea49', // MCP tools testing and blocker resolution
  '9cc2c0a3-2e0f-4e0c-ad54-b5af3741de10', // Fix Blender executable path for image generation
  '1bbfa317-8c4f-45cb-93d0-0736a24bc79d', // Fix batlab-server-map script failure
  'abc5b107-7eea-4fcd-8578-b71dcd91837f', // Fixing Node.js TSX loader deprecation (dup)
];

function matchesSignature(row: { title?: string | null; summary?: string | null }): boolean {
  const blob = [row.title, row.summary].filter(Boolean).join('\n').toLowerCase();
  return NARRATION_SIGNATURE.some(p => blob.includes(p));
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const sb = getSupabase();

  console.log(apply ? '=== APPLY ===' : '=== DRY RUN (pass --apply to write) ===');

  const { data, error } = await sb
    .from('memory_index')
    .select('id, type, title, summary, tags, importance, salience, created_at, last_accessed, agent_id, session_id')
    .in('id', TARGET_IDS as string[]);

  if (error) { console.error('lookup failed:', error.message); process.exit(1); }
  const rows = (data ?? []) as Array<Record<string, unknown>>;

  let demoted = 0, skipped = 0, failed = 0;

  for (const id of TARGET_IDS) {
    const row = rows.find(r => r.id === id);

    // Row gone is a SUCCESS, not an error — nightly dedupe may have merged it.
    if (!row) { console.log(`SKIP  ${id} — not found (merged or already removed)`); skipped++; continue; }

    const type = String(row.type);
    if (decayClassFor(type) !== 'exempt') {
      console.log(`SKIP  ${id} [${type}] — already decaying, nothing to demote`);
      skipped++; continue;
    }
    if (!matchesSignature(row as { title?: string; summary?: string })) {
      console.log(`SKIP  ${id} [${type}] — no longer matches signature (content changed)`);
      skipped++; continue;
    }

    const before = timeDecayMultiplier(String(row.created_at ?? ''), type);
    const after  = timeDecayMultiplier(String(row.created_at ?? ''), INCOMPLETE_TURN_FALLBACK_TYPE);
    const tags = [
      INCOMPLETE_TURN_TAG,
      ...((row.tags as string[] | null) ?? []).filter(t => t !== INCOMPLETE_TURN_TAG),
    ].slice(0, 10);

    console.log(
      `${apply ? 'DEMOTE' : 'WOULD'} ${id} [${type} -> ${INCOMPLETE_TURN_FALLBACK_TYPE}] ` +
      `decay ${before.toFixed(3)} -> ${after.toFixed(4)} :: ${String(row.title).slice(0, 60)}`,
    );
    if (!apply) { demoted++; continue; }

    // Archive the PRE-state first. Fail closed: no archive, no write — same
    // contract the dream cycle's delete path honours.
    const archived = await archiveForDelete(
      row, 'backfill',
      `incomplete-turn demote: type ${type} -> ${INCOMPLETE_TURN_FALLBACK_TYPE}`,
    );
    if (!archived) { console.error(`  ARCHIVE FAILED — refusing to modify ${id}`); failed++; continue; }

    const { error: upErr } = await sb
      .from('memory_index')
      .update({ type: INCOMPLETE_TURN_FALLBACK_TYPE, tags })
      .eq('id', id);

    if (upErr) { console.error(`  UPDATE FAILED [${id}]:`, upErr.message); failed++; }
    else demoted++;
  }

  console.log(`\n${apply ? 'demoted' : 'would demote'}=${demoted} skipped=${skipped} failed=${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
