/**
 * One-off correction of the generate_image procedural cluster.
 *
 * WHY
 * ---
 * 2026-11-18, demo (litellm -> bumblebee/qwen3.5-9b) looped on image
 * generation, reciting "Procedural Note: Following the established procedure
 * from memory: 'Generate an image with Grok Imagine 2 via the xAI API'" and
 * repeatedly offering to save a file it had no path for. Reading the cluster
 * turned up 12 procedural/procedure rows about one tool, of which:
 *
 *  - ONE carried an actively FALSE step. 009d23d7 step 3 said "Return the
 *    generated image URL inline so it persists across reloads". Before
 *    cc0b9f57 that was the exact opposite of true: generate_image returned a
 *    temporary xAI url (imgen.x.ai/.../xai-tmp-imgen-*) which
 *    send_image_to_user passed through WITHOUT writing local bytes, so the
 *    echoed tag was a dead link on every later read. Memory was teaching the
 *    defect as doctrine, at decay-exempt permanence.
 *  - SIX were episodic narration typed as procedure ("the assistant confirmed
 *    the tool works", "the assistant successfully generated an image"). Those
 *    are reports of something that happened, not instructions anyone would
 *    follow again — the exact episodic/procedural confusion from 83f9c223 —
 *    and every one of them is immortal.
 *  - FIVE are correct, specific and worth keeping. They are NOT touched.
 *
 * WHY CORRECT ONE AND DEMOTE SIX, RATHER THAN ONE ACTION FOR ALL SEVEN
 * --------------------------------------------------------------------
 * The two defects are different and deserve different remedies. 009d23d7 is a
 * REAL procedure whose steps 1/2/4 are right — only step 3 was false, so the
 * fix is to make it true, not to throw away a procedure agents are actually
 * following. (Its stored summary was also truncated mid-word at "and i", so the
 * rewrite restores the lost step as well.) The other six have no residual
 * procedure to preserve; demotion to `episodic` lets them decay on the normal
 * 14-day half-life instead of being retrieved forever with procedural
 * authority.
 *
 * NOTE: `updateMemory` re-embeds when title/summary change, so the corrected
 * row's vector will match its new text rather than the superseded wording.
 * A salience/importance-only patch would not re-embed; this one does.
 *
 * WHY DEMOTE AND NOT DELETE: same reasoning as
 * demote-incomplete-turn-memories.ts — a cleanup pass must not be harsher than
 * the policy it enforces, and the pre-state is archived so a wrong call here is
 * reversible. A delete is not.
 *
 * WHY AN EXPLICIT ID LIST: every row below was read in full and judged
 * individually. A live predicate ("procedural AND mentions generate_image")
 * would also sweep the five correct rows, which is precisely the
 * false-positive-deletion risk flagged when this cleanup was proposed.
 * The pre-state type is still re-checked per row as a GUARD, so a row that has
 * already moved is skipped rather than rewritten on trust.
 *
 * Usage:  npx tsx scripts/fix-image-procedure-memories.ts [--apply]
 *         (dry-run by default — this writes to permanent memory)
 */
import { getMemoryStore } from '../src/memory/memory-store';
import { archiveForDelete } from '../src/memory/memory-archive';

const APPLY = process.argv.includes('--apply');

/** Episodic narration typed as procedure. No residual instruction. */
const DEMOTE: ReadonlyArray<{ id: string; was: string; note: string }> = [
  { id: 'f9ecf51a-a182-4a8a-b43a-7f706b5f2eef', was: 'procedural',
    note: 'xAI API Grok tool testing and confirmation — "the assistant confirmed"' },
  { id: '4547421c-9a85-4359-8556-2db828a19ff1', was: 'procedural',
    note: 'Testing and confirming xAI Grok API tools — near-duplicate of f9ecf51a' },
  { id: '376d64d4-9c9e-46cd-8a46-815423ed5498', was: 'procedural',
    note: 'Using xAI Grok API directly — "the assistant learned", past tense' },
  { id: '90bc5411-9f80-4e2e-b5fe-930779101201', was: 'procedural',
    note: 'Using Abacus with Grok Imagine Quality — "successfully generated", an event' },
  { id: '66ff983c-4a41-4a0b-bbed-44fc041e3c7d', was: 'procedural',
    note: 'Perform Tool Search for Specific Image Generation — vacuous ("search, then the agent will try")' },
  // Off-contract type as well: `procedure` is decay-exempt AND lands in a
  // separate dedupe bucket from `procedural`, so it can never merge with the
  // 30k rows beside it. Demoting fixes the permanence and the split at once.
  { id: 'c225fb32-135f-4aa7-acb8-4da5f7dcf36c', was: 'procedure',
    note: 'Grok Imagine image generation tool — "it was successfully used", an event' },
];

