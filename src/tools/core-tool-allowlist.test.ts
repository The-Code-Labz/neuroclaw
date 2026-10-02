/**
 * Per-agent core-tool allowlist — the small/local-model switch.
 *
 * TWO SUITES IN ONE FILE, DELIBERATELY:
 *   1. PURE  — the resolver's semantics, especially every fail-open path.
 *   2. WIRED — that visibleCoreTools() and buildOpenAiTools() actually honour
 *              it end-to-end against a real DB row.
 *
 * (2) exists because this codebase has shipped correct-but-unreachable code at
 * least seven times (enforceTokenBudget, detectToolCallDrift, the four local
 * tool flags, pruneAudioCache) — and `buildRetrievedOpenAiTools` was imported
 * by alfred.ts for months while resolving to `undefined`. A unit test would
 * have passed for every one of them. The payload-shrink assertion is the one
 * that would actually catch a dead wire.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import, then hard-checked: `.env` sets DB_PATH to the production database and
 * every spawned shell inherits it, so a `??` here once destroyed 2.7GB of live
 * data (see the header of dual-model-db.test.ts). Never make this conditional.
 */
process.env.DB_PATH = '/tmp/core-tool-allowlist.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `core-tool-allowlist.test: refusing to run — DB_PATH must be a /tmp/*.test.db ` +
    `throwaway, got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import {
  resolveCoreToolSelection, isCoreToolIncluded, parseToolNameList, PINNED_CORE_TOOLS,
} from './core-tool-allowlist';

// ───────────────────────── 1. PURE: resolver semantics ─────────────────────

test('null / undefined / blank allowlist ⇒ default mode (pre-feature behaviour)', () => {
  for (const raw of [null, undefined, '', '   ']) {
    const sel = resolveCoreToolSelection(raw, null);
    assert.equal(sel.mode, 'default', `raw=${JSON.stringify(raw)} must not engage the switch`);
  }
  assert.equal(resolveCoreToolSelection(null, null).reason, 'no-allowlist');
});

test('FAIL-OPEN: malformed JSON ⇒ default, never an empty tool set', () => {
  // A crippled agent with no error anywhere is strictly worse than a large
  // payload. Each of these must degrade to "not configured".
  for (const raw of ['{', 'not json', '["unterminated', 'null', '42', '"a string"', '{"a":1}']) {
    const sel = resolveCoreToolSelection(raw, null);
    assert.equal(sel.mode, 'default', `raw=${raw} must fail open`);
  }
  assert.equal(resolveCoreToolSelection('{', null).reason, 'malformed-allowlist');
  assert.equal(resolveCoreToolSelection('{"a":1}', null).reason, 'malformed-allowlist');
});

test('FAIL-OPEN: explicit [] ⇒ default, not "pre-load nothing"', () => {
  // An empty array is far more likely a cleared form field or a serialization
  // artifact than a deliberate request for a tool-less agent.
  const sel = resolveCoreToolSelection('[]', null);
  assert.equal(sel.mode, 'default');
  assert.equal(sel.reason, 'empty-allowlist');
});

test('a configured allowlist engages, and carries exactly the listed names', () => {
  const sel = resolveCoreToolSelection('["web_search","write_note"]', null);
  assert.equal(sel.mode, 'allowlist');
  assert.equal(sel.reason, 'configured');
  assert.ok(sel.allow.has('web_search'));
  assert.ok(sel.allow.has('write_note'));
  assert.ok(!sel.allow.has('bash_run'), 'unlisted tools must not be pre-loaded');
});

test('`respond` is PINNED — present even when the owner omits it', () => {
  // Without respond the agent produces no reply at all, and nothing reports
  // why. No configuration may express that.
  const sel = resolveCoreToolSelection('["web_search"]', null);
  assert.ok(sel.allow.has('respond'), 'respond must survive any allowlist');
  for (const pinned of PINNED_CORE_TOOLS) assert.ok(sel.allow.has(pinned));
});

test('extra_core_tools is unioned in — every name an owner wrote down appears', () => {
  const sel = resolveCoreToolSelection('["web_search"]', '["voidai_image"]');
  assert.ok(sel.allow.has('web_search'), 'from allowlist');
  assert.ok(sel.allow.has('voidai_image'), 'from extra_core_tools');
  assert.ok(sel.allow.has('respond'), 'pinned');
});

test('a malformed extra_core_tools cannot break a valid allowlist', () => {
  const sel = resolveCoreToolSelection('["web_search"]', '{broken');
  assert.equal(sel.mode, 'allowlist');
  assert.ok(sel.allow.has('web_search'));
});

test('parseToolNameList drops junk members but keeps the valid rest', () => {
  // One bad element shouldn't discard an otherwise usable allowlist.
  const set = parseToolNameList('["web_search", 42, null, "  ", "write_note"]');
  assert.deepEqual([...(set ?? [])].sort(), ['web_search', 'write_note']);
});

test('isCoreToolIncluded — default mode preserves core||extra exactly', () => {
  const sel = resolveCoreToolSelection(null, null);
  assert.equal(isCoreToolIncluded('a', true,  false, sel), true,  'core tool included');
  assert.equal(isCoreToolIncluded('b', false, true,  sel), true,  'extra-core elevated');
  assert.equal(isCoreToolIncluded('c', false, false, sel), false, 'neither excluded');
});

test('isCoreToolIncluded — allowlist mode ignores the registry `core` flag', () => {
  const sel = resolveCoreToolSelection('["kept","elevated_noncore"]', null);
  assert.equal(isCoreToolIncluded('kept', true, false, sel), true);
  // A core tool NOT listed is dropped — that is the whole point of the switch.
  assert.equal(isCoreToolIncluded('dropped_core', true, false, sel), false);
  // A NON-core tool that IS listed is pre-loaded: the allowlist both restricts
  // and elevates, so an owner never lists a tool and finds it missing.
  assert.equal(isCoreToolIncluded('elevated_noncore', false, false, sel), true);
});

// ───────────────── 2. WIRED: real DB row → real tool payload ───────────────

type DbMod = typeof import('../db');
type RegMod = typeof import('./registry');
type AdapterMod = typeof import('./adapters/openai');

let db: DbMod;
let reg: RegMod;
let adapter: AdapterMod;
let agentId: string;

before(async () => {
  for (const f of ['', '-wal', '-shm']) {
    try { unlinkSync(`${process.env.DB_PATH}${f}`); } catch { /* fresh anyway */ }
  }
  db = await import('../db');
  db.getDb().pragma('foreign_keys = OFF');
  reg = await import('./registry');
  adapter = await import('./adapters/openai');
  agentId = db.createAgentRecord(`CoreAllowlistTest-${Date.now()}`, { provider: 'anthropic' }).id;
});

test('WIRED: migration adds core_tools_allowlist', () => {
  const cols = (db.getDb().prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>)
    .map(c => c.name);
  assert.ok(cols.includes('core_tools_allowlist'), 'column missing — switch is unreachable');
});

test('WIRED: a new agent defaults to NULL — no backfill, no behaviour change', () => {
  const r = db.getDb().prepare('SELECT core_tools_allowlist FROM agents WHERE id = ?')
    .get(agentId) as { core_tools_allowlist: string | null };
  assert.equal(r.core_tools_allowlist, null);
});

test('WIRED: NULL ⇒ the full core set, byte-identical to pre-feature behaviour', () => {
  const baseline = reg.visibleCoreTools({ agentId });
  // A real deployment has dozens of core tools; if this is tiny the switch has
  // engaged when it must not have.
  assert.ok(baseline.length > 5, `expected the full core set, got ${baseline.length}`);
  assert.ok(baseline.some(t => t.name === 'respond'), 'respond is core');
});

test('WIRED: setting an allowlist actually SHRINKS the live payload', () => {
  const before = reg.visibleCoreTools({ agentId }).length;
  db.updateAgentRecord(agentId, { core_tools_allowlist: ['web_search'] });
  const after = reg.visibleCoreTools({ agentId });
  const names = after.map(t => t.name).sort();

  assert.ok(after.length < before, `payload must shrink: ${before} -> ${after.length}`);
  assert.ok(names.includes('web_search'), 'the listed tool must be present');
  assert.ok(names.includes('respond'), 'respond must be pinned in, even unlisted');
  // Nothing beyond {listed} ∪ {pinned} may survive.
  assert.deepEqual(names, ['respond', 'web_search'].sort(),
    `unexpected extras survived: ${names.join(',')}`);
});

test('WIRED: capability is PRESERVED — meta-tools still ship alongside the shrunk set', async () => {
  // This is the safety property the whole design rests on. An omitted tool must
  // still be REACHABLE via search_tools -> call_tool, costing one extra turn
  // rather than the capability. If meta-tools were ever filtered by the
  // allowlist, the switch would silently amputate the agent.
  const tools = adapter.buildOpenAiTools({ agentId });
  const names = tools.map(t => t.function.name);
  assert.ok(names.includes('search_tools'), 'search_tools must always ship');
  assert.ok(names.includes('call_tool'), 'call_tool must always ship');
  assert.ok(names.includes('respond'), 'respond must always ship');
  assert.ok(!names.includes('bash_run'), 'an unlisted tool should not be pre-loaded');
});

test('WIRED: extra_core_tools still elevates while an allowlist is active', () => {
  // estimate_text_fit is a real NON-core, UNGATED registry tool — so if it
  // appears, elevation genuinely happened rather than it having been core all
  // along. (Note: search_tools/get_tool_schema/call_tool are meta-tools and
  // live outside the registry entirely, which is why no allowlist can touch
  // them — see the capability-preserved test below.)
  db.updateAgentRecord(agentId, { extra_core_tools: ['estimate_text_fit'] });
  const names = reg.visibleCoreTools({ agentId }).map(t => t.name);
  assert.ok(names.includes('web_search'), 'allowlist entry kept');
  assert.ok(names.includes('estimate_text_fit'), 'extra_core_tools entry elevated');
  db.updateAgentRecord(agentId, { extra_core_tools: [] });
});

test('WIRED: FAIL-OPEN against a corrupt row written outside the API', () => {
  // Hand-edited DB, bad migration, partial write — resolution must widen back
  // to the full set rather than leave the agent with two tools and no error.
  db.getDb().prepare('UPDATE agents SET core_tools_allowlist = ? WHERE id = ?')
    .run('{not-json', agentId);
  const names = reg.visibleCoreTools({ agentId }).map(t => t.name);
  assert.ok(names.length > 5, `corrupt row must fail open, got ${names.length} tools`);
});

test('WIRED: [] through the write API normalizes to NULL (clears the switch)', () => {
  db.updateAgentRecord(agentId, { core_tools_allowlist: ['web_search'] });
  assert.equal(reg.visibleCoreTools({ agentId }).length, 2, 'precondition: switch engaged');

  db.updateAgentRecord(agentId, { core_tools_allowlist: [] });
  const r = db.getDb().prepare('SELECT core_tools_allowlist FROM agents WHERE id = ?')
    .get(agentId) as { core_tools_allowlist: string | null };
  assert.equal(r.core_tools_allowlist, null, '[] must store as NULL, not "[]"');
  assert.ok(reg.visibleCoreTools({ agentId }).length > 5, 'and the full set returns');
});

test('WIRED: an unknown tool name is inert — a typo costs nothing', () => {
  db.updateAgentRecord(agentId, { core_tools_allowlist: ['web_search', 'no_such_tool_xyz'] });
  const names = reg.visibleCoreTools({ agentId }).map(t => t.name).sort();
  assert.deepEqual(names, ['respond', 'web_search'].sort());
});

test('WIRED: gates still apply — the allowlist filters, it never escalates', () => {
  // bash_run is exec-gated. Listing it for an agent without exec_enabled must
  // NOT hand it over: selection and authorization are independent layers.
  db.updateAgentRecord(agentId, { exec_enabled: false, core_tools_allowlist: ['bash_run', 'web_search'] });
  const names = reg.visibleCoreTools({ agentId }).map(t => t.name);
  assert.ok(!names.includes('bash_run'), 'allowlist must not bypass a gate');
  assert.ok(names.includes('web_search'), 'ungated listed tool still present');
});
