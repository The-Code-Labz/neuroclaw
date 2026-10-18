// D1 regression: the extractor's type guide defined `procedural` as
// "a how-to or repeatable fix". The "or repeatable fix" clause read as ANY fix,
// so every incident write-up, debugging session and merge record landed in the
// ONE tier that is exempt from time decay (memory-scorer.ts DECAY_CLASS_BY_TYPE).
//
// Measured consequence before this fix (live neuroclaw_kb.memory_index):
//   procedural            34,068 rows  (41.8% of corpus)
//   decay-exempt total               ~45% of corpus, fastest-growing half
//   procedural duplicates  8,588 rows  (25.2%), worst case 18 copies of one title
//
// This test has TWO halves, per the gate mandate (M1): a deterministic
// prompt-content snapshot, plus recorded-case fixtures run through the real
// classifier at a majority-of-N bar. A single deterministic assertion against a
// live LLM call would flake, so the fixture half is opt-in (see RUN_LIVE below).
//
// DISCRIMINATING: every assertion in the snapshot half fails against pre-fix
// main, where the guide line is the bare "a how-to or repeatable fix".

import assert from 'node:assert';
import test from 'node:test';
import { SYSTEM_PROMPT } from './memory-extractor';

// ---------------------------------------------------------------------------
// Half 1 — prompt-content snapshot (deterministic, always runs)
// ---------------------------------------------------------------------------
// Asserts on the exact string sent to the model, not on source formatting.

test('D1: procedural is defined as a standing rule, not "any repeatable fix"', () => {
  // The exact pre-fix wording must be gone. This is the bug.
  assert.ok(
    !SYSTEM_PROMPT.includes('procedural   = a how-to or repeatable fix'),
    'pre-fix type-guide line is still present — the "or repeatable fix" clause is ' +
    'what routed every incident into the decay-exempt tier',
  );

  // And the replacement must actually carry the standing-rule framing.
  assert.match(
    SYSTEM_PROMPT,
    /procedural\s+= a STANDING RULE that applies to FUTURE situations/,
    'procedural must be defined as a standing rule applying to future situations',
  );
});

test('D1: guide states procedural is the only non-decaying type', () => {
  // The model needs the REASON to be conservative, not just an instruction.
  // Without this, "narrow" is an unmotivated constraint it will drift from.
  assert.match(
    SYSTEM_PROMPT,
    /"procedural" is the ONLY type that never ages out/,
    'the guide must tell the model WHY procedural is narrow (it never decays)',
  );
});

test('D1: negative routing sends narrated work to episodic', () => {
  // The real discriminator measured in production is FRAMING, not topic:
  // "To run X, Y must be enabled" (rule) vs "Implemented a fix for X" (report).
  // Both were landing in procedural.
  assert.match(
    SYSTEM_PROMPT,
    /Use "episodic" instead whenever the summary NARRATES what was done rather than\s+INSTRUCTING what to do/,
    'guide must route narrated/past-tense work to episodic',
  );

  for (const cue of ['implemented', 'fixed', 'merged', 'deployed']) {
    assert.ok(
      SYSTEM_PROMPT.includes(cue),
      `past-tense cue "${cue}" must be named as an episodic signal — these are the ` +
      'literal verbs found on misclassified production rows',
    );
  }
});

test('D1: guide supplies a transferability decision test', () => {
  assert.match(
    SYSTEM_PROMPT,
    /would a DIFFERENT agent, months from now, in a DIFFERENT situation,\s+follow this as an instruction\?/,
    'guide must give an explicit transferability test for the boundary call',
  );
});

test('D1: the other four types are NOT reshaped', () => {
  // Scope guard. D1's mandate is explicit that it must not silently change the
  // other four definitions — a prompt edit that merely suppressed `procedural`
  // everywhere would pass the tests above and quietly break classification.
  // NOTE (2026-10-18, contingent-premise change): `semantic` was deliberately
  // reshaped after this guard was written — "a fact" -> "an ESTABLISHED fact",
  // with proposals/projections routed to episodic. That is a separate, measured
  // change (see memory-contingent-premise.test.ts), NOT the D1 cheat this guard
  // exists to catch. The pin is UPDATED to the new text rather than relaxed, so
  // any further edit to `semantic` still fails here. The other three are
  // untouched and must stay that way.
  const untouched = [
    '- episodic     = a specific event, decision, or moment',
    '- semantic     = an ESTABLISHED fact / piece of knowledge',
    '- preference   = something the user prefers or wants done a certain way',
    '- insight      = a meta-pattern or learned heuristic',
  ];
  for (const line of untouched) {
    assert.ok(
      SYSTEM_PROMPT.includes(line),
      `type definition must be unchanged by D1: ${line.trim()}`,
    );
  }

  // procedural must still be one of the five offered values — narrowing its
  // definition must not remove it from the allowed enum.
  assert.match(
    SYSTEM_PROMPT,
    /"type":\s*"episodic"\s*\|\s*"semantic"\s*\|\s*"procedural"\s*\|\s*"preference"\s*\|\s*"insight"/,
    'procedural must remain a selectable type',
  );
});

