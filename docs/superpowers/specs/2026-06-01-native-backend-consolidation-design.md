# Native Backend Consolidation — Design

**Date:** 2026-06-01
**Status:** Revised after code review — architecture approved; ready for implementation planning
**Author:** brainstormed with Claude
**Scope:** The provider / SDK / tools / skills / agent-flow layer of NeuroClaw

**Review corrections applied (2026-06-01):** (1) `http-mcp.ts` Streamable-HTTP MCP server already
exists — Phase 1 hardens it, not builds it. (2) `@openai/agents` is a new, uninstalled dependency —
Phase 3 starts with install + audit (gated by V1). (3) The VoidAI machinery is two things: the
**live** inline `voidaiPeekState` sentinel in `alfred.ts` and a **separate, already-dead**
`src/providers/voidai-client.ts` — both removed. (4) The `provider==='anthropic'` dispatch guard is
already isolated; Phase 1 deletes only the body. (S1) The existing `antigravity.ts` is the `agy` CLI
relay, distinct from the Phase 5 SDK sidecar. (A1) The event contract ships as its own minimal PR.
(A2) Phase 2 is independent of Phase 1.

---

## 1. Problem

Agents that run on the **Claude CLI / Claude Agent SDK** and **Codex CLI** are reliable.
Agents that run on **VoidAI, LiteLLM, OpenRouter, Venice, Ollama, Kimi** are flaky — and the
flakiness is overwhelmingly **our code's fault**, not the providers being down.

### Root cause

There is no real provider abstraction. There is one giant in-process loop —
`chatStreamOpenAI()` in `src/agent/alfred.ts` (a 144 KB file) — that **hand-rolls an agent
loop** for every OpenAI-compatible provider. To make non-Claude models behave like Claude-style
tool-using agents, that loop accumulated a large amount of brittle, runtime, hot-path machinery:

- VoidAI error-text **sentinel peek** state machine (`voidaiPeekState`, `VOIDAI_ERROR_PEEK_LEN`, buffering the first 10 chars of every stream) — `alfred.ts:682–984`
- **6-format text-mode tool-call parser** (`parseOllamaTextToolCalls`) + a hardcoded "cap at 1 call" hack for LiteLLM-proxied Claude — `alfred.ts:2855–2973`, `1039–1041`
- Per-provider **request param stripping** (`stream_options`, `tools` for Gemini-via-VoidAI, Grok enum-with-`/` sanitization) — `alfred.ts:725–771`
- `finish_reason:stop` despite tool_calls workaround — `alfred.ts:1056–1057`
- A second, **already-dead** circuit-breaker implementation (`src/providers/voidai-client.ts`, zero
  live imports) duplicating the inline VoidAI logic — confusing dead weight to remove
- Fallback logic scattered across 3+ sites (`alfred.ts:800–862`, `991–1021`, `openai-client.ts:9–29`)

In short: **we translate every provider into Claude's shape at runtime**, and that translation
sits on the per-token / per-tool-call hot path where any provider quirk breaks it.

The reliable providers don't have any of this complexity because the **agent loop is owned by a
mature external SDK** (Claude Agent SDK, Codex), not re-implemented by us.

### Secondary findings (from the audit)

- **Redundant Anthropic SDK chat backend.** The raw `@anthropic-ai/sdk` chat path
  (`chatStreamAnthropic` body, `alfred.ts:1303–1394+`) only runs under `CLAUDE_BACKEND=anthropic-api`.
  With the default `claude-cli` backend it is dead. Same for the SDK-based heartbeat ping
  (`heartbeat.ts:102`) and model-catalog list (`model-catalog.ts:250`) — both need an API key and
  are throttled under subscription auth.
- The npm package `@anthropic-ai/sdk` **cannot** be removed — it is a transitive dependency of
  `@anthropic-ai/claude-agent-sdk` (`^0.81.0`) and `prompt-cache.ts` uses its types. Only the
  redundant *code paths* can go.
- **`getAnthropicAuthStatus()`** (reads `~/.claude/.credentials.json` for dashboard/doctor) is
  genuinely useful in CLI mode — **keep it** (and it can be rewritten to read the JSON directly,
  dropping its SDK dependency).
- Stale `.bak` files (`alfred.ts.bak`, `.bak3`, `.token-guard.bak`, `.bak_sentinel_audit`) inflate
  every search and should be deleted.

