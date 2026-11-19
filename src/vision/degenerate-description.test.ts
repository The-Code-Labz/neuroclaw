// The local describer's SECOND degenerate mode. Run with:
//   npx tsx --test src/vision/degenerate-description.test.ts
//
// WHY THIS EXISTS — measured end-to-end on two real uploads, 2026-11-19.
// LFM3-VL-2B via LiteLLM returned literally "Filename: p.png": 15 chars,
// finish=stop, usage reported, nothing thrown, ok:true in telemetry. 8/8
// deterministic. The agent was blinded while every signal said the describe
// worked -- the same outcome the empty-content guard exists to prevent, reached
// through a door that guard cannot see, because it tests `!text.trim()` and
// this content is not empty.
//
// The trigger is a CONJUNCTION, isolated by dropping one variable at a time
// (2 trials each): VISION_PROMPT (a forensic text-indexing instruction) + the
// no-question focus line (which asked only to "transcribe any visible text") +
// the `Filename:` line in the user message. On a TEXTLESS image the only text
// in the model's entire input is that filename, so it transcribes it and stops.
//   A  sys + bare  + filename  -> 15 chars    DEGENERATE (2/2)
//   B  sys + withQ + filename  -> 458/526     ok
//   C  nosys + bare + filename -> 943/986     ok
//   D  sys + bare + NO filename-> 292/230     ok
// Gemini on the same A configuration: 945/880 chars. So this is a small-model
// robustness gap, not a prompt bug.
//
// WHAT THESE TESTS PROTECT
// isDegenerateDescription is a real seam and is tested BEHAVIOURALLY. The
// property that matters most is the ABSENCE of false positives: the NORMAL
// local output also begins with the filename echo ("Filename: x.png; The image
// displays ..."), so a naive length threshold or a greedy echo match would
// discard good descriptions and send them to a cloud fallback that is not free.
// Detection therefore strips the echo FIRST and measures only the remainder.
//
// Two properties are the ABSENCE of something and only source assertions can
// distinguish broken from correct: that the guard is actually CALLED inside
// describeImage (an uncalled predicate is the defect class this codebase has
// shipped repeatedly), and that the no-question focus line still names the
// VISUAL task rather than reverting to transcription-only.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { isDegenerateDescription } from './vision-service';

const VISION = readFileSync(join(__dirname, 'vision-service.ts'), 'utf8');

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/** Extract a function body robustly. See local-lane.test.ts for why this is
 *  brace-matched with a SEEDED depth rather than indexOf('\n}'). */
