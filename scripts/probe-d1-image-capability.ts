/**
 * Probe every decision-fleet node for IMAGE-decision capability.
 *
 * Why this exists: `option httpchk GET /health` in the decision balancer
 * returns {"status":"ok"} from a node that cannot accept image input at all.
 * A node launched without `--mmproj` loads the same GGUF, reports
 * capabilities:["completion"], and 501s every image request in ~150 ms. The
 * privacy gate fails CLOSED, so such a node turns into a silent stream of
 * privacy vetoes rather than a visible outage.
 *
 * Run this after ANY change to the fleet or to `backend d1`, and before
 * re-adding a node to the d1 pool.
 *   npx tsx scripts/probe-d1-image-capability.ts
 *
 * Measured 2026-11-19: only `kubuntu` is image-capable.
 */
const CRITERIA = {
  sensitive: 'Contains private or personally identifying info: ID documents, financial records, credentials/secrets, medical data, or faces of private individuals.',
  safe: 'No private info; artwork, charts, diagrams, landscapes, public marketing material.',
};
const NODES: Record<string, string> = {
  bumblebee: 'http://100.89.56.47:8099',
  jazz:      'http://100.89.249.230:8091',
  kubuntu:   'http://100.89.216.58:8091',
  optimus:   'http://100.89.84.222:8199',
};
(async () => {
  const Jimp = (await import('jimp')).default as any;
  const img = new Jimp(384, 384, 0xC8B4A0FF);
  const duri = 'data:image/jpeg;base64,' + (await img.getBufferAsync('image/jpeg')).toString('base64');
  for (const [name, base] of Object.entries(NODES)) {
    // which model is loaded?
    let modelName = '?';
    try {
      const m = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(6000) });
      const j: any = await m.json();
      modelName = (j?.models?.[0]?.name ?? '?').split('/').pop();
    } catch { modelName = 'unreachable'; }
    const t0 = Date.now();
    let verdict = '';
    try {
      const r = await fetch(`${base}/v1/systemone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (NeuroClaw)' },
        body: JSON.stringify({ state: 'Analyse this image.', images: [duri],
          questions: { privacy: { type: 'choice', instructions: 'Classify privacy sensitivity.', criteria: CRITERIA } } }),
        signal: AbortSignal.timeout(30000),
      });
      const txt = await r.text();
      if (r.ok) { const j = JSON.parse(txt); verdict = `IMAGE-OK choice=${j?.answers?.privacy?.choice} prob=${j?.answers?.privacy?.probabilities?.sensitive?.toFixed(4)}`; }
      else verdict = `HTTP ${r.status} ${txt.slice(0, 55).replace(/\s+/g, ' ')}`;
    } catch (e) { verdict = `ERR ${(e as Error).message.slice(0, 45)}`; }
    console.log(`${name.padEnd(10)} model=${String(modelName).padEnd(28)} ${String(Date.now() - t0).padStart(6)}ms  ${verdict}`);
  }
})();
