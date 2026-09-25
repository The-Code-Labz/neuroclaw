// Self-contained tests for tool-capability-probe. Run with:
//   npx tsx --test src/system/tool-capability-probe.test.ts
//
// The gate these assert is the one the hybrid router rests on: a tool-blind or
// drifting local model must never receive an agentic turn. `unknown` is refused
// rather than assumed capable, because the cost of being wrong is silent
// corruption and the cost of being conservative is one cloud turn.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyProbeResponse, probeToolCapability, getCachedToolCapability,
  isSafeForAgenticTurn, resetToolCapabilityCache,
} from './tool-capability-probe';

beforeEach(() => resetToolCapabilityCache());

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const clientReturning = (payload: any, counter?: { n: number }) => ({
  chat: { completions: { create: async () => { if (counter) counter.n++; return payload; } } },
});
const nativePayload = { model: 'srv-1', choices: [{ message: { tool_calls: [{ id: '1', function: { name: 'get_current_weather' } }] } }] };

// ── Classifier (fixtures captured from the live LiteLLM fleet) ────────────────

test('native: structured tool_calls present', () => {
  assert.equal(classifyProbeResponse(nativePayload).capability, 'native');
});

test('drift: falcon-h1-3b reversed-key content', () => {
  // The reversed-key shape. Before the sniffer fix this classified as `blind`,
  // which is the WRONG remediation — blind means never send tools, drift means
  // tools ARE seen but mis-emitted.
  const r = classifyProbeResponse({ choices: [{ message: {
    tool_calls: [], content: '{"arguments": {"city":"Paris"}, "name": "get_current_weather"}',
  } }] });
  assert.equal(r.capability, 'drift');
  assert.equal(r.detail, 'bare_json_call_rev');
});

test('blind: gemma-3-4b never perceives the tools array', () => {
  const r = classifyProbeResponse({ choices: [{ message: {
    content: "Please provide me with the tool you'd like me to use!",
  } }] });
  assert.equal(r.capability, 'blind');
  assert.ok(r.detail?.startsWith('Please provide'));
});

test('unknown: malformed / empty / null responses', () => {
  assert.equal(classifyProbeResponse({}).capability, 'unknown');
  assert.equal(classifyProbeResponse(null).capability, 'unknown');
  assert.equal(classifyProbeResponse({ choices: [] }).capability, 'unknown');
});

// ── Probe behaviour ──────────────────────────────────────────────────────────

test('a throwing client resolves to unknown and never throws', async () => {
  const boom = { chat: { completions: { create: async () => { throw new Error('ECONNREFUSED'); } } } };
  const r = await probeToolCapability(boom as never, 'localllm', 'flaky');
  assert.equal(r.capability, 'unknown');
  assert.match(r.detail ?? '', /ECONNREFUSED/);
});

test('failures are NOT cached — a blip must not pin a healthy model for a TTL', async () => {
  const boom = { chat: { completions: { create: async () => { throw new Error('timeout'); } } } };
  await probeToolCapability(boom as never, 'localllm', 'flaky');
  assert.equal(getCachedToolCapability('localllm', 'flaky'), null);
});

test('verdicts ARE cached, and a second probe issues no network call', async () => {
  const counter = { n: 0 };
  const c = clientReturning(nativePayload, counter);
  await probeToolCapability(c as never, 'litellm', 'cache-test');
  await probeToolCapability(c as never, 'litellm', 'cache-test');
  assert.equal(counter.n, 1);
  assert.equal(getCachedToolCapability('litellm', 'cache-test')?.capability, 'native');
});

test('force:true re-probes', async () => {
  const counter = { n: 0 };
  const c = clientReturning(nativePayload, counter);
  await probeToolCapability(c as never, 'litellm', 'cache-test');
  await probeToolCapability(c as never, 'litellm', 'cache-test', { force: true });
  assert.equal(counter.n, 2);
});

test('servedModel is recorded — makes a GGUF swap visible in logs', async () => {
  // The cache key cannot see a swap (llama-server ignores the model field), so
  // capturing what the server actually served is the only signal we get.
  const r = await probeToolCapability(clientReturning(nativePayload) as never, 'localllm', 'local');
  assert.equal(r.servedModel, 'srv-1');
});

test('probe sends a system message (ASAGI D: measure like production)', async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const spy = { chat: { completions: { create: async (b: any) => { body = b; return nativePayload; } } } };

  await probeToolCapability(spy as never, 'litellm', 'm1');
  assert.equal(body.messages[0].role, 'system', 'a bare user message measures under the wrong conditions');
  assert.equal(body.messages[1].role, 'user');
  assert.equal(body.temperature, 0, 'must be deterministic');
  assert.equal(body.tool_choice, undefined,
    'tool_choice must stay at provider default — forcing would convert a real drift into a false native');

  await probeToolCapability(spy as never, 'litellm', 'm2', { systemPrompt: 'CUSTOM PERSONA' });
  assert.equal(body.messages[0].content, 'CUSTOM PERSONA');
});

// ── The gate ─────────────────────────────────────────────────────────────────

test('GATE: only a verified-native model is safe; unknown is REFUSED', async () => {
  await probeToolCapability(clientReturning(nativePayload) as never, 'litellm', 'gpt-oss-20b');
  await probeToolCapability(clientReturning({ choices: [{ message: {
    content: "Please provide me with the tool you'd like me to use!",
  } }] }) as never, 'litellm', 'gemma-3-4b');
  await probeToolCapability(clientReturning({ choices: [{ message: {
    tool_calls: [], content: '{"arguments":{"city":"Paris"},"name":"get_current_weather"}',
  } }] }) as never, 'litellm', 'falcon-h1-3b');

  assert.equal(isSafeForAgenticTurn('litellm', 'gpt-oss-20b'),  true);
  assert.equal(isSafeForAgenticTurn('litellm', 'gemma-3-4b'),   false, 'blind must be refused');
  assert.equal(isSafeForAgenticTurn('litellm', 'falcon-h1-3b'), false, 'drift must be refused');
  assert.equal(isSafeForAgenticTurn('litellm', 'never-probed'), false, 'unknown != capable');
});

test('GATE: fail-closed while the cache is cold', () => {
  // Until something proactively probes, every model reads as unsafe. That is the
  // intended default — it degrades to cloud, never to silent corruption.
  assert.equal(isSafeForAgenticTurn('localllm', 'local'), false);
});
