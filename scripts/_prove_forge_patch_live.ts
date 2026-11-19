import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { getDb } from '../src/db';
import { createSkill, getSkill, deleteSkill } from '../src/skills/skill-loader';
import { buildSkillEmbedText, embedSkillText, upsertSkillEmbedding } from '../src/skills/skill-index';
import { patchExisting } from '../src/system/skill-forge';

/** LIVE proof of the merge path: real model call, real in-place write.
 *  Operates only on a throwaway probe skill, and deletes it afterwards. */
const T = 'zz-live-patch-probe';
let fails = 0;
const ok = (n: string, c: boolean, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); if (!c) fails++; };

const ORIG = [
  '## Verify a cache is actually serving',
  '1. Record the keyspace hit counter before any traffic.',
  '2. Send one request carrying a per-call nonce.',
  '3. Re-read the counter and confirm it moved.',
  'Caveat: a 200 from a proxy in front of the provider proves nothing about the provider.',
].join('\n');

const CANDIDATE_BODY = [
  'When checking a cache, never use latency as the signal that a hit occurred.',
  'A genuine cache read can take as long as a cold write; compare response identifiers instead,',
  'because duplicate identifiers are the only reliable evidence of a replayed response.',
].join(' ');

async function main() {
  try { deleteSkill(T); } catch { /* absent */ }
  createSkill({ name: T, description: 'Probe skill for the live merge path.', body: ORIG });
  const before = getSkill(T)!;
  const e0 = buildSkillEmbedText(T, fs.readFileSync(before.path, 'utf8'));
  const v0 = await embedSkillText(e0.text);
  if (v0) upsertSkillEmbedding(T, e0, v0.vector, v0.model);
  const hash0 = (getDb().prepare('SELECT content_hash FROM skill_embeddings WHERE skill_name=?').get(T) as any)?.content_hash;

  const t0 = Date.now();
  const patched = await patchExisting(
    T,
    { name: 'zz-candidate', description: 'Latency is not evidence of a cache hit.', body: CANDIDATE_BODY },
    0.84,
    'prove-session',
    'oracle',
  );
  const ms = Date.now() - t0;
  ok('patchExisting returned true', patched, `${ms}ms`);

  const after = getSkill(T);
  if (after) {
    ok('body grew', after.body.length > before.body.length, `${before.body.length} -> ${after.body.length} bytes`);
    ok('original steps preserved', ['keyspace hit counter', 'nonce', '200 from a proxy'].every(s => after.body.includes(s)));
    ok('new material integrated', /identifier|latency/i.test(after.body));
    const snap = path.join(path.dirname(after.path), '.SKILL.md.prepatch');
    ok('prepatch snapshot written', fs.existsSync(snap) && !fs.readFileSync(snap, 'utf8').includes('identifier'));
    const hash1 = (getDb().prepare('SELECT content_hash FROM skill_embeddings WHERE skill_name=?').get(T) as any)?.content_hash;
    ok('index re-embedded (not stale)', !!hash1 && hash1 !== hash0, `${String(hash0).slice(0,8)} -> ${String(hash1).slice(0,8)}`);
    const hive = getDb().prepare("SELECT action, summary FROM hive_mind WHERE action IN ('skill_patched','skill_patch_rejected') AND created_at > datetime('now','-5 minutes') ORDER BY created_at DESC LIMIT 1").get() as any;
    ok('hive recorded the write', !!hive, hive ? `${hive.action}` : 'no row');
    console.log('\n--- patched body ---\n' + after.body + '\n--------------------');
  }

  deleteSkill(T);
  getDb().prepare('DELETE FROM skill_embeddings WHERE skill_name=?').run(T);
  ok('probe cleaned up', getSkill(T) === null);
  console.log(`\n${fails === 0 ? 'ALL PASS' : `${fails} FAILED`}`);
  process.exit(fails === 0 ? 0 : 1);
}
main();
