# Native Backend Consolidation — Roadmap & Handoff

**Last updated:** 2026-06-03 (Phase 4.3 DONE — legacy `chatStreamOpenAI` loop deleted; migration effectively complete)
**Purpose:** Single source of truth for what's done and what's left across all phases of the
native-backend-consolidation migration. Read this first when resuming.

---

## The big picture (the thesis)

`alfred.ts` (144 KB) hand-rolls an agent loop for OpenAI-compatible providers (VoidAI/LiteLLM/etc.) —
the sentinel-peek, 6-format text-tool parser, and per-provider param-stripping are all runtime
hot-path translation that breaks. Reliable providers (Claude CLI, Codex) are reliable because a
mature external SDK owns the loop. **Target:** run each model family on its own native agent SDK,
all fed by ONE unified MCP tool registry, with an inbound event-normalization contract.

- **Design spec:** `docs/superpowers/specs/2026-06-01-native-backend-consolidation-design.md`
- **Two backbones consume our registry via MCP:** Claude Agent SDK (Claude), OpenAI Agents SDK
  (OpenAI + compat: void/openrouter/litellm/venice/kimi), Antigravity SDK (Gemini/Google, Python
  sidecar). Raw OpenAI SDK stays for embeddings + background utility only.

---

## Status board

| Phase | What | Status |
|---|---|---|
| **1** | Frozen `BackendEvent` contract + Claude mapper + cleanup (delete .bak / dead voidai-client.ts; retire redundant Anthropic SDK chat backend; SDK-free anthropic-auth) | ✅ **SHIPPED to main** (merged, 35 tests, tsc clean; HEAD `a3776bb`) |
| **2** | `classifyProviderError` (FailoverReason) + `jitteredBackoff` + wired into `classifyApiError` and Ollama retries | ✅ **SHIPPED to main** (same merge) |
| **3a** | **zod 3 → 4 migration** (prerequisite surfaced by Phase 3 V1 gate) | ✅ **SHIPPED to main** (2026-06-02; forced native `z.toJSONSchema` switch — `zod-to-json-schema` is dead under zod 4; 19 commits; `--no-ff` merge) |
| **3b** | OpenAI Agents SDK backbone | 🟢 **IN PROGRESS** — backbone merged; behind `OPENAI_AGENTS_PROVIDERS` flag. **Across: `openrouter`, `venice`, `voidai`, `litellm` (native-tool models only, per-model gate) — all validated live 2026-06-02.** Next: **`ollama`**, then `hermes` (forced tool-use) ← **RESUME HERE** |
| **3c** | **Two-plane pivot** — Claude Agent SDK pointed at LiteLLM's Anthropic `/v1/messages` gateway as the primary AGENTIC plane (drives ANY model via one loop); OpenAI Agents plane kept for Hermes/OpenRouter + utility | 🟢 **SHIPPED + VALIDATED** (2026-06-02) — `provider='claude-gateway'` runs the Claude SDK loop against the gateway; spike + live `gateway-demo`/gemini-2.5-flash ran a real tool loop; OAuth Claude agents unaffected. Commits `bec4c788` (spike), `a62a09b5` (integration) ← **RESUME HERE** |
| **4** | Retire `chatStreamOpenAI` + the live sentinel-peek / 6-format text parser / param-stripping | ✅ **DONE** (4.1 finalize, 4.2 sentinel guard, **4.3 legacy loop deleted** — commit `018489aa`, −888 LOC). Langfuse-for-backbone tracing is the one remaining follow-up |
| **5** | Antigravity Python sidecar backbone (Gemini/Google) | ⛔ gated on V2 (see below) |
| **6** | Cleanup: dead config toggles (`LITELLM_TEXT_TOOLS_ENABLED` etc.), CLAUDE.md, `src/agent/README.md`, wiki | ⛔ last |

---

## RESUME HERE — exact next actions

### ⭐ Architecture update (2026-06-02): the TWO-PLANE backend

The agent-SDK split is settled, and it SIMPLIFIES the remaining migration:

