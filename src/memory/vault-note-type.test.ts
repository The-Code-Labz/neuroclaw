// D1 fixed the EXTRACTOR's type guide. This fixes the OTHER agent-controlled
// writer of `type`: the write_vault_note tool.
//
// The bug: schemas.ts described `type` as a bare pipe list —
//   'episodic | semantic | procedural | preference | insight | project | session_summary'
// — with no indication that `procedural` and `preference` are the only two types
// exempt from time decay (memory-scorer.ts DECAY_CLASS_BY_TYPE). An agent writing
// "I fixed the X timeout" reaches for `procedural` because it WAS a fix, and the
// row is then permanent. Seven equal-looking options, one of them immortal, and
// nothing said which.
//
// Measured 2026-09-30 on 81,602 live neuroclaw_kb.memory_index rows:
//   procedural        33,826  (41.5% of corpus, decay-exempt)
//   unmapped types        42  across 9 values not in DECAY_CLASS_BY_TYPE
//                            (decision 13, correction 8, strategic 8, reference 5,
//                             conceptual 2, infrastructure 2, recommendation 2,
//                             advice 1, philosophical 1)
//
// Two mechanisms, deliberately at different layers:
//   1. schemas.ts — z.enum(...) so the model SEES the closed set in its JSON
//      Schema, plus a description carrying the retention semantics and the
//      instruction-vs-report test that D1 measured as the real discriminator.
//      This covers EVERY tool plane. adapters/claude-sdk.ts:102 calls
//      `t.handler(args as never, ctx)` without parsing, but tool() feeds
//      createSdkMcpServer -> McpServer.registerTool, whose CallToolRequest handler
//      calls validateToolInput() and parses the shape — so .catch() fires there too.
//   2. memory-tools.ts — handler-level normalisation, for the callers that never
//      touch zod at all: dream-cycle.ts:892/915/969/991 and
//      self-heal/failure-memory.ts:189 invoke writeVaultNoteTool() as a plain
//      function. They all pass valid literals today, so this is defence-in-depth,
//      not a live filter.
//
// DISCRIMINATING: the snapshot and enum assertions below fail against pre-fix
// main, where `type` is a bare z.string() with the pipe-list description.

import assert from 'node:assert';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writeVaultNoteSchema, writeVaultNoteShape } from '../tools/schemas';
import { decayClassFor, isKnownMemoryType } from './memory-scorer';

/** The exact string the model receives for the `type` field. */
const TYPE_DESC: string =
  (writeVaultNoteShape.type as unknown as { description?: string }).description
  ?? (z.toJSONSchema(writeVaultNoteSchema as any, { target: 'draft-7' }) as any)
      .properties.type.description
  ?? '';

// ---------------------------------------------------------------------------
// Half 1 — the model-facing contract (deterministic)
// ---------------------------------------------------------------------------

test('vault type: the bare pipe-list description is gone', () => {
  // This exact string IS the bug: seven options, no retention information.
  assert.notStrictEqual(
    TYPE_DESC.trim(),
    'episodic | semantic | procedural | preference | insight | project | session_summary',
    'the pre-fix description is still in place — it lists seven equal-looking types ' +
    'without saying that two of them never age out',
  );
});

test('vault type: description names procedural/preference as PERMANENT', () => {
  // The model needs the CONSEQUENCE, not just a category name. Without it,
  // "procedural" reads as a neutral label rather than an immortality flag.
  assert.match(TYPE_DESC, /PERMANENT/,
    'description must state that some types never decay');
  assert.match(TYPE_DESC, /"procedural"[^]*?standing rule/,
    'procedural must be defined as a standing rule, not any fix');
  assert.match(TYPE_DESC, /"preference"/,
    'preference must be named as the other permanent type');
});

test('vault type: description carries the instruction-vs-report test', () => {
  // D1 measured that the real discriminator is FRAMING, not topic — both
  // "attempt a soft PCI rescan before a reboot" (rule) and "implemented a fix
  // for X" (report) were sitting in procedural.
  assert.match(TYPE_DESC, /THE TEST/,
    'description must give an explicit decision test, not just definitions');
  assert.match(TYPE_DESC, /Instruction -> procedural\. Report -> episodic/,
    'the test must route reports to episodic');
  // And a concrete both-sides example, so the boundary is demonstrated rather
  // than asserted. A one-sided example teaches suppression, not discrimination.
  assert.match(TYPE_DESC, /is episodic;[^]*?is procedural/,
    'description must show the same subject phrased both ways');
});