---

## 2. Goal

Stop translating providers into Claude's shape at runtime. Instead, **let each model family run on
its own native agent SDK**, and move the only translation we keep — exposing our capabilities and
normalizing events — to the **wiring layer**, where it is done once and cannot break mid-stream.

Non-goals are listed in §9.

---

## 3. Target architecture

```
   Unified capability registry  (tools + skills)              ← add a capability ONCE
            │  OUTBOUND: exposed as ONE MCP server (Streamable HTTP) + skills via system prompt
     ┌──────┼───────────────────────────┐
     ▼      ▼                            ▼
 Claude Agent SDK   OpenAI Agents SDK    Antigravity SDK
 (TS)               (TS)                 (Python sidecar, MCP-native)
 Claude models      OpenAI + OpenAI-      Gemini / Google models
                    compatible proxies:   (native agent loop +
                    void, openrouter,     multimodal)
                    litellm, venice, kimi
     │      │                            │
     └──────┴──────────────┬─────────────┘
                           ▼  INBOUND: each SDK's native events → ONE internal event type → SSE/CLI
   Black-box relay agents:  codex CLI · opencode CLI · antigravity `agy` CLI   (own everything; relay only)

   raw OpenAI SDK ──→ embeddings + background utility + image      (shared infra, backend-agnostic)
```

### Two kinds of backend

1. **"My-loop" backbones** — run *our* tool registry + skills via a native agent SDK that owns the
   loop. There are three, and all three are **MCP-native**, which is what makes "add once → fans out
   to all" possible:
   - **Claude Agent SDK** (TS) — Claude models. *Already in place* (`src/providers/claude-cli.ts`).
   - **OpenAI Agents SDK** (`@openai/agents`, TS) — OpenAI **and any OpenAI-compatible** model
     (void, openrouter, litellm, venice, kimi). *New — **not currently installed** (absent from
     `package.json` and `node_modules`); Phase 3 begins with `npm install @openai/agents` + a
     dependency-tree audit.* Replaces `chatStreamOpenAI`.
   - **Antigravity SDK** (`google-antigravity`, Python) — Gemini / Google models. *New, runs as a
     Python sidecar* (see §6). Native home for Gemini; gets Google's own runtime + multimodal.

2. **"Their-loop" black-box relay agents** — other people's agents we drive as subprocesses; they
   bring their own tools/loop and we just relay output. **Codex CLI, OpenCode CLI, Antigravity `agy`
   CLI** stay exactly as they are today. They are *not* peers of the SDK backbones and do not consume
   our registry.

   > **Scope clarity (do not confuse these):** the existing `src/providers/antigravity.ts`
   > (`chatStreamAntigravityCli`) is the **`agy` CLI relay** — a black-box relay agent that stays
   > as-is. The Phase 5 Antigravity **SDK** backbone is an **entirely new service** (e.g.
   > `pydantic-agents/antigravity-sidecar/`), separate from the CLI relay. Do **not** modify
   > `antigravity.ts` as part of Phase 5.

### The translation layer is bidirectional

This is the heart of the design. "Translation" stops being a runtime hot-path activity and becomes
two well-defined, do-it-once boundaries:

- **Outbound (capabilities → backends).** One source of truth (`src/tools/registry.ts`), exposed:
  - **Tools** → as **one MCP server** (Streamable HTTP). Every my-loop backbone *mounts the same
    server*. Add a tool once → all three see it. No per-backend hand-coding. **This adapter already
    exists**: `src/tools/adapters/http-mcp.ts` serves the unified registry over
    `StreamableHTTPServerTransport`, mounted at `/mcp` (bearer-auth via `DASHBOARD_TOKEN`). It is a
    *separate* implementation from the in-process Claude SDK adapter
    (`tools/adapters/claude-sdk.ts`, `createSdkMcpServer`). Phase 1 **validates and hardens the
    existing `http-mcp.ts`** for the OpenAI Agents SDK + Antigravity sidecar — it does not build it
    from scratch.
  - **Skills** → injected into the **system prompt** (all three SDKs accept a system prompt).
  - **Memory + embeddings** are **NOT** part of the fan-out. They are shared infrastructure on the
    raw OpenAI SDK, called identically regardless of which backbone an agent runs on.

