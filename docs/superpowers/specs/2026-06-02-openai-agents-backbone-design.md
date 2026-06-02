# OpenAI Agents SDK Backbone — Design (Phase 3b, Slice 1)

**Date:** 2026-06-02
**Status:** Draft for review
**Scope:** First slice of Phase 3b — a provider-agnostic `@openai/agents` backbone, wired in behind a per-provider flag, with **OpenRouter** as the first provider routed through it.
**Parent:** `docs/superpowers/specs/2026-06-01-native-backend-consolidation-design.md`
**Roadmap:** `docs/superpowers/native-backend-ROADMAP.md` (Phase 3b)
**Prerequisite:** Phase 3a (zod 4) — ✅ shipped. V1 gate — ✅ passed (`scripts/phase3b-v1-spike.ts`).

---

## 1. Why

`chatStreamOpenAI()` in `src/agent/alfred.ts` (144 KB) hand-rolls the agent loop for every
OpenAI-compatible provider (void / openrouter / litellm / venice / kimi / ollama). The hot-path
translation it carries — the VoidAI sentinel-peek, a 6-format text-tool parser, per-provider
param-stripping, and three duplicated fallback sites — is exactly the fragile machinery the
native-backend migration exists to retire. The target is a single backbone, owned by a mature SDK,
that runs the turn loop for all these providers, fed by the one tool registry.

V1 verification (now passed) proved the two unknowns: `@openai/agents`' `OpenAIChatCompletionsModel`
drives a custom-`baseURL` client (any OpenAI-compatible provider), and the SDK interoperates with our
tooling. This slice builds the backbone and routes the first provider through it.

## 2. Goal

Stand up a **provider-agnostic** backbone on `@openai/agents` that runs a full agent turn (streaming
text + tool calls + tool-result loop) for any OpenAI-compatible provider, emitting the internal
`BackendEvent` contract. Wire it in **non-destructively, behind a per-provider flag**, and route
**OpenRouter** through it first. `chatStreamOpenAI` remains the default for every provider not on the
flag. No orchestration or sub-agent changes; the old loop is byte-unchanged for non-flagged providers.

## 3. Key decisions (settled in brainstorming)

- **Provider-agnostic, not OpenRouter-specific.** The backbone takes any resolved OpenAI-compatible
  client (baseURL + key) + model. void/litellm/venice/kimi/ollama/openrouter all ride the same one
  backbone. OpenRouter is just the first provider *routed* through it.
- **Incremental rollout behind a flag**, not a big-bang replacement. Providers move onto the backbone
  one at a time (validate each before the next); the old loop serves the rest. When the flag holds all
  of them, `chatStreamOpenAI` is deleted — that deletion is **Phase 4**, not here.
- **In-code tool registration** (not MCP loopback) for this in-process backbone. Reuses the registry's
  existing `buildOpenAiTools` selection + `dispatchOpenAiTool` execution. MCP-over-HTTP remains the
  proven path for the out-of-process Antigravity sidecar (Phase 5); V1b validated it as a fallback.
- **Sub-agents are unaffected.** They are NeuroClaw orchestration *above* the backbones; a sub-agent's
  turn dispatches to its model family's backbone like any top-level turn. Converging
  `sub-agent-runner.ts`'s own hand-rolled loop onto the backbone is Phase 4.
- **Provider family split.** This backbone serves the genuinely OpenAI-compatible providers
  (`openrouter`/`voidai`/`venice`/`ollama`/`hermes`/`litellm`). **Direct Kimi (`kimi-api`) and
  direct MiniMax expose Anthropic-compatible endpoints and belong on the Claude Agents SDK backbone**,
  not here — they are explicitly excluded from `OPENAI_AGENTS_PROVIDERS`. (Their LiteLLM-proxied forms
  still ride this backbone via the `litellm` key.)

## 4. Architecture

```
alfred.chatStream  ──►  chatStreamOpenAI(...)
                              │
                       resolveProviderClient(provider)   (line ~633)
                              │
                  backboneEnabled(resolver.key)?
                     ├─ yes ─► runOpenAiAgentsBackbone({client, model, history, ctx, sink})
                     │              │  @openai/agents owns the turn loop
                     │              │  in-code tools ← registry
                     │              └─ SDK events ─► BackendEvent ─► bridgeBackendEvent ─► sink
                     └─ no  ─► (existing chatStreamOpenAI body — UNCHANGED)
```

