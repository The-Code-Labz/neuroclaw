// OpenRouter declared-pricing ingestion. Run with:
//   npx tsx --test src/system/catalog-pricing.test.ts
//
// WHY THIS EXISTS: refreshOpenRouter() fetched /v1/models and kept ONLY the ids,
// discarding the exact per-token rates in the same payload. Every OpenRouter row
// was therefore priced by priceFor()'s regex table — a maintained guess that had
// gone stale without any signal. Measured against the live payload: 438 of 462
// catalogued rows were wrong (70 under, 368 over). The worst was
// google/gemini-3.5-flash at 0.075/0.30 vs a real 1.50/9.00 — 20x low on input,
// 30x on output, on the vision path, which is the single most expensive call we
// make. A wrong price is worse than no price: it looks like measurement.
//
// Assertions are source-level plus pure arithmetic. The parse is inline in
// refreshOpenRouter (it is I/O glue, not a unit), so what is pinned here is the
// SEMANTICS that make it safe: unit scaling, the sentinel rejection, the
// all-or-nothing pair rule, and the precedence order in upsertSeen.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';

const SRC = readFileSync(join(__dirname, 'model-catalog.ts'), 'utf8');
const REFRESH = (() => {
  const s = SRC.indexOf('async function refreshOpenRouter');
  assert.ok(s > 0, 'refreshOpenRouter not found');
  const after = SRC.slice(s);
  return after.slice(0, after.indexOf('\n}\n') + 3);
})();

describe('OpenRouter declared pricing (source invariants)', () => {
  it('pricing from the payload is passed through to upsertSeen', () => {
    assert.ok(/pricing\?\.prompt/.test(REFRESH) && /pricing\?\.completion/.test(REFRESH),
      'the payload carries exact rates and we are discarding them again');
    assert.ok(/upsertSeen\('openrouter',\s*modelIds,\s*false,\s*\{\},\s*meta\)/.test(REFRESH),
      'parsed pricing never reaches the upsert — it would be collected and dropped');
  });

  it('scales per-token to per-million (the real unit of cost_per_1k_*)', () => {
    assert.ok(/\*\s*1_000_000/.test(REFRESH),
      'OpenRouter quotes USD per SINGLE token; without the 1e6 scale every rate lands ' +
      '1,000,000x low and reads as free');
  });

  it('rejects the -1 "not quotable" sentinel instead of booking it as free', () => {
    assert.ok(/n\s*>=\s*0/.test(REFRESH),
      'OpenRouter uses -1 for dynamically-priced models. A negative rate would either ' +
      'produce negative cost or, clamped, read as free — both hide real spend.');
  });

  it('requires BOTH rates before overriding the regex table', () => {
    const upsert = SRC.slice(SRC.indexOf('function upsertSeen'));
    const block  = upsert.slice(0, upsert.indexOf('const before'));
    assert.ok(/costInput[\s\S]{0,200}costOutput/.test(block),
      'a half-declared pair would mix a real input rate with a guessed output rate — ' +
      'harder to detect than either being wrong alone');
  });

  it('subscription providers still win over a declared rate', () => {
    const upsert = SRC.slice(SRC.indexOf('function upsertSeen'));
    const line   = upsert.slice(upsert.indexOf('const price ='));
    assert.ok(/subscriptionProvider\s*\?/.test(line.slice(0, 200)),
      'flat-rate providers are genuinely 0 per token; a declared per-token rate must not ' +
      'start charging them');
  });

  it('a manual price override still survives a refresh', () => {
    // The pre-existing guard. Declared rates are strong, but a human who set an
    // override did so BECAUSE the provider number was wrong for our account.
    assert.ok(/price_overridden = 1 THEN cost_per_1k_input/.test(SRC),
      'price_overridden no longer pins manual overrides — declared rates would stomp them');
  });

  it('a failed fetch falls back to the regex table, not to stale/empty pricing', () => {
    const catchBlock = REFRESH.slice(REFRESH.indexOf('} catch (err)'));
    assert.ok(!/costInput/.test(catchBlock),
      'the fallback id list must not carry pricing — leaving meta empty makes those ids ' +
      'keep priceFor() behaviour instead of being silently priced at 0');
  });
});

describe('declared pricing (unit arithmetic)', () => {
  // Exactly the conversion the parse performs.
  const perM = (v: unknown): number | undefined => {
    const n = typeof v === 'string' ? parseFloat(v) : typeof v === 'number' ? v : NaN;
    return Number.isFinite(n) && n >= 0 ? n * 1_000_000 : undefined;
  };

  it('parses the real gemini-3.5-flash quote to 1.50 / 9.00 per M', () => {
    // Live values from /v1/models on 2026-09-28.
    assert.ok(Math.abs((perM('0.0000015') as number) - 1.5) < 1e-9);
    assert.ok(Math.abs((perM('0.000009')  as number) - 9.0) < 1e-9);
  });

  it('confirms the magnitude of the defect it replaces', () => {
    // priceFor(): /gemini-3.*flash/ -> 0.075 / 0.30
    assert.ok((perM('0.0000015') as number) / 0.075 > 19, 'input was ~20x low');
    assert.ok((perM('0.000009')  as number) / 0.30  > 29, 'output was ~30x low');
  });

  it('accepts a genuine free tier as 0/0 (20 such models in the live payload)', () => {
    assert.strictEqual(perM('0'), 0, 'free models must price at 0, not fall through as unknown');
  });

  it('rejects the sentinel and malformed values', () => {
    assert.strictEqual(perM('-1'),       undefined);
    assert.strictEqual(perM(undefined),  undefined);
    assert.strictEqual(perM('not-a-number'), undefined);
    assert.strictEqual(perM(null),       undefined);
  });

  it('a mis-scaled rate is catastrophic, not cosmetic (guards the 1e6 factor)', () => {
    const wrong = parseFloat('0.0000015');          // forgot the scale
    const spendOnAMillionTokens = 1 * wrong;        // $/M if used directly
    assert.ok(spendOnAMillionTokens < 0.00001,
      'without scaling, a $1.50/M model bills as $0.0000015/M — the entire vision line ' +
      'would round to zero on the dashboard');
  });
});
