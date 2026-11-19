// Local describer lane (LFM3-VL-2B-heretic via LiteLLM). Run with:
//   npx tsx --test src/vision/local-lane.test.ts
//
// WHY THIS EXISTS — three defects found by MEASURING the live endpoint on
// 2026-11-19, none of which were visible by reading the code:
//
//   1. EMPTY CONTENT REPORTED AS SUCCESS. LFM3-VL is a reasoning model: it
//      emits `reasoning_content` charged against max_tokens, so squeezing the
//      budget ERASES the answer instead of shortening it. One 384px image:
//        max_tokens=400  -> reasoning 1341 chars, content EMPTY, finish=length
//        max_tokens=1200 -> reasoning 4001 chars, content EMPTY, finish=length
//        max_tokens=6000 -> reasoning 16458 chars, content 412,  finish=stop
//      describeImage coerced '' to the literal '(empty description)', logged
//      ok:true and wrote a spend row. Nothing threw, so neither the triage
//      fallback nor the privacy-withhold path could observe it: the agent was
//      blinded while telemetry said the describe worked.
//
//   2. UNBOUNDED FAN-OUT ONTO ONE SLOT. Four concurrent 384px calls completed
//      at 5.2 / 9.9 / 14.6 / 19.4 s — serialisation, not parallelism.
//      describeImages() uses Promise.all.
//
//   3. NO RESOLUTION CLAMP. Same screenshot: 108 prompt tokens / 5.1 s at
//      384px, 600 / 17.7 s at 1024px, 2064 / 22.8 s at 1920px (the encoder goes
//      multi-tile above ~768px). shrinkDataUriIfLarge only fired above the
//      900k-char body cap, so a full-res screenshot passed through untouched.
//
// acquireLocalSlot and shrinkDataUriIfLarge are real seams and are tested
// BEHAVIOURALLY. The guard and the shed/wait asymmetry live inside
// describeImage, whose defect is the ABSENCE of a throw and the ABSENCE of a
// fallback — only source assertions distinguish broken from correct there.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { acquireLocalSlot } from './vision-service';
import { shrinkDataUriIfLarge } from './image-utils';

const VISION = readFileSync(join(__dirname, 'vision-service.ts'), 'utf8');
const UTILS  = readFileSync(join(__dirname, 'image-utils.ts'), 'utf8');

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/** Extract a function body robustly.
 *  NOT `indexOf('\n}')` from the name: these signatures span multiple lines and
 *  end with `): Promise<X> {`, so that lands on the PARAMETER-object close and
 *  the assertion then inspects a type declaration instead of any code — a test
 *  that can never fail. Brace-match from the body's opening brace instead. */
function bodyOf(src: string, decl: string): string {
  const at = src.indexOf(decl);
  assert.ok(at >= 0, `declaration not found: ${decl}`);
  // depth is SEEDED from the decl itself, not zero: the walk starts AFTER the
  // decl string, so a decl containing an unclosed '(' leaves us already inside
  // the parameter list, the closing ')' drives depth to -1, the real body brace
  // is skipped, and the walk returns the first inner OBJECT LITERAL. A positive
  // assertion fails loudly there; a NEGATIVE one passes vacuously.
  let depth = 0;
  for (const c of decl) { if (c === '(') depth++; else if (c === ')') depth--; }
  let i = at + decl.length, bodyStart = -1;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '{' && depth === 0) { bodyStart = i; break; }
  }
  assert.ok(bodyStart > 0, `body brace not found for: ${decl}`);
  let brace = 0;
  for (i = bodyStart; i < src.length; i++) {
    if (src[i] === '{') brace++;
    else if (src[i] === '}') { brace--; if (brace === 0) return src.slice(bodyStart, i + 1); }
  }
  assert.fail(`unbalanced body for: ${decl}`);
}

const describeBody = () => bodyOf(VISION, 'export async function describeImage(');

