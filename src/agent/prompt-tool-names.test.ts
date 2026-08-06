/**
 * Guard: every tool name referenced in an agent-facing prompt fragment must be a
 * REAL registered tool id.
 *
 * Why this exists — a real incident:
 *   RESEARCH_DISCIPLINE named `perplexity_search`, `crawl4ai`, `gemini_web` and
 *   `browser_agent`. None of those are registered ids. MCP-backed tools are
 *   registered as `mcp__<server>__<tool>` (see mcp-registry-adapter.ts), so a
 *   model dutifully following the ladder reached for a tool that did not exist,
 *   got an unknown-tool error, and concluded the entire capability was
 *   unavailable. That surfaced to users as "web search came back completely
 *   empty" on topics that were the first organic search result.
 *
 *   The same fragment also told MAIN agents to use `search_tools`, which is a
 *   sub-agent-only meta-tool absent from a main agent's list.
 *
 * A prompt that names a non-existent tool is worse than one that names none: it
 * actively teaches the model a false capability map. This test makes that
 * un-shippable.
 *
 * Run: npm run test:prompt-tools
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { getAllTools } from '../tools/registry.js';
import { getMcpRegistryTools } from '../tools/adapters/mcp-registry-adapter.js';

/**
 * Meta-tools are only offered to sub-agents (see visibleCoreTools). They are NOT
 * in a main agent's list, so a fragment shared by both planes must not instruct
 * a main agent to call them as its primary route.
 */
const SUB_AGENT_ONLY_META = new Set(['search_tools', 'get_tool_schema', 'call_tool']);

/**
 * Backticked words that look like identifiers but are prose, JSON keys, provider
 * names, or wire-format literals rather than tool ids. Kept explicit so a genuine
 * new tool-name typo cannot hide behind a broad regex.
 */
const NOT_TOOL_NAMES = new Set([
  // JSON / wire-format keys and enum values
  'enum', 'tool', 'tool_use', 'tool_result', 'user', 'signal', 'attachments',
  'query', 'scripts', 'stable', 'context', 'volatile',
  // provider / product / protocol names
  'litellm', 'claude', 'codex', 'opencode', 'sftp',
]);

/** Fragment files whose strings reach a live model. */
const PROMPT_FILES = [
  'src/agent/prompt-fragments.ts',
  'src/agent/alfred.ts',
  'src/agent/sub-agent-runner.ts',
  'src/agent/prompt-builder.ts',
];

/** Strip block comments + line comments so doc-comments may discuss dead names. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** Backticked snake_case / mcp__ identifiers — the shape a tool id takes. */
const IDENT_RE = /`([a-z][a-z0-9_]{3,}(?:__[a-z0-9_]+)*)`/g;

test('prompt fragments only name real registered tool ids', async () => {
  const known = new Set<string>([
    ...getAllTools().map((t) => t.name),
    ...(await getMcpRegistryTools()).map((t: { name: string }) => t.name),
  ]);
  assert.ok(known.size > 50, `registry looks empty (${known.size}) — test cannot validate`);

  const bad: string[] = [];
  for (const file of PROMPT_FILES) {
    if (!existsSync(file)) continue;
    const body = stripComments(readFileSync(file, 'utf8'));
    for (const m of body.matchAll(IDENT_RE)) {
      const name = m[1];
      if (known.has(name)) continue;
      if (SUB_AGENT_ONLY_META.has(name)) continue; // checked separately below
      if (NOT_TOOL_NAMES.has(name)) continue;
      bad.push(`${file}: \`${name}\``);
    }
  }

  assert.deepEqual(
    bad,
    [],
    'Prompt fragment(s) reference tool names that are NOT registered.\n' +
      'MCP tools are registered as mcp__<server>__<tool>, not by bare server name.\n' +
      'Either fix the name, or add it to NOT_TOOL_NAMES if it is prose:\n  ' +
      bad.join('\n  '),
  );
});

test('MCP research ladder names resolve to real mcp__ ids', async () => {
  const mcp = new Set((await getMcpRegistryTools()).map((t: { name: string }) => t.name));
  const { RESEARCH_DISCIPLINE } = await import('./prompt-fragments.js');

  // Every mcp__ name the ladder advertises must exist right now.
  const named = [...RESEARCH_DISCIPLINE.matchAll(/`(mcp__[a-z0-9_]+)`/g)].map((m) => m[1]);
  assert.ok(named.length >= 4, `ladder should name several mcp tools, found ${named.length}`);
  for (const n of named) {
    assert.ok(mcp.has(n), `RESEARCH_DISCIPLINE names \`${n}\` which is not a registered MCP tool`);
  }
});

test('shared fragments do not route main agents through sub-agent-only meta-tools', () => {
  const body = stripComments(readFileSync('src/agent/prompt-fragments.ts', 'utf8'));
  // `call_tool` is legitimate as a documented FALLBACK ("if not in your upfront
  // list"). What must not happen is search_tools/get_tool_schema being presented
  // as the primary discovery route to agents that do not have them.
  for (const dead of ['search_tools', 'get_tool_schema']) {
    assert.ok(
      !body.includes('`' + dead + '`'),
      `prompt-fragments.ts instructs agents to use \`${dead}\`, which main agents do not have`,
    );
  }
});