- **Agentic plane → Claude Agent SDK pointed at the LiteLLM Anthropic gateway** (`LITELLM_BASE_URL/v1/messages`,
  `x-api-key` auth). LiteLLM is dual-faced (any provider on the back; exposes BOTH an OpenAI endpoint AND
  an Anthropic `/v1/messages` endpoint on the front), so ONE Claude SDK loop drives ANY model family —
  LiteLLM handles all Anthropic↔OpenAI translation and buffers provider quirks. **Shipped as
  `provider='claude-gateway'`** (Phase 3c). Validated live: gemini-2.5-flash + deepseek-v4-pro ran clean
  multi-turn tool loops; the duplicate-`message_start` gotcha manifests on deepseek but the SDK parser
  tolerates it natively (no defensive code). The Claude Code params OpenRouter rejects
  (`reasoning_effort`, `context_management`) are suppressed client-side via `MAX_THINKING_TOKENS=0` +
  compaction disables (no gateway `drop_params` change needed). Dead routes to keep OFF: `openai/gpt-4.1`
  (hangs), `void/*` (unstable), `MiniMax-M2.7` (404s on `/v1/messages` — registered for chat-completions
  only). Spike: `scripts/claude-gateway-spike.ts`.
- **Utility plane → OpenAI SDK via OpenRouter** for embeddings / OCR / memory only (NOT an agent loop —
  just an API client below the tool boundary). The OpenAI Agents backbone (Phase 3b) stays for **Hermes
  (Grok)** + direct **OpenRouter** + any provider not behind the gateway.

**This does NOT discard Phase 3b** — the two planes coexist. Migrating an agent onto the gateway plane is
now just `provider='claude-gateway'` (+ a gateway model). Over time the gateway plane can absorb most
agentic traffic; Hermes/OpenRouter/utility stay on the OpenAI plane.

**OpenAI Agents plane — ✅ COMPLETE (2026-06-02):** `openrouter`, `venice`, `voidai`, `litellm`
(native-tool models via gate), `hermes`, and `ollama` — all across and validated live. Hermes was a pure flag-flip: grok-4.3
emits native `tool_calls` now (the `[TOOL_CALLS]` text parser + forced-tool-use assumptions were stale).
The ONE real Grok quirk (NOT stale): xAI 400s on `/`-containing enum values — `sanitizeToolSchemasForGrok`
relocated to `src/tools/adapters/openai.ts` (shared) and wired into the backbone via
`buildAgentsSdkTools(ctx, providerKey)`, applied only for hermes. Validated: hermes-demo tool loop +
Joker (real agent) regression-clean. Commit `150935c6`. Dashboard dropdown now lists `claude-gateway`
(commit `cb51abf6`).

**VoidAI: KEEP (decided 2026-06-02).** Not just an agent provider — `getClient()` (VoidAI) is the default
client for ~12 internal subsystems (decomposer, router, vision, workflows, sentinel, model-catalog…) AND
embeddings. Removing it is a separate deliberate cleanup (repoint the utility/embeddings client to a
stable provider first), not part of this migration.

**Ollama across (2026-06-02, pure flag-flip, zero code):** live probe of the HOSTED endpoint
(`ollama.neurolearninglabs.com/v1`, `gemma4:31b-cloud`) with the full SDK shape → HTTP 200, NO premature
close, NATIVE `tool_calls`. The legacy quirks (delete `stream_options`, `num_ctx` override, 503 retries)
are stale for this cloud endpoint (they were for vanilla *local* ollama). Validated: ollama-demo ran a
`search_memory` tool loop through the backbone with the full 17-tool registry, no truncation. (No agents
use the ollama provider, so zero blast radius. The 503-retry resilience isn't replicated on the backbone
— acceptable; add later if a real ollama agent appears.)

**✅ OpenAI Agents plane is COMPLETE — all six providers across:** `openrouter, venice, voidai, litellm
(native-tool gate), hermes, ollama`. Flag: `OPENAI_AGENTS_PROVIDERS=openrouter,venice,voidai,litellm,hermes,ollama`
(+ `OPENAI_AGENTS_LITELLM_NATIVE_MODELS=MiniMax-M2.7`).

**Phase 4 progress:**
- ✅ **4.1 finalization restored** (commit `c45e8e39`) — backbone turns now run logSpend / bumpRunTokens /
  memory ingest / SkillForge / updateUserProfile again, with REAL token usage captured from the SDK run
  state (`StreamedRunResult.state.usage`). This was a live gap: once all providers were on the backbone,
  those hooks had silently stopped for every OpenAI-plane agent. Validated (model_spend row logged).
- ✅ **4.2 200-error-sentinel guard** (commit `1e9a979b`) — backbone fails the turn (no spend/memory
  pollution) when a provider returns the `[An error occurred…` envelope as HTTP-200 content.