// ---------------------------------------------------------------------------
// Half 2 — recorded-case fixtures through the real classifier
// ---------------------------------------------------------------------------
// Opt-in: makes real model calls. Run with
//   MEMORY_TYPE_GUIDE_LIVE=1 npm run test:mem-type-guide
//
// PROVENANCE, stated plainly: memory_index stores title/summary/content, NOT the
// originating (user, assistant) exchange — so these are not verbatim transcripts.
// Each fixture is reconstructed from a REAL recorded row (title + summary quoted
// in the comment) to reproduce the framing that produced the misclassification.
// They are real cases, not invented ones.
//
// Both directions are covered deliberately. A prompt that simply stopped emitting
// `procedural` would pass the MOVE cases and fail the STAY cases — starving the
// genuine standing rules the exemption exists to protect.

const RUN_LIVE = process.env.MEMORY_TYPE_GUIDE_LIVE === '1';

interface Fixture {
  name:     string;
  /** Real row this is derived from. */
  recorded: string;
  user:     string;
  assistant: string;
  /** What D1 must classify it as. */
  expect:   'procedural' | 'not-procedural';
}

const FIXTURES: Fixture[] = [
  // ---- MUST MOVE OFF procedural: past-tense narration of completed work ----
  {
    name:     'past-tense fix report',
    recorded: 'procedural: "Fix message_agent silence and timeouts" — ' +
              '"Implemented a fix for message_agent nested-turn silence and timeouts..."',
    user:     'did the message_agent timeout fix land?',
    assistant:'Yes — I implemented the fix for message_agent nested-turn silence and ' +
              'timeouts. It forwards meta/heartbeat events during nested turns so the ' +
              'caller no longer sits silent, and it raised the idle ceiling from 420s ' +
              'to 30 minutes. I committed it as 4f2a1c9, verified the suite passes, and ' +
              'merged it to main through the lock with attribution. The dormant window ' +
              'closed once the service restarted at 13:50.',
    expect:   'not-procedural',
  },
  {
    name:     'incident write-up with a cause',
    recorded: 'procedural: "Restarting service before merge causes WS-A to be dormant" — ' +
              '"A recent service restart was performed before the WS-A merge landed..."',
    user:     'why is WS-A not live?',
    assistant:'The service was restarted at 08:01 but the WS-A merge landed at 08:19, ' +
              '18 minutes later. So the running process predates the merge and the ' +
              'CLI-provider shim is dormant. I confirmed it by comparing the process ' +
              'start time against the commit timestamp — the PID has not changed since ' +
              'yesterday morning. Nothing is broken; the code is simply not loaded, and ' +
              'the next restart will pick it up along with four other commits.',
    expect:   'not-procedural',
  },
  {
    name:     'merge / point-in-time action',
    recorded: 'procedural: "Merge discord activity log branch into main"',
    user:     'merge the discord activity log branch',
    assistant:'Merged agent/discord-activity-log into main as a fast-forward. HEAD is ' +
              'now 7c4d81a and I verified the commit is a genuine ancestor rather than ' +
              'trusting the merge output. The suite passes, tsc is clean, and the write ' +
              'went through nc-git so it is attributed in the audit log. I left the ' +
              'other actors dirty files untouched and staged only the two paths from ' +
              'this branch.',
    expect:   'not-procedural',
  },
  // ---- MUST STAY procedural: imperative, transferable rules ----
  {
    name:     'imperative recovery rule',
    recorded: 'procedural: "Fix QEMU PCI device reset error on Proxmox" — ' +
              '"Attempt a soft PCI remove/rescan on the Proxmox host ... before a full reboot."',
    user:     'qemu is throwing a PCI device reset error on proxmox',
    assistant:'Before rebooting the host, try a soft PCI remove and rescan: echo 1 > ' +
              '/sys/bus/pci/devices/<slot>/remove then echo 1 > /sys/bus/pci/rescan. ' +
              'That clears the reset error without downtime. Only reboot if it persists.',
    expect:   'procedural',
  },
  {
    name:     'standing prerequisite',
    recorded: 'procedural: "Adding a JobType requires a SQL CHECK migration" — ' +
              '"job_queue.type has a SQL CHECK constraint listing every allowed value..."',
    user:     'I added a new job type but inserts are failing',
    assistant:'job_queue.type carries a SQL CHECK constraint listing every allowed ' +
              'value. Adding a value to the TypeScript JobType union is not enough — ' +
              'you must ship a migration that extends the CHECK, or every insert of ' +
              'the new type fails.',
    expect:   'procedural',
  },
  {
    name:     'ordering convention',
    recorded: 'procedural: "Verification Steps Before Implementation" — ' +
              '"Run \'npx tsc --noEmit\' as the first correctness gate..."',
    user:     'what should I check first when wiring a new provider?',
    assistant:'Run npx tsc --noEmit as the first correctness gate — it catches type ' +
              'errors before you spend a model call, so never skip it in favour of ' +
              'going straight to the integration suite. Only once it reports clean ' +
              'should you run the live tests, and only then commit. If tsc is noisy ' +
              'from unrelated files, filter to the paths you touched rather than ' +
              'ignoring the output wholesale.',
    expect:   'procedural',
  },
];

