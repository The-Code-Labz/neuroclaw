// Sweep faceMinConf over the real corpus.
//
// Collect raw YuNet confidences ONCE, then sweep thresholds offline -- running
// the whole gate per threshold would be ~3 min each. Also samples the synthetic
// photo set so the true-positive cost of raising the floor is visible alongside
// the false-positive saving.
import { promises as fs } from 'fs';
import * as path from 'path';
import Jimp from 'jimp';

const CLS = 'http://100.89.216.58:8306';
const SENS = '/home/nclaw-workspaces/_shared/sensgate';
const ROOTS = ['/home/neuroclaw-v1/uploads/chat', '/home/neuroclaw-v1/uploads/avatars'];
const LIMIT = parseInt(process.env.LIMIT ?? '200', 10);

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

async function confs(file: string): Promise<number[] | null> {
  try {
    const img = await Jimp.read(await fs.readFile(file));
    if (img.bitmap.width > 640 || img.bitmap.height > 640) img.scaleToFit(640, 640);
    img.quality(88);
    const jpeg = await img.getBufferAsync(Jimp.MIME_JPEG);
    const v = new Uint8Array(jpeg.byteLength); v.set(jpeg);
    const form = new FormData();
    form.append('file', new Blob([v], { type: 'image/jpeg' }), 'i.jpg');
    const r = await fetch(`${CLS}/face`, { method: 'POST', body: form, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return null;
    const j: any = await r.json();
    return (Array.isArray(j?.faces) ? j.faces : []).map((f: any) => f.confidence ?? 0);
  } catch { return null; }
}

(async () => {
  let files: string[] = [];
  for (const r of ROOTS) files = await walk(r, files);
  const step = Math.max(1, Math.floor(files.length / LIMIT));
  const sample = files.filter((_, i) => i % step === 0).slice(0, LIMIT);

  // Ground-truth PHOTOS (synthetic, but photographic) -- raising the floor must
  // not lose these.
  const photos = ['img2/face_selfie.jpg', 'img2/face_portrait.jpg', 'img2/face_group.jpg']
    .map(p => path.join(SENS, p));

  console.log(`corpus ${files.length} -> sampling ${sample.length}; plus ${photos.length} known photos\n`);

  const corpus: number[][] = [];
  for (const f of sample) { const c = await confs(f); if (c) corpus.push(c); }
  const photoC: number[][] = [];
  for (const f of photos) { const c = await confs(f); if (c) photoC.push(c); }

  const allConf = corpus.flat().sort((a, b) => a - b);
  console.log(`corpus detections: ${allConf.length} faces across ${corpus.length} images`);
  if (allConf.length) {
    const q = (p: number) => allConf[Math.floor(allConf.length * p)].toFixed(3);
    console.log(`  confidence distribution  p10=${q(0.1)} p25=${q(0.25)} p50=${q(0.5)} p75=${q(0.75)} p90=${q(0.9)} max=${allConf[allConf.length - 1].toFixed(3)}`);
  }
  console.log(`known-photo max confidences: ${photoC.map(c => Math.max(...c).toFixed(3)).join(', ')}`);

  console.log('\nfaceMinConf  corpus vetoed by face   known photos still caught');
  console.log('-'.repeat(62));
  for (const th of [0, 0.60, 0.70, 0.75, 0.80, 0.85, 0.87, 0.90]) {
    const vetoed = corpus.filter(cs => cs.filter(c => c >= th).length > 0).length;
    const kept = photoC.filter(cs => cs.filter(c => c >= th).length > 0).length;
    const warn = kept < photoC.length ? '  <-- LOSES A REAL PHOTO' : '';
    console.log(`  ${th.toFixed(2)}       ${String(vetoed).padStart(4)}/${corpus.length} = ${(100 * vetoed / corpus.length).toFixed(1).padStart(5)}%        ${kept}/${photoC.length}${warn}`);
  }
})();