- ✅ **4.3 delete `chatStreamOpenAI`** — **DONE (2026-06-03, commit `018489aa`, −919/+31 LOC).** Last two
  legacy-loop agents (`LogAnalyst` gemini-2.0-flash-lite, `demo` abacus/claude-sonnet-4-6) repointed
  litellm-legacy → `claude-gateway`/`openrouter/deepseek/deepseek-v4-pro` (validated: both ran grounded
  `search_memory` tool loops). Then deleted the whole legacy while-loop + machinery: VoidAI sentinel-peek
  (`voidaiPeekState`) + retry/CLI-fallback, `parseOllamaTextToolCalls` (6-format parser) + `TextFormatToolCall`,
  per-provider param-stripping, the litellm text-mode harness (`buildTextModeToolManifest`), and the
  VoidAI→Claude/Codex fallback helpers + maps (`maxTokensForModel`, `getVoidAi{Claude,Codex}Fallback`,
  `canFallbackTo{Claude,Codex}Cli`). KEPT the backbone guard + `finalizeBackboneTurn`. Past-guard is now a
  clean safety-net error (no live agent reaches it). Re-validated live post-deletion: voidai / venice /
  hermes / litellm(MiniMax-M2.7 native gate) / ollama / openai→voidai all run grounded tool loops on the
  backbone. tsc clean; backbone unit tests pass. Unused imports (`getLangfuse`, `logToolSpan`,
  `sanitizeToolSchemasForGrok` in alfred) left for Phase 6 hygiene (harmless — `noUnusedLocals` is off).
- ⚠️ **Finding (pre-existing, NOT a 4.3 regression): some `provider='openai'` agents are mis-homed.**
  `provider='openai'` resolves to the VoidAI client (resolver default). Of the 8 active ones, **Batman +
  Felicity (`gpt-5.5`) and Rias Gremory (`gpt-5.4`)** point at **Codex-subscription-only** models VoidAI
  can't serve → VoidAI returns the `[An error occurred…]` HTTP-200 sentinel; the backbone's 4.2 guard
  fails the turn cleanly but does NOT fall back (the old voidai→Codex fallback is gone — and was already
  unreachable, since `voidai` is backbone-flagged). The 4 `claude-sonnet-4-6` ones (Akeno/Honoka/Yoimiya/
  Yukina) depend on VoidAI's intermittent Claude proxy; Asia is on `gemini-3.5-flash`. **Proper fix
  (separate cleanup, not 4.3):** move the gpt-5.x agents to `provider='codex'`, the sonnet ones to
  `provider='anthropic'`, and the gemini one to `antigravity`/gateway — i.e. their native homes rather than
  VoidAI.

**Rollout progress (2026-06-02):**
- ✅ Harley/Asuna/Cassandra Cain migrated litellm→`claude-gateway` on `openrouter/deepseek/deepseek-v4-pro`
  (validated: tool loop + persona). They're off the legacy loop.
