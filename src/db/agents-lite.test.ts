/**
 * getAllAgentsLite — payload-shape + cache-integrity guard.
 *
 * WHY THIS EXISTS
 * `system_prompt` is capped at 32 000 chars per agent (PATCH /api/agents/:id enforces
 * it). Across a 77-agent roster that measured 704 740 bytes of an 831 570-byte payload
 * — 84.7% — and it was being shipped on FOUR separate transport paths, none of which
 * render prompt bodies:
 *     GET /api/agents          (list view)
 *     GET /api/boot            (cold-start snapshot)
 *     buildStateSnapshot()     (SSE payload every dashboard tab gets on connect)
 *     broadcastState('agents') (SSE push on every agent mutation)
 *
 * Two distinct regressions are guarded here, and they fail in opposite directions:
 *
 *   1. The prompt creeping BACK IN — someone swaps getAllAgentsLite() for
 *      getAllAgents() in a route and the payload silently quadruples. No error,
 *      just a slow dashboard again.
 *
 *   2. The lite view MUTATING the shared cache — this is the dangerous one.
 *      getAllAgents() memoises rows for 2 s and hands out the SAME objects by
 *      reference to every caller, including the agent runtime that needs the
 *      prompt to actually run. An implementation using `delete row.system_prompt`
 *      or `Object.assign` would strip prompts out from under the runtime, and
 *      every agent would start answering with an empty system prompt. That is a
 *      total behavioural failure with a clean HTTP 200 and nothing in the logs.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import — `.env` sets DB_PATH to the production database and every spawned shell
 * inherits it, so a `??` here would point this file at real data. See the incident
 * note in dual-model-db.test.ts; do not make this conditional.
 */
process.env.DB_PATH = '/tmp/agents-lite.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `agents-lite.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, ` +
    `got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';

type DbMod = typeof import('../db');
let db: DbMod;

const PROMPT_A = 'PROMPT-ALPHA-'.repeat(200);
const PROMPT_B = 'PROMPT-BRAVO-'.repeat(200);

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  db = await import('../db');
  db.getDb().pragma('foreign_keys = OFF');
  db.createAgentRecord(`LiteTestA-${Date.now()}`, { systemPrompt: PROMPT_A });
  db.createAgentRecord(`LiteTestB-${Date.now()}`, { systemPrompt: PROMPT_B });
  db.invalidateAgentsCache();
});

test('lite view drops system_prompt entirely — not just blanks it', () => {
  const lite = db.getAllAgentsLite();
  assert.ok(lite.length >= 2, 'fixtures missing');
  for (const a of lite) {
    // `in` rather than a truthiness check: a present-but-empty key still costs
    // bytes and still lets a consumer read '' and overwrite a real prompt.
    assert.ok(!('system_prompt' in a), `system_prompt key still present on ${a.name}`);
  }
  assert.ok(!JSON.stringify(lite).includes('PROMPT-ALPHA'), 'prompt text leaked into lite payload');
});

test('lite view drops ONLY system_prompt — every other field survives', () => {
  db.invalidateAgentsCache();
  const full = db.getAllAgents();
  const lite = db.getAllAgentsLite();
  assert.equal(lite.length, full.length, 'row count changed');

  const dropped = Object.keys(full[0]).filter(k => !(k in lite[0]));
  assert.deepEqual(dropped, ['system_prompt'], `unexpected fields dropped: ${dropped.join(', ')}`);

  // The SSE snapshot derives status/temporary counts from this shape — if those
  // fields vanished the dashboard would silently report zero active agents.
  for (const k of ['id', 'name', 'status', 'role', 'temporary']) {
    assert.ok(k in lite[0], `required field ${k} missing from lite view`);
  }
});

test('lite view does NOT mutate the shared agents cache', () => {
  db.invalidateAgentsCache();
  const full = db.getAllAgents();          // populates cache, hands out by reference
  const before = full.map(a => a.system_prompt);

  db.getAllAgentsLite();                    // must not touch those objects
  db.getAllAgentsLite();                    // second call: also must not

  for (const [i, a] of full.entries()) {
    assert.ok('system_prompt' in a, `system_prompt deleted from cached row ${a.name}`);
    assert.equal(a.system_prompt, before[i], `system_prompt altered on cached row ${a.name}`);
  }

  // And a fresh read through the cache still carries prompts — this is the exact
  // value the agent runtime passes to chatStream().
  const again = db.getAllAgents();
  assert.ok(again.some(a => a.system_prompt === PROMPT_A), 'prompt lost from cached read');
});

test('getAgentById still returns the full record — the hydration path for the editor', () => {
  const target = db.getAllAgents().find(a => a.system_prompt === PROMPT_B);
  assert.ok(target, 'fixture B not found');
  const fetched = db.getAgentById(target.id);
  assert.ok(fetched, 'getAgentById returned nothing');
  assert.equal(fetched.system_prompt, PROMPT_B, 'editor hydration would load the wrong prompt');
});

test('lite payload is materially smaller — the whole point of the change', () => {
  db.invalidateAgentsCache();
  const fullBytes = Buffer.byteLength(JSON.stringify(db.getAllAgents()));
  const liteBytes = Buffer.byteLength(JSON.stringify(db.getAllAgentsLite()));
  assert.ok(liteBytes < fullBytes, 'lite payload is not smaller');
  // Fixtures alone are ~5 KB of prompt; assert a real reduction rather than a
  // rounding difference, so swapping lite->full in a route trips this.
  assert.ok(fullBytes - liteBytes > 4_000, `expected >4 KB saved, got ${fullBytes - liteBytes}`);
});

test('invalidateAgentsCache clears the LITE cache too, not just the full one', () => {
  db.invalidateAgentsCache();
  const beforeCount = db.getAllAgentsLite().length;

  db.createAgentRecord(`LiteTestC-${Date.now()}`, { systemPrompt: 'gamma' });
  db.invalidateAgentsCache();

  // Stale-lite was a live risk: the lite cache holds its own timestamp, so if
  // invalidate() only nulled _agentsCache the list endpoint would keep serving a
  // roster that is missing a just-created agent for up to the full TTL.
  assert.equal(
    db.getAllAgentsLite().length,
    beforeCount + 1,
    'lite cache served a stale roster after invalidateAgentsCache()',
  );
});
