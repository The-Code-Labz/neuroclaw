/**
 * Proves the tool tally the forge now reads equals the real tool-call count on
 * the claude lane, by driving the PRODUCTION event source
 * (NativeToolEventTracker) rather than restating its behaviour.
 *
 * Run:  npx tsx scripts/_prove_forge_toolcount.ts
 */
import { NativeToolEventTracker } from '../src/providers/native-tool-events';
import { admitWith } from '../src/system/skill-forge';
import type { MetaEvent } from '../src/agent/alfred';

// Same predicate as alfred.ts countMeta.
function tally(events: (MetaEvent | null)[]): number {
  let n = 0;
  for (const e of events) if (e?.type === 'mcp_call_start') n++;
  return n;
}

let failures = 0;
const check = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
};

// 1. A realistic turn: 7 distinct calls across mixed servers + native tools.
{
  const t = new NativeToolEventTracker();
  const calls: [string, string][] = [
    ['t1', 'mcp__neuroclaw__search_memory'],
    ['t2', 'Bash'],
    ['t3', 'mcp__neuroclaw__fs_read'],
    ['t4', 'Grep'],
    ['t5', 'mcp__composio__COMPOSIO_SEARCH_TOOLS'],
    ['t6', 'Read'],
    ['t7', 'mcp__neuroclaw__write_vault_note'],
  ];
  const evs = calls.map(([id, name]) => t.open(id, name));
  check('7 distinct calls -> tally 7', tally(evs), 7);
  check('mcp__neuroclaw__* is NOT skipped (would hide the most-used tools)',
    evs.filter(e => e?.type === 'mcp_call_start' && /^mcp__neuroclaw__/.test(e.tool)).length, 3);
}

// 2. Duplicate assistant block for the same tool_use_id must not double-count.
{
  const t = new NativeToolEventTracker();
  const evs = [t.open('a', 'Bash'), t.open('a', 'Bash'), t.open('b', 'Read')];
  check('duplicate tool_use_id deduped -> tally 2', tally(evs), 2);
}

// 3. Malformed events contribute nothing rather than throwing.
{
  const t = new NativeToolEventTracker();
  const evs = [t.open('', 'Bash'), t.open('x', ''), t.open('y', 'Bash')];
  check('missing id/name ignored -> tally 1', tally(evs), 1);
}

// 4. The gate consequence: the measured count clears the floor, 0 never does.
{
  const prev = { h: process.env.SKILL_FORGE_PER_HOUR_MAX, s: process.env.SKILL_FORGE_PER_SESSION_MAX };
  process.env.SKILL_FORGE_PER_HOUR_MAX = '0';
  process.env.SKILL_FORGE_PER_SESSION_MAX = '0';
  const base = { sessionId: 'prove', userText: 'u', assistantText: 'x'.repeat(4000) };
  check('real count 7 -> ADMIT', admitWith({ ...base, toolCallCount: 7 }, 0).ok, true);
  const old = admitWith({ ...base, toolCallCount: 0 }, 0);
  check('old hardcoded 0 -> DECLINE below_tool_floor', [old.ok, old.reason, old.observed], [false, 'below_tool_floor', 0]);
  if (prev.h === undefined) delete process.env.SKILL_FORGE_PER_HOUR_MAX; else process.env.SKILL_FORGE_PER_HOUR_MAX = prev.h;
  if (prev.s === undefined) delete process.env.SKILL_FORGE_PER_SESSION_MAX; else process.env.SKILL_FORGE_PER_SESSION_MAX = prev.s;
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