The branch is a single guarded early-return inserted right after `resolveProviderClient` returns.
Everything below it (sentinel-peek, text-parser, fallback) is untouched.

## 5. Components

| File | Responsibility | New/Modified |
|---|---|---|
| `src/agent/openai-agents-backbone.ts` | `runOpenAiAgentsBackbone(opts)` — builds the SDK model + agent, runs the streamed turn, maps SDK events → `BackendEvent` → `bridgeBackendEvent`. Pure "run one turn given history+tools, stream events" function. Calls `setTracingDisabled(true)` once at module load (**required** — without it the SDK creates OpenAI tracing spans and warns/errors with no `OPENAI_API_KEY`, which is every non-OpenAI provider). Runs with an explicit `maxTurns` bound (default the SDK's 10; documented + revisited if real turns hit it) so loop depth is deliberate. | **New** |
| `src/agent/openai-agents-tools.ts` | `buildAgentsSdkTools(ctx)` — maps `visibleCoreTools` + meta-tools onto `@openai/agents` `tool()` defs. **Schema path: JSON Schema, not Zod** — `parameters: stripSchemaMeta(z.toJSONSchema(t.schema, { target: 'draft-7' }))` with `strict: false` (the SDK bundles its own Zod and rejects our zod-4 schemas as `ZodObjectLike`; JSON-schema also matches what `buildOpenAiTools` already emits, and our tools are open-ended so non-strict is required). **Because `parameters` is JSON Schema, the SDK passes `execute` a parsed object (typed `unknown`), not a string** — so `execute: (args) => dispatchOpenAiTool(t.name, JSON.stringify(args ?? {}), ctx)` (the `JSON.stringify` is mandatory; `dispatchOpenAiTool` takes `argsStr: string`). Split out so it's independently testable. | **New** |
| `src/agent/openai-agents-events.ts` | `mapSdkEvent(sdkEvent): BackendEvent \| null` — pure translation, no I/O. (Split out for unit testing with synthetic events.) | **New** |
| `src/agent/alfred.ts` | One guarded early-return after `resolveProviderClient` (~L633) → delegate to the backbone when `backboneEnabled(resolver.key)`. | Modified (minimal) |
| `src/config.ts` | `openaiAgents.providers: string[]` getter (reads `OPENAI_AGENTS_PROVIDERS`). | Modified |

## 6. The flag

- Env: `OPENAI_AGENTS_PROVIDERS` — comma-separated `resolver.key` values. **Exact keys (verified
  against `resolveProviderClient`, alfred.ts:249):** the OpenAI-backbone-eligible set is
  `openrouter`, `voidai`, `venice`, `ollama`, `hermes`, `litellm`. **Start with `openrouter`.**
- **NOT on this backbone:** `kimi-api` (direct Kimi) and minimax-direct expose **Anthropic-compatible
  endpoints** and are slated for the **Claude Agents SDK backbone**, not this one — do not add them to
  `OPENAI_AGENTS_PROVIDERS`. (LiteLLM-proxied kimi/minimax and `ollama` ride this OpenAI backbone via
  their `litellm`/`ollama` keys.) `hermes` (Grok proxy) *is* eligible but will additionally require
  forced/required tool-use — see §10.
- `config.openaiAgents = { get providers() { return (process.env.OPENAI_AGENTS_PROVIDERS ?? '').split(',').map(s=>s.trim()).filter(Boolean); } }` — getter-based, so it hot-reloads via the existing `.env` config watcher.
- `backboneEnabled(key: string): boolean` lives in the backbone module: `config.openaiAgents.providers.includes(key)`.
- Unset/empty ⇒ backbone off everywhere (every provider uses the old loop). Default: empty.
- Rolling out the next provider = append its exact `resolver.key`. No code change.

## 7. Event mapping (`mapSdkEvent`)

`run(agent, input, { stream: true })` yields events; map to `BackendEvent`:

| SDK event | → `BackendEvent` |
|---|---|
| raw model stream — text delta | `{ kind: 'text', delta }` |
| run-item — tool call started | `{ kind: 'tool_start', tool, server: 'local' }` |
| run-item — tool call output | `{ kind: 'tool_done', tool, ok, server: 'local' }` |
| final usage (from result) | `{ kind: 'usage', inputTokens, outputTokens }` |
| run completed | `{ kind: 'done' }` |
| (thrown error, caught by runner) | `{ kind: 'error', message, retryable }` |

In-code tools have no MCP server name, so tool events carry `server: 'local'` (the `bridgeBackendEvent`
fallback is `ev.server ?? ''`; `'local'` labels them clearly vs MCP-backed tools in the UI).

Exact SDK event field names/types are pinned in the plan against `@openai/agents@0.11.6` (the V1 spike
already exercised `raw_model_stream_event` and `run_item_stream_event`; per `tool.d.ts` the run-item
names are `tool_called` → `tool_start` and `tool_output` → `tool_done`). The runner never throws
mid-stream and terminates with exactly one `done` or `error` (the `BackendEvent` contract).

## 8. Data flow & boundaries

- **History in:** the backbone receives the already-built conversation (system prompt → `instructions`;
  prior messages + new user turn → SDK `input` items). Mapping our `{role, content}` history → SDK
  input items is done in the backbone module.
- **Persistence stays out:** message persistence to SQLite + `sessionHistories` management remain in the
  existing alfred layer. The backbone only runs the turn and streams events; the caller persists the
  final assistant text exactly as it does for `chatStreamOpenAI` today.
- **Tools:** `buildAgentsSdkTools(ctx)` uses the same `ToolContext` (agentId/sessionId/onMeta/runId) the
  old loop builds, so gating and hive/run attribution are identical.

## 9. Error handling

v1 emits a `{ kind: 'error', retryable }` `BackendEvent` on failure, bridged to the `onMeta` error path
— same surface the UI already renders. Full fallback-chain consolidation (`classifyProviderError` +
`jitteredBackoff` + CLI-first ordering, Phase 2 building blocks) is later-3b / Phase-4 scope, not this
slice; OpenRouter has no special fallback today.

## 10. Provider quirks — deferred by design

The old loop's per-provider hacks (VoidAI sentinel, Grok `[TOOL_CALLS]` text parsing, Gemini-via-LiteLLM
tool-strip, Ollama retries) are **not** reimplemented here. OpenRouter is first precisely because it
emits clean structured tool calls and needs none of them. Each later provider added to the flag gets
validated and its quirks handled (or proven unnecessary) at that time. **Grok/Hermes will need
forced/required tool-use** — observed declining to invoke tools in the 2026-06-02 live test.

