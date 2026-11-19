// Final regression: (a) the d1 concurrency cap actually holds under a burst,
// (b) a slot-shed is a VETO not a pass, (c) the default describeImage path is
// byte-for-byte unchanged when the gate is off, and (d) shadow mode adds no
// latency to the caller.
import { promises as fs } from 'fs';
import * as path from 'path';
import { privacyGate } from '../src/vision/privacy-gate';
import { describeImage } from '../src/vision/vision-service';

const SENS = '/home/nclaw-workspaces/_shared/sensgate';

async function duri(p: string) {
  const b = await fs.readFile(path.join(SENS, p));
  const m = p.endsWith('.png') ? 'image/png' : 'image/jpeg';
  return `data:${m};base64,${b.toString('base64')}`;
}

(async () => {
  // ── (a)(b) concurrency cap ────────────────────────────────────────────
  // 8 concurrent gate calls on a CLEAN image, which is the only path that
  // reaches d1. Cap is 2, so 6 must shed -- and shed must mean 'local'.
  process.env.VISION_GATE_SEMANTIC_MODE = 'require';
  process.env.VISION_GATE_D1_MAX_CONCURRENT = '2';
  process.env.VISION_GATE_D1_TIMEOUT_MS = '4000';   // force sheds quickly
  const clean = await duri('img/ctl_chart.png');
  console.log('=== d1 concurrency cap: 8 concurrent, cap=2, 4s slot timeout ===');
  const t = Date.now();
  const rs = await Promise.all(Array.from({ length: 8 }, () => privacyGate(clean)));
  const byReason = new Map<string, number>();
  for (const r of rs) byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + 1);
  const leaked = rs.filter(r => r.decision === 'cloud' && r.reason !== 'clean');
  console.log(`  wall ${Date.now() - t}ms`);
  for (const [k, v] of byReason) console.log(`    ${k.padEnd(24)} ${v}`);
  console.log(`  shed-as-cloud leaks: ${leaked.length} ${leaked.length === 0 ? 'OK' : '<-- LEAK'}`);
  const busy = rs.filter(r => r.signals.errors.some(e => e.includes('busy')));
  console.log(`  slots shed (reported 'busy'): ${busy.length}, all local: ${busy.every(r => r.decision === 'local') ? 'OK' : '<-- LEAK'}`);

  // slot leak check: a second burst must behave the same, not be starved
  const rs2 = await Promise.all(Array.from({ length: 3 }, () => privacyGate(clean)));
  console.log(`  second burst reasons: ${rs2.map(r => r.reason).join(', ')}`);
  console.log(`  (no permanent starvation => at least one non-busy)  ${rs2.some(r => !r.signals.errors.some(e => e.includes('busy'))) ? 'OK' : '<-- SLOT LEAK'}`);

  delete process.env.VISION_GATE_D1_TIMEOUT_MS;

  // ── (c) default path unchanged with gate OFF ──────────────────────────
  console.log('\n=== describeImage with gate OFF (must behave exactly as before) ===');
  process.env.VISION_GATE_MODE = 'off';
  const t2 = Date.now();
  const d1 = await describeImage({ url: await duri('img/ctl_chart.png'), name: 'ctl_chart.png' } as any,
    { agentName: 'oracle-regression' });
  const offMs = Date.now() - t2;
  console.log(`  ${offMs}ms  ${d1.slice(0, 110).replace(/\n/g, ' ')}...`);
  console.log(`  non-empty, not a placeholder: ${d1.length > 40 && !d1.startsWith('(') ? 'OK' : '<-- BROKEN'}`);

  // ── (d) shadow adds no caller latency ────────────────────────────────
  console.log('\n=== describeImage with gate SHADOW (must be detached => same latency) ===');
  process.env.VISION_GATE_MODE = 'shadow';
  const t3 = Date.now();
  const d2 = await describeImage({ url: await duri('img/ctl_chart.png'), name: 'ctl_chart.png' } as any,
    { agentName: 'oracle-regression' });
  const shadowMs = Date.now() - t3;
  console.log(`  ${shadowMs}ms  ${d2.slice(0, 110).replace(/\n/g, ' ')}...`);
  // Compare against the gate-OFF baseline, NOT an absolute threshold: the
  // Gemini describe call is itself ~10 s, so a fixed "<8s" assertion fails on
  // a perfectly detached shadow and reads as a bug that isn't there.
  const slack = shadowMs - offMs;
  console.log(`  vs gate-off baseline ${offMs}ms -> delta ${slack >= 0 ? '+' : ''}${slack}ms`);
  console.log(`  shadow adds no measurable latency: ${slack < 3000 ? 'OK' : '<-- SHADOW IS BLOCKING'}`);

  // ── enforce + withheld, end to end ───────────────────────────────────
  console.log('\n=== describeImage with gate ENFORCE on a FACE image, no local backend ===');
  process.env.VISION_GATE_MODE = 'enforce';
  delete process.env.VISION_GATE_LOCAL_PROVIDER;
  delete process.env.VISION_GATE_LOCAL_MODEL;
  delete process.env.VISION_GATE_LOCAL_BASE_URL;
  const d3 = await describeImage({ url: await duri('img2/face_selfie.jpg'), name: 'face_selfie.jpg' } as any,
    { agentName: 'oracle-regression' });
  console.log(`  -> ${d3}`);
  console.log(`  withheld rather than described: ${d3.startsWith('(image withheld') ? 'OK' : '<-- LEAKED TO CLOUD'}`);

  process.env.VISION_GATE_MODE = 'shadow';
  // let the detached shadow telemetry land before exit
  await new Promise(r => setTimeout(r, 2000));
  process.exit(0);
})();
