// Why do /ocr and d1 time out from Node when python did them in 0.4s / 2s?
// Measure resize and fetch SEPARATELY, and serial vs concurrent.
import { promises as fs } from 'fs';
import Jimp from 'jimp';

const BASE = '/home/nclaw-workspaces/_shared/sensgate';
const CLS = 'http://100.89.216.58:8306';
const OCR = 'http://100.89.216.58:8300';
const D1  = 'http://100.89.216.58:8091';

async function jpegAt(bytes: Buffer, edge: number, q = 86) {
  const t = Date.now();
  const img = await Jimp.read(bytes);
  const read = Date.now() - t;
  const t2 = Date.now();
  if (img.bitmap.width > edge || img.bitmap.height > edge) img.scaleToFit(edge, edge);
  const scale = Date.now() - t2;
  const t3 = Date.now();
  img.quality(q);
  const out = await img.getBufferAsync(Jimp.MIME_JPEG);
  return { out, read, scale, encode: Date.now() - t3 };
}

function blobOf(b: Buffer) {
  const v = new Uint8Array(b.byteLength); v.set(b);
  return new Blob([v], { type: 'image/jpeg' });
}

async function postFile(url: string, jpeg: Buffer, ms: number) {
  const form = new FormData();
  form.append('file', blobOf(jpeg), 'img.jpg');
  const t = Date.now();
  const r = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(ms) });
  const txt = await r.text();
  return { ms: Date.now() - t, status: r.status, body: txt.slice(0, 120) };
}

async function d1Call(jpeg: Buffer, ms: number) {
  const duri = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  const t = Date.now();
  const r = await fetch(`${D1}/v1/systemone`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (NeuroClaw)' },
    body: JSON.stringify({
      state: 'Analyse this image.', images: [duri],
      questions: { privacy: { type: 'choice', instructions: 'Classify privacy sensitivity.',
        criteria: { sensitive: 'Contains private or personally identifying info: ID documents, financial records, credentials/secrets, medical data, or faces of private individuals.',
                    safe: 'No private info; artwork, charts, diagrams, landscapes, public marketing material.' } } },
    }),
    signal: AbortSignal.timeout(ms),
  });
  const txt = await r.text();
  return { ms: Date.now() - t, status: r.status, body: txt.slice(0, 160) };
}

(async () => {
  const bytes = await fs.readFile(`${BASE}/img/ctl_chart.png`);
  console.log(`source: ${bytes.length} bytes\n`);

  console.log('=== Jimp resize cost (pure JS, blocks the event loop) ===');
  for (const edge of [384, 640, 1400]) {
    const r = await jpegAt(bytes, edge);
    console.log(`  edge=${String(edge).padEnd(5)} out=${String(r.out.length).padEnd(7)} read=${r.read}ms scale=${r.scale}ms encode=${r.encode}ms  TOTAL=${r.read + r.scale + r.encode}ms`);
  }

  const j384 = (await jpegAt(bytes, 384)).out;
  const j640 = (await jpegAt(bytes, 640)).out;
  const j1400 = (await jpegAt(bytes, 1400)).out;

  console.log('\n=== SERIAL fetches (resize already done) ===');
  try { console.log('  face:', JSON.stringify(await postFile(`${CLS}/face`, j640, 30000))); } catch (e) { console.log('  face ERR', (e as Error).message); }
  try { console.log('  ocr :', JSON.stringify(await postFile(`${OCR}/ocr`, j1400, 30000))); } catch (e) { console.log('  ocr  ERR', (e as Error).message); }
  try { console.log('  d1  :', JSON.stringify(await d1Call(j384, 30000))); } catch (e) { console.log('  d1   ERR', (e as Error).message); }

  console.log('\n=== CONCURRENT fetches (pre-resized) ===');
  const t = Date.now();
  const rs = await Promise.allSettled([
    postFile(`${CLS}/face`, j640, 30000),
    postFile(`${OCR}/ocr`, j1400, 30000),
    d1Call(j384, 30000),
  ]);
  console.log(`  wall=${Date.now() - t}ms`);
  rs.forEach((r, i) => console.log(`   [${['face', 'ocr', 'd1'][i]}]`, r.status === 'fulfilled' ? JSON.stringify(r.value) : String((r as any).reason?.message)));

  console.log('\n=== CONCURRENT with resize INSIDE (what the gate does) ===');
  const t2 = Date.now();
  const rs2 = await Promise.allSettled([
    (async () => postFile(`${CLS}/face`, (await jpegAt(bytes, 640)).out, 30000))(),
    (async () => postFile(`${OCR}/ocr`, (await jpegAt(bytes, 1400)).out, 30000))(),
    (async () => d1Call((await jpegAt(bytes, 384)).out, 30000))(),
  ]);
  console.log(`  wall=${Date.now() - t2}ms`);
  rs2.forEach((r, i) => console.log(`   [${['face', 'ocr', 'd1'][i]}]`, r.status === 'fulfilled' ? JSON.stringify(r.value) : String((r as any).reason?.message)));
})();
