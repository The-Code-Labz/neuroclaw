// Self-contained tests for tool-drift-sniffer. Run with:
//   npx tsx --test src/system/tool-drift-sniffer.test.ts
//
// These exist because the detector's whole job is catching a failure that is
// invisible by construction — so a regression here is also invisible. The
// false-positive block matters as much as the detection block: the module
// docstring warns that a noisy alarm trains everyone to ignore it, and wiring
// this into finalizeBackboneTurn turned previously-free false positives real.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectToolCallDrift } from './tool-drift-sniffer';

const drifted = (s: string, n = 0) => detectToolCallDrift(s, n).drifted;

// ── Detection: shapes that MUST be caught ────────────────────────────────────

test('falcon-h1-3b reversed-key bare JSON (the live 2026-09-24 miss)', () => {
  // Measured verbatim off bumblebee/falcon-h1-3b. The original patterns
  // required `name` BEFORE `arguments`, so this returned drifted:false and the
  // prose shipped to the user as an answer.
  const r = detectToolCallDrift('Sure thing.\n{"arguments": {"city": "Paris"}, "name": "get_current_weather"}', 0);
  assert.equal(r.drifted, true);
  assert.ok(r.pattern?.endsWith('_rev'), `expected a *_rev pattern, got ${r.pattern}`);
});

test('normal-order bare JSON call', () => {
  assert.equal(drifted('{"name": "get_current_weather", "arguments": {"city": "Paris"}}'), true);
});

test('fenced JSON call, both key orders', () => {
  assert.equal(drifted('```json\n{"name":"get_weather","arguments":{"city":"Paris"}}\n```'), true);
  assert.equal(drifted('```json\n{"arguments":{"city":"Paris"},"name":"get_weather"}\n```'), true);
});

test('qwen/hermes XML tool_call', () => {
  assert.equal(drifted('<tool_call>{"name":"x","arguments":{}}</tool_call>'), true);
});

test('llama python_tag', () => {
  assert.equal(drifted('<|python_tag|>get_weather(city="Paris")'), true);
});

// ── Non-detection: shapes that must NOT be flagged ───────────────────────────

test('a real tool call suppresses the check entirely', () => {
  // An agent explaining this very bug while also calling a tool is not drifting,
  // and flagging it would teach everyone to ignore the alarm.
  assert.equal(drifted('I look for <tool_call> blocks to spot drift.', 2), false);
  assert.equal(drifted('{"name":"x","arguments":{"a":1}}', 1), false);
});

test('empty / null content', () => {
  assert.equal(drifted(''), false);
  assert.equal(detectToolCallDrift(null, 0).drifted, false);
  assert.equal(detectToolCallDrift(undefined, 0).drifted, false);
});

test('gemma-3-4b tool-BLIND output is not drift', () => {
  // Different failure, different remediation: blind means the model never saw
  // the tools array; drift means it saw them and mis-emitted. Conflating them
  // sends the router down the wrong path.
  assert.equal(drifted("Please provide me with the tool you'd like me to use!"), false);
});

test('ordinary prose', () => {
  assert.equal(drifted('The weather in Paris is currently 14C and overcast.'), false);
  assert.equal(drifted('Check the tool name and the arguments you passed.'), false);
});

test('value-shape guard: arguments must open an object or string', () => {
  // Regression caught by self-audit 2026-09-24. Loosening key-order distance
  // also let plain data dicts through; the old strict brace-adjacency had been
  // the only thing excluding them.
  assert.equal(drifted('The row was {"id": 7, "name": "alice", "parameters": null} in the dump.'), false);
  assert.equal(drifted('{"id":1,"name":"bob","arguments":42}'), false);
});

test('value-shape guard: name must be a quoted scalar', () => {
  // A JSON-Schema doc has `"name": {"type":"string"}` — name's VALUE is an
  // object, so it is not a call. This was a PRE-EXISTING false positive.
  assert.equal(drifted('```json\n{"title":"ToolSpec","properties":{"name":{"type":"string"},"parameters":{"type":"object"}}}\n```'), false);
});

test('ASAGI review cases: array-valued arguments are not calls', () => {
  // From the 2026-09-24 review. A real call\'s arguments is an object or a
  // JSON-encoded string, never a bare array.
  assert.equal(drifted('{"arguments":["-la","/tmp"],"name":"ls"}'), false);
  assert.equal(drifted('{"id":42,"arguments":["x"],"status":"queued","name":"nightly-backup"}'), false);
});

