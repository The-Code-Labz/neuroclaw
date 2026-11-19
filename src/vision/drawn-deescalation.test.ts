// Drawn-vs-photographic de-escalation of the privacy gate's FACE veto. Run with:
//   npx tsx --test src/vision/drawn-deescalation.test.ts
//
// WHY THIS EXISTS
// The gate vetoed 81.4% of 204 real uploads on 'face', almost all of it anime
// art rather than private data, because YuNet answers "is there a face" and the
// privacy question is "is there a PERSON". Measured confidence distributions
// OVERLAP (drawn 0.506-0.871 p50 0.729 vs photographs 0.577-0.909 p50 0.890),
// so faceMinConf cannot separate them at any setting.
//
// The change de-escalates rather than lifts: a measured-drawn face stops
// SHORT-CIRCUITING tier 1 and the image proceeds to the calibrated d1 tier,
// which measured 11/11 photographs vetoed and 16/16 drawn avatars released.
//
// WHAT THESE TESTS PROTECT
// mayDeescalateFace is a real seam and is tested BEHAVIOURALLY — every one of
// its conditions is a separate way this feature becomes a privacy leak, and the
// semanticMode condition is the one that matters most: under 'advisory'/'off'
// there is no second evaluator, so not short-circuiting would RELEASE the image
// on tier 1 alone. parseRealism is tested behaviourally for the same reason its
// throw exists — realism 0 is the value that AUTHORISES de-escalation, so a
// misparse defaulting to 0 would relax the veto on an unexamined image.
//
// Two properties are the ABSENCE of something and only source assertions can
// distinguish broken from correct: that realism failures are NOT folded into
// sig.errors (which drives a blanket veto and would make an /anime_tags outage
// veto images with no face at all), and that the defensive mode guard is still
// present ahead of the semanticMode branches.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { mayDeescalateFace, parseRealism, GATE_CALIBRATION } from './privacy-gate';
import type { GateSignals } from './privacy-gate';

const GATE = readFileSync(join(__dirname, 'privacy-gate.ts'), 'utf8');

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}
const GATE_CODE = stripComments(GATE);

