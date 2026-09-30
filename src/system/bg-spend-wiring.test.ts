// Background-lane spend metering. Run with:
//   npx tsx --test src/system/bg-spend-wiring.test.ts
//
// WHY THIS EXISTS: the background plane wrote ZERO rows to model_spend for its
// entire life. Instrumentation was added at each interactive call site, and the
// 14 consumers that share bgChatCompletion() were never one of those sites — so
// the provider carrying most of the OpenRouter bill was absent from our own
// ledger while cheaper interactive paths were fully visible. Cost decisions were
// therefore made on inference, not measurement.
//
// Two classes of assertion below, deliberately:
//   1. WIRING (source-level) — every lane in bgChatCompletion routes through the
//      metering wrapper. A 4th lane added without metering re-creates the exact
//      blind spot, and no behavioural test would catch it because the lane would
//      work perfectly; it would just be invisible.
//   2. BEHAVIOUR (real DB) — the column, the index, attribution, and the cost
//      join actually work end to end.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';

const SRC = readFileSync(join(__dirname, '../agent/openai-client.ts'), 'utf8');

describe('bg spend wiring (source invariants)', () => {
  it('every bgChatCompletion lane routes through the metering wrapper', () => {
    const body = SRC.slice(SRC.indexOf('export async function bgChatCompletion'));
    const fnBody = body.slice(0, body.indexOf('\n}\n') + 3);

    // Three lanes today: minimax, openrouter(gemini), voidai(default).
    const returns = [...fnBody.matchAll(/return\s+(\w+)\(/g)].map(m => m[1]);
    assert.ok(returns.length >= 3, `expected >=3 lane returns, found ${returns.length}`);

    // A lane may return finishBgResponse() DIRECTLY, or delegate to a local
    // helper (geminiLane is shared by the preferGemini route and the MiniMax
    // fallback). Resolve one level of indirection and require the helper itself
    // to meter — checking the NAME alone would let an unmetered helper pass, so
    // this is stricter than the direct-call assertion it replaces.
    for (const name of new Set(returns)) {
      if (name === 'finishBgResponse') continue;

      const declIdx = SRC.search(new RegExp(`function ${name}\\s*\\(`));
      assert.notEqual(declIdx, -1,
        `bgChatCompletion returns via ${name}(), which is not a local function in this file — ` +
        'the metering guarantee cannot be verified. Route the lane through finishBgResponse().');

      // Bound the search to this declaration so a later function's metering
      // cannot satisfy the assertion on this one's behalf.
      const after  = SRC.slice(declIdx);
      const nextFn = after.slice(1).search(/\nfunction \w+\s*\(|\nexport (async )?function \w+\s*\(/);
      const helper = nextFn === -1 ? after : after.slice(0, nextFn + 1);

      assert.ok(helper.includes('finishBgResponse('),
        `a bgChatCompletion lane returns via ${name}(), which never calls finishBgResponse() — ` +
        'that lane will spend real money with no ledger row. Route it through the wrapper.');
    }
  });

  it('the wrapper still sanitizes as well as meters (it replaced sanitizeBgResponse)', () => {
    assert.ok(/function finishBgResponse/.test(SRC), 'finishBgResponse missing');
    const w = SRC.slice(SRC.indexOf('function finishBgResponse'));
    assert.ok(w.includes('sanitizeBgResponse('), 'wrapper no longer sanitizes — reasoning tags would leak to all 14 consumers');
    assert.ok(w.includes('logSpend('), 'wrapper no longer meters');
  });

  it('metering cannot break a background task', () => {
    const w = SRC.slice(SRC.indexOf('function finishBgResponse'));
    assert.ok(/try\s*\{/.test(w) && /catch/.test(w),
      'metering is not wrapped in try/catch — a ledger failure would fail the task it was only observing');
  });

  it('model_id is logged verbatim, not normalised', () => {
    const w = SRC.slice(SRC.indexOf('function finishBgResponse'));
    assert.ok(/model_id:\s*model\b/.test(w),
      'model_id must be the exact string sent upstream — model_spend joins model_catalog on ' +
      '(provider, model_id), so any rewriting here silently zeroes the cost column');
  });
});

// DB isolation. This MUST be an unconditional assignment, and it must happen at
// module scope before anything imports ../db.
//
// The obvious-looking `process.env.DB_PATH ?? tmp` is WRONG and was caught doing
// real damage: DB_PATH is already present in the inherited environment (.env pins
// it to the production database, and config.ts calls dotenv.config() on import),
// so the nullish fallback never fires and the fixtures below land in the LIVE
// ledger. That happened — it inserted spend rows and, worse, a duplicate
// model_catalog row. model_catalog has no unique index on (provider, model_id)
// and every cost query LEFT JOINs on exactly that pair, so the duplicate
// DOUBLED reported cost for that model until it was removed.
const TEST_DB = '/tmp/bg-spend-wiring-test.db';
process.env.DB_PATH = TEST_DB;

describe('bg spend behaviour (real schema)', () => {
  it('refuses to run against a non-test database', async () => {
    const { config } = await import('../config');
    assert.equal(config.db.path, TEST_DB,
      `resolved DB is ${config.db.path}, not the test DB. Refusing — this suite ` +
      'writes spend fixtures and a catalog row, and doing that to the production ' +
      'ledger corrupts real cost reporting.');
  });

  it('records, attributes and prices a background call', async () => {
    const { getDb } = await import('../db');
    const { logSpend, spendByCaller } = await import('./model-spend');
    const db = getDb();

    const cols = new Set((db.prepare('PRAGMA table_info(model_spend)').all() as Array<{ name: string }>).map(c => c.name));
    assert.ok(cols.has('caller'), 'model_spend.caller did not land');

    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_model_spend_caller'").all();
    assert.equal(idx.length, 1, 'idx_model_spend_caller missing — per-caller queries would scan');

    // A fresh DB has an EMPTY model_catalog (filled by the hourly provider
    // refresh), so seed the price or the cost assertion tests nothing.
    db.prepare(`INSERT OR REPLACE INTO model_catalog
      (id, provider, model_id, tier, cost_per_1k_input, cost_per_1k_output)
      VALUES ('seed-gfl','openrouter','google/gemini-2.5-flash-lite','low',0.075,0.3)`).run();

    db.prepare("DELETE FROM model_spend WHERE caller IN ('t:dream','t:extract')").run();
    logSpend({ provider: 'openrouter', model_id: 'google/gemini-2.5-flash-lite',
               input_tokens: 16000, output_tokens: 4000, caller: 't:dream' });
    logSpend({ provider: 'openrouter', model_id: 'google/gemini-2.5-flash-lite',
               input_tokens: 2500, output_tokens: 800, caller: 't:extract' });
    // Interactive call: no caller. Must not pollute the background breakdown.
    logSpend({ provider: 'anthropic', model_id: 'claude-sonnet-4-6', input_tokens: 100, output_tokens: 50 });

    // Exact set, not a 't:' prefix — node:test runs subtests concurrently and a
    // sibling test's fixture row would otherwise be counted here.
    const mine = new Set(['t:dream', 't:extract']);
    const rows = spendByCaller(24).filter(r => mine.has(r.caller));
    assert.equal(rows.length, 2, 'expected exactly the two labelled rows');
    assert.ok(!rows.some(r => r.provider === 'anthropic'), 'unlabelled interactive rows must be excluded');

    const dream = rows.find(r => r.caller === 't:dream');
    assert.ok(dream, 'attribution lost');
    assert.equal(dream!.total_tokens, 20000);
    // The "_1k" column names are a documented MISNOMER — values are per MILLION.
    // 16000*0.075/1e6 + 4000*0.3/1e6 = 0.0024. A /1000 divisor would report $2.40.
    assert.ok(Math.abs(dream!.est_cost_usd - 0.0024) < 1e-9,
      `per-million cost math wrong: got ${dream!.est_cost_usd}, expected 0.0024`);
  });

  it('the hours cutoff matches SQLite storage format', async () => {
    const { getDb } = await import('../db');
    const { spendByProvider } = await import('./model-spend');
    const db = getDb();
    // created_at is 'YYYY-MM-DD HH:MM:SS'. A JS toISOString() cutoff is
    // 'YYYY-MM-DDTHH:MM:SS.sssZ'; compared as TEXT the ' ' at index 10 sorts
    // below 'T', so same-day rows were silently dropped — measured 41 rows vs
    // 183 on the live ledger. This asserts a row written NOW is visible.
    db.prepare("DELETE FROM model_spend WHERE caller = 't:cutoff'").run();
    const { logSpend } = await import('./model-spend');
    logSpend({ provider: 'openrouter', model_id: 'google/gemini-2.5-flash-lite',
               input_tokens: 10, output_tokens: 10, caller: 't:cutoff' });
    const seen = spendByProvider(24).find(r => r.provider === 'openrouter');
    assert.ok(seen && seen.call_count > 0,
      'a row written seconds ago is invisible to a 24h window — the cutoff format regressed');
  });
});
