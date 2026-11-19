// OCR-triage timing budgets. Run with:
//   npx tsx --test src/vision/triage-budgets.test.ts
//
// WHY THIS EXISTS
// `VISION_TRIAGE_TIMEOUT_MS` used to govern TWO unrelated budgets: the
// route-mode wait for a concurrency slot (`acquire(t.timeoutMs)`) and the
// SIGKILL ceiling on the classify child process. Coupling them means raising
// the ceiling to fit a large image ALSO lengthens every queue wait behind it,
// so one edit degrades a 10-attachment message twice over. The route-mode worst
// case is queueWaitMs + fetchTimeoutMs + timeoutMs, and that sum is only
// controllable if the terms are independent.
//
// WHAT THESE TESTS PROTECT
// The decoupling is tested BEHAVIOURALLY (the knobs must move independently)
// because that is the actual property — two names reading one env var would
// satisfy a source grep and still be the bug. The call-site assertions are
// source-based because "passes the right variable" has no runtime seam here:
// the semaphore is module-private and saturating it for real means spawning
// python. Those assertions run on COMMENT-STRIPPED source, which is load
// bearing: the fix's own explanatory comment contains the string
// `acquire(t.timeoutMs)` describing what it replaced, so an unstripped grep
// would pass on reverted code.
//
// The probMax case guards a REFUTED idea rather than a bug. An asymmetric
// threshold for de-escalated images is plausible enough to be re-proposed, and
// measurement killed it: drawn de-escalated art reaches 0.454 (and 0.504 with
// choice='sensitive'), ABOVE the lowest measured photograph at 0.392, so the
// distributions overlap and no cut separates them.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { config } from '../config';

const SRC = readFileSync(join(__dirname, 'ocr-triage.ts'), 'utf8');

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}
const CODE = stripComments(SRC);

/** Env keys this suite mutates, restored around every case. */
const KEYS = [
  'VISION_TRIAGE_TIMEOUT_MS',
  'VISION_TRIAGE_QUEUE_WAIT_MS',
  'VISION_GATE_PROB_MAX',
];

