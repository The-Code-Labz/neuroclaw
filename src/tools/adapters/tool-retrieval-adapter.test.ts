// buildRetrievedOpenAiTools — the fail-safe contract. Run with:
//   npx tsx --test src/tools/adapters/tool-retrieval-adapter.test.ts
//
// WHY THIS EXISTS: alfred.ts called buildRetrievedOpenAiTools from the day the
// tool-retrieval feature landed, and the function was never written. The import
// resolved to `undefined` (CommonJS returns undefined for a missing named import
// instead of failing at link time), so TOOL_RETRIEVAL_ENABLED=true turned every
// Alfred turn on the OpenAI path into "buildRetrievedOpenAiTools is not a
// function" — an agent going dark mid-turn. It sat there undetected because the
// flag is unset by default, i.e. the crash path was real but dormant.
//
// The invariant worth pinning is not "retrieval narrows correctly" — that is
// tool-retrieval.ts's own job and it is already fail-safe by construction. It is
// that this ADAPTER can never reduce capability: every failure mode must yield
// the identical full core set, and the escape-hatch meta-tools must survive any
// narrowing. A silently over-narrowed payload is the same class of bug as the
// original — the turn does not error, it just cannot do the work.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'fs';
import { join } from 'path';

const SRC = readFileSync(join(__dirname, 'openai.ts'), 'utf8');

function fnBody(name: string): string {
  const start = SRC.indexOf(`export async function ${name}`);
  assert.ok(start > 0, `${name} is not exported from openai.ts`);
  // Function ends at the next top-level close-brace.
  const rest = SRC.slice(start);
  const end = rest.indexOf('\n}\n');
  assert.ok(end > 0, `could not delimit ${name}`);
  return rest.slice(0, end + 3);
}

describe('buildRetrievedOpenAiTools exists and is wired', () => {
  it('is exported — the original bug was that it simply was not', () => {
    assert.match(SRC, /export async function buildRetrievedOpenAiTools/);
  });

  it('alfred imports it from this module', () => {
    const alfred = readFileSync(join(__dirname, '../../agent/alfred.ts'), 'utf8');
    const imp = alfred.match(/import \{([^}]*)\} from '\.\.\/tools\/adapters\/openai'/);
    assert.ok(imp, 'alfred no longer imports from adapters/openai');
    assert.ok(
      imp[1].includes('buildRetrievedOpenAiTools'),
      'alfred imports a name this module does not export — the original defect'
    );
  });

  it('every name alfred imports from this module is actually exported', () => {
    // Generalises the bug: any future phantom import is caught, not just this one.
    const alfred = readFileSync(join(__dirname, '../../agent/alfred.ts'), 'utf8');
    const imp = alfred.match(/import \{([^}]*)\} from '\.\.\/tools\/adapters\/openai'/);
    assert.ok(imp);
    const names = imp[1].split(',').map(s => s.trim().split(/\s+as\s+/)[0]).filter(Boolean);
    const missing = names.filter(n => !new RegExp(`export (async )?function ${n}\\b`).test(SRC));
    assert.deepStrictEqual(missing, [], `alfred imports non-existent exports: ${missing.join(', ')}`);
  });
});

describe('fail-safe contract: retrieval can shrink payload, never capability', () => {
  const body = fnBody('buildRetrievedOpenAiTools');

  it('computes the full core set before attempting retrieval', () => {
    // The fallback must exist before anything can fail.
    const fullAt = body.indexOf('buildOpenAiTools(ctx)');
    const retrieveAt = body.indexOf('retrieveTools(');
    assert.ok(fullAt > 0, 'never builds the full core set');
    assert.ok(retrieveAt > fullAt, 'attempts retrieval before the fallback exists');
  });

  it('returns the full set when retrieveTools reports retrieved:false', () => {
    assert.match(
      body, /if\s*\(\s*!\s*outcome\.retrieved\s*\)\s*return full/,
      'must honour retrieved:false by shipping the full core set'
    );
  });

  it('is wrapped in try/catch that also falls back to the full set', () => {
    assert.match(body, /catch\s*\(/, 'no catch — a throw would propagate and kill the turn');
    const catchBlock = body.slice(body.indexOf('catch ('));
    assert.match(catchBlock, /return full/, 'catch path must return the full core set');
  });

  it('never ships meta-tools alone (that would be a capability cut)', () => {
    assert.match(
      body, /kept\.length === 0[\s\S]{0,300}return full/,
      'an empty retrieval result must fall back, not ship meta-tools alone'
    );
  });

  it('appends meta-tools to the narrowed set — they are the escape hatch', () => {
    assert.match(
      body, /return \[\s*\.\.\.kept\s*,\s*\.\.\.meta\s*\]/,
      'narrowed payload must still carry search_tools/call_tool'
    );
  });

  it('excludes meta-tools from scoring so they cannot crowd out real results', () => {
    assert.match(
      body, /filter\(\s*t\s*=>\s*!\s*META_TOOL_NAMES\.has/,
      'meta-tools ship unconditionally; scoring them wastes candidate slots'
    );
  });
});