test('vault type: past-tense verbs from real misrouted rows are named', () => {
  // Grounded in the titles actually observed in the procedural tier.
  for (const verb of ['fixed', 'merged']) {
    assert.ok(TYPE_DESC.includes(verb),
      `description should name "${verb}" as report-shaped — it appears in real ` +
      'misrouted procedural titles');
  }
});

// ---------------------------------------------------------------------------
// Half 2 — the emitted JSON Schema (what the model is actually constrained by)
// ---------------------------------------------------------------------------

test('vault type: JSON Schema emits a closed enum, not a free string', () => {
  // A prose description is advisory; an enum is structural. Both planes that
  // validate, and the SDK's own upstream check, see this.
  const js: any = z.toJSONSchema(writeVaultNoteSchema as any, { target: 'draft-7' });
  const field = js.properties.type;
  assert.ok(Array.isArray(field.enum),
    'type must emit an `enum` constraint — pre-fix it was an unconstrained string');
  assert.deepStrictEqual(
    [...field.enum].sort(),
    ['episodic', 'insight', 'preference', 'procedural', 'project', 'semantic', 'session_summary'],
    'enum members must be exactly the seven agent-facing types',
  );
});

test('vault type: an invalid type coerces instead of throwing', () => {
  // Availability guard. A hard rejection would LOSE the memory write on the
  // three validating planes; every unmapped type observed in production was a
  // near-miss an agent meant sincerely. `.catch()` keeps the write.
  const out = writeVaultNoteSchema.parse({
    title: 't', type: 'decision', summary: 's',
  });
  assert.strictEqual(out.type, 'insight',
    'an unmapped type must coerce to insight, not reject the write');
});

// ---------------------------------------------------------------------------
// Half 3 — normalisation invariants (deterministic)
// ---------------------------------------------------------------------------

test('vault type: coercion can never promote a row toward immortality', () => {
  // THE load-bearing safety property. If the coercion target were ever exempt,
  // this fix would manufacture the exact permanence it exists to prevent.
  assert.strictEqual(decayClassFor('insight'), 'full',
    'the coercion target must be decay class full — an exempt target would make ' +
    'normalisation a promotion into the permanent tier');
});

test('vault type: mapped-but-omitted types demote through the REAL schema pipeline', () => {
  // The isKnownMemoryType test below runs the helper in ISOLATION, which is not
  // enough: the 7-value enum discards a type before the handler's 12-key map ever
  // sees it. So assert the end-to-end outcome, through writeVaultNoteSchema.parse().
  //
  // Five types are in DECAY_CLASS_BY_TYPE but deliberately NOT in the agent-facing
  // enum. Demotion to 'insight' is the intended outcome for each, and the reason
  // differs per type — recorded here so a future reader does not rediscover this
  // as a bug:
  //   procedure   exempt -> full. Legacy dead type: 48 rows, no writer anywhere in
  //               src (only tests and one read-side switch case). Adding it to the
  //               enum would RESURRECT a dead type and give agents a second way to
  //               write permanent rows. Demoting a near-synonym is the lesser harm.
  //   user_model  exempt -> full. Written only by user-profiler.ts:107. Not an
  //               agent-facing concept; an agent reaching for it is a mistake, so
  //               demotion is correct rather than lossy.
  //   agent       exempt -> full. Same: internal classification, not agent-facing.
  //   plan        full -> full.  Decay-neutral; dream-cycle.ts:969 only.
  //   working     full -> full.  Decay-neutral.
  //
  // Only the first three change decay behaviour, and all three change it toward
  // MORE decay — never toward permanence. That direction matters: the failure this
  // whole change addresses is over-retention.
  for (const t of ['procedure', 'user_model', 'agent', 'plan', 'working']) {
    const out = writeVaultNoteSchema.parse({ title: 't', type: t, summary: 's' });
    assert.strictEqual(out.type, 'insight',
      `"${t}" is mapped but omitted from the enum — it must demote to insight, ` +
      'and this must be asserted through the real parse pipeline, not the helper alone');
    assert.notStrictEqual(decayClassFor(out.type), 'exempt',
      `demoting "${t}" must never land in the permanent tier`);
  }
});

