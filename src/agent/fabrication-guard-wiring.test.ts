// Wiring invariants for fabrication-guard COVERAGE. Run with:
//   npm run test:fabrication-guard
//
// SCOPE — be honest about what this can and cannot prove. The DETECTORS'
// behaviour is covered by promissory.test.ts against a real-output corpus.
// What that cannot prove is the thing that actually broke: whether the
// enforcement block is REACHABLE for a given provider. Entering it requires a
// live streaming client plus an SDK run, so there is no seam to fake a turn
// through on either plane. These are therefore source-structure assertions,
// and they are brittle to refactors BY DESIGN — a refactor that moves this
// gating should be forced to look at this file.
//
// WHY THEY EXIST. From 2026-08-06 to 2026-10-02 both planes gated the whole
// block on a single vendor:
//
//     backbone:         opts.providerKey === 'hermes'
//     sub-agent runner: route.family     === 'hermes'
//
// resolveProviderClient() yields TEN backbone keys (litellm, ollama,
// localllm, kimi-api, venice, abacus, omniroute, openrouter, voidai, …), so
// the guard covered one of ten — and the one it covered has the BEST
// tool-calling of the set, while the local and self-hosted lanes that fabricate
// most had none. Kuroka (litellm → qwen) consequently fabricated image tags
// across four consecutive turns with nothing intervening. That was not a
// detection miss: every detector worked, the block was never entered.
//
// A unit test on the detectors would have stayed green through all of it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Repo-relative, matching drift-wiring.test.ts / prompt-tool-names.test.ts: the
// npm scripts run from the repo root. A wrong cwd throws in readFileSync rather
// than silently passing on an empty string, which would make every assertion
// below vacuously true.
const backbone = readFileSync('src/agent/openai-agents-backbone.ts', 'utf8');
const subagent = readFileSync('src/system/sub-agent-runner.ts', 'utf8');
const alfred   = readFileSync('src/agent/alfred.ts', 'utf8');

/**
 * The enforcement `if (...)` condition on a given plane, normalised to one line.
 * Anchors on the log line inside the block, which names the behaviour rather
 * than any particular provider — so it survives renames of the condition but
 * not removal of the guard itself.
 */
function enforcementCondition(src: string, marker: string): string {
  const log = src.indexOf(marker);
  assert.notEqual(log, -1, `enforcement block not found via marker: ${marker}`);
  // Walk back to the `if (` that opens the block.
  const ifStart = src.lastIndexOf('if (', log);
  assert.notEqual(ifStart, -1, 'no opening `if (` before the enforcement log line');
  return src.slice(ifStart, log).replace(/\s+/g, ' ');
}

const BACKBONE_COND = enforcementCondition(
  backbone, "openai-agents-backbone: promissory-no-work detected",
);
const SUBAGENT_COND = enforcementCondition(
  subagent, "sub-agent-runner: promissory no-call detected",
);

test('backbone: enforcement is NOT gated on a single provider', () => {
  assert.doesNotMatch(
    BACKBONE_COND, /providerKey\s*===/,
    'the fabrication guard must not key on providerKey — that excluded 10 of 11 backbone lanes, ' +
    'including every local/self-hosted one. Fabricating is a model behaviour, not a vendor property.',
  );
  assert.doesNotMatch(BACKBONE_COND, /'hermes'/, 'no hermes special-case in the enforcement gate');
});

test('sub-agent runner: enforcement is NOT gated on a single family', () => {
  assert.doesNotMatch(
    SUBAGENT_COND, /route\.family\s*===/,
    'the fabrication guard must not key on route.family — kimi, minimax and every future ' +
    'local family ran unprotected while only hermes was covered.',
  );
  assert.doesNotMatch(SUBAGENT_COND, /'hermes'/, 'no hermes special-case in the enforcement gate');
});

test('both planes keep the SAFETY clauses that bound the guard', () => {
  // Dropping the vendor clause must not drop the clauses that make the guard
  // safe. These are what keep it off prose-only turns and bound its cost.
  // The backbone's zero-success clause moved INTO the `fakedProse` predicate on
  // 2026-10-06, when the media arm was given its own gate. Assert it where it
  // now lives — the requirement is unchanged, only its location.
  assert.match(
    backbone, /const fakedProse\s*=\s*okWorkToolCalls === 0 &&/,
    'backbone: the prose arms must still require zero successful work',
  );
  assert.match(BACKBONE_COND, /tools\.length > 0/,      'backbone must require tools were offered');
  assert.match(SUBAGENT_COND, /forcedRetries === 0/,    'sub-agent must bound to ONE forced retry');
  assert.match(SUBAGENT_COND, /tools\.length > 0/,      'sub-agent must require tools were offered');
});