// ── 1. slot acquisition (behavioural) ───────────────────────────────────────
describe('acquireLocalSlot', () => {
  it('grants when the slot is free', async () => {
    const p = await acquireLocalSlot(1000);
    assert.ok(p, 'a free slot must be granted');
    p!.release();
  });

  it('returns null rather than queueing past the deadline', async () => {
    const held = await acquireLocalSlot(1000);
    assert.ok(held, 'precondition: first acquire must succeed');
    const t0 = Date.now();
    const second = await acquireLocalSlot(60);
    const waited = Date.now() - t0;
    assert.strictEqual(second, null, 'a busy slot must shed, not block indefinitely');
    assert.ok(waited < 1500, `shed took ${waited}ms — the deadline is not being honoured`);
    held!.release();
  });

  it('an ABANDONED wait does not retire the slot permanently', async () => {
    // THE load-bearing property. Semaphore.acquire() has no timeout, so racing
    // it against a timer leaves a queued waiter that is later handed a permit
    // nobody releases. One shed would then retire the only slot for the life of
    // the process, and every subsequent local describe would shed to cloud
    // forever — a permanent silent downgrade with no error anywhere.
    const held = await acquireLocalSlot(1000);
    assert.ok(held, 'precondition');
    const shed = await acquireLocalSlot(30);
    assert.strictEqual(shed, null, 'precondition: second acquire must shed');
    held!.release();
    // Give the abandoned waiter a tick to be granted-and-returned.
    await new Promise(r => setTimeout(r, 50));
    const after = await acquireLocalSlot(500);
    assert.ok(after, 'slot was retired by an abandoned wait — permit leak');
    after!.release();
  });

  it('releasing twice does not inflate capacity', async () => {
    const p = await acquireLocalSlot(500);
    assert.ok(p, 'precondition');
    p!.release();
    p!.release();                       // idempotent per Semaphore.makeRelease
    const a = await acquireLocalSlot(500);
    assert.ok(a, 'precondition');
    const b = await acquireLocalSlot(60);
    assert.strictEqual(b, null, 'double-release widened the cap beyond maxConcurrent');
    a!.release();
  });
});

// ── 2. resolution clamp (behavioural) ───────────────────────────────────────
//
// The fixture is BUILT BY JIMP, not pasted as a literal. A hand-rolled 4x4 PNG
// literal failed to decode ("unrecognised content at end of stream"), so
// shrinkDataUriIfLarge hit its best-effort catch and returned the original —
// and the "returned ORIGINAL" test passed for the WRONG REASON. Verified by
// mutation: deleting the within-cap early return changed nothing, because the
// decode never got far enough to re-encode. A fixture the library cannot read
// makes every assertion about resizing vacuous.
async function pngDataUri(w: number, h: number): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Jimp = require('jimp').default ?? require('jimp');
  const img = new Jimp(w, h, 0xff0000ff);
  const buf = await img.getBufferAsync(Jimp.MIME_PNG);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

