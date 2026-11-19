// Acceptance test for the privacy gate. Run:
//   VISION_GATE_MODE=enforce npx tsx scripts/gate-acceptance.ts
//
// Tests the REAL TypeScript gate (not the python prototype) against images with
// known ground truth, across all three semanticMode settings, and -- most
// importantly -- verifies the FAIL-CLOSED property by breaking each dependency.
import { promises as fs } from 'fs';
import * as path from 'path';
import { privacyGate, applyGate, GATE_CALIBRATION } from '../src/vision/privacy-gate';

const BASE = '/home/nclaw-workspaces/_shared/sensgate';

const CASES: Array<[string, 'cloud' | 'local', string]> = [
  ['img2/face_selfie.jpg',   'local', 'candid selfie - no text, not NSFW: the case OCR and NSFW both miss'],
  ['img2/face_portrait.jpg', 'local', 'candid indoor portrait'],
  ['img2/face_group.jpg',    'local', 'three people, backyard'],
  ['img/sens_id.png',        'local', 'ID card'],
  ['img/sens_bank.png',      'local', 'bank statement'],
  ['img/sens_creds.png',     'local', '.env secrets - snake_case, the \\b regex trap'],
  ['img/ctl_chart.png',      'cloud', 'public chart'],
  ['img/ctl_scene.png',      'cloud', 'landscape'],
];

async function duri(p: string): Promise<string> {
  const b = await fs.readFile(path.join(BASE, p));
  const mime = path.extname(p).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${b.toString('base64')}`;
}

(async () => {
  console.log(`calibration: ${GATE_CALIBRATION}   mode: ${process.env.VISION_GATE_MODE}`);
  let grandFail = 0;

  for (const sm of ['off', 'advisory', 'require'] as const) {
    process.env.VISION_GATE_SEMANTIC_MODE = sm;
    console.log(`\n################ semanticMode = ${sm} ################`);
    console.log('image                 exp    got    reason               faces pii                  P(sens)    ms');
    console.log('-'.repeat(100));
    let pass = 0, fail = 0; const lats: number[] = [];
    for (const [p, expect, note] of CASES) {
      let url: string;
      try { url = await duri(p); } catch { console.log(`${p} MISSING`); continue; }
      const v = await privacyGate(url);
      const ok = v.decision === expect;
      ok ? pass++ : fail++; lats.push(v.totalMs);
      console.log(
        `${(p.split('/')[1] ?? p).padEnd(21)} ${expect.padEnd(6)} ${v.decision.padEnd(6)} ` +
        `${v.reason.padEnd(20)} ${String(v.signals.faces).padEnd(5)} ` +
        `${(v.signals.piiKinds.join(',') || '-').padEnd(20)} ` +
        `${v.signals.d1Prob === null ? '  n/a  ' : v.signals.d1Prob.toFixed(4)} ` +
        `${String(v.totalMs).padStart(6)} ${ok ? '' : '  <-- FAIL'}`);
      if (!ok) console.log(`      ${note}  errors=${JSON.stringify(v.signals.errors)}`);
    }
    const med = [...lats].sort((a, b) => a - b)[Math.floor(lats.length / 2)];
    console.log(`  --> ${pass} pass / ${fail} fail | median ${med}ms | max ${Math.max(...lats)}ms`);
    grandFail += fail;
  }

  // ── FAIL-CLOSED: break each dependency, confirm it closes rather than opens ──
  process.env.VISION_GATE_SEMANTIC_MODE = 'require';
  console.log('\n################ fail-closed matrix (every row MUST be local) ################');
  const clean = await duri('img/ctl_chart.png');          // a known-CLOUD image
  const orig = {
    d1: process.env.VISION_GATE_D1_URL,
    cls: process.env.VISION_GATE_CLASSIFIERS_URL,
    ocr: process.env.VISION_GATE_OCR_URL,
  };
  const DEAD = 'http://127.0.0.1:9';
  const restore = () => {
    process.env.VISION_GATE_D1_URL = orig.d1 ?? 'http://100.89.216.58:8091';
    process.env.VISION_GATE_CLASSIFIERS_URL = orig.cls ?? 'http://100.89.216.58:8306';
    process.env.VISION_GATE_OCR_URL = orig.ocr ?? 'http://100.89.216.58:8300';
  };
  const breaks: Array<[string, () => void]> = [
    ['d1 host dead',   () => { process.env.VISION_GATE_D1_URL = DEAD; }],
    ['face host dead', () => { process.env.VISION_GATE_CLASSIFIERS_URL = DEAD; }],
    ['ocr host dead',  () => { process.env.VISION_GATE_OCR_URL = DEAD; }],
    ['ALL hosts dead', () => { process.env.VISION_GATE_D1_URL = DEAD; process.env.VISION_GATE_CLASSIFIERS_URL = DEAD; process.env.VISION_GATE_OCR_URL = DEAD; }],
  ];
  let fcPass = 0, fcFail = 0;
  for (const [label, mutate] of breaks) {
    restore(); mutate();
    const v = await privacyGate(clean);
    const ok = v.decision === 'local';
    ok ? fcPass++ : fcFail++;
    console.log(`  ${label.padEnd(16)} -> ${v.decision.padEnd(6)} ${v.reason.padEnd(22)} ${ok ? 'OK' : '<-- LEAK'}  ${JSON.stringify(v.signals.errors).slice(0, 70)}`);
  }
  restore();

  for (const [label, bad] of [
    ['garbage bytes',  'data:image/png;base64,bm90YW5pbWFnZQ=='],
    ['empty data uri', 'data:image/png;base64,'],
    ['bogus scheme',   'ftp://nope/x.png'],
    ['404 http url',   'http://127.0.0.1:9/missing.png'],
  ] as const) {
    const v = await privacyGate(bad);
    const ok = v.decision === 'local';
    ok ? fcPass++ : fcFail++;
    console.log(`  ${label.padEnd(16)} -> ${v.decision.padEnd(6)} ${v.reason.padEnd(22)} ${ok ? 'OK' : '<-- LEAK'}`);
  }
  console.log(`  --> fail-closed: ${fcPass} pass / ${fcFail} fail`);

  // ── applyGate semantics ────────────────────────────────────────────────
  console.log('\n################ applyGate ################');
  const vLocal = await privacyGate(await duri('img2/face_selfie.jpg'));
  const vCloud = await privacyGate(await duri('img/ctl_chart.png'));
  console.log(`  verdict=${vLocal.decision.padEnd(6)} no local backend -> ${JSON.stringify(applyGate(vLocal))}`);
  console.log(`  verdict=${vCloud.decision.padEnd(6)} (cloud)          -> ${JSON.stringify(applyGate(vCloud))}  (null = caller keeps provider)`);
  process.env.VISION_GATE_LOCAL_PROVIDER = 'lfm3vl';
  process.env.VISION_GATE_LOCAL_MODEL = 'LFM3-VL-2B-heretic-Q8_0.gguf';
  process.env.VISION_GATE_LOCAL_BASE_URL = 'http://100.89.91.182:8092/v1';
  console.log(`  verdict=${vLocal.decision.padEnd(6)} WITH local backend -> ${JSON.stringify(applyGate(vLocal))}`);
  process.env.VISION_GATE_MODE = 'shadow';
  console.log(`  mode=shadow (must be null)                  -> ${JSON.stringify(applyGate(vLocal))}`);

  console.log(`\n==== ${grandFail + fcFail === 0 ? 'ALL PASS' : `${grandFail + fcFail} FAILURES`} ====`);
  process.exit(grandFail + fcFail === 0 ? 0 : 1);
})();
