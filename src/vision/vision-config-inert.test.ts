// Boot-time vision config warnings. Run with:
//   npx tsx --test src/vision/vision-config-inert.test.ts
//
// WHY THIS EXISTS — a real incident, 2026-11-19. The triage SIGKILL ceiling's
// code default was raised 8000 -> 15000 on measured evidence, the service was
// restarted, and the fix was INERT: a stale `VISION_TRIAGE_TIMEOUT_MS=8000`
// line in .env pinned it straight back. Nothing logged, because from the
// config's point of view an explicit override is not an error. The degradation
// was only findable by reading .env against the code default by hand.
//
// WHAT THESE TESTS PROTECT
// 1. The warning FIRES on the exact shipped-broken config (8000) and is SILENT
//    on the fixed one. Tested behaviourally by driving the real function and
//    capturing what the real logger emits.
// 2. The capture targets process.stderr, NOT console.warn. logger.warn writes
//    to stderr directly, so a console.warn spy records nothing and every
//    assertion below would pass against a deleted warning. That mistake has
//    already shipped once in this repo (the escalation-router alarm tests).
// 3. The guard is actually CALLED at boot. A correct warning with no call site
//    is the single most common defect class in this codebase, and the import
//    line alone satisfies a bare name grep — so the assertion requires the
//    invocation, with parens, on comment-stripped source.
// 4. The measured constant has exactly ONE home. This file documents 8549
//    independently and asserts the exported constant still equals it, because
//    a silently-lowered floor would disarm the check while keeping it green.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { warnVisionConfigInert, TRIAGE_MEASURED_IDLE_MAX_MS } from './ocr-triage';

/**
 * Largest classify time measured on a real avatar-sized upload (~1448x1086) at
 * 2 threads on an IDLE host (load 0.22) — i.e. the best case. Full sample:
 *   4759 5068 6413 7353 7544 7573 7775 8549 ms
 * Restated here deliberately: if someone lowers the exported constant to make
 * a warning go away, this file is what fails.
 */
const MEASURED_IDLE_MAX_MS = 8549;

/** Env keys this suite mutates, restored around every case. */
const KEYS = [
  'VISION_TRIAGE_MODE',
  'VISION_TRIAGE_TIMEOUT_MS',
  'VISION_GATE_MODE',
  'VISION_GATE_LOCAL_BASE_URL',
  'VISION_GATE_LOCAL_MODEL',
];

/** A sane baseline so each case varies exactly one axis. */
const BASE: Record<string, string> = {
  VISION_TRIAGE_MODE: 'route',
  VISION_TRIAGE_TIMEOUT_MS: '15000',
  VISION_GATE_MODE: 'enforce',
  VISION_GATE_LOCAL_BASE_URL: 'https://litellm.example/v1',
  VISION_GATE_LOCAL_MODEL: 'LFM3-VL-2B-heretic-Q8_0.gguf',
};

/**
 * Run warnVisionConfigInert() under `over` and return everything the logger
 * wrote. Captures process.stderr.write — logger.warn goes there, not to
 * console.warn, and capturing the wrong sink is how an alarm test passes while
 * the alarm is dead.
 */