describe('local-lane resolution clamp', () => {
  it('cloud path is untouched: no forceMaxEdge leaves a small data URI identical', async () => {
    const tiny = await pngDataUri(8, 8);
    const out  = await shrinkDataUriIfLarge(tiny);
    assert.strictEqual(out, tiny, 'the cloud path must pass small images through byte-for-byte');
  });

  it('remote URLs pass through even with a clamp requested', async () => {
    const url = 'https://cdn.example.com/a.png';
    assert.strictEqual(await shrinkDataUriIfLarge(url, 256), url);
  });

  it('an image already within the clamp is returned ORIGINAL, not re-encoded', async () => {
    const tiny = await pngDataUri(8, 8);
    const out  = await shrinkDataUriIfLarge(tiny, 1024);
    assert.strictEqual(
      out, tiny,
      'within-cap images must not be recompressed — re-encoding every small PNG ' +
      'as JPEG would cost quality on the whole local lane for zero benefit',
    );
  });

  it('the clamp ACTUALLY FIRES on an oversized image', async () => {
    // The positive half. Without this, every clamp assertion is about what the
    // function declines to do, and a clamp that silently never resizes would
    // leave the suite entirely green.
    const big = await pngDataUri(600, 400);
    const out = await shrinkDataUriIfLarge(big, 64);
    assert.notStrictEqual(out, big, 'an image over the clamp must be resized');
    assert.ok(out.startsWith('data:image/jpeg;base64,'), `expected a JPEG re-encode, got ${out.slice(0, 32)}`);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Jimp = require('jimp').default ?? require('jimp');
    const back = await Jimp.read(Buffer.from(out.slice(out.indexOf(',') + 1), 'base64'));
    assert.ok(
      Math.max(back.bitmap.width, back.bitmap.height) <= 64,
      `longest edge ${back.bitmap.width}x${back.bitmap.height} exceeds the requested clamp of 64`,
    );
  });

  it('the clamp is bounded by the cloud ceiling, never raised above it', () => {
    const body = stripComments(bodyOf(UTILS, 'export async function shrinkDataUriIfLarge('));
    assert.match(
      body, /Math\.min\(\s*forceMaxEdge\s*,\s*MAX_EDGE\s*\)/,
      'forceMaxEdge must clamp DOWN only — a caller passing 8000 would otherwise ' +
      'raise the edge above the 1568 cloud ceiling and re-introduce the 413 the ' +
      'byte cap exists to prevent',
    );
  });

  it('forceMaxEdge defeats the byte-cap early return', () => {
    const body = stripComments(bodyOf(UTILS, 'export async function shrinkDataUriIfLarge('));
    assert.match(
      body, /url\.length\s*<=\s*MAX_DATA_URI_CHARS\s*&&\s*!forceMaxEdge/,
      'the early return must be suppressed when a clamp is requested — otherwise a ' +
      'full-resolution screenshot under 900k chars reaches the local encoder ' +
      'untouched (measured 22.8s / 2064 prompt tokens)',
    );
  });
});