function withEnv<T>(over: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const k of KEYS) saved.set(k, process.env[k]);
  try {
    for (const [k, v] of Object.entries(over)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/**
 * Largest classify time measured on a real avatar-sized upload (~1448x1086) at
 * 2 threads on an IDLE host (load 0.22) — the best case. Full sample:
 *   4759 5068 6413 7353 7544 7573 7775 8549 ms
 * The old 8000 ms ceiling SIGKILLed the slowest of eight on an idle box.
 */
const MEASURED_IDLE_MAX_MS = 8549;

describe('the two triage budgets are independent', () => {
  // THE load-bearing property. Two distinct names both reading
  // VISION_TRIAGE_TIMEOUT_MS would pass every source assertion below and still
  // be the original bug, so this has to be checked by moving one and observing
  // the other hold still.
  it('moving the process ceiling does not move the queue wait', () => {
    withEnv({ VISION_TRIAGE_TIMEOUT_MS: '41000', VISION_TRIAGE_QUEUE_WAIT_MS: undefined }, () => {
      const t = config.vision.triage;
      assert.equal(t.timeoutMs, 41000, 'ceiling must follow its own env var');
      assert.notEqual(t.queueWaitMs, 41000,
        'queue wait tracked the ceiling — the budgets are still coupled');
    });
  });

  it('moving the queue wait does not move the process ceiling', () => {
    withEnv({ VISION_TRIAGE_QUEUE_WAIT_MS: '37000', VISION_TRIAGE_TIMEOUT_MS: undefined }, () => {
      const t = config.vision.triage;
      assert.equal(t.queueWaitMs, 37000, 'queue wait must follow its own env var');
      assert.notEqual(t.timeoutMs, 37000,
        'ceiling tracked the queue wait — the budgets are still coupled');
    });
  });

  it('each knob parses its own env var', () => {
    withEnv({ VISION_TRIAGE_TIMEOUT_MS: '12345', VISION_TRIAGE_QUEUE_WAIT_MS: '6789' }, () => {
      const t = config.vision.triage;
      assert.equal(t.timeoutMs, 12345);
      assert.equal(t.queueWaitMs, 6789);
    });
  });
});

describe('budget defaults are the measured ones', () => {
  it('the process ceiling clears the measured idle maximum', () => {
    withEnv({ VISION_TRIAGE_TIMEOUT_MS: undefined }, () => {
      const ms = config.vision.triage.timeoutMs;
      assert.ok(ms > MEASURED_IDLE_MAX_MS,
        `ceiling ${ms}ms must exceed the measured idle max ${MEASURED_IDLE_MAX_MS}ms; ` +
        'at or below it, real avatar-sized uploads are SIGKILLed on an idle box ' +
        'and triage fails open — paying full latency AND losing the routing decision');
    });
  });

  it('the queue wait preserves the pre-split effective value', () => {
    withEnv({ VISION_TRIAGE_QUEUE_WAIT_MS: undefined }, () => {
      assert.equal(config.vision.triage.queueWaitMs, 8000,
        'splitting the knob must not itself change behaviour: 8000 was the ' +
        'effective queue wait when timeoutMs governed both');
    });
  });

  it('the route-mode worst case stays bounded and documented', () => {
    withEnv({ VISION_TRIAGE_TIMEOUT_MS: undefined, VISION_TRIAGE_QUEUE_WAIT_MS: undefined }, () => {
      const t = config.vision.triage;
      const worst = t.queueWaitMs + t.fetchTimeoutMs + t.timeoutMs;
      assert.ok(worst <= 30000,
        `route-mode worst case is ${worst}ms (queue ${t.queueWaitMs} + fetch ` +
        `${t.fetchTimeoutMs} + classify ${t.timeoutMs}). This sits in FRONT of ` +
        'the describe call and fails open to cloud, so it must stay bounded.');
    });
  });
});

describe('each budget is used at the right call site', () => {
  // Source-based: the semaphore is module-private and saturating it for real
  // means spawning python. Comment-stripped, because the fix's own comment
  // quotes the old expression.
  it('the slot wait uses the queue budget', () => {
    assert.match(CODE, /acquire\(\s*t\.queueWaitMs\s*\)/,
      'route mode must wait on queueWaitMs');
  });

  it('the slot wait does NOT use the process ceiling', () => {
    assert.doesNotMatch(CODE, /acquire\(\s*t\.timeoutMs\s*\)/,
      'the original bug: the queue wait was bounded by the SIGKILL ceiling, so ' +
      'raising the ceiling lengthened every queue wait behind it');
  });

  it('the SIGKILL ceiling still uses the process budget', () => {
    // The inverse mistake — swapping the child-process timer onto the queue
    // budget would let a wedged classify hold its slot for only the queue wait,
    // or balloon it, depending which way the two are tuned.
    assert.match(CODE, /setTimeout\([^;]*SIGKILL[\s\S]{0,160}?\}\s*,\s*t\.timeoutMs\s*\)/,
      'the classify child must be killed on timeoutMs, not queueWaitMs');
  });

  it('shadow mode still never waits for a slot', () => {
    // Shadow is a SAMPLE. Waiting would put an observation-only path in front of
    // real traffic, which is how shadow mode stops being free.
    assert.match(CODE, /t\.mode\s*===\s*'route'\s*\?\s*await\s+acquire\([^)]*\)\s*:\s*tryAcquire\(\)/,
      'only route mode may block on a slot; shadow must drop on contention');
  });
});

describe('probMax: the asymmetric de-escalated threshold is refuted, not pending', () => {
  it('has not been quietly tightened toward the refuted 0.21 candidate', () => {
    withEnv({ VISION_GATE_PROB_MAX: undefined }, () => {
      assert.equal(config.vision.privacyGate.probMax, 0.25,
        'measured on 45 real avatars: drawn de-escalated art reaches 0.454 ' +
        '(and 0.504 with choice=sensitive), ABOVE the lowest measured ' +
        'photograph at 0.392 — the distributions OVERLAP, so no cut separates ' +
        'them. Tightening to 0.21 buys no separation and costs 3/19 = 16% more ' +
        'false vetoes on art. Widen the photographic sample with a real ' +
        'face-photo set before moving this; 30 picsum photos yielded ZERO ' +
        'face-positive rows and cannot calibrate a face-conditioned threshold.');
    });
  });
});
