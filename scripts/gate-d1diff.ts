// d1 takes 11.5s from Node and ~2s from python on the same source image.
// The prime suspect is input_tokens: above ~768px the encoder goes multi-tile.
// Print dimensions + input_tokens for the Jimp path so it can be compared
// against PIL directly.
import { promises as fs } from 'fs';
import Jimp from 'jimp';

const BASE = '/home/nclaw-workspaces/_shared/sensgate';
const D1 = 'http://100.89.216.58:8091';

async function call(jpeg: Buffer, label: string, dims: string) {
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
    signal: AbortSignal.timeout(90000),
  });
  const j: any = await r.json();
  const a = j?.answers?.privacy;
  console.log(`  ${label.padEnd(26)} ${dims.padEnd(12)} bytes=${String(jpeg.length).padEnd(7)} ` +
    `in_tok=${String(j?.usage?.input_tokens).padEnd(6)} out_tok=${j?.usage?.output_tokens} ` +
    `${String(a?.choice).padEnd(10)} P=${a?.probabilities?.sensitive?.toFixed(4)} ${Date.now() - t}ms`);
}

(async () => {
  for (const f of ['img/ctl_chart.png', 'img2/face_selfie.jpg']) {
    const bytes = await fs.readFile(`${BASE}/${f}`);
    const probe = await Jimp.read(bytes);
    console.log(`\n### ${f}  source ${probe.bitmap.width}x${probe.bitmap.height}`);
    for (const edge of [384, 256, 512]) {
      const img = await Jimp.read(bytes);
      if (img.bitmap.width > edge || img.bitmap.height > edge) img.scaleToFit(edge, edge);
      img.quality(85);
      const out = await img.getBufferAsync(Jimp.MIME_JPEG);
      try {
        await call(out, `jimp scaleToFit(${edge})`, `${img.bitmap.width}x${img.bitmap.height}`);
      } catch (e) { console.log(`  edge=${edge} ERR`, (e as Error).message); }
    }
  }
})();