- **Inbound (backend events → UI).** Each SDK emits a different event shape (Claude `SDKMessage`,
  OpenAI Agents SDK run events, Antigravity sidecar stream over HTTP, CLI stdout text/JSONL). Define
  **one internal event type** that every backend adapter maps into; the SSE layer and CLI consume
  only that type. Contract (borrowed from OpenClaw's stream contract):
  - adapters **never throw mid-stream** — failures are emitted as a typed `error` event;
  - every stream terminates with exactly one `done` or `error`;
  - partial output is preserved on error (no silent discard).

  With this contract, adding a backend = "write one adapter that maps its events to the internal
  type." Nothing downstream changes.

### Error classification + fallback (ported patterns)

A single `classifyProviderError(err, backend)` module (Hermes `error_classifier.py` pattern) returns
a structured result instead of string-guessing:

```ts
type FailoverReason =
  | 'auth' | 'auth_permanent' | 'billing' | 'rate_limit'
  | 'overloaded' | 'server_error' | 'timeout'
  | 'context_overflow' | 'content_blocked' | 'model_not_found' | 'unknown';

interface ClassifiedError {
  reason: FailoverReason;
  retryable: boolean;
  shouldCompress: boolean;       // context_overflow
  shouldFallback: boolean;       // try next backbone
}
```

Backed by:
- **Jittered exponential backoff** (Hermes `retry_utils.py`) to avoid thundering-herd retries.
- **One ordered fallback chain**, CLI/SDK-backbones first (they're reliable), instead of the current
  3-site scatter. Fallback decisions consult `ClassifiedError.shouldFallback` only — no more sentinel
  peeking.

This deletes: the sentinel peek, the 6-format text parser, the per-provider param stripping, and the
in-memory circuit breaker (replaced by classifier + backoff at the backbone boundary).

---

## 4. Components and boundaries

| Component | Responsibility | Depends on | New/Existing |
|---|---|---|---|
| `registry.ts` (tools) | Single source of truth for tools | — | Existing |
| Skills loader | Single source of truth for skills (system-prompt) | registry | Existing |
| **MCP fan-out server** | Expose registry as one Streamable-HTTP MCP server all backbones mount | registry | **Already exists** (`tools/adapters/http-mcp.ts`) — validate/harden, not build |
| **Internal event type + contract** | One event shape all backends normalize into; never-throw, single-terminator | — | **New** |
| **Claude backbone adapter** | Map Claude Agent SDK events → internal type | claude-agent-sdk, MCP server | Refactor of `claude-cli.ts` |
| **OpenAI Agents backbone adapter** | Drive `@openai/agents` w/ per-baseURL client; map events → internal type | @openai/agents, MCP server | **New** (replaces `chatStreamOpenAI`) |
| **Antigravity sidecar + bridge** | Python `google-antigravity` agent over HTTP/MCP; TS bridge maps events → internal type | google-antigravity (py), MCP server | **New** (pattern from `pydantic-agents/`) |
| **Error classifier** | `err → ClassifiedError` | — | **New** |
| **Backoff + fallback chain** | retry / rotate / fall to next backbone | classifier | **New** (consolidates 3 sites) |
| Embeddings / background / image | Raw OpenAI SDK, backend-agnostic | openai SDK | Existing — **kept** |
| `getAnthropicAuthStatus()` | Read credentials.json for dashboard/doctor | — | **Kept** (drop SDK dep) |

**Boundary test:** adding a new model → pick its family → it rides the existing backbone for that
family with zero loop code. Adding a new tool → register once → all backbones see it via MCP.

---

## 5. What is deleted / demoted / kept

**Deleted**
- `chatStreamOpenAI()` and its hot-path machinery (the **live** inline `voidaiPeekState` sentinel +
  text-tool parser + param stripping + finish_reason workaround, all in `alfred.ts`) — replaced by
  the OpenAI Agents SDK backbone.
- The redundant Anthropic SDK **chat** backend — delete the **body** of `chatStreamAnthropic`
  (`alfred.ts:1303+`). The dispatch guard `if (agentRecord?.provider === 'anthropic')`
  (`alfred.ts:2381`) **already isolates** this path, so Phase 1 just points it at the Claude
  backbone; it does not need to change the dispatch chain.
- SDK-based heartbeat ping (`heartbeat.ts:102`) and model-catalog list (`model-catalog.ts:250`) —
  redirect through a backbone or drop.
- `src/providers/voidai-client.ts` — a separate circuit-breaker implementation
  (`voidaiChatWithRetry`, `isVoidAiCircuitOpen`, etc.) that is **already dead code** (zero live
  imports: `grep -rn "voidai-client" src/` returns nothing). Delete it outright. (Note: this is a
  *different* file from the live inline sentinel above — there are two VoidAI mechanisms, and only
  the inline one in `alfred.ts` actually runs today.)
- Stale `.bak` files (`alfred.ts.bak`, `.bak3`, `.bak_sentinel_audit`, `.token-guard.bak`, plus
  `src/tools/adapters/composio.ts.bak`, `openai.ts.bak`).

**Demoted**
- VoidAI / LiteLLM / Venice / OpenRouter / Kimi / Ollama: kept as **models on the OpenAI Agents SDK
  backbone**, behind the CLI/SDK backbones in the fallback chain. Not deleted — just no longer
  hand-rolled, and no longer default.

**Kept (unchanged or near-unchanged)**
- Claude Agent SDK path, Codex/OpenCode/Antigravity CLI relay paths.
- Raw OpenAI SDK for **embeddings, background utility, image**.
- `getAnthropicAuthStatus()`.
- The unified tool registry and skills system (generalized, not rewritten).

---

## 6. The Antigravity Python-sidecar bridge

The Antigravity SDK is **Python only** (`google-antigravity` / `antigravity-sdk-python`); NeuroClaw
is TypeScript. This is bridged with the project's **existing, proven sidecar pattern**
(`pydantic-agents/`, the `provider='mcp'` Pydantic AI bridge, perplexity-mcp, venice-mcp):

- A standalone Python process runs the Antigravity agent (`async with Agent(...)`), mounting the
  **same MCP server** the other backbones use (the SDK supports stdio / SSE / **Streamable HTTP** MCP).
- The sidecar exposes a streaming HTTP endpoint; a thin TS bridge maps its stream into the **internal
  event type** (§3 inbound contract). This is the existing `chatStreamMcp` pattern, upgraded from
  "return final text" to true streaming.
- Auth: handled by the Antigravity SDK's Google OAuth (same mechanism the `agy` binary already uses).
  Using the official SDK is the ToS-sanctioned path (the prior HTTP/OAuth approach was not).

**Pre-implementation verifications (hard gates):**

- **V1 — gates Phase 3.** Confirm `@openai/agents` `OpenAIChatCompletionsModel` accepts a custom
  OpenAI client with a custom `baseURL`, and that its MCP transport (`MCPServerStreamableHTTP`)
  interoperates with our existing `http-mcp.ts` (`StreamableHTTPServerTransport`). OpenAI's docs
  indicate both are supported; **prove it with a minimal integration test before Phase 3 commits**.
- **V2 — gates Phase 5.** Confirm `google-antigravity` exists as a pip-installable package exposing a
  streaming, MCP-native agent API. If it does not yet exist (or lacks streaming/MCP-HTTP), the
  sidecar backbone is **speculative** and Phase 5 is deferred — the `agy` CLI relay remains the
  Google path in the meantime. Also confirm whether any JS Antigravity SDK exists (default
  assumption: Python sidecar).

---

## 7. Migration plan (incremental, nothing breaks mid-flight)

Each phase is independently shippable and leaves the system working. TypeScript type-checking
(`npx tsc --noEmit`) is the correctness gate at every step (there is no test suite — see §8).

**Phase 1 and Phase 2 are independent of each other** and may run in parallel or in either order.
Phase 1 is the *contract* foundation; Phase 2 is *reliability hardening* on the existing loop. Phase 3
gates on V1; Phase 5 gates on V2 (see §6).

1. **Foundation — freeze the internal event contract (minimal PR).** Per A1, the first PR is
   deliberately tiny and reviewable in isolation:
   - `src/agent/types/backend-event.ts` — the internal event type + never-throw / single-terminator
     contract, **merged and frozen** before any backbone adapter is written.
   - Wire the *current* Claude path (`claude-cli.ts`) to emit it — one adapter, proving the contract.
   - Delete the `.bak` files.
   - `tsc --noEmit` gate. No behavior change.

   *Follow-on (separate small PRs, not gating the contract):* delete the `chatStreamAnthropic` body
   and point the existing `provider==='anthropic'` guard at the Claude backbone; rewrite
   `getAnthropicAuthStatus()` to read the credentials JSON directly (drop SDK dep); delete the dead
   `src/providers/voidai-client.ts`.
2. **Error classifier + fallback chain.** Add `classifyProviderError` + jittered backoff + one
   ordered fallback chain. Route existing providers' errors through it. Remove the **live inline**
   `voidaiPeekState` sentinel from `alfred.ts`. *Independent of Phase 1 — can ship first; it's pure
   reliability hardening on the existing loop and is lower-risk than the contract work.*
3. **OpenAI Agents SDK backbone.** **Gated on V1.** `npm install @openai/agents` + dependency audit.
   Stand up the SDK with per-baseURL clients (`OpenAIChatCompletionsModel`), mounting the existing
   `http-mcp.ts` MCP server, emitting the internal event type. Route **one** low-risk provider
   (e.g. OpenRouter) through it behind a flag. Verify, then migrate the rest
   (void/litellm/venice/kimi/ollama).
4. **Retire the hand-rolled loop.** Once all OpenAI-compat models run on the Agents SDK backbone,
   delete `chatStreamOpenAI` and the text-tool parser / param-stripping machinery.
5. **Antigravity sidecar backbone.** **Gated on V2.** Stand up the new Python sidecar
   (`pydantic-agents/antigravity-sidecar/`) + TS bridge; route Gemini/Google models to it. The
   existing `agy` CLI relay (`antigravity.ts`) is untouched and remains a separate black-box option.
6. **Cleanup.** Remove dead config toggles (`LITELLM_TEXT_TOOLS_ENABLED`, etc.), update CLAUDE.md and
   `src/agent/README.md`, update the wiki.

Phases 1–2 deliver most of the reliability win and are the safest; 3–4 deliver the structural win;
5 adds the native Gemini path.

---

## 8. Testing strategy

There is no test suite; `tsc --noEmit` is the primary gate. To make this migration safe:

- Each backbone adapter is small and isolated → add **focused unit tests for the event-normalization
  mapping** (input: a recorded backend event sequence; output: internal events). This is the highest-
  value place to add tests and is cheap because the adapters are pure mappers.
- Add unit tests for `classifyProviderError` (table of `(status, message) → ClassifiedError`).
- Manual UAT per phase: run a chat through each migrated provider and confirm streaming + a tool call
  + a forced error → fallback.
- Behind-a-flag rollout for phase 3 so the old path remains a one-env-var rollback.

---

## 9. Out of scope (YAGNI)

- Hand-driving `@google/genai`'s function-calling loop as a *separate* backbone. Gemini rides the
  Antigravity SDK. (Revisit only if a native-Gemini-only feature is required and the SDK can't reach it.)
- Removing the `@anthropic-ai/sdk` npm package (transitive dep — can't).
- Re-architecting the CLI relay agents (codex/opencode/agy) — they already work.
- Multi-instance *shared* (Redis-backed) retry/backoff state. The per-process classifier + jittered
  backoff replaces today's VoidAI circuit breaker and is sufficient now; cross-process coordination is
  a non-blocking follow-up.
- Rewriting the tool registry or skills system — only generalized, not replaced.

---

## 10. Risks & open questions

| Risk | Mitigation |
|---|---|
| `@openai/agents` doesn't cleanly support a flaky proxy's quirks | The SDK handles the *protocol* correctly (kills our code-fault errors); residual = "provider is down", which the classifier/fallback handles. **It is a new, uninstalled dependency** — V1 integration test + dependency-tree audit gate Phase 3. |
| Antigravity SDK is Python → extra deploy surface + cross-process latency | Reuse the existing sidecar pattern; latency acceptable for chat; MCP fan-out keeps tools unified. |
| No test suite → regressions during a big migration | Phased + flagged rollout; focused unit tests on the pure mapper/classifier; manual UAT per phase. |
| Event-contract mismatch across 3 SDKs | Define the internal type first (phase 1) and make every adapter conform to it before migrating traffic. |
| `chatStreamOpenAI` has undocumented behaviors relied on elsewhere | Phase 4 (deletion) only after phase 3 proves the replacement; keep old path behind a flag until then. |

**Open question for the reader:** confirm the Antigravity backbone should be a **Python sidecar over
MCP/HTTP** (the evidence-backed default), or whether a different bridge is preferred.