## 11. Testing

- **Unit — `mapSdkEvent`:** synthetic SDK events → expected `BackendEvent`s (`node:test`, no live calls).
- **Unit — `buildAgentsSdkTools`:** returns non-empty tools whose names match the registry's core+meta
  set; `execute` routes to `dispatchOpenAiTool`.
- **Regression:** existing suites + the zod snapshot gate stay green; `chatStreamOpenAI` is
  byte-unchanged for non-flagged providers (diff confined to the one early-return + new files).
- **Live smoke:** set `OPENAI_AGENTS_PROVIDERS=openrouter`, run a real turn through the dashboard —
  confirm streaming text **and** a tool call execute, and that flipping the flag off restores the old
  path. (`scripts/phase3b-v1-spike.ts` remains as the lower-level live check.)
- **`tsc --noEmit`** clean throughout.

## 12. Out of scope (this slice)

- Sub-agent convergence onto the backbone; retiring `chatStreamOpenAI` and `sub-agent-runner.ts`'s loop
  (Phase 4).
- The Claude-backbone refactor (incl. moving direct `kimi-api`/MiniMax there); the Antigravity Python
  sidecar (Phase 5).
- Full fallback-chain consolidation.
- Any OpenAI-compatible provider beyond OpenRouter — they ride this same backbone, just flagged on
  later (and validated one at a time). Direct Kimi/MiniMax are *not* in this set (Claude backbone).
- Provider-quirk handling beyond what OpenRouter needs (none).

## 13. Done criteria

- `runOpenAiAgentsBackbone` exists; with `OPENAI_AGENTS_PROVIDERS=openrouter`, an OpenRouter agent turn
  runs on the SDK backbone: streams text, executes a tool call, terminates with one `done`/`error`.
- With the flag unset, behavior is identical to today (old loop), proven by the unchanged-diff +
  green regression suites.
- `mapSdkEvent` + `buildAgentsSdkTools` unit tests pass; `tsc --noEmit` clean; zod snapshot gate green.
- Live smoke (OpenRouter, dashboard) passes: streaming + tool call.