/** The one row with a false step. Steps 1/2/4 are real; step 3 was wrong. */
const CORRECT_ID = '009d23d7-3b72-49f0-bf17-938acd06c2bc';
const CORRECTED_SUMMARY = [
  "1. Take the user's scene description as the prompt.",
  '2. Call generate_image with quality "v2" (Grok Imagine 2 / grok-imagine-image-2.0).',
  '3. Echo the tool result\'s `markdown` field verbatim in your reply — that tag is how the image',
  '   persists across reload. Do NOT construct a url yourself, do NOT re-send or re-save the image,',
  '   and do NOT invent a local file path: delivery is already complete when the tool returns, and',
  '   the result carries no path. As of cc0b9f57 the returned url is a durable local',
  '   /uploads/chat/... path; the provider\'s own imgen.x.ai url is temporary and must not be echoed.',
  '4. State the backend and model actually used (the tool reports it) rather than inferring it from',
  '   the quality tier you requested.',
].join('\n');

(async () => {
  const store = await getMemoryStore();
  console.log(`\n=== generate_image procedural cleanup (${APPLY ? 'APPLY' : 'DRY RUN'}) ===\n`);

  let demoted = 0, skipped = 0;
  for (const t of DEMOTE) {
    const row = await store.getMemoryIndexById(t.id);
    if (!row) { console.log(`SKIP  ${t.id}  (not found)`); skipped++; continue; }
    if (row.type !== t.was) {
      console.log(`SKIP  ${t.id}  type is '${row.type}', expected '${t.was}' — already moved`);
      skipped++; continue;
    }
    console.log(`DEMOTE ${t.id}  ${t.was} -> episodic`);
    console.log(`       ${row.title}`);
    console.log(`       ${t.note}`);
    if (APPLY) {
      const ok = await archiveForDelete(row, 'backfill',
        `demote ${t.was}->episodic: episodic narration typed as procedure (generate_image cluster)`);
      if (!ok) { console.log('       ARCHIVE FAILED — refusing to modify'); skipped++; continue; }
      await store.updateMemory(t.id, { type: 'episodic' });
      demoted++;
    }
  }

  console.log('');
  const row = await store.getMemoryIndexById(CORRECT_ID);
  let corrected = 0;
  // `pending` tracks what a dry run WOULD do. Deriving the dry-run tally from
  // `row ? 1 : 0` instead reported "corrected: 1" on an already-corrected store,
  // i.e. a number that disagreed with the SKIP line printed directly above it.
  let pending = 0;
  if (!row) {
    console.log(`SKIP  ${CORRECT_ID}  (not found)`);
  } else if (!/Return the generated image URL inline/i.test(row.summary ?? '')) {
    console.log(`SKIP  ${CORRECT_ID}  false step already absent — not rewriting on trust`);
  } else {
    pending = 1;
    console.log(`CORRECT ${CORRECT_ID}  (type stays '${row.type}' — the procedure is real)`);
    console.log(`       ${row.title}`);
    console.log('       BEFORE:', (row.summary ?? '').replace(/\n/g, ' | '));
    console.log('       AFTER :', CORRECTED_SUMMARY.replace(/\n/g, ' | '));
    if (APPLY) {
      const ok = await archiveForDelete(row, 'backfill',
        'correct false step 3 ("return the generated image URL inline so it persists") — see cc0b9f57');
      if (!ok) {
        console.log('       ARCHIVE FAILED — refusing to modify');
      } else {
        await store.updateMemory(CORRECT_ID, { summary: CORRECTED_SUMMARY });
        corrected++;
      }
    }
  }

  console.log(`\n--- ${APPLY ? 'applied' : 'would apply'} ---`);
  console.log(`demoted:   ${APPLY ? demoted : DEMOTE.length - skipped}`);
  console.log(`corrected: ${APPLY ? corrected : pending}`);
  console.log(`skipped:   ${skipped}`);
  if (!APPLY) console.log('\nRe-run with --apply to write.');
  process.exit(0);
})();