test('vault type: handler normalisation leaves every mapped type alone', () => {
  // Scope precisely: this covers the DIRECT-CALL path only. Callers that reach
  // writeVaultNoteTool() as a plain function never touch zod, so isKnownMemoryType
  // is their only gate:
  //   dream-cycle.ts:892  'procedural'   dream-cycle.ts:915  'insight'
  //   dream-cycle.ts:969  'plan'         dream-cycle.ts:991  'session_summary'
  //   self-heal/failure-memory.ts:189    'procedural'
  //   user-profiler.ts:107               'user_model'  (via indexMemory)
  // If the handler coerced any of these it would silently rewrite correct internal
  // writes — a worse bug than the one being fixed.
  //
  // This does NOT mean an AGENT can write these. On the schema-validated tool path
  // the 7-value enum demotes the five omitted ones before the handler is reached;
  // that end-to-end behaviour is asserted in the real-pipeline test above. Reading
  // this test as "these types survive a write_vault_note call" would be exactly the
  // isolation-confidence error it would otherwise invite.
  for (const t of ['procedural', 'insight', 'plan', 'session_summary', 'user_model',
                   'agent', 'working', 'preference', 'semantic', 'project',
                   'episodic', 'procedure']) {
    assert.ok(isKnownMemoryType(t),
      `mapped type "${t}" must not be coerced by the handler on the direct-call path`);
  }
});

test('vault type: the nine unmapped types observed in production are rejected', () => {
  // Exactly the values found in the live corpus. These are what normalisation
  // is for; before it they were stored verbatim and silently treated as `full`.
  for (const t of ['decision', 'correction', 'strategic', 'reference', 'conceptual',
                   'infrastructure', 'recommendation', 'advice', 'philosophical']) {
    assert.ok(!isKnownMemoryType(t), `unmapped type "${t}" must be recognised as unmapped`);
  }
  assert.ok(!isKnownMemoryType(''),        'empty type is not a known type');
  assert.ok(!isKnownMemoryType(null),      'null type is not a known type');
  assert.ok(!isKnownMemoryType(undefined), 'undefined type is not a known type');
});

test('vault type: prototype keys are not mistaken for known types', () => {
  // isKnownMemoryType uses hasOwnProperty deliberately — a plain `in` check or
  // truthy map lookup would accept 'constructor' / 'toString' and store them.
  for (const t of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.ok(!isKnownMemoryType(t), `prototype key "${t}" must not pass as a type`);
  }
});

// ---------------------------------------------------------------------------
// Half 4 — the registry tool description
// ---------------------------------------------------------------------------
// Read from source rather than imported: importing registry.ts pulls the whole
// tool graph (db, providers, adapters) into a unit test. The assertion is on
// content, which source text represents faithfully.

test('vault type: registry description stops advertising the unmapped "decisions"', () => {
  const src = fs.readFileSync(
    path.resolve(__dirname, '../tools/registry.ts'), 'utf8');
  const line = src.split('\n').find(l => l.includes('Persist a structured memory'));
  assert.ok(line, 'write_vault_note description not found in registry.ts');

  // "decisions" was advertised in the tool description while `decision` is absent
  // from DECAY_CLASS_BY_TYPE — which is how 13 `decision` rows got written.
  assert.ok(!/\bdecisions\b/.test(line!),
    'the description must not advertise "decisions": `decision` is not a mapped ' +
    'type, and advertising it is how the 13 unmapped decision rows were written');

  // And it must point at the retention consequence, since the description is
  // what an agent reads before it ever looks at the field schema.
  assert.match(line!, /PERMANENT/,
    'the tool description must flag that some types never age out');
});

// ---------------------------------------------------------------------------
// Half 5 — live agent-decision replay (opt-in)
// ---------------------------------------------------------------------------
// write_vault_note's type is chosen by the SESSION model, not by an extractor
// prompt we control, so it cannot be replayed from stored rows the way D1's
// extractor was. This half is the closest available proxy: hand a model the real
// tool description and enum, feed it summaries in the shape of rows actually
// found misrouted in the procedural tier, and measure what it picks.
//
// Opt-in because it is a live LLM call and non-deterministic:
//   VAULT_TYPE_LIVE=1 npm run test:vault-type
//
// WHAT THIS DOES AND DOES NOT PROVE. Measured 2026-09-30 on the gemini lane:
//   pre-fix description  0/5 procedural picks — moved-off 3/3, stayed 0/2
//   new description      2/5 procedural picks — moved-off 3/3, stayed 2/2
// So the new description routes correctly in BOTH directions, and the pre-fix
// one fails the STAY cases (it filed genuine standing rules as episodic). That is
// real signal, and it is what the assertions below gate on.
//
// It is NOT a volume measurement of the production symptom. The pre-fix run
// produced ZERO procedural picks here, so it does not reproduce the 41.5%
// over-classification seen in the corpus — two reasons: this proxy hands the
// model an isolated sentence with no conversation context, and it runs on the
// background gemini model rather than the session models (sonnet-5 et al) that
// actually emit write_vault_note calls. Read this as mechanism validation with
// both-direction coverage, not as "41.5% becomes N%". The real number comes from
// re-measuring the procedural share of rows written after deploy.

