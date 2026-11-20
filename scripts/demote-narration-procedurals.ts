/**
 * Retroactive demotion of narration rows typed `procedural` (= immortal).
 *
 * WHAT THIS IS FOR
 * ----------------
 * The binary permanence gate (src/memory/kev-type-classifier.ts) stops NEW
 * narration from being typed procedural, and it ships disarmed. This applies the
 * same judgement backwards to the rows already in the store, once.
 *
 * The failure shape is narration in the agent's own voice — "the agent
 * conditionally approved...", "an exhaustive test confirmed..." — which is a
 * REPORT of a specific past event, carries no reusable rule, and was nonetheless
 * typed `procedural`, i.e. never decays.
 *
 * WHY DEMOTE AND NOT DELETE
 * -------------------------
 * Same reasoning as demote-incomplete-turn-memories.ts: a cleanup pass must not
 * be harsher than the policy it backfills, or nobody can tell later which rule
 * was in force. Demotion is reversible and the pre-state is archived.
 *
 * WHAT DEMOTION DOES *NOT* DO HERE, AND THIS MATTERS
 * --------------------------------------------------
 * The prior cleanup demoted rows from July-September, whose decay multiplier fell
 * from 1.000 to 0.007-0.199 — functional removal on the spot. These rows are
 * HOURS old. 0.5^(ageDays/14) at ~0.2 days is 0.990, so demoting them changes
 * their retrieval weight by about one percent TODAY. The whole effect is in the
 * future: in two weeks they will score 0.5 instead of 1.0, in two months 0.05
 * instead of 1.0. So this is not a cleanup that makes a wrong answer stop
 * happening this afternoon. It is the difference between these rows aging out and
 * these rows being quoted back in 2027.
 *
 * WHY AN EXPLICIT ID LIST AND NOT THE GATE'S OWN VERDICT
 * -----------------------------------------------------
 * The gate is high-precision and LOW-RECALL by design: run over the 21 exempt
 * rows written since the local extraction lane was armed, it decisively flagged
 * 1. Reading all 21 by hand found a second. Those are different instruments and
 * both are allowed to be right — a margin gate that abstains is working, and a
 * human reading 21 rows is not something that scales to 31,000. So the gate finds
 * candidates, a human confirms them, and the ids go in a list. Running a live
 * predicate at apply time would silently widen the blast radius if the corpus
 * moved between review and execution.
 *
 * ONE ROW I REVIEWED AND DID *NOT* INCLUDE
 * ----------------------------------------
 * 827a799b "Hollow printed lids save material and prevent warping" was flagged by
 * hand as narration ("The assistant identifies that...") and the gate abstained on
 * it at margin 0.411, leaning standing_rule. Reading the summary in full, the gate
 * is right and the hand call was wrong: the VOICE is narration but the CLAIM is a
 * reusable design rule (hollow lid, uniform wall thickness). Demoting it would
 * have aged out a real procedure. Recorded here because "the gate disagreed with
 * me and the gate was correct" is the single most useful datum for deciding
 * whether to arm it.
 *
 * Usage:  npx tsx scripts/demote-narration-procedurals.ts [--apply]
 *         (dry-run by default — this writes to permanent memory)
 */
import { getSupabase } from '../src/db/supabase';
import { archiveForDelete } from '../src/memory/memory-archive';
import { decayClassFor, timeDecayMultiplier } from '../src/memory/memory-scorer';
import { KEV_DEMOTION_TARGET } from '../src/memory/kev-type-classifier';

/**
 * Narration markers, matched against title+summary.
 *
 * These are the extractor's own paraphrase voice, not raw turn text — the same
 * constraint the incomplete-turn backfill documents: memory_index stores no
 * `content` column, so a literal scan of the transcript returns nothing.
 *
 * Used ONLY as a per-row guard, never to select rows. As a selector it would be a
 * false-positive generator: "the agent" appears in plenty of genuine procedures
 * that describe what an agent should do.
 */
const NARRATION_SIGNATURE: readonly string[] = [
  'the agent conditionally approved',
  'an exhaustive test confirmed',
];

/**
 * Reviewed individually 2026-11-19, read in full, both `procedural` (immortal).
 *
 *   99f96ebf  gate agreed, decisive at margin 0.805
 *   da8ca70b  gate abstained at margin 0.125 — included on the hand read
 */
const TARGET_IDS: readonly string[] = [
  // "The agent conditionally approved the merge of commit 90d775d0" — a specific
  // past approval of a specific commit. No rule survives the event.
  '99f96ebf-26b6-41ba-b2b4-866d7ecc51ed',
  // "An exhaustive test confirmed the permanence invariant holds for all 25 type
  // pairs" — a report of one test run. The conditions it mentions live in the
  // module header and the test suite, which are the durable copies.
  'da8ca70b-eebb-4060-a31d-31ddee593a8b',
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

    // Idempotency guard AND the re-run contract: a second pass is a clean no-op
    // rather than a second archive record.
    if (decayClassFor(type) !== 'exempt') {
      console.log(`SKIP  ${id} [${type}] — already decaying, nothing to demote`);
      skipped++; continue;
    }
    if (!matchesSignature(row as { title?: string; summary?: string })) {
      console.log(`SKIP  ${id} [${type}] — no longer matches signature (content changed)`);
      skipped++; continue;
    }

    const before = timeDecayMultiplier(String(row.created_at ?? ''), type);
    const after  = timeDecayMultiplier(String(row.created_at ?? ''), KEV_DEMOTION_TARGET);

    console.log(
      `${apply ? 'DEMOTE' : 'WOULD'} ${id} [${type} -> ${KEV_DEMOTION_TARGET}] ` +
      `decay ${before.toFixed(4)} -> ${after.toFixed(4)} :: ${String(row.title).slice(0, 60)}`,
    );
    if (!apply) { demoted++; continue; }

    // Archive the PRE-state first. Fail closed: no archive, no write.
    const archived = await archiveForDelete(
      row, 'backfill',
      `narration-procedural demote: type ${type} -> ${KEV_DEMOTION_TARGET}`,
    );
    if (!archived) { console.error(`  ARCHIVE FAILED — refusing to modify ${id}`); failed++; continue; }

    // Type only. Tags are left alone deliberately: the incomplete-turn backfill
    // stamped a tag because that policy has a tag the runtime guard also sets, so
    // the two agree. This policy has no runtime tag, and inventing one here would
    // put a marker in the corpus that no live code writes or reads.
    const { error: upErr } = await sb
      .from('memory_index')
      .update({ type: KEV_DEMOTION_TARGET })
      .eq('id', id);

    if (upErr) { console.error(`  UPDATE FAILED [${id}]:`, upErr.message); failed++; }
    else demoted++;
  }

  console.log(
    `\n${apply ? 'demoted' : 'would demote'}: ${demoted}   skipped: ${skipped}   failed: ${failed}`,
  );
  if (failed > 0) process.exit(1);
}

void main();
