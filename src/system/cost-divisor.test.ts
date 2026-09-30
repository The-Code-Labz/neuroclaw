// Cost-divisor invariant. Run with:
//   npx tsx --test src/system/cost-divisor.test.ts
//
// WHY THIS EXISTS: model_catalog.cost_per_1k_input / cost_per_1k_output are
// named "per_1k" but hold USD per MILLION tokens. That is what every writer puts
// there — OpenRouter's published pricing, the name-based fallback table, and
// manual overrides — and what the seven cost queries in model-spend.ts read.
//
// The name invites exactly one mistake, and it was made: the /usage slash
// command divided by 1000 and reported $2,054,674 of Anthropic spend against a
// true $2,054. It had no test, so nothing objected. A 1000x-high cost figure is
// worse than none — it is a number an operator will act on.
//
// This is a source-level assertion on purpose. A behavioural test cannot catch
// it: a wrong divisor produces a perfectly well-formed number, and any fixture
// asserting that number would simply encode whichever convention its author
// happened to believe. The invariant worth pinning is that all cost arithmetic
// across the codebase agrees on one scale.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../..');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === 'dist') continue;
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) sourceFiles(p, out);
    else if (/\.tsx?$/.test(entry)) out.push(p);
  }
  return out;
}

// A cost expression: a token count divided by a literal, multiplied against one
// of the rate columns. Tolerates whitespace and the COALESCE wrapper.
const COST_EXPR =
  /(input_tokens|output_tokens)\s*\/\s*(\d[\d_]*(?:\.\d+)?)\s*\)?\s*\*\s*(?:COALESCE\s*\(\s*)?[a-z]?\.?cost_per_1k_(input|output)/gi;

describe('cost arithmetic uses a single, correct scale', () => {
  const files = sourceFiles(join(ROOT, 'src')).filter(f => !f.endsWith('cost-divisor.test.ts'));

  it('every token/rate expression divides by 1e6, never 1e3', () => {
    const offenders: string[] = [];

    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(COST_EXPR)) {
        const divisor = Number(m[2].replace(/_/g, ''));
        if (divisor !== 1000000) {
          const line = src.slice(0, m.index).split('\n').length;
          offenders.push(`${f.replace(ROOT + '/', '')}:${line} divides by ${divisor}`);
        }
      }
    }

    assert.deepStrictEqual(
      offenders, [],
      'cost_per_1k_* holds USD per MILLION tokens despite its name. These sites ' +
      'use a different divisor and will misreport by that factor:\n  ' +
      offenders.join('\n  ')
    );
  });

  it('the regex actually matches the real cost queries (guards against a silent no-op)', () => {
    // If a refactor changes the shape of these expressions, the test above would
    // pass by matching nothing. Pin a floor so the guard cannot go blind.
    let matches = 0;
    for (const f of files) {
      matches += [...readFileSync(f, 'utf8').matchAll(COST_EXPR)].length;
    }
    assert.ok(
      matches >= 8,
      `expected to find at least 8 cost expressions, found ${matches} — the ` +
      `detector has probably stopped matching and is silently passing`
    );
  });

  it('the misnomer is documented where the columns are declared', () => {
    // The name is the whole cause. If someone deletes the warning, the next
    // reader has nothing to go on.
    const catalog = readFileSync(join(ROOT, 'src/system/model-catalog.ts'), 'utf8');
    const decl = catalog.indexOf('cost_per_1k_input:');
    assert.ok(decl > 0, 'cost_per_1k_input declaration not found');
    const preamble = catalog.slice(Math.max(0, decl - 600), decl);
    assert.match(
      preamble, /per MILLION/i,
      'the per-million convention must stay documented at the declaration'
    );
  });
});