function bodyOf(src: string, decl: string): string {
  const at = src.indexOf(decl);
  assert.ok(at >= 0, `declaration not found: ${decl}`);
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

const describeBody = () => stripComments(bodyOf(VISION, 'export async function describeImage('));

// The exact strings the live endpoint returned, kept verbatim.
const MEASURED_DEGENERATE_1 = 'Filename: p.png';
const MEASURED_DEGENERATE_2 = 'Filename: img2-comfyui.png';
// The NORMAL local output format — note it also starts with the echo.
const MEASURED_REAL = 'Filename: img1-chatgpt-swimsuit.png; The image displays a single '
  + 'anime-style female character centered on a plain white background; she has '
  + 'short, layered blonde/light-yellow hair with bangs framing the face.';
// Shortest real description measured (case D, 230 chars) — must survive.
const MEASURED_SHORT_REAL = 'No visible text appears in the image; it shows an anime-style '
  + 'illustration of a young woman standing against a plain white background with '
  + 'short blonde hair, amber eyes, a dark navy one-piece swimsuit and bare feet.';

// ── 1. the measured failures are caught (behavioural) ───────────────────────
describe('isDegenerateDescription — measured degenerate output', () => {
  it('catches the exact 15-char echo returned 8/8 by LFM3-VL-2B', () => {
    assert.equal(isDegenerateDescription(MEASURED_DEGENERATE_1, 'p.png'), true);
  });

  it('catches the second measured echo (longer filename, 26 chars)', () => {
    assert.equal(isDegenerateDescription(MEASURED_DEGENERATE_2, 'img2-comfyui.png'), true);
    // Length alone cannot be the test: 26 chars of echo is longer than some
    // legitimate descriptions are allowed to be, which is why the echo is
    // stripped before measuring.
  });

  it('catches the echo however the model punctuated it', () => {
    for (const s of [
      'Filename: p.png;',
      'Filename: p.png.',
      'Filename: p.png -',
      'filename:p.png',
      'Filename:  p.png  ;  ',
    ]) {
      assert.equal(isDegenerateDescription(s, 'p.png'), true, `should be degenerate: ${JSON.stringify(s)}`);
    }
  });

  it('treats empty and whitespace-only content as degenerate (total function)', () => {
    for (const s of ['', '   ', '\n\t ']) {
      assert.equal(isDegenerateDescription(s, 'p.png'), true);
    }
    // The empty-content guard owns these in practice, but a predicate that
    // returned false here would be wrong if the guards were ever reordered.
  });

  it('catches the echo even when no filename was supplied', () => {
    // No name to strip, so only the length floor applies — still degenerate.
    assert.equal(isDegenerateDescription(MEASURED_DEGENERATE_1), true);
  });
});

// ── 2. no false positives (behavioural — the property that matters most) ────
describe('isDegenerateDescription — real descriptions survive', () => {
  it('does NOT flag the normal output, which also begins with the echo', () => {
    assert.equal(isDegenerateDescription(MEASURED_REAL, 'img1-chatgpt-swimsuit.png'), false);
    // This is the whole reason detection is echo-stripping rather than a
    // prefix match or a raw length threshold.
  });

  it('does NOT flag the shortest real description measured (230 chars)', () => {
    assert.equal(isDegenerateDescription(MEASURED_SHORT_REAL, 'p.png'), false);
  });

  it('does NOT flag a terse but genuine description of a trivial image', () => {
    // A solid-colour swatch or a 16x16 icon legitimately produces very little.
    // Discarding a correct description costs a cloud call, so the floor is low.
    assert.equal(isDegenerateDescription('A solid red square filling the entire frame.', 'swatch.png'), false);
  });

  it('does NOT flag a description that merely MENTIONS the filename later', () => {
    const s = 'A screenshot of a file browser; the selected row reads Filename: p.png '
      + 'and the status bar shows 4 items.';
    assert.equal(isDegenerateDescription(s, 'p.png'), false);
    // Only a LEADING echo is stripped. Stripping every occurrence would delete
    // transcribed evidence — the exact thing VISION_PROMPT exists to capture.
  });

  it('strips only a LEADING echo, so a mid-string mention is not deleted', () => {
    // Chosen so the two behaviours land on OPPOSITE sides of the floor, with
    // margin. The longer example above cannot discriminate: it stays above the
    // floor either way, so a global strip passes it and the mutation survives.
    //   leading-only strip (correct): no match, remainder = 33 chars -> keep
    //   global strip      (bug):      remainder = 18 chars           -> discard
    const s = 'Screenshot: Filename: p.png shown';
    assert.equal(s.length, 33);
    assert.equal(isDegenerateDescription(s, 'p.png'), false,
      'a global echo strip would cut this to "Screenshot:  shown" (18 chars) and '
      + 'wrongly discard a real description that transcribed a filename it SAW');
  });

  it('still STRIPS the echo when the filename holds regex metacharacters', () => {
    // Discriminating by construction. Unescaped, `a+b(1)[x].png` is a VALID but
    // WRONG pattern (a+ = repeat, (1) = group, [x] = class, . = any), so it
    // fails to match and the echo is never removed:
    //   escaped (correct): remainder = "icon"  (4 chars)  -> degenerate
    //   unescaped (bug):   no strip, whole 29 chars        -> accepted
    // An assertion that only checks the SHORT case passes either way, because
    // the length floor catches it regardless — that mutation survives.
    const name = 'a+b(1)[x].png';
    const s = `Filename: ${name}; icon`;
    assert.equal(s.length, 29);
    assert.equal(isDegenerateDescription(s, name), true,
      'the filename must be regex-escaped before matching, or the echo survives and a '
      + 'degenerate answer is accepted as a real description');
  });

  it('does not throw when the filename would form an invalid regex', () => {
    // A lone '[' opens an unterminated character class. Unescaped that is a
    // SyntaxError, thrown from inside describeImage's try — so EVERY describe
    // for that attachment would degrade to the "(failed to describe image ...)"
    // placeholder, turning a good description into a failure.
    for (const name of ['a[.png', 'b(.png', 'c\\.png', '*.png']) {
      assert.doesNotThrow(
        () => isDegenerateDescription(`Filename: ${name}; a long and perfectly real description here.`, name),
        `invalid-regex filename must not throw: ${name}`,
      );
    }
  });
});

// ── 3. the floor stays below measured reality (behavioural) ─────────────────
describe('isDegenerateDescription — floor calibration', () => {
  it('accepts any remainder at or above the floor and rejects below it', () => {
    // Probe the boundary directly rather than trusting the constant: the floor
    // must sit between the measured degenerate remainder (0 chars) and the
    // shortest real description (230 chars).
    const name = 'p.png';
    const at23 = isDegenerateDescription(`Filename: ${name}; ${'x'.repeat(23)}`, name);
    const at24 = isDegenerateDescription(`Filename: ${name}; ${'x'.repeat(24)}`, name);
    assert.equal(at23, true,  'a 23-char remainder should be degenerate');
    assert.equal(at24, false, 'a 24-char remainder should be accepted');
    // If this fails because the floor MOVED, check it is still well under 230 —
    // raising it above a measured real description converts this safety net
    // into a source of lost descriptions.
  });
});

// ── 4. the guard is actually wired (source invariants) ──────────────────────
describe('degenerate guard wiring', () => {
  it('is CALLED inside describeImage, not merely defined', () => {
    const body = describeBody();
    assert.ok(
      /isDegenerateDescription\s*\(/.test(body),
      'describeImage must call isDegenerateDescription — a correct predicate with no '
      + 'call site is the defect class this codebase has shipped repeatedly',
    );
  });

  it('runs AFTER the empty-content guard, so each failure reports its own cause', () => {
    const body = describeBody();
    const emptyAt = body.indexOf('returned empty content');
    const degenAt = body.indexOf('isDegenerateDescription');
    assert.ok(emptyAt >= 0, 'empty-content guard missing');
    assert.ok(degenAt >= 0, 'degenerate guard missing');
    assert.ok(
      emptyAt < degenAt,
      'the empty check must come first: it reports finish_reason and reasoning_chars, '
      + 'which is the diagnostic that distinguishes a budget squeeze from an echo',
    );
  });

  it('throws rather than returning a placeholder, so existing handlers see it', () => {
    const body = describeBody();
    const at = body.indexOf('isDegenerateDescription');
    const after = body.slice(at, at + 400);
    assert.ok(
      /throw new Error/.test(after),
      'must throw: returning a string here would be reported as a SUCCESS and bypass '
      + 'both the triage cloud fallback and the privacy-withhold path',
    );
  });

  it('keeps the degenerate guard BELOW metering', () => {
    const body = describeBody();
    const meterAt = body.search(/recordSpend|metering is best-effort|logSpend/);
    const degenAt = body.indexOf('isDegenerateDescription');
    if (meterAt >= 0) {
      assert.ok(
        meterAt < degenAt,
        'a provider bills for a useless completion too — the ledger must record it '
        + 'before the throw discards the response',
      );
    }
  });
});

// ── 5. the trigger stays removed (source invariant) ────────────────────────
describe('no-question focus line', () => {
  it('names the VISUAL task, not transcription alone', () => {
    const body = describeBody();
    const m = body.match(/:\s*'Describe[^']*'/);
    assert.ok(m, 'the no-question focus line was not found');
    const line = m![0];
    assert.ok(
      /no text at all/i.test(line) && /describe/i.test(line),
      'the no-question focus line must explicitly handle the TEXTLESS case. Reverting it '
      + 'to "Describe this image, transcribing any visible text verbatim." reproduces the '
      + 'measured 8/8 filename echo on a textless image. Got: ' + line,
    );
  });

  it('is not the exact bare string that caused the incident', () => {
    const body = describeBody();
    assert.ok(
      !body.includes("'Describe this image, transcribing any visible text verbatim.'"),
      'that is the exact focus line measured to produce a 15-char filename echo 8/8',
    );
  });
});