- ⚠️ **kimi-k2.6:cloud is UNUSABLE via the gateway+Claude-SDK** — passes the `/v1/messages` agentic probe
  (HTTP 200) but the SDK returns an **empty response** (`chatStreamClaudeCli: empty response from SDK`).
  It's a reasoning model whose output comes back as thinking/reasoning content the Claude SDK doesn't
  surface as text (likely lost in LiteLLM's translation). So "200 on the probe" still ≠ "produces
  extractable text via the SDK" — a probe limitation the SDK exposes. deepseek-v4-pro + gemini-2.5-flash
  are confirmed-good via the SDK.
- The `claude-gateway` agentic gemma/grok probe gives 8 models, but kimi-k2.6 should be treated as
  text-broken for SDK use despite being in the 8.

**Still on the legacy `chatStreamOpenAI` loop (block 4.3 until moved):** `kimi-api` agents (Jarvis,
F.R.I.D.A.Y, Liese Sherlock, Jibril), plus litellm `LogAnalyst` (gemini-2.0-flash-lite) and `demo`.

**✅ Native Kimi LIVE (2026-06-02, commit `3ba28b9c` + keys):** multi-target Anthropic gateway shipped —
`provider='kimi'` drives the Claude SDK against `https://api.kimi.com/coding/v1/messages` (the
`/coding/v1/messages` route works — 200 + proper text). Validated end-to-end: `kimi-k2.6` agent ran a
`search_memory` tool loop with a proper grounded reply. **Native fixes the empty-text issue** kimi had
via the LiteLLM gateway (lossy translation). MiniMax (`provider='minimax'`,
`https://api.minimax.io/anthropic`, `MiniMax-M3`) is wired correctly but the account is **402
insufficient_balance** — needs credit. → Existing `kimi-api` agents (Jarvis/FRIDAY/Liese/Jibril) can now
migrate to `provider='kimi'`, getting them off the legacy loop.

**✅ kimi-api agents migrated (2026-06-02):** Jarvis, F.R.I.D.A.Y, Liese Sherlock, Jibril flipped
`provider: kimi-api → kimi` (kept `kimi-for-coding`, which also 200s on the native /v1/messages route).
All validated in-persona; Jarvis ran a full tool loop. They're off the legacy loop.

**Legacy `chatStreamOpenAI` loop: DELETED (Phase 4.3, commit `018489aa`).** `chatStreamOpenAI` is now just
the OpenAI Agents backbone guard + a safety-net error past it. Every agent runs on a backbone provider, a
CLI path, or a Claude SDK gateway.

**Remaining native-backend follow-ups (none block the migration — it's effectively done):**
(1) **Langfuse tracing for backbone turns** — the legacy loop owned `createChatTrace`; the backbone path
isn't traced yet. (2) **Re-home the mis-homed `provider='openai'` agents** off the VoidAI client onto their
native providers (codex / anthropic / antigravity — see the ⚠️ finding above). (3) Top up MiniMax balance →
validate `provider='minimax'`. (4) MiniMax image/speech/music as registry tools. (5) Phase 5 (Antigravity
sidecar) + Phase 6 (dead-config/doc cleanup, incl. trimming the now-unused alfred imports and the vestigial
`OPENAI_AGENTS_PROVIDERS` / `OPENAI_AGENTS_LITELLM_NATIVE_MODELS` flags). (1b) **OLD plan (superseded):** Native Kimi/MiniMax via Claude SDK
— generalize the `claude-gateway` mechanism to multiple named Anthropic targets (litellm/kimi/minimax),
each with its own base URL+key+model. **NEEDS:** a Moonshot Anthropic key (the existing `KIMI_API_KEY`
is for `api.kimi.com/coding`, which has NO `/v1/messages` route; `api.moonshot.ai/anthropic` exists but
needs its own key) + a MiniMax key & endpoint. Native kimi may also FIX the reasoning-empty-text issue
(direct endpoint returns proper Anthropic text blocks vs LiteLLM's lossy translation). (2) Move
`kimi-api` + remaining litellm agents off legacy. (3) Then delete `chatStreamOpenAI`. (MiniMax
image/speech/music = separate generation-API tools, after chat works.)

---

**Phase 3b backbone is merged to main and live. Providers across: `openrouter`, `venice`, `voidai`, `litellm` (native-tool models, per-model gate).**
The flag is `OPENAI_AGENTS_PROVIDERS` (local `.env`, comma-separated `resolver.key`s); currently
`openrouter,venice,voidai,litellm` (+ `OPENAI_AGENTS_LITELLM_NATIVE_MODELS=MiniMax-M2.7`). A guarded
early-return in `chatStreamOpenAI` routes flagged providers to `runOpenAiAgentsBackbone`; everything else
stays on the legacy loop byte-unchanged.

**Venice migration (2026-06-02, done):** near config-only — Venice tolerates the SDK's hardcoded
`stream_options.include_usage`. Its one quirk (Venice prepends its own system prompt, clobbering ours)
is handled via a new **provider-conditional `providerData` passthrough** on the backbone
(`RunBackboneOpts.providerData` → `modelSettings.providerData`, which the SDK spreads into the
chat.completions body at `openaiChatCompletionsModel.js:339`). Venice gets
`venice_parameters.include_venice_system_prompt:false`; all others pass `undefined` → OpenRouter path
unchanged. Validated live on `venice-demo`/`zai-org-glm-5`: streaming + `search_memory` tool call +
persona obeyed. Commit `31b342f3`.

**VoidAI migration (2026-06-02, done — PURE config-flip, zero code):** ⚠️ the legacy loop's VoidAI
workarounds turned out to be **STALE**. Empirically re-tested the live API (curl, exact SDK request
shape): VoidAI now **streams cleanly with `stream_options:{include_usage:true}` + tools and returns a
real usage chunk** — no abort, no sentinel. VoidAI docs (`docs.voidai.app/guides/errors.md`,
`/api-reference/chat/completions.md`) confirm `stream_options` is supported and that errors use proper
HTTP codes, NOT HTTP-200 sentinels. Invalid-key probe → HTTP **500** + JSON error envelope (so the
CLAUDE.md "500 not 401" note still holds; VoidAI's own docs are wrong there) — but it's a *proper HTTP
error*, which the SDK throws on and the backbone's catch turns into `{ok:false,error}`. So **no
`stream_options` suppression, no sentinel-peek, no CLI-fallback needed** on the backbone. Validated live
on `voidai-demo`/`gpt-5.1`: streaming + `search_memory` tool call + identity correct.

→ **Phase-4 implication:** the legacy `voidaiPeekState` sentinel-peek, the `delete createParams.stream_options`
for voidai (`alfred.ts:783`), and the VoidAI→Claude/Codex CLI fallback are now **confirmed-vestigial** —
clean deletion targets. (Residual edge cases NOT carried to the backbone: gemini-*-via-voidai tools-strip
`alfred.ts:788`, and the auto-CLI-fallback on VoidAI outage — both low-risk: no agents use the `voidai`
provider today, and claude/codex families now have their own native backbones.)

**LiteLLM migration (2026-06-02, done — PER-MODEL gate):** the user's LiteLLM is a full proxy fronting
many upstreams, so tool-calling support varies **per model**, not per provider. Live probes through the
proxy: `MiniMax-M2.7` emits native OpenAI `tool_calls` (backbone-ready), but
`literouter/claude-sonnet-4.6-cheap:metered:full-context` **ignores the tools array entirely** —
`finish_reason:"stop"`, prose only, EVEN with `tool_choice:"required"` — so it genuinely needs the
legacy text-tool harness the backbone can't reproduce. (The text harness is NOT stale here, unlike
VoidAI's workarounds.) → A per-provider flip would silently break live claude-literouter agents
(Harley/Asuna/Cassandra). **Fix:** new env `OPENAI_AGENTS_LITELLM_NATIVE_MODELS` (substring allowlist,
currently `MiniMax-M2.7`) + a gate in the `alfred.ts:622` guard (`litellmGateOk`) — only allowlisted
litellm models route to the backbone; the rest fall through to the legacy loop. Non-litellm providers
unaffected. Validated live: litellm-demo/MiniMax-M2.7 ran a `search_memory` tool call through the
backbone; Asuna (claude-literouter) correctly fell through to legacy (`…not on native-tools allowlist…`
log). Commit `8bb64d32`. **LiteLLM partially blocks Phase 4** — the text harness can't be deleted while
any claude-literouter agent depends on it (either re-point those agents to a native-tools provider, or
keep the harness as a permanent carve-out).

**Next: `ollama`** (+ retries/num_ctx, drops max_tokens, text-tool parsing — re-test live first), then
`hermes`/Grok last (forced/required tool-use + enum sanitization). (Direct `kimi-api`/MiniMax-direct
stay Claude-backbone, not this flag.) **Lesson: re-test each provider's quirks against the LIVE API
before assuming the legacy workaround is still needed.**

**Two tracked follow-ups (not blocking, batch with a later slice or Phase 4):**
1. **Backbone reports `ok:true` on a 200 error-sentinel.** When a provider returns HTTP 200 with
   `finish_reason:"error"` + the error as content (VoidAI does this for some failing models, e.g.
   gemini-down: `{"model":"error","choices":[{"delta":{"content":"\n\n[An error occurred. Reference:
   …]"},"finish_reason":"error"}]}`), the backbone surfaces it as a successful reply. The legacy loop
   catches it (`alfred.ts:1038`, `/^\s*\[An error/i.test(textAccum)`). **Fix:** in the backbone, detect
   `finish_reason:"error"` (clean deterministic marker) and/or the `^\s*\[An error` text → return
   `{ok:false}`. Needed before Phase 4 deletes the legacy sentinel-peek.
2. **MiniMax `<think>…</think>` leaks into replies.** MiniMax embeds reasoning in its `content` field;
   both legacy and backbone emit it verbatim (pre-existing, NOT a migration regression). Candidate for a
   global output sanitizer (strip leading `<think>…</think>`), separate from the backbone work.

**Deferred to Phase 4 (documented in the guard):** backbone turns skip `logSpend` / `bumpRunTokens` /
memory `ingestExchangeAsync` / `SkillForge.evaluate` / `updateUserProfile` — these unify into one shared
finalization when the legacy loop is retired. `mapSdkEvent` also doesn't emit `usage` yet.

Key building blocks already proven/available: custom-baseURL `OpenAIChatCompletionsModel` (V1a),
   `MCPServerStreamableHttp` → our `/mcp` (V1b), `BackendEvent` + `bridgeBackendEvent`
   (`src/agent/types/backend-event.ts`, Phase 1), `classifyProviderError` + `jitteredBackoff` (Phase 2).
4. Carry-forward consideration: **Grok/Hermes tool-USE is unreliable** (declines to invoke tools — see
   the live-test note in the zod-migration memory). Plan forced/required tool-use config when routing
   the OpenAI-compat family (incl. Hermes/Grok) onto the SDK.

---

## Phase 3a (zod 4) — design summary so you don't re-derive it

**Why:** `@openai/agents@latest` needs `peer zod@^4`; project root is `zod@3.25.76`. BUT this isn't
just an Agents-SDK issue — `npm ls zod` shows the Claude SDK, MCP SDK (`@modelcontextprotocol/sdk`),
Anthropic SDK, and Composio **all already want zod 4** and are flagged `invalid` (running on zod 3 by
structural luck). The project is overdue for zod 4; upgrading fixes the invalid peers AND unblocks 3b.

**Settled decisions:**
- **Keep `zod-to-json-schema`** (v3.25.2 already supports `zod ^3.25.28 || ^4`) — do NOT switch to
  native `z.toJSONSchema()`. Same lib → same JSON-Schema output → no provider-compat re-tuning.
- Target latest stable **zod 4.x** via `^4`.

**The safety-net gate (core design):** before any zod change, snapshot every registered tool's JSON
Schema — `zodToJsonSchema(tool.schema)`, the `buildOpenAiTools` output, and the http-mcp `inputSchema`
— into a committed baseline (`src/tools/__snapshots__/tool-schemas.baseline.json`). After the upgrade,
a test asserts deep-equality vs the baseline. Same `zod-to-json-schema` version ⇒ schemas should be
byte-identical; any diff = real regression.

**Breaking surface (approximate — plan must scan precisely):** `.passthrough()` ×2, string-format
methods `.email()/.url()/.uuid()/.datetime()/.ip()` ×5 (moved to top-level in zod 4), `z.record()` ×3
(ensure 2-arg form), genuine `ZodError` sites (`.errors`→`.issues`, `.flatten`/`.format`). The 7 zod
files: `tools/schemas.ts`, `tools/registry.ts`, `tools/meta-tools.ts`,
`tools/adapters/mcp-registry-adapter.ts`, `tools/adapters/mcp-backed-agent-adapter.ts`,
`workflows/loader.ts`, `workflows/schema.ts`. Plus the 4 `zodToJsonSchema` callers (kept):
`tools/adapters/openai.ts`, `tools/adapters/http-mcp.ts`, `tools/meta-tools.ts`,
`system/sub-agent-runner.ts`.

**Behavior change to verify:** the live Claude path (`tools/adapters/claude-sdk.ts`) passes
`tool.shape` to the zod-4 Claude SDK — today those are zod-3 shapes (latent mismatch); post-upgrade
they're genuine zod-4 (correctness fix, but live). → **runtime smoke test**: start dashboard, run a
tool call through a Claude agent AND an OpenRouter agent.

**Done criteria:** `npm ls zod` = one zod 4, zero `invalid`; snapshot test passes; `tsc --noEmit`
clean; existing tests green; runtime smoke passes; `npm install @openai/agents --dry-run` no longer
ERESOLVEs on zod (the hand-off check into 3b).

---

## Phase 3b — OpenAI Agents SDK backbone (after 3a)

**V1 verification (the gate) — ✅ COMPLETE (2026-06-02). Spike: `scripts/phase3b-v1-spike.ts`.**
- ✅ FOUND: `@openai/agents@0.11.6` needs `peer zod@^4` (→ caused Phase 3a). It also deps `openai@^6.35.0`
  (nested; project keeps its own `openai@^4.104` for other clients — not a root conflict).
- ✅ **V1a PASS:** `OpenAIChatCompletionsModel(new OpenAI({apiKey, baseURL}), model)` runs turns against
  OpenRouter — non-stream + stream both work (tested with `anthropic/claude-sonnet-4` via OpenRouter).
- ✅ **V1b PASS:** `MCPServerStreamableHttp({ url:'…/mcp', requestInit:{headers:{Authorization:`Bearer
  ${DASHBOARD_TOKEN}`}} })` connects to our existing `/mcp`, `listTools()` returns 15 NeuroClaw tools
  with non-empty zod-4 schemas, and an agent invoked `search_memory` through it (tool call observed,
  streamed). **The in-code-registration fallback is NOT needed** — the existing `http-mcp.ts` server
  interoperates directly. Auth options on `/mcp`: Bearer, `x-dashboard-token`, or `?token=`.

**Build (per the parent spec, after V1 passes):** stand up `@openai/agents` with per-baseURL clients,
emitting the **internal `BackendEvent` type** (already exists at `src/agent/types/backend-event.ts`,
with `bridgeBackendEvent`). Route ONE low-risk provider (OpenRouter) through it behind a flag, verify,
then migrate void/litellm/venice/kimi/ollama. Use `classifyProviderError` + `jitteredBackoff` (Phase 2,
already shipped) + a CLI-first fallback chain.

NOTE: the pure Claude `mapClaudeSdkMessage` (`src/providers/claude-events.ts`) and `bridgeBackendEvent`
are built+tested but NOT yet live-wired — wire all backbones to the contract together in this phase.

---

## Phase 4 — retire the hand-rolled loop (after 3b proves the replacement)

Delete `chatStreamOpenAI` and its machinery in `alfred.ts`: the live `voidaiPeekState` sentinel-peek,
`parseOllamaTextToolCalls` (6-format text parser), the per-provider param-stripping (the
`stream_options` deletes / Gemini tools-strip / Grok enum sanitization), and consolidate the
duplicated fallback sites into the one CLI-first chain. Only after all OpenAI-compat models run on the
Agents SDK backbone behind the flag.

---

## Phase 5 — Antigravity Python sidecar (gated on V2)

**V2 (do before planning Phase 5):** confirm `google-antigravity` exists as a pip-installable package
exposing a streaming + MCP-native agent API (stdio/SSE/Streamable-HTTP). Docs:
https://antigravity.google/docs/sdk-overview (JS-rendered; use the blog/PyPI/DeepWiki mirrors). If it
lacks streaming/MCP-HTTP, defer — the existing `agy` CLI relay (`src/providers/antigravity.ts`,
`chatStreamAntigravityCli`) stays as the Google path.

**Build:** new Python sidecar at `pydantic-agents/antigravity-sidecar/` (reuse the existing
pydantic-agents / `provider='mcp'` bridge pattern) mounting the SAME `/mcp` server; route Gemini/Google
models to it; TS bridge maps its stream → internal `BackendEvent` type. **The existing
`src/providers/antigravity.ts` (agy CLI relay) is a DIFFERENT thing — do NOT modify it for Phase 5.**

---

## Phase 6 — cleanup

Remove dead config toggles (`LITELLM_TEXT_TOOLS_ENABLED`, etc.), update `CLAUDE.md`,
`src/agent/README.md`, and the wiki to describe the new backbone architecture.

---

## Git / working-tree state at pause (2026-06-02)

- `main` = `a3776bb` (Phases 1+2 merged; also includes the user's own `8e0fe60` TTS-sidecar commit).
- Branch **`phase3a/zod4-migration`** = `main` + the Phase 3a spec commit `710d0c7`. **Currently checked out.**
- User has uncommitted WIP in `src/dashboard/v2/src/shell.jsx` (theirs — leave it).
- Reference repos cloned at `/tmp/hermes-agent` and `/tmp/openclaw` (may be gone next session; re-clone
  if needed: NousResearch/hermes-agent, openclaw/openclaw).

## Working-style notes for the assistant
- ARCHON-FIRST per CLAUDE.md; do NOT use TodoWrite (track inline).
- When subagents commit, stage files by EXACT PATH (`git add <file>`), never `git add -A` — the user
  works concurrently on the same branch (already caused one bundled commit we had to split).
- User prefers prose dialogue over multiple-choice; leads with "what do you recommend" → give a
  decisive recommendation and proceed. Verify review feedback against code before applying (one
  reviewer was wrong about a file path).