/** Env keys this suite mutates, restored around every case. */
const KEYS = [
  'VISION_GATE_DRAWN_DEESCALATE',
  'VISION_GATE_DRAWN_REALISM_MAX',
  'VISION_GATE_DRAWN_MIN_TAGS',
  'VISION_GATE_SEMANTIC_MODE',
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

/** A signal set that SHOULD de-escalate: richly-tagged, zero realism. */
function drawnSignals(over: Partial<GateSignals> = {}): GateSignals {
  return {
    faces: 1, faceMaxConf: 0.729,
    d1Choice: null, d1Prob: null,
    realism: 0, realismTags: 29,
    piiKinds: [], errors: [],
    ...over,
  };
}

describe('mayDeescalateFace — each condition is a separate leak path', () => {
  it('de-escalates a measured-drawn face under semanticMode=require', () => {
    withEnv({ VISION_GATE_SEMANTIC_MODE: 'require', VISION_GATE_DRAWN_DEESCALATE: 'true' }, () => {
      assert.equal(mayDeescalateFace(drawnSignals()), true,
        'the whole point: a richly-tagged zero-realism image must reach tier 2');
    });
  });

  // THE load-bearing condition. In advisory/off, tier 1 IS the decision, so
  // de-escalating would release a photograph the realism signal misjudged.
  for (const mode of ['advisory', 'off', 'ADVISORY', 'nonsense']) {
    it(`REFUSES under semanticMode='${mode}' — no second evaluator exists`, () => {
      withEnv({ VISION_GATE_SEMANTIC_MODE: mode }, () => {
        assert.equal(mayDeescalateFace(drawnSignals()), false,
          `semanticMode='${mode}' has no tier 2; de-escalating there releases on tier 1 alone`);
      });
    });
  }

  it('REFUSES when the realism signal did not answer (null)', () => {
    withEnv({ VISION_GATE_SEMANTIC_MODE: 'require' }, () => {
      assert.equal(mayDeescalateFace(drawnSignals({ realism: null })), false,
        'an unavailable signal has not voted "drawn"');
      assert.equal(mayDeescalateFace(drawnSignals({ realismTags: null })), false,
        'a missing tag count cannot prove a drawn composition');
    });
  });

  it('REFUSES a photographic realism score', () => {
    withEnv({ VISION_GATE_SEMANTIC_MODE: 'require', VISION_GATE_DRAWN_REALISM_MAX: '0.10' }, () => {
      // 0.732 was the LOWEST realism measured on a real photograph.
      assert.equal(mayDeescalateFace(drawnSignals({ realism: 0.732 })), false);
      // Boundary: the threshold is exclusive-above, so == must refuse.
      assert.equal(mayDeescalateFace(drawnSignals({ realism: 0.10 })), false,
        'realism exactly at the threshold must preserve the veto');
      assert.equal(mayDeescalateFace(drawnSignals({ realism: 0.0999 })), true);
    });
  });

  // The tag floor is what turns "no realism evidence" into PROOF of drawn-ness.
  // The one photograph the realism tag missed had 8 tags; drawn minimum was 17.
  it('REFUSES a sparsely-tagged image even at zero realism', () => {
    withEnv({ VISION_GATE_SEMANTIC_MODE: 'require', VISION_GATE_DRAWN_MIN_TAGS: '12' }, () => {
      assert.equal(mayDeescalateFace(drawnSignals({ realism: 0, realismTags: 8 })), false,
        'this is the exact shape of the single photographic false negative measured');
      assert.equal(mayDeescalateFace(drawnSignals({ realism: 0, realismTags: 0 })), false,
        'zero tags is no opinion, not proof of a drawing');
      assert.equal(mayDeescalateFace(drawnSignals({ realism: 0, realismTags: 12 })), true,
        'the floor is inclusive');
    });
  });

  it('the kill switch actually refuses', () => {
    withEnv({ VISION_GATE_SEMANTIC_MODE: 'require', VISION_GATE_DRAWN_DEESCALATE: 'false' }, () => {
      assert.equal(mayDeescalateFace(drawnSignals()), false);
    });
  });
});

describe('parseRealism — misparse must throw, never read as "drawn"', () => {
  it('takes the MAX across medium tags, not the first', () => {
    const r = parseRealism({ tags: [
      { tag: 'photo', confidence: 0.2 },
      { tag: '1girl', confidence: 1.0 },
      { tag: 'realistic', confidence: 0.91 },
    ] });
    assert.equal(r.realism, 0.91);
    assert.equal(r.tags, 3);
  });

  it('ignores SUBJECT tags entirely — they fire at 0.95-1.00 on real photographs', () => {
    // Measured: a real portrait scored 1girl = 1.00. Counting character markers
    // as evidence of drawn-ness misread 11/11 photographs.
    const r = parseRealism({ tags: [
      { tag: '1girl', confidence: 1.0 },
      { tag: 'solo', confidence: 0.98 },
      { tag: 'long_hair', confidence: 0.9 },
    ] });
    assert.equal(r.realism, 0, 'subject tags must contribute nothing to the medium score');
    assert.equal(r.tags, 3);
  });

  it('throws on an unrecognised shape rather than returning realism 0', () => {
    for (const bad of [undefined, null, {}, { tags: null }, { tags: 'many' }, { tags: 7 }]) {
      assert.throws(() => parseRealism(bad as any), /unrecognised/,
        `realism 0 AUTHORISES de-escalation, so ${JSON.stringify(bad)} must not parse to it`);
    }
  });

  it('treats a missing confidence as 0, not as absent', () => {
    const r = parseRealism({ tags: [{ tag: 'realistic' }] });
    assert.equal(r.realism, 0);
    assert.equal(r.tags, 1, 'the tag still counts toward the composition floor');
  });
});

describe('wiring invariants — these defects are ABSENCES', () => {
  it('realism failures are NOT pushed into sig.errors', () => {
    // sig.errors drives a blanket veto. That is correct for the veto-PRODUCING
    // signals, but realism can only RELAX the face veto, so folding its outage
    // in would veto every image on the box including face-free ones.
    assert.ok(/sig\.realismError\s*=/.test(GATE_CODE),
      'the realism failure must land in its own field');
    assert.ok(!/errors\.push\(`?realism/.test(GATE_CODE),
      'a realism failure must never join the blanket signal_error veto');
  });

  it('realism runs INSIDE the concurrent tier-1 batch', () => {
    // Sequentially it would add its full ~914 ms to the 81.4% of images that are
    // face-positive; concurrently it hides behind ocr's ~2.2 s.
    const m = GATE_CODE.match(/Promise\.allSettled\(\[([\s\S]{0,200}?)\]\)/);
    assert.ok(m, 'tier 1 must still use Promise.allSettled');
    assert.ok(/realismSignal\(bytes\)/.test(m![1]),
      'realismSignal must be in the concurrent batch, not awaited separately');
  });

  it('the defensive mode guard exists, is CONDITIONAL, and precedes the branches', () => {
    // This test previously asserted only POSITION, and that is exactly how the
    // feature shipped broken for one commit: the guard was written
    //     if (sig.faceDeescalated) return seal('local', 'face');
    // which fires on the 'require' path too, silently restoring the
    // unconditional veto. It was positioned correctly and still wrong, the unit
    // suite was fully green, and only an end-to-end run showed d1 never called.
    const m = GATE_CODE.match(/if \(([^)]*faceDeescalated[^)]*)\) return seal\('local', 'face'\)/);
    assert.ok(m, 'the de-escalated-face guard must exist');
    const cond = m![1];
    assert.ok(/semanticMode\s*!==\s*'require'/.test(cond),
      `the guard must only fire where there is NO tier 2; unconditional it nullifies ` +
      `de-escalation entirely. Found condition: ${cond}`);

    const guard = GATE_CODE.indexOf(m![0]);
    const offBranch = GATE_CODE.indexOf("g.semanticMode === 'off'");
    assert.ok(offBranch > -1, 'the semanticMode off branch must exist');
    assert.ok(guard < offBranch,
      'a de-escalated face reaching a mode with no second evaluator would release a photograph');
  });

  it('the face veto no longer short-circuits unconditionally', () => {
    assert.ok(!/faces\s*\?\?\s*0\)\s*>=\s*g\.maxFaces\s*\+\s*1\)\s*return seal/.test(GATE_CODE),
      'the unconditional face short-circuit must be gone');
    assert.ok(/mayDeescalateFace\(sig\)/.test(GATE_CODE),
      'the face branch must consult the de-escalation predicate');
  });

  it('the calibration tag was bumped — thresholds are tied to the signal set', () => {
    assert.notEqual(GATE_CALIBRATION, 'v1-2026-11-04',
      'adding a signal invalidates the v1 thresholds; the tag must move with it');
    assert.match(GATE_CALIBRATION, /^v[2-9]/);
  });
});
