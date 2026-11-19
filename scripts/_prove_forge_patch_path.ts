import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { getDb } from '../src/db';
import { config } from '../src/config';
import { createSkill, updateSkill, getSkill, deleteSkill, renderSkillMarkdown } from '../src/skills/skill-loader';
import { buildSkillEmbedText, embedSkillText, findNearestSkill, upsertSkillEmbedding } from '../src/skills/skill-index';
import { classifyWith, validatePatch } from '../src/system/skill-forge';

const SKILLS = path.join(process.cwd(), '.claude', 'skills');
let fails = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); if (!c) fails++; };

async function main() {
  console.log(`cfg: patch=${config.skillForge.patchEnabled} patchMin=${config.skillForge.patchMin} dupMin=${config.skillForge.duplicateMin} recall=${config.skillForge.patchMinRecall}\n`);

  // ── 1. Would a REAL near-duplicate actually reach the patch band? ────────
  // Take a known duplicate pair and score one against the index excluding
  // itself. If the partner comes back >= patchMin, the ladder patches where it
  // used to create. This is the claim the whole change rests on.
  const A = 'traefik-routing-and-coop-coep-isolation';
  const B = 'traefik-routing-coop-coep-isolation';
  const mdA = fs.readFileSync(path.join(SKILLS, A, 'SKILL.md'), 'utf8');
  const eA = buildSkillEmbedText(A, mdA);
  const vA = await embedSkillText(eA.text);
  ok('embeddings reachable', vA !== null, vA ? `${vA.model} ${vA.vector.length}d` : 'null');
  if (!vA) { process.exit(1); }
  const near = findNearestSkill(vA.vector, vA.model, { exclude: A });
  ok('real duplicate found as nearest', near?.name === B, `${near?.name} @ ${near?.score.toFixed(4)}`);
  ok('real duplicate lands in PATCH band', !!near && near.score >= config.skillForge.patchMin && near.score < config.skillForge.duplicateMin
     || !!near && near.score >= config.skillForge.duplicateMin, `score ${near?.score.toFixed(4)}`);
  const verdict = classifyWith('zz-unique-probe-name', near, true);
  ok('classify on real pair is not "create"', verdict.action !== 'create', `${verdict.action}/${verdict.reason ?? ''} ${verdict.score?.toFixed(4) ?? ''}`);

  // ── 2. A genuinely novel candidate must still CREATE ─────────────────────
  const novelBody = 'Pour cold water over coarse grounds, steep eighteen hours, filter through cloth, dilute one to one before serving.';
  const novelMd = renderSkillMarkdown({ name: 'zz-probe-cold-brew', description: 'Make cold brew coffee concentrate.', body: novelBody });
  const eN = buildSkillEmbedText('zz-probe-cold-brew', novelMd);
  const vN = await embedSkillText(eN.text);
  const nearN = vN ? findNearestSkill(vN.vector, vN.model) : null;
  const vN2 = classifyWith('zz-probe-cold-brew', nearN, vN !== null);
  ok('novel candidate -> create', vN2.action === 'create', `nearest ${nearN?.name} @ ${nearN?.score.toFixed(4)}`);

  // ── 3. Full write path: snapshot -> updateSkill -> reindex ───────────────
  const T = 'zz-probe-patch-target';
  try { deleteSkill(T); } catch { /* not present */ }
  const origBody = 'Step one: read the counters.\nStep two: change one thing.\nStep three: re-read the counters.';
  createSkill({ name: T, description: 'Probe target for the patch path.', body: origBody });
  const t0 = getSkill(T)!;
  const e0 = buildSkillEmbedText(T, fs.readFileSync(t0.path, 'utf8'));
  const v0 = await embedSkillText(e0.text);
  ok('index row written on create', !!v0 && upsertSkillEmbedding(T, e0, v0.vector, v0.model));
  const hash0 = (getDb().prepare('SELECT content_hash FROM skill_embeddings WHERE skill_name=?').get(T) as any)?.content_hash;

  const mergedBody = origBody + '\nStep four: re-embed the row, or the index scores the pre-patch text forever.';
  const check = validatePatch(t0.body, mergedBody);
  ok('validatePatch accepts the merge', check.ok, `recall ${check.recall?.toFixed(3)}`);

  fs.copyFileSync(t0.path, path.join(path.dirname(t0.path), '.SKILL.md.prepatch'));
  updateSkill(T, { body: mergedBody });
  const t1 = getSkill(T)!;
  ok('body grew in place', t1.body.includes('Step four'), `${t0.body.length} -> ${t1.body.length} bytes`);
  ok('prepatch snapshot exists', fs.existsSync(path.join(path.dirname(t0.path), '.SKILL.md.prepatch')));
  ok('snapshot holds the PRE-patch body', fs.readFileSync(path.join(path.dirname(t0.path), '.SKILL.md.prepatch'), 'utf8').includes('Step three') && !fs.readFileSync(path.join(path.dirname(t0.path), '.SKILL.md.prepatch'), 'utf8').includes('Step four'));

  // loader must not see the dotfile as a second skill
  ok('snapshot is invisible to the loader', getSkill('.SKILL.md.prepatch') === null && getSkill(T) !== null);

  const e1 = buildSkillEmbedText(T, fs.readFileSync(t1.path, 'utf8'));
  const v1 = await embedSkillText(e1.text);
  ok('reindex upsert succeeds', !!v1 && upsertSkillEmbedding(T, e1, v1.vector, v1.model));
  const hash1 = (getDb().prepare('SELECT content_hash FROM skill_embeddings WHERE skill_name=?').get(T) as any)?.content_hash;
  ok('index row is NOT stale after patch', !!hash0 && !!hash1 && hash0 !== hash1, `${String(hash0).slice(0,8)} -> ${String(hash1).slice(0,8)}`);
  const rows = (getDb().prepare('SELECT COUNT(*) c FROM skill_embeddings WHERE skill_name=?').get(T) as any).c;
  ok('patch did not create a second index row', rows === 1, `rows=${rows}`);

  // cleanup
  deleteSkill(T);
  getDb().prepare('DELETE FROM skill_embeddings WHERE skill_name=?').run(T);
  ok('probe cleaned up', getSkill(T) === null && !fs.existsSync(path.join(SKILLS, T)));

  console.log(`\n${fails === 0 ? 'ALL PASS' : `${fails} FAILED`}`);
  process.exit(fails === 0 ? 0 : 1);
}
main();
