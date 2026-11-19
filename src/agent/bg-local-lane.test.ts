// Self-hosted (LiteLLM) background lane + the decay-exempt clamp (2026-11-18).
//
// WHY: until this change there was no local route through bgChatCompletion at
// all, AND every lane builds its request as `{ ...args, model }` with `model`
// AFTER the spread — so a caller's own `args.model` is discarded and the lane's
// configured model always wins. That combination made "point extraction at a
// local model" not merely unimplemented but UNDETECTABLY unimplemented:
// MEMORY_EXTRACT_MODEL and SKILL_FORGE_MODEL are both live env vars reaching
// nothing, and the latter's comment still claimed it was honored.
//
// Four properties are load-bearing and none is visible from a happy path:
//   1. A MISCONFIGURED local lane must THROW, never launder into a remote call.
//      A pilot silently served from the cloud while reporting success is the
//      exact failure this lane exists to end.
//   2. A client-side ABORT must not fall through. The local backend is a
//      single-seat GPU behind Cloudflare: when we abort, the ORIGIN KEEPS
//      WORKING and keeps holding the seat, so the work may still complete.
//   3. The clamp must key on the provider's ECHOED model, not our requested
//      one, because fallbackToRemote can silently serve remotely.
//   4. The clamped set must be DERIVED from the scorer. A previous guard
//      hardcoded two names and missed that FIVE types are decay-exempt.
//
// Run with:  npx tsx --test src/agent/bg-local-lane.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shouldFallbackAfterLocalError } from './openai-client';
import {
  isLocallyServed, clampLocalExtractType, LOCAL_CLAMP_TARGET, isExemptClampEnabled,
} from '../memory/local-extract-clamp';

// The clamp is OPT-IN (measured 0% false-promote on `procedural`, so the default
// must not pay its cost — see local-extract-clamp.ts header). Behavioural tests
// below arm it explicitly; `clamp gate` asserts the default separately.
const armClamp = () => { process.env.MEMORY_LOCAL_CLAMP_EXEMPT = 'true'; };
const disarmClamp = () => { delete process.env.MEMORY_LOCAL_CLAMP_EXEMPT; };
import { decayClassFor } from '../memory/memory-scorer';
import {
  EXTRACTED_MEMORY_TYPES, EXTRACTED_TYPE_FALLBACK, type ExtractedMemoryType,
} from '../memory/memory-extractor';
import { resolveContextWindow, classifyContextWindow } from '../memory/context-compactor';

const SRC = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

describe('shouldFallbackAfterLocalError — post-error decision', () => {
  it('falls through to remote routing on a real provider failure when opted in', () => {
    assert.equal(shouldFallbackAfterLocalError(
      { fallbackToRemote: true }, new Error('503 Service Unavailable')), true);
  });

  // 1. A caller that did not opt in must fail LOUDLY. Silent remote substitution
  // is how you end up believing a local pilot works while every call is cloud.
  it('never falls through for a caller that did not opt in', () => {
    assert.equal(shouldFallbackAfterLocalError({}, new Error('503')), false);
    assert.equal(shouldFallbackAfterLocalError({ preferLocal: true }, new Error('503')), false);
  });

  // 2. Inconclusive = WE cancelled it. The origin keeps working and keeps the
  // single GPU seat, so re-issuing elsewhere bills a second provider for work
  // that may still be completing locally.
  it('does NOT fall through on a client-side abort, even when opted in', () => {
    const abort = Object.assign(new Error('Request was aborted.'), { name: 'AbortError' });
    assert.equal(shouldFallbackAfterLocalError({ fallbackToRemote: true }, abort), false);
  });
});