test('both planes consult all THREE fabrication detectors', () => {
  // The backbone factors its prose arms into a named `fakedProse` predicate;
  // the sub-agent plane still inlines all three. Check each where its arms live,
  // and pin the backbone to the full predicate so dropping EITHER prose arm
  // fails (a bare /isPromissory\(/ would match the import line and prove nothing).
  //
  // `fakedProse` is UNCHANGED by the 2026-11-19 delivery-claim fix — see the
  // NOTE comment pinned right above it in the source. The delivery arm lives
  // entirely in its own OR'd `fakedDelivery` below; a turn can satisfy both at
  // once (okWorkToolCalls and okDeliveryToolCalls are independent counters),
  // which is harmless since only one retry ever fires and `kind` checks
  // `fakedDelivery` first.
  assert.match(
    backbone,
    /const fakedProse\s*=\s*okWorkToolCalls === 0 && \(isPromissory\(final\) \|\| claimedDone\)/,
    'backbone: both prose arms must be reachable from fakedProse',
  );
  assert.match(BACKBONE_COND, /fakedProse/, 'backbone: prose arms not reached from the gate');
  assert.match(BACKBONE_COND, /fakedMedia/, 'backbone: fabricated-media arm missing');
  assert.match(SUBAGENT_COND, /isPromissory\(/, 'sub-agent: promissory arm missing');
  assert.match(SUBAGENT_COND, /claimedDone/,    'sub-agent: completion-claim arm missing');
  assert.match(SUBAGENT_COND, /fakedMedia/,     'sub-agent: fabricated-media arm missing');
});

test('the delivery-claim arm is gated on DELIVERY success, not generic work success', () => {
  // 2026-11-19 regression guard, the bug this fix closes. Horikita (litellm ->
  // bumblebee/qwen3.5-9b) ran a successful PDF-edit tool (okWorkToolCalls > 0),
  // then claimed "I've sent the updated paystub" without ever calling
  // send_document. The generic `okWorkToolCalls === 0` gate was false, so the
  // claim was never even inspected. Assert the arm rides its OWN counter.
  assert.match(
    backbone, /const fakedDelivery\s*=\s*okDeliveryToolCalls === 0 && claimedDelivery/,
    'backbone: fakedDelivery must be gated on okDeliveryToolCalls, not okWorkToolCalls',
  );
  assert.doesNotMatch(
    backbone, /const fakedDelivery\s*=\s*okWorkToolCalls/,
    'backbone: fakedDelivery must NOT ride the generic work-success counter',
  );
  // It still keeps the anti-roleplay clause so pure-narrative turns (0 tool
  // calls at all) stay exempt — see the comment on `claimedDone`.
  assert.match(
    backbone, /const claimedDelivery\s*=\s*workToolCalls > 0 && isDeliveryClaim\(final\)/,
    'backbone: claimedDelivery must require workToolCalls > 0',
  );
  assert.match(BACKBONE_COND, /fakedDelivery/, 'backbone: delivery-claim arm not reached from the gate');
  // A gate on a counter nothing increments is permanently open. Assert the feed.
  assert.match(
    backbone, /const isDelivery = isDeliveryProducingTool\(name\)/,
    'backbone: tool results are never classified as delivery-producing',
  );
  assert.match(
    backbone, /if \(isDelivery\) okDeliveryToolCalls\+\+/,
    'backbone: okDeliveryToolCalls is never incremented',
  );
});

test('the media arm is gated on MEDIA success, not generic work success', () => {
  // 2026-10-06 regression guard. The media arm used to ride `okWorkToolCalls === 0`,
  // so ONE successful unrelated call disarmed it: Kuroka (litellm → qwen) ran a
  // clean `search_memory`, okWorkToolCalls went to 1, and she then fabricated
  // image tags across seven consecutive Discord messages with the enforcement
  // block never entered — `isFabricatedMedia` was computed and thrown away.
  assert.match(
    backbone, /const fakedMedia\s*=\s*okMediaToolCalls === 0 &&\s*\(?\s*isFabricatedMedia\(/,
    'backbone: fakedMedia must be gated on okMediaToolCalls, not okWorkToolCalls',
  );
  assert.doesNotMatch(
    backbone, /const fakedMedia\s*=\s*okWorkToolCalls/,
    'backbone: fakedMedia must NOT ride the generic work-success counter',
  );
  // 2026-11-18 regression guard. demo (litellm -> bumblebee/qwen3.5-9b) fabricated
  // a WELL-FORMED `/uploads/chat/...` and `https://imgen.x.ai/...` media tag on a
  // toolCalls:0 turn — a shape `isFabricatedMedia` must NOT flag (it is
  // structurally identical to a real passthrough). The catch is `hasAnyMediaTag`,
  // wired here behind the strictly-stronger `toolCalls === 0` raw-count signal.
  // Assert the WIRING, not just that promissory.ts exports the function — this
  // repo has shipped correct-but-unwired detectors before (see file header).
  assert.match(
    backbone, /import \{[^}]*hasAnyMediaTag[^}]*\}\s*from\s*'\.\/promissory'/,
    'backbone: hasAnyMediaTag must be imported from promissory',
  );
  assert.match(
    backbone, /toolCalls === 0 && hasAnyMediaTag\(final\)/,
    'backbone: the zero-tool-calls ANY-media-tag fallback must be wired into fakedMedia',
  );
  // A gate on a counter nothing increments is permanently open. Assert the feed,
  // not just the read — this repo has shipped ten correct-but-unwired features.
  assert.match(
    backbone, /const isMedia = isMediaProducingTool\(name\)/,
    'backbone: tool results are never classified as media-producing',
  );
  assert.match(
    backbone, /if \(isMedia\) okMediaToolCalls\+\+/,
    'backbone: okMediaToolCalls is never incremented',
  );
});

test('the forced-retry acceptance test is a DELTA, not an absolute', () => {
  // Load-bearing consequence of the regate above. The media arm can now fire
  // while okWorkToolCalls is ALREADY non-zero, so an absolute `> 0` acceptance
  // test is true on entry and accepts the retry's output without it having done
  // anything — laundering a second fabrication through as a real result.
  assert.match(
    backbone, /const okWorkAtGate = okWorkToolCalls;/,
    'backbone: no pre-retry snapshot of the success counter',
  );
  assert.match(
    backbone, /const retryNewOk = okWorkToolCalls - okWorkAtGate;/,
    'backbone: retry acceptance must measure a delta',
  );
  assert.doesNotMatch(
    backbone, /if \(okWorkToolCalls > 0\)/,
    'backbone: the absolute acceptance test must be gone, not merely supplemented',
  );
  // And a retry that fabricates AGAIN must be rejected even when it did other work.
  // Split into per-class checks since 2026-11-19 (retryRefabricatesMedia /
  // retryRefabricatesDelivery), combined into the one gate used below.
  assert.match(
    backbone, /const retryRefabricatesMedia = fakedMedia && isFabricatedMedia\(retryText\)/,
    'backbone: the retry output is never re-checked for media fabrication',
  );
  assert.match(
    backbone,
    /const retryRefabricatesDelivery\s*=\s*fakedDelivery && retryDeliveryNewOk === 0 && isDeliveryClaim\(retryText\)/,
    'backbone: a delivery-triggered retry that re-claims delivery without a matching tool success must be rejected',
  );
  assert.match(
    backbone, /const retryRefabricates = retryRefabricatesMedia \|\| retryRefabricatesDelivery;/,
    'backbone: both refabrication checks must feed the one acceptance gate',
  );
});

test('the completion-claim arm keeps its "a tool actually ran" clause', () => {
  // Load-bearing. A narrative turn calls only `respond` (delivery-only) and so
  // sits at 0 calls / 0 ok on EVERY turn. Without this clause, prose such as
  // `"It's done," she whispered.` forces a spurious tool call mid-story on the
  // roleplay agents. The media arm deliberately does NOT carry it (that failure
  // involves no tool call at all), so the clause must live on `claimedDone`.
  assert.match(
    backbone, /const claimedDone\s*=\s*workToolCalls > 0 && isCompletionClaim\(/,
    'backbone: claimedDone must require workToolCalls > 0',
  );
  assert.match(
    subagent, /const claimedDone\s*=\s*failStreak > 0 && isCompletionClaim\(/,
    'sub-agent: claimedDone must require failStreak > 0 (this plane\'s equivalent)',
  );
});

test('the honest-failure floor is shared, not duplicated per call site', () => {
  // Three distinct exits reach it (retry produced nothing / retry threw /
  // provider rejected forced tool_choice). Inlining the text at each would let
  // them drift, and the catch-path copy previously asserted a tool error that
  // never happened — itself a fabrication.
  assert.match(backbone, /honestFailureText\(/, 'backbone must use the shared retraction');
  const uses = backbone.match(/honestFailureText\(/g) ?? [];
  assert.ok(uses.length >= 2, `expected >=2 call sites (retry-exhausted + catch), saw ${uses.length}`);
  assert.doesNotMatch(
    backbone, /hit an error actually calling the tool/,
    'the old catch-path text asserted a tool error that may never have occurred — ' +
    'on a provider that rejects tool_choice:"required" no tool was ever attempted.',
  );
});

test('all ten backbone providers are now in scope (documents the blast radius)', () => {
  // Not an assertion about the guard — a tripwire on the premise. If a new
  // provider case is added to resolveProviderClient, it is automatically
  // covered now; this records the set the fix applies to so a future reader can
  // see why vendor-keying was the wrong axis.
  const resolver = alfred.slice(
    alfred.indexOf('function resolveProviderClient'),
    alfred.indexOf('function resolveProviderClient') + 2600,
  );
  const keys = [...resolver.matchAll(/key:\s*'([a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(keys.includes('hermes'),  'hermes should still resolve');
  assert.ok(keys.includes('litellm'), 'litellm (the lane that fabricated) should resolve');
  assert.ok(
    keys.length >= 9,
    `expected >=9 backbone provider keys, saw ${keys.length}: ${keys.join(', ')} — ` +
    'if this shrank, re-check that the guard still covers the local lanes.',
  );
});