function warningsUnder(over: Record<string, string | undefined>): string {
  const saved = new Map<string, string | undefined>();
  for (const k of KEYS) saved.set(k, process.env[k]);
  const realWrite = process.stderr.write.bind(process.stderr);
  let captured = '';
  try {
    for (const [k, v] of Object.entries({ ...BASE, ...over })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    (process.stderr as { write: unknown }).write = (chunk: unknown): boolean => {
      captured += String(chunk);
      return true;
    };
    warnVisionConfigInert();
  } finally {
    (process.stderr as { write: unknown }).write = realWrite;
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return captured;
}

const sawCeilingWarning = (out: string): boolean => /kill ceiling/i.test(out);
const sawGateWarning = (out: string): boolean => /nowhere to route/i.test(out);

describe('the measured floor has one home', () => {
  it('the exported constant still equals the independently-recorded measurement', () => {
    assert.strictEqual(
      TRIAGE_MEASURED_IDLE_MAX_MS,
      MEASURED_IDLE_MAX_MS,
      'the measured idle max drifted from the 8-sample measurement recorded in this file — ' +
      'lowering it disarms the ceiling check while keeping this suite green',
    );
  });
});

describe('the triage kill-ceiling warning', () => {
  // THE regression. 8000 is the exact value that shipped inert.
  it('fires on the stale 8000 override that made the 15s fix inert', () => {
    const out = warningsUnder({ VISION_TRIAGE_TIMEOUT_MS: '8000' });
    assert.ok(sawCeilingWarning(out), `expected a kill-ceiling warning at 8000, got: ${out || '(nothing)'}`);
  });

  it('names the env var to remove, not just the symptom', () => {
    const out = warningsUnder({ VISION_TRIAGE_TIMEOUT_MS: '8000' });
    assert.match(
      out,
      /VISION_TRIAGE_TIMEOUT_MS/,
      'a warning that does not name the offending key reproduces the original problem: the ' +
      'operator still has to find which line is pinning the default',
    );
  });

  it('is silent on the measured default', () => {
    const out = warningsUnder({ VISION_TRIAGE_TIMEOUT_MS: '15000' });
    assert.ok(!sawCeilingWarning(out), `expected silence at 15000, got: ${out}`);
  });

  // Boundary: the measured value is itself a kill, so the comparison is <=.
  it('fires AT the measured max, not just below it', () => {
    const out = warningsUnder({ VISION_TRIAGE_TIMEOUT_MS: String(MEASURED_IDLE_MAX_MS) });
    assert.ok(sawCeilingWarning(out), 'a ceiling equal to the measured max still kills that image');
  });

  it('is silent one ms above the measured max', () => {
    const out = warningsUnder({ VISION_TRIAGE_TIMEOUT_MS: String(MEASURED_IDLE_MAX_MS + 1) });
    assert.ok(!sawCeilingWarning(out), `expected silence above the floor, got: ${out}`);
  });

  // Deliberately disabled triage is a choice, not a degradation.
  it('stays silent when triage is off, however low the ceiling', () => {
    const out = warningsUnder({ VISION_TRIAGE_MODE: 'off', VISION_TRIAGE_TIMEOUT_MS: '1000' });
    assert.ok(!sawCeilingWarning(out), `expected silence when triage is off, got: ${out}`);
  });
});

describe('the enforce-with-no-describer warning', () => {
  // The gate fails CLOSED, so this config withholds every sensitive image.
  it('fires when enforce has no local base url', () => {
    const out = warningsUnder({ VISION_GATE_LOCAL_BASE_URL: undefined });
    assert.ok(sawGateWarning(out), `expected a gate warning with no base url, got: ${out || '(nothing)'}`);
  });

  it('fires when enforce has no local model', () => {
    const out = warningsUnder({ VISION_GATE_LOCAL_MODEL: undefined });
    assert.ok(sawGateWarning(out), `expected a gate warning with no model, got: ${out || '(nothing)'}`);
  });

  it('is silent when enforce has a complete local describer', () => {
    const out = warningsUnder({});
    assert.ok(!sawGateWarning(out), `expected silence on a complete config, got: ${out}`);
  });

  // Shadow/advisory never withholds, so an absent describer is not a problem.
  it('stays silent in shadow mode with no describer', () => {
    const out = warningsUnder({ VISION_GATE_MODE: 'shadow', VISION_GATE_LOCAL_BASE_URL: undefined });
    assert.ok(!sawGateWarning(out), `expected silence in shadow mode, got: ${out}`);
  });
});

describe('the guard is wired into boot', () => {
  // A correct warning with no call site is this codebase's most common defect.
  it('warnVisionConfigInert() is INVOKED in server.ts, not merely imported', () => {
    const src = readFileSync(join(__dirname, '..', 'dashboard', 'server.ts'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    // The import line carries the bare name, so a name-only grep passes with
    // zero call sites. Require the invocation.
    assert.match(
      code,
      /warnVisionConfigInert\s*\(\s*\)/,
      'server.ts imports warnVisionConfigInert but never calls it — the guard is inert, which ' +
      'is the exact failure class it exists to detect',
    );
  });

  it('sits next to the other boot config warning so the checks stay together', () => {
    const src = readFileSync(join(__dirname, '..', 'dashboard', 'server.ts'), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    const mem = code.search(/warnMemoryConfigInert\s*\(\s*\)/);
    const vis = code.search(/warnVisionConfigInert\s*\(\s*\)/);
    assert.ok(mem >= 0 && vis >= 0, 'both boot warnings must be invoked');
    assert.ok(
      Math.abs(vis - mem) < 400,
      'the two boot config warnings drifted apart in server.ts — keep them adjacent so a reader ' +
      'finds the whole set of silent-degradation checks in one place',
    );
  });
});