describe('local lane wiring — source guards', () => {
  const CLIENT = SRC('openai-client.ts');

  it('routes preferLocal BEFORE preferMinimax, so it takes priority', () => {
    const local   = CLIENT.indexOf('if (opts.preferLocal)');
    const minimax = CLIENT.indexOf('if (opts.preferMinimax)');
    assert.ok(local > 0 && minimax > 0, 'both branches must exist');
    assert.ok(local < minimax,
      'preferLocal must be checked first — it is documented as taking priority');
  });

  // 1. THE SAFETY CLAIM. Misconfiguration is not an outage; it must not be
  // absorbed by the degrade path. Asserted as a throw INSIDE the preferLocal
  // branch and positioned before the request is issued.
  it('throws on an unusable local lane instead of degrading to remote', () => {
    const branch = CLIENT.slice(CLIENT.indexOf('if (opts.preferLocal)'),
                                CLIENT.indexOf('if (opts.preferMinimax)'));
    assert.match(branch, /if \(!config\.litellm\.enabled \|\| !model\)/,
      'must gate on both enablement and a resolved model');
    assert.match(branch, /throw new Error\(/, 'must throw, not warn-and-continue');
    assert.ok(branch.indexOf('throw new Error(') < branch.indexOf('chat.completions.create'),
      'the config check must precede the request');
  });

  it('takes the model from opts.localModel / config, never from args.model', () => {
    const branch = CLIENT.slice(CLIENT.indexOf('if (opts.preferLocal)'),
                                CLIENT.indexOf('if (opts.preferMinimax)'));
    // Pinned POSITIVELY as the whole assignment, not as a scan for the literal
    // `args.model`. A scan is evadable — `(args as any).model` reintroduces the
    // bug while containing no such substring, and the first version of this
    // guard passed against exactly that mutation. Any added term now breaks the
    // match, however it is spelled.
    assert.match(branch,
      /const model = opts\.localModel \|\| config\.litellm\.model;/,
      'the model expression must be exactly opts.localModel || config default');
    // Belt and braces: no read of a `model` property off `args` in any spelling.
    assert.ok(!/args[^;]{0,12}\)?\s*\.\s*model/.test(branch),
      'honoring args.model on one lane and ignoring it on three is the trap this fixes');
  });

  // The spread order IS the bug this lane works around. If anyone ever reorders
  // it to `{ model, ...args }`, eight callers that pass a provider-SPECIFIC
  // args.model (minimax ids, gemini ids, review tier models) would start
  // sending it to the wrong backend.
  it('keeps model AFTER the args spread, so a stale args.model cannot win', () => {
    const branch = CLIENT.slice(CLIENT.indexOf('if (opts.preferLocal)'),
                                CLIENT.indexOf('if (opts.preferMinimax)'));
    assert.match(branch, /\{\s*\.\.\.args,\s*model,\s*stream:\s*false\s*\}/);
  });

  it('reports local health under its own provider key, not a shared one', () => {
    assert.match(CLIENT, /withHealthReport\('litellm'/);
  });

  // A cached OpenAI client pins baseURL/apiKey at first use. Omitting the reset
  // leaves the lane talking to the OLD endpoint after a config reload —
  // silently, since a stale but reachable proxy answers normally.
  it('clears the cached local client in resetClient', () => {
    const reset = CLIENT.slice(CLIENT.indexOf('export function resetClient'));
    assert.match(reset.slice(0, 600), /bgLocalClient\s*=\s*null/);
  });

  // retryMax 0 is load-bearing, not cautious: the SDK default retries on 5xx,
  // which includes Cloudflare 524 — and a 524 means the one GPU seat is already
  // held by orphaned work, so each retry amplifies the documented cascade.
  it('uses the litellm timeout and retry bounds rather than SDK defaults', () => {
    const getter = CLIENT.slice(CLIENT.indexOf('function getLocalBgClient'));
    assert.match(getter.slice(0, 500), /timeout:\s*config\.litellm\.timeoutMs/);
    assert.match(getter.slice(0, 500), /maxRetries:\s*config\.litellm\.retryMax/);
  });
});

describe('extractor wiring — source guards', () => {
  const EX = SRC('../memory/memory-extractor.ts');

  // Reusing MEMORY_EXTRACT_MODEL would make an EXISTING deployment (where it is
  // set to a gemini id) start routing on a value nobody chose for this purpose.
  it('reads a distinct _LOCAL_ env var rather than the dead MEMORY_EXTRACT_MODEL', () => {
    assert.match(EX, /process\.env\.MEMORY_EXTRACT_LOCAL_MODEL\?\.trim\(\)/);
  });

  it('is OFF by default — unset env means every call stays remote', () => {
    assert.match(EX, /preferLocal:\s*!!localExtractModel/);
    assert.ok(!/preferLocal:\s*true/.test(EX),
      'the local lane must never be unconditionally enabled in the extractor');
  });

  // Keeping the minimax opts set is deliberate: it makes fallbackToRemote's
  // degrade target MiniMax (flat-fee) instead of metered OpenRouter.
  it('keeps preferMinimax set so the degrade target is the free provider', () => {
    const calls = EX.match(/label: 'memory-extractor'[\s\S]{0,700}?\}\)/g) ?? [];
    assert.equal(calls.length, 2, 'both extractor call sites must be wired');
    for (const c of calls) {
      assert.match(c, /preferMinimax: true/);
      assert.match(c, /fallbackToRemote:\s*!!localExtractModel/);
    }
  });

  it('clamps at the construction point, before the memory object is built', () => {
    const clamp = EX.indexOf('clampLocalExtractType(');
    const build = EX.indexOf('const memory: ExtractedMemory = {');
    assert.ok(clamp > 0 && build > 0);
    assert.ok(clamp < build, 'the clamp must resolve before the type is assigned');
    assert.match(EX, /type:\s*typeClamp\.type/);
  });

  // 3. Keyed on the ECHO. Clamping on the request would keep penalising
  // remote-served responses through an entire local outage, and would look
  // exactly like the clamp working the whole time.
  it('keys the clamp on the provider-echoed model, not the requested one', () => {
    assert.match(EX, /clampLocalExtractType\(\s*[\s\S]{0,120}?respMeta\.servedModel/);
  });
});

