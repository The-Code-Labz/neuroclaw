/**
 * Dual-model guard — PERSISTENCE integration (Item H1).
 *
 * The unit suite (dual-model.test.ts) proves the predicate is correct. This one
 * proves it is actually WIRED: that an invalid pair cannot reach the agents table
 * through updateAgentRecord(), which is the path every caller — HTTP route, tool,
 * seed, script — funnels through.
 *
 * Without this, the guard could be perfect and still unreachable. That exact
 * shape (a correct function with no live call site) has now appeared seven times
 * in this codebase: enforceTokenBudget, detectToolCallDrift, the four local tool
 * flags, and pruneAudioCache. A unit test would have passed for every one of them.
 *
 * Runs against a throwaway DB (DB_PATH is redirected before the module loads, so
 * the real database is never opened).
 *
 * 2026-09-25 (Oracle) — DATA-LOSS INCIDENT, fixed here.
 * This line used to read:
 *     process.env.DB_PATH = process.env.DB_PATH ?? '/tmp/dual-model-db.test.db';
 * `??` PRESERVES an already-set DB_PATH. `.env` sets
 * DB_PATH=/home/neuroclaw-v1/neuroclaw.db and every spawned shell inherits it,
 * so in this environment the redirect never happened — the test pointed at the
 * PRODUCTION database and `before()` unlinkSync'd it plus -wal/-shm, destroying
 * 2.7GB (75 agents, 1,115 sessions, 583k hive rows) and re-seeding 4 agents.
 * Recovered only because the live process still held the deleted inode open.
 *
 * Two changes, both required:
 *   1. Unconditional assignment — the test owns its DB path, always.
 *   2. A hard refusal if the resolved path is not an obvious throwaway. Belt
 *      and braces: assignment alone is enough today, but a future edit that
 *      reintroduces env-derived paths cannot silently re-arm the landmine.
 * NEVER make this line conditional again.
 */
process.env.DB_PATH = '/tmp/dual-model-db.test.db';

// Refuse to run against anything that is not a throwaway path. This test
// unlinks its DB file, so a wrong path here is unrecoverable data loss.
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `dual-model-db.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}
process.env.HYBRID_ROUTER_ENABLED = 'true';

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';

type DbMod = typeof import('../db');
let db: DbMod;
let agentId: string;

function row(id: string) {
  return db.getDb()
    .prepare('SELECT provider, local_model, local_provider FROM agents WHERE id = ?')
    .get(id) as { provider: string | null; local_model: string | null; local_provider: string | null };
}

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  db = await import('../db');
  // Seeded rows reference agents/areas we don't create here.
  db.getDb().pragma('foreign_keys = OFF');
  agentId = db.createAgentRecord(`DualModelTest-${Date.now()}`, { provider: 'anthropic' }).id;
});

test('migration adds both columns', () => {
  const cols = (db.getDb().prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>)
    .map(c => c.name);
  assert.ok(cols.includes('local_model'), 'local_model column missing');
  assert.ok(cols.includes('local_provider'), 'local_provider column missing');
});

test('a new agent defaults to single-model (NULL) — today\'s behaviour, no backfill', () => {
  const r = row(agentId);
  assert.equal(r.local_model, null);
  assert.equal(r.local_provider, null);
});

test('a valid pair persists', () => {
  db.updateAgentRecord(agentId, { local_model: 'gpt-oss-20b', local_provider: 'litellm' });
  const r = row(agentId);
  assert.equal(r.local_model, 'gpt-oss-20b');
  assert.equal(r.local_provider, 'litellm');
});

test('moving the CLOUD half to a bypass plane is refused, and the row is left untouched', () => {
  // local_model isn't in this write at all — a field-by-field guard would never
  // re-check and would silently orphan the local half onto a plane that ignores it.
  assert.throws(
    () => db.updateAgentRecord(agentId, { provider: 'codex' }),
    (err: Error & { code?: string }) => err.code === 'provider_unsupported',
  );
  const r = row(agentId);
  assert.equal(r.provider, 'anthropic', 'refused write must not partially apply');
  assert.equal(r.local_model, 'gpt-oss-20b', 'refused write must not partially apply');
});

test('clearing always succeeds, and then the provider move becomes legal', () => {
  db.updateAgentRecord(agentId, { local_model: null, local_provider: null });
  assert.equal(row(agentId).local_model, null);

  db.updateAgentRecord(agentId, { provider: 'codex' });
  assert.equal(row(agentId).provider, 'codex');
});

test('a bypass-plane agent cannot be given a local model', () => {
  assert.throws(
    () => db.updateAgentRecord(agentId, { local_model: 'gpt-oss-20b', local_provider: 'litellm' }),
    (err: Error & { code?: string }) => err.code === 'provider_unsupported',
  );
  assert.equal(row(agentId).local_model, null);
});

test('with the router OFF the write is refused at the DB layer, not just the route', () => {
  const prev = process.env.HYBRID_ROUTER_ENABLED;
  process.env.HYBRID_ROUTER_ENABLED = 'false';
  try {
    const id = db.createAgentRecord(`DualModelOff-${Date.now()}`, { provider: 'anthropic' }).id;
    assert.throws(
      () => db.updateAgentRecord(id, { local_model: 'gpt-oss-20b', local_provider: 'litellm' }),
      (err: Error & { code?: string }) => err.code === 'router_disabled',
    );
    assert.equal(row(id).local_model, null);
  } finally { process.env.HYBRID_ROUTER_ENABLED = prev; }
});