test('package.json excerpt', () => {
  assert.equal(drifted('```json\n{"name": "neuroclaw", "version": "1.2.1"}\n```'), false);
});

test('distant unrelated JSON is not stitched into a match', () => {
  // The {0,400} bound exists so two unrelated blobs in one long reply cannot
  // be combined into a phantom call.
  assert.equal(drifted('{"name": "alice"}' + ' filler.'.repeat(120) + '{"arguments": {"x":1}}'), false);
});

// ── Residual FPs without the tool list, and the gate that removes them ───────
// Structurally identical to a real call; no regex can separate them. Pinned so
// that if the behaviour changes, the docstring is forced to change with it.

test('WITHOUT tool names: call-shaped JSON quoted in prose still flags', () => {
  const mcpConfig  = '```json\n{"mcpServers":{"blender":{"name":"blender","parameters":{"port":9876}}}}\n```';
  const toolResult = 'The result came back as {"name": "Paris", "parameters": {"lat": 48.85}} — the city record.';
  const asagiC3    = '{"arguments":{"retries":3,"timeout":30},"name":"healthcheck-worker"}';
  assert.equal(drifted(mcpConfig), true, 'residual FP changed — update the docstring');
  assert.equal(drifted(toolResult), true, 'residual FP changed — update the docstring');
  assert.equal(drifted(asagiC3), true, 'residual FP changed — update the docstring');
});

// ── Name-membership gate (ASAGI review, 2026-09-24) ──────────────────────────

test('WITH tool names: those same replies are correctly cleared', () => {
  // `blender`, `Paris` and `healthcheck-worker` were never offered as tools, so
  // none of these can be a call. This removes the residual class wholesale.
  const names = ['respond', 'web_search', 'bash_run'];
  const opts  = { toolNames: names };
  assert.equal(detectToolCallDrift('```json\n{"mcpServers":{"blender":{"name":"blender","parameters":{"port":9876}}}}\n```', 0, opts).drifted, false);
  assert.equal(detectToolCallDrift('The result came back as {"name": "Paris", "parameters": {"lat": 48.85}} — the city record.', 0, opts).drifted, false);
  assert.equal(detectToolCallDrift('{"arguments":{"retries":3,"timeout":30},"name":"healthcheck-worker"}', 0, opts).drifted, false);
});

test('WITH tool names: real drift on a real tool is still caught, both orders', () => {
  const opts = { toolNames: ['respond', 'web_search'] };
  assert.equal(detectToolCallDrift('{"name":"web_search","arguments":{"query":"x"}}', 0, opts).drifted, true);
  assert.equal(detectToolCallDrift('{"arguments":{"query":"x"},"name":"web_search"}', 0, opts).drifted, true);
});

test('gate applies ONLY to JSON shapes — XML markers stay unconditional', () => {
  // `<tool_call>` appears in no ordinary data format, so it is unambiguous on
  // sight. Gating it on the name would blind us to a model inventing a tool.
  const opts = { toolNames: ['respond'] };
  assert.equal(detectToolCallDrift('<tool_call>{"name":"totally_made_up","arguments":{}}</tool_call>', 0, opts).drifted, true);
  assert.equal(detectToolCallDrift('<|python_tag|>made_up(x=1)', 0, opts).drifted, true);
});

test('gate fails OPEN — empty or absent list preserves prior behaviour', () => {
  const call = '{"name":"anything","arguments":{"a":1}}';
  assert.equal(detectToolCallDrift(call, 0).drifted, true);
  assert.equal(detectToolCallDrift(call, 0, {}).drifted, true);
  assert.equal(detectToolCallDrift(call, 0, { toolNames: [] }).drifted, true);
});

test('a non-matching JSON shape does not mask a later matching pattern', () => {
  // The gate `continue`s rather than returning, so an unknown-name JSON blob
  // earlier in the reply must not suppress genuine XML drift after it.
  const text = 'ref: {"name":"not_a_tool","arguments":{"a":1}}\n<tool_call>{"name":"respond","arguments":{}}</tool_call>';
  assert.equal(detectToolCallDrift(text, 0, { toolNames: ['respond'] }).drifted, true);
});