// ── 3. empty-content guard (source invariants) ──────────────────────────────
describe('empty-content guard', () => {
  it('describeImage THROWS on empty content instead of returning a placeholder', () => {
    const body = stripComments(describeBody());
    assert.match(
      body, /if\s*\(\s*!String\(text\)\.trim\(\)\s*\)[\s\S]{0,400}?throw new Error\(/,
      'an empty completion must throw. Returning a placeholder reports SUCCESS: ' +
      'ok:true is logged, a spend row is written, and the triage fallback and ' +
      'privacy-withhold paths never observe it — the agent is blinded silently',
    );
  });

  it('the thrown diagnostic names the reasoning budget, not just "empty"', () => {
    const body = stripComments(describeBody());
    assert.match(body, /reasoning_chars=/, 'the diagnostic must report reasoning length');
    assert.match(body, /finish=/,          'the diagnostic must report finish_reason');
    assert.match(body, /completion_tokens=/, 'the diagnostic must report the completion size');
    // Without these three, "empty content" is indistinguishable from a provider
    // outage, and the fix (raise max_tokens) is unguessable from the log.
  });

  it('metering happens BEFORE the throw', () => {
    const body = stripComments(describeBody());
    const spend = body.indexOf('logSpend(');
    const thrown = body.search(/if\s*\(\s*!String\(text\)\.trim\(\)\s*\)/);
    assert.ok(spend > 0,  'precondition: logSpend must be present');
    assert.ok(thrown > 0, 'precondition: the guard must be present');
    assert.ok(
      spend < thrown,
      'a cloud provider BILLS for an empty completion — throwing before logSpend ' +
      'would reintroduce the exact unmetered-paid-path defect vision-spend-wiring pins',
    );
  });
});

// ── 4. shed / wait asymmetry (source invariants) ────────────────────────────
describe('local slot acquisition policy', () => {
  it('a privacy redirect WAITS and then withholds; it never sheds to cloud', () => {
    const body = stripComments(describeBody());
    // The wait BUDGET is pinned by the three-way-taxonomy test below; this one
    // owns the non-negotiable half: a gated image is never released to a third
    // party, whatever the budget turns out to be.
    assert.match(
      body, /!privacyLocked\s*&&/,
      'privacyLocked must still gate the shed decision — a privacy redirect is a ' +
      'CONSTRAINT and a triage reroute an OPTIMISATION, and collapsing them ' +
      'either leaks gated images or pays Gemini latency for nothing',
    );
    assert.match(
      body, /image withheld[\s\S]{0,120}saturated/,
      'a gated image that cannot get the local slot must be WITHHELD. Falling ' +
      'back to cloud here would leak exactly the images the gate withheld, and ' +
      'would do it only under load — i.e. when nobody is watching',
    );
  });

  it('distinguishes THREE cases, not two — a local pin with no cloud alternative must WAIT', () => {
    const body = stripComments(describeBody());
    // Caught end-to-end, not by review: a binary privacyLocked-vs-everything
    // split let a 3-image fan-out log "keeping cloud describer" twice and then
    // describe all three LOCALLY in 34s, because the shed branch only reverts
    // when reroutedTo is set. With no alternative it fell through and called
    // local WITHOUT A PERMIT — bypassing the very cap it was added to enforce.
    assert.match(
      body, /hasCloudAlternative\s*=\s*!privacyLocked\s*&&\s*!!reroutedTo/,
      'the wait budget must key on whether a CLOUD ALTERNATIVE exists, not merely ' +
      'on privacyLocked — agents.vision_provider can pin an agent to a local ' +
      'describer with nothing to shed to',
    );
    assert.match(
      body, /hasCloudAlternative\s*\?\s*localCfg\.shedAfterMs\s*:\s*localCfg\.privacyWaitMs/,
      'shed fast ONLY when there is somewhere to shed to; otherwise wait',
    );
  });

  it('never proceeds to the local describer without a permit', () => {
    const body = stripComments(describeBody());
    // The failure mode is a FALL-THROUGH, so the invariant is that the
    // no-permit branch is exhaustive: every arm either returns or throws.
    const at = body.search(/if\s*\(\s*!permit\s*\)\s*\{/);
    assert.ok(at > 0, 'precondition: the !permit branch must exist');
    const arm = body.slice(at, at + 1600);
    assert.match(arm, /return '\(image withheld/, 'privacy arm must return');
    assert.match(arm, /reroutedTo\.from\.provider/, 'reroute arm must revert to cloud');
    assert.match(
      arm, /\}\s*else\s*\{[\s\S]{0,400}?throw new Error\([\s\S]{0,120}?saturated/,
      'the no-alternative arm must THROW. Falling through calls the local ' +
      'describer with no permit, which defeats maxConcurrent silently and makes ' +
      'the "keeping cloud describer" log a lie',
    );
  });

  it('a shed reroute clears reroutedTo so the error path cannot "fall back" to itself', () => {
    const body = stripComments(describeBody());
    assert.match(
      body, /reroutedTo\s*=\s*null/,
      'abandoning a reroute must clear reroutedTo, or the catch below retries the ' +
      'SAME provider it is already using and burns a second cloud call',
    );
  });

  it('the slot is released before any cloud fallback runs', () => {
    const body = stripComments(describeBody());
    const m = body.match(/finally\s*\{[^}]*permit\?\.release\(\)[^}]*\}/);
    assert.ok(
      m, 'the local permit must be released in a finally around the FIRST attempt. ' +
      'Holding it across the Gemini fallback stalls every other image behind a ' +
      'request that is no longer using the slot',
    );
  });

  it('a cloud fallback resends the UNCLAMPED image', () => {
    const body = stripComments(describeBody());
    // Deliberately ORDER-SCOPED, not a bare /callUrl = imageUrl/ search: that
    // pattern also matches the DECLARATION `let callUrl = imageUrl` near the
    // top of the function, so deleting the reset inside the fallback left the
    // assertion fully green. Verified by mutation — the bare form caught
    // nothing. Pin the reset between the reroutedTo restore and the retry call.
    assert.match(
      body,
      /reroutedTo\.from\.model\s*;[\s\S]{0,200}?callUrl\s*=\s*imageUrl\s*;[\s\S]{0,200}?await call\(/,
      'the local lane clamps resolution; the cloud RETRY must undo it between ' +
      'restoring the original provider and re-calling, or a busy local slot ' +
      'silently degrades Gemini input quality for the whole call',
    );
  });
});