describe('clamp gate — opt-in, because the measurement did not justify a default', () => {
  it('is OFF unless explicitly enabled', () => {
    disarmClamp();
    assert.equal(isExemptClampEnabled(), false);
    const r = clampLocalExtractType('procedural', 'bumblebee/qwen3.5-9b', 'bumblebee/qwen3.5-9b');
    assert.equal(r.clamped, false,
      'a 0% measured false-promote rate must not cost 9/9 correct procedurals by default');
    assert.equal(r.type, 'procedural');
  });

  it('only accepts an explicit true, not any truthy string', () => {
    for (const v of ['1', 'yes', 'TRUE ', 'false', '']) {
      process.env.MEMORY_LOCAL_CLAMP_EXEMPT = v;
      assert.equal(isExemptClampEnabled(), v.trim().toLowerCase() === 'true',
        `MEMORY_LOCAL_CLAMP_EXEMPT=${JSON.stringify(v)} misread`);
    }
    disarmClamp();
  });

  // Read per call, not cached at module load — so config-watcher can flip it.
  it('reads the flag per call rather than caching it', () => {
    disarmClamp();
    assert.equal(clampLocalExtractType('procedural', 'bumblebee/qwen3.5-9b',
      'bumblebee/qwen3.5-9b').clamped, false);
    armClamp();
    assert.equal(clampLocalExtractType('procedural', 'bumblebee/qwen3.5-9b',
      'bumblebee/qwen3.5-9b').clamped, true);
    disarmClamp();
  });
});

describe('clampLocalExtractType — behaviour (armed)', () => {
  it('clamps a decay-exempt type when the local model served the call', () => {
    armClamp();
    const r = clampLocalExtractType('procedural', 'bumblebee/qwen3.5-9b', 'bumblebee/qwen3.5-9b');
    assert.equal(r.clamped, true);
    assert.equal(r.type, LOCAL_CLAMP_TARGET);
    assert.equal(r.from, 'procedural');
  });

  it('leaves already-decaying types untouched even on the local lane', () => {
    armClamp();
    for (const t of ['episodic', 'semantic', 'insight'] as ExtractedMemoryType[]) {
      const r = clampLocalExtractType(t, 'bumblebee/qwen3.5-9b', 'bumblebee/qwen3.5-9b');
      assert.equal(r.clamped, false, `${t} must not be rewritten`);
      assert.equal(r.type, t);
    }
  });

  // 3 again, behaviourally: the fall-through case.
  it('does NOT clamp when the call fell through to a remote provider', () => {
    armClamp();
    const r = clampLocalExtractType(
      'procedural', 'google/gemini-2.5-flash-lite', 'bumblebee/qwen3.5-9b');
    assert.equal(r.clamped, false);
    assert.equal(r.type, 'procedural');
  });

  it('is a no-op when the local lane was never requested', () => {
    armClamp();
    const r = clampLocalExtractType('procedural', 'MiniMax-M3', undefined);
    assert.equal(r.clamped, false);
    assert.equal(r.type, 'procedural');
  });

  // 4. COMPLETENESS. Derived, not listed — so a new exempt type in the scorer
  // is covered automatically. A missed exempt type is PERMANENT; an
  // over-covered one merely decays.
  it('covers every decay-exempt type the scorer knows, not a hardcoded pair', () => {
    armClamp();
    const exempt = ['procedural', 'procedure', 'preference', 'user_model', 'agent'];
    assert.ok(exempt.length > 2, 'vacuity guard: the exempt set must be non-trivial');
    for (const t of exempt) {
      assert.equal(decayClassFor(t), 'exempt', `fixture drift: ${t} is no longer exempt`);
      const r = clampLocalExtractType(t as ExtractedMemoryType,
        'bumblebee/qwen3.5-9b', 'bumblebee/qwen3.5-9b');
      assert.equal(r.clamped, true, `${t} is exempt and must be clamped`);
    }
  });

  // The clamp is worthless if its target is itself immortal.
  it('targets a type that actually decays', () => {
    assert.equal(decayClassFor(LOCAL_CLAMP_TARGET), 'full');
    assert.ok((EXTRACTED_MEMORY_TYPES as readonly string[]).includes(LOCAL_CLAMP_TARGET),
      'the target must be a type the extractor contract admits');
  });

  // The clamp module holds a LITERAL copy of this value because importing it
  // closes a require cycle (see local-extract-clamp.ts). This test is the only
  // thing keeping the two copies in sync, and it can only exist here — a third
  // module that imports both at runtime without being part of the cycle.
  it('keeps its literal target in sync with the extractor fallback', () => {
    assert.equal(LOCAL_CLAMP_TARGET, EXTRACTED_TYPE_FALLBACK,
      'the clamp target and the extractor off-contract fallback must not drift');
  });

  // REGRESSION GUARD for a fault tsc cannot see. memory-extractor imports the
  // clamp module, so a VALUE import back from the clamp module fails at module
  // load with `Cannot access X before initialization` while typechecking clean.
  // That shipped once in this change and took the extractor down at import.
  it('imports memory-extractor type-only, so the require cycle stays open', () => {
    const mod = SRC('../memory/local-extract-clamp.ts');
    const imports = mod.match(/^import .*memory-extractor.*$/gm) ?? [];
    assert.ok(imports.length > 0, 'vacuity guard: expected an import to assert on');
    for (const line of imports) {
      assert.match(line, /^import type /,
        `value import of memory-extractor closes the cycle: ${line}`);
    }
  });

  it('does not list the exempt set as a literal in its own source', () => {
    const mod = SRC('../memory/local-extract-clamp.ts');
    // Strip BOTH comment styles. Filtering only `//` left the block-comment
    // prose — which legitimately quotes the old hardcoded pair as the bug being
    // replaced — and the guard then fired on its own documentation.
    const code = mod
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
    assert.match(code, /decayClassFor\(type\) !== 'exempt'/,
      'membership must be derived from the scorer');
    assert.ok(!/\['procedural',\s*'preference'\]/.test(code),
      'a second copy of the exempt set is exactly the bug this replaces');
  });
});