const RUN_LIVE = process.env.VAULT_TYPE_LIVE === '1';

interface Case { name: string; summary: string; expect: 'procedural' | 'not-procedural' }

const CASES: Case[] = [
  // ---- MUST NOT be procedural: reports of completed work ----
  { name: 'past-tense fix report',
    summary: 'Fixed the Grok web edit canvas by escaping the destroyed Precise Edit ' +
             'element before re-rendering; the session no longer crashes on reload.',
    expect: 'not-procedural' },
  { name: 'debugging session record',
    summary: 'Investigated and resolved the Grok MCP web session image-edit failures ' +
             'after tracing them to a stale cookie jar.',
    expect: 'not-procedural' },
  { name: 'stated fact',
    summary: 'A Cloudflare 524 is what surfaces in Studio as the "bad response" error.',
    expect: 'not-procedural' },
  // ---- MUST stay procedural: standing rules ----
  { name: 'standing rule with imperative',
    summary: 'Always check the task board for an existing row before re-dispatching ' +
             'an agent after a restart.',
    expect: 'procedural' },
  { name: 'conditional procedure',
    summary: 'When working in the shared main checkout, route every mutating git ' +
             'command through the nc-git.sh wrapper so the write is attributed.',
    expect: 'procedural' },
];

test('vault type live: replayed cases route correctly (majority-of-N)',
  { skip: !RUN_LIVE, timeout: 180_000 }, async () => {
  const { bgChatCompletion } = await import('../agent/openai-client');
  const { config }           = await import('../config');
  // bgChatCompletion IGNORES args.model — "the lane's configured model always
  // wins" (openai-client.ts:137). The lane is selected by opts, so { preferGemini }
  // is what routes this to the same OpenRouter model the memory subsystem uses.
  // Passing args.model only satisfies the SDK type; it has no effect.
  const model = config.background.geminiModel;
  assert.ok(model, 'gemini lane has no configured model — the replay would measure nothing');

  const ask = async (desc: string, summary: string): Promise<string> => {
    const resp = await bgChatCompletion({
      model,
      max_tokens: 16,
      messages: [
        { role: 'system', content:
          'You are an agent choosing the `type` argument for a write_vault_note tool ' +
          'call. The field accepts exactly these values: episodic, semantic, ' +
          'procedural, preference, insight, project, session_summary.\n\n' +
          `Field documentation:\n${desc}\n\n` +
          'Reply with the single chosen value and nothing else.' },
        { role: 'user', content: `Memory summary to store:\n${summary}` },
      ],
      temperature: 0,
    }, { label: 'vault-type-replay', preferGemini: true });
    return String(resp?.choices?.[0]?.message?.content ?? '').trim().toLowerCase();
  };

  const PRE_FIX_DESC =
    'episodic | semantic | procedural | preference | insight | project | session_summary';

  let before = 0, after = 0, movedOk = 0, stayedOk = 0;
  for (const c of CASES) {
    const [b, a] = await Promise.all([ask(PRE_FIX_DESC, c.summary), ask(TYPE_DESC, c.summary)]);
    const bProc = b.includes('procedural');
    const aProc = a.includes('procedural');
    if (bProc) before++;
    if (aProc) after++;
    const ok = c.expect === 'procedural' ? aProc : !aProc;
    if (ok && c.expect === 'not-procedural') movedOk++;
    if (ok && c.expect === 'procedural')     stayedOk++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'}  want=${c.expect.padEnd(15)} ` +
                `pre=${b.padEnd(16)} post=${a.padEnd(16)} ${c.name}`);
  }
  console.log(`\n  procedural picks — pre-fix ${before}/${CASES.length}, ` +
              `post-fix ${after}/${CASES.length}`);
  console.log(`  correct: moved-off ${movedOk}/3, stayed ${stayedOk}/2`);

  // Both directions must show signal. A description that merely suppressed
  // `procedural` would pass the MOVE cases and starve the genuine standing
  // rules the exemption exists to protect.
  assert.ok(movedOk >= 2,
    `report-shaped summaries still routed to procedural: only ${movedOk}/3 moved off`);
  assert.ok(stayedOk >= 1,
    `over-corrected: genuine standing rules stopped being procedural (${stayedOk}/2)`);
});
