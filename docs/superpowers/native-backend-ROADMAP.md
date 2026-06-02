# Native Backend Consolidation — Roadmap & Handoff

**Last updated:** 2026-06-02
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
| **3a** | **zod 3 → 4 migration** (prerequisite surfaced by Phase 3 V1 gate) | 🟡 **SPEC WRITTEN, not yet reviewed/planned/built** ← **RESUME HERE** |
| **3b** | OpenAI Agents SDK backbone | ⛔ blocked on 3a; V1 partially done (see below) |
| **4** | Retire `chatStreamOpenAI` + the live sentinel-peek / 6-format text parser / param-stripping | ⛔ after 3b (do NOT remove the live sentinel before the Agents backbone replaces it) |
| **5** | Antigravity Python sidecar backbone (Gemini/Google) | ⛔ gated on V2 (see below) |
| **6** | Cleanup: dead config toggles (`LITELLM_TEXT_TOOLS_ENABLED` etc.), CLAUDE.md, `src/agent/README.md`, wiki | ⛔ last |

---

## RESUME HERE — exact next actions

1. **Review the Phase 3a spec** with the user: `docs/superpowers/specs/2026-06-02-zod4-migration-design.md`.
   It was written and committed (`710d0c7`) on branch **`phase3a/zod4-migration`** but the user had
   not yet given final review approval when we paused. Get approval (or edits).
2. **Write the Phase 3a implementation plan** (invoke `superpowers:writing-plans`). Key pre-scan the
   plan must do: produce the *precise* list of zod-4-breaking call sites (the design has approximate
   counts; the plan needs exact file:line + the exact replacement for each).
3. **Execute via `superpowers:subagent-driven-development`** (the workflow the user prefers:
   implementer + spec review + code-quality review per task, continuous execution).
4. **Finish the branch** (`superpowers:finishing-a-development-branch`) → user chose **merge-to-main**
   last time.
5. **Then Phase 3b** — start by completing the real V1 integration test (now unblocked by zod 4).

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

**V1 verification (the gate) — partially done:**
- ✅ FOUND: `@openai/agents@0.11.6` needs `peer zod@^4` (→ caused Phase 3a). It also deps `openai@^6.35.0`
  (nested; project keeps its own `openai@^4.104` for other clients — not a root conflict).
- ⬜ NOT YET TESTED (do after zod 4): (V1a) `OpenAIChatCompletionsModel` accepts a custom OpenAI
  client with a per-provider `baseURL` (test against OpenRouter, key in `.env`). (V1b)
  `MCPServerStreamableHttp` interoperates with our existing `src/tools/adapters/http-mcp.ts`
  (`StreamableHTTPServerTransport`, mounted at `/mcp`, auth `DASHBOARD_TOKEN`; Codex already consumes
  it). Build a minimal standalone script: custom-baseURL agent + mount the MCP server + run one turn
  with a tool call + confirm streaming. If V1b fails, fall back to in-code tool registration adapter.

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