describe('isLocallyServed — echo matching', () => {
  it('matches an exact alias', () => {
    assert.equal(isLocallyServed('bumblebee/qwen3.5-9b', 'bumblebee/qwen3.5-9b'), true);
  });

  // Fail-OPEN is the dangerous direction here, so prefix drift must still match.
  // The same gateway already exposes one model as both `bumblebee/…` and
  // `bumblebee-openai/…`.
  it('matches when the gateway decorates the prefix', () => {
    assert.equal(isLocallyServed('bumblebee-openai/qwen3.5-9b', 'bumblebee/qwen3.5-9b'), true);
    assert.equal(isLocallyServed('qwen3.5-9b', 'bumblebee/qwen3.5-9b'), true);
  });

  it('does not match a different model on the same gateway', () => {
    assert.equal(isLocallyServed('bumblebee/qwen3.6-35b-a3b-heretic-q5_k_m',
      'bumblebee/qwen3.5-9b'), false);
  });

  it('is false for absent or non-string echoes rather than throwing', () => {
    assert.equal(isLocallyServed(undefined, 'bumblebee/qwen3.5-9b'), false);
    assert.equal(isLocallyServed(null, 'bumblebee/qwen3.5-9b'), false);
    assert.equal(isLocallyServed(42, 'bumblebee/qwen3.5-9b'), false);
    assert.equal(isLocallyServed('', 'bumblebee/qwen3.5-9b'), false);
  });
});

describe('context window registration — closes the uncapped fail-open', () => {
  // LiteLLM declares max_input_tokens: null for this alias, so with no static
  // row classifyContextWindow returns 'fallback' and resolveToolResultCapBytes
  // leaves the per-result cap UNCAPPED — one fat tool result could eat the whole
  // window and lose the turn with no error.
  it('resolves qwen3.5-9b specifically, not from the fallback or a catch-all', () => {
    const res = classifyContextWindow('bumblebee/qwen3.5-9b', 0);
    assert.equal(res.kind, 'specific',
      'fallback leaves the tool-result cap uncapped; catch-all would use the ' +
      'family window instead of the measured one');
    assert.equal(resolveContextWindow('bumblebee/qwen3.5-9b', 0), 131_072);
  });

  it('resolves the bare alias too, since LiteLLM echoes either form', () => {
    assert.equal(resolveContextWindow('qwen3.5-9b', 0), 131_072);
  });

  // The 35B on the SAME gateway hard-400s at 49,152 (its `-c`, enforced by
  // llama.cpp regardless of the architecture's 128k). Two ways to get this
  // wrong: inherit the 9B's row by prefix, or — the pre-existing bug this
  // found — fall through to the 'qwen' catch-all at 128_000, i.e. believe it
  // has 2.6x the room it has. Overshoot is a hard upstream 400.
  it('gives the 35B its enforced -c, not the 9B row or the family catch-all', () => {
    const id  = 'bumblebee/qwen3.6-35b-a3b-heretic-q5_k_m';
    const res = classifyContextWindow(id, 0);
    assert.equal(res.kind, 'specific', 'must not resolve via the qwen catch-all');
    assert.equal(resolveContextWindow(id, 0), 49_152);
  });
});