// Guard against a silent-pass trap found while building this test: extract()
// FORCE_NULLs any assistant_text shorter than MEMORY_EXTRACT_MIN_CHARS (200 in
// production) BEFORE the model is ever called. Four of these fixtures were
// originally under that floor, which made every not-procedural case "pass"
// without the classifier running at all — a perfect-looking 3/3 that proved
// nothing. This runs unconditionally: if it fails, the live half is invalid.
test('D1 fixtures clear MEMORY_EXTRACT_MIN_CHARS (else live half is vacuous)', () => {
  const floor = Number(process.env.MEMORY_EXTRACT_MIN_CHARS ?? 200);
  for (const f of FIXTURES) {
    assert.ok(
      f.assistant.length >= floor,
      `fixture "${f.name}" is ${f.assistant.length} chars, below the ${floor}-char ` +
      'extractor floor — extract() would FORCE_NULL before classifying, so this ' +
      'fixture would pass or fail for the wrong reason',
    );
  }
});

test('D1 live: recorded cases classify correctly (majority-of-N)', { skip: !RUN_LIVE }, async () => {
  const { extract } = await import('./memory-extractor');

  const results: { f: Fixture; got: string; pass: boolean }[] = [];
  for (const f of FIXTURES) {
    const out = await extract({
      source:         'chat',
      user_text:      f.user,
      assistant_text: f.assistant,
    });
    // A null extraction (not memorable) cannot pollute the procedural tier, so
    // it satisfies a not-procedural expectation and fails a procedural one.
    const got  = out?.type ?? '(not-memorable)';
    const pass = f.expect === 'procedural'
      ? got === 'procedural'
      : got !== 'procedural';
    results.push({ f, got, pass });
    console.log(`  ${pass ? 'PASS' : 'FAIL'}  want=${f.expect.padEnd(15)} got=${got.padEnd(16)} ${f.name}`);
    if (!pass) console.log(`        recorded: ${f.recorded}`);
  }

  const passed = results.filter(r => r.pass).length;
  const movePassed = results.filter(r => r.f.expect === 'not-procedural' && r.pass).length;
  const stayPassed = results.filter(r => r.f.expect === 'procedural'     && r.pass).length;
  console.log(`\n  total ${passed}/${results.length}  (moved-off ${movePassed}/3, stayed ${stayPassed}/3)`);

  // Majority-of-N bar per M1 — LLM classification is not deterministic.
  assert.ok(
    passed > results.length / 2,
    `majority bar not met: ${passed}/${results.length} fixtures classified correctly`,
  );
  // Both directions must show signal. All-pass in one direction with zero in the
  // other means the prompt is biased, not fixed.
  assert.ok(movePassed >= 2, `narrated work is still landing in procedural (${movePassed}/3 moved off)`);
  assert.ok(stayPassed >= 2, `genuine standing rules are being starved (${stayPassed}/3 stayed)`);
});
