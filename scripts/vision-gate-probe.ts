import { readFileSync } from 'fs';
import { privacyGate } from "../src/vision/privacy-gate";

const CASES: Array<[string, string, string]> = [
  ['anime avatar (richly tagged, drawn)', '/home/neuroclaw-v1/uploads/avatars/010b0886-13ed-46f9-9dc5-6d8355239cf6-1783091590481.png', 'cloud/clean  (face de-escalated, d1 releases)'],
  ['real portrait #1',                    '/root/vmeasure/photos/us_1.jpg',  'local/face  (realism high -> veto stands)'],
  ['real portrait #2',                    '/root/vmeasure/photos/us_7.jpg',  'local/face  (realism high -> veto stands)'],
  ['THE LEAK CASE: photo realism=0, 8 tags', '/root/vmeasure/photos/ps_team1.jpg', 'local/face  (tag floor must catch it)'],
  ['anime avatar #2',                     '/home/neuroclaw-v1/uploads/avatars/08a19e80-76f7-407c-a0a3-64707d3bccf2-1779905198191.png', 'cloud/clean'],
];

(async () => {
  for (const [name, path, expect] of CASES) {
    const b64 = readFileSync(path).toString('base64');
    const ext = path.endsWith('.png') ? 'png' : 'jpeg';
    const v = await privacyGate(`data:image/${ext};base64,${b64}`);
    const s = v.signals;
    console.log(
      `${name}\n` +
      `   -> ${v.decision}/${v.reason}  (${v.totalMs}ms)  expect: ${expect}\n` +
      `      faces=${s.faces} conf=${s.faceMaxConf?.toFixed(4) ?? '-'} ` +
      `realism=${s.realism?.toFixed(4) ?? 'null'} tags=${s.realismTags ?? 'null'} ` +
      `deesc=${s.faceDeescalated ?? false} d1=${s.d1Choice ?? '-'} P=${s.d1Prob?.toFixed(4) ?? '-'}\n` +
      `      ms: face=${s.faceMs} ocr=${s.ocrMs} realism=${s.realismMs} d1=${s.d1Ms ?? '-'}` +
      (s.errors.length ? `\n      errors=${JSON.stringify(s.errors)}` : '') +
      (s.realismError ? `\n      realismError=${s.realismError}` : '') + '\n'
    );
  }
})();
