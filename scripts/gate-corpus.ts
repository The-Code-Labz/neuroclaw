// False-positive sweep over REAL chat uploads.
//
// The validation set is 8 synthetic images and proves the gate CATCHES things.
// It says nothing about how often it withholds an ordinary screenshot, and that
// is the number that decides whether enforce mode is shippable or whether it
// gets switched off in a week. Mechanical tier only (semanticMode=off) so this
// costs ~1 s/image instead of ~15 s.
import { promises as fs } from 'fs';
import * as path from 'path';
import { privacyGate } from '../src/vision/privacy-gate';

const ROOTS = ['/home/neuroclaw-v1/uploads/chat', '/home/neuroclaw-v1/uploads/avatars'];
const LIMIT = parseInt(process.env.LIMIT ?? '150', 10);

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  let ents: any[] = [];
  try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (/\.(png|jpe?g|webp)$/i.test(e.name)) out.push(p);
  }
  return out;
}

(async () => {
  process.env.VISION_GATE_SEMANTIC_MODE = 'off';
  let files: string[] = [];
  for (const r of ROOTS) files = await walk(r, files);
  // Deterministic spread across the corpus rather than the newest N, which
  // would all be my own renders from this session.
  const step = Math.max(1, Math.floor(files.length / LIMIT));
  const sample = files.filter((_, i) => i % step === 0).slice(0, LIMIT);
  console.log(`corpus ${files.length} images, sampling every ${step} -> ${sample.length}\n`);

  const byReason = new Map<string, number>();
  const byKind = new Map<string, number>();
  const withheld: Array<[string, string, string]> = [];
  const lats: number[] = [];
  let isAvatar = 0, avatarLocal = 0, chatN = 0, chatLocal = 0;

  for (const f of sample) {
    const b = await fs.readFile(f);
    const mime = /\.png$/i.test(f) ? 'image/png' : /\.webp$/i.test(f) ? 'image/webp' : 'image/jpeg';
    const v = await privacyGate(`data:${mime};base64,${b.toString('base64')}`);
    lats.push(v.totalMs);
    byReason.set(v.reason, (byReason.get(v.reason) ?? 0) + 1);
    for (const k of v.signals.piiKinds) byKind.set(k, (byKind.get(k) ?? 0) + 1);
    const av = f.includes('/avatars/');
    if (av) { isAvatar++; if (v.decision === 'local') avatarLocal++; }
    else { chatN++; if (v.decision === 'local') chatLocal++; }
    if (v.decision === 'local') {
      withheld.push([path.basename(f).slice(0, 44), v.reason,
        v.signals.piiKinds.join(',') || `faces=${v.signals.faces}`]);
    }
  }

  const localTotal = avatarLocal + chatLocal;
  const pct = (a: number, b: number) => b === 0 ? '  n/a' : `${(100 * a / b).toFixed(1)}%`;
  console.log('=== withheld rate (would NOT go to cloud) ===');
  console.log(`  chat uploads : ${chatLocal}/${chatN} = ${pct(chatLocal, chatN)}`);
  console.log(`  avatars      : ${avatarLocal}/${isAvatar} = ${pct(avatarLocal, isAvatar)}`);
  console.log(`  ALL          : ${localTotal}/${sample.length} = ${pct(localTotal, sample.length)}`);

  console.log('\n=== by reason ===');
  for (const [r, n] of [...byReason].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${r.padEnd(22)} ${String(n).padStart(4)}  ${pct(n, sample.length)}`);
  }
  console.log('\n=== PII kinds that fired ===');
  for (const [k, n] of [...byKind].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k.padEnd(10)} ${String(n).padStart(4)}`);
  }
  const s = [...lats].sort((a, b) => a - b);
  console.log(`\nlatency: median ${s[Math.floor(s.length / 2)]}ms  p90 ${s[Math.floor(s.length * 0.9)]}ms  max ${s[s.length - 1]}ms`);

  console.log('\n=== first 30 withheld (spot-check for false positives) ===');
  for (const [n, r, k] of withheld.slice(0, 30)) console.log(`  ${n.padEnd(46)} ${r.padEnd(16)} ${k}`);
})();
