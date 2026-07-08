# SPEC: Hermes-Inspired NeuroClaw Improvements

**Date:** 2026-06-09
**Status:** SUPERSEDED-IN-PART — see `.planning/specs/2026-06-12-hermes-upgrade-audit-v2.md` for the re-audit against hermes HEAD a118b94a: 8/9 WS verified valid, WS7 corrected (idle-based cap, not wall-clock), implementation details upgraded per WS, and 5 new workstreams (WS10-WS14) added with revised sequencing.
**Reference:** [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) (analyzed at commit `72154ad87`, local clone `/tmp/hermes-agent`)
**Scope:** 9 workstreams extracted from a full architectural comparison of hermes-agent against NeuroClaw, filtered to genuine deltas (things hermes does that NeuroClaw lacks or does worse), each grounded in current NeuroClaw code anchors.

---

## Context & Goals

Hermes-agent is NousResearch's Python multi-provider agent framework (38 platform gateways, 28 provider plugins, ~17k tests). A two-agent deep dive over its core loop, provider layer, toolsets, skills, cron, and ops surface produced ~15 candidate ideas; codebase recon against NeuroClaw eliminated the ones we already have (context compaction exists at `src/memory/context-compactor.ts`, error classification exists at `src/agent/provider-error.ts`, generic approval queue exists at `routes.ts:4683`, unified slash dispatch exists at `src/workflows/slash.ts`).

What remains are **9 real deltas**, ordered by impact:

| # | Workstream | Impact | Effort | Phase |
|---|-----------|--------|--------|-------|
| WS1 | Prompt-cache-stable system prompts | HIGH (token cost + latency, every turn) | M | A |
| WS2 | Provider health & cooldown layer | HIGH (reliability + pairs with usage branch) | M | A |
| WS3 | Toolset profiles (incl. chat mode + webhook-safe) | HIGH (unblocks planned chat mode) | M | B |
| WS4 | Provider profile registry (single source of truth) | MED (kills a documented footgun) | S | B |
| WS5 | Skill lifecycle curator | MED (skill rot is visible today) | M | C |
| WS6 | Context compaction hardening | MED (delta on existing compactor) | S | C |
| WS7 | Cron/scheduled-run hardening invariants | MED (same bug class just bit us) | S | D |
| WS8 | Messages FTS5 search | LOW-MED (dashboard UX) | S | D |
| WS9 | Approval levels (once / session / always) | LOW (UX polish on existing queue) | S | D |

Effort: S = ≤half day, M = 1–2 days. Phases are independent shippable units; A pairs with the current `feat/provider-usage-tracking` branch.

**Non-goals (explicitly rejected from hermes):** platform adapter farm (38 gateways), Nix/Termux packaging, i18n, batch trajectory generation for training data, retrofitting a 17k-test suite, in-session credential *pools* (multiple keys per provider — we have one key per provider; we adopt the cooldown/health model only).

---

## WS1 — Prompt-cache-stable system prompts

### Problem

Every `chatStream()` turn rebuilds `history[0]` and appends **8 dynamic blocks** (`src/agent/alfred.ts:547–616`): inbox drain (553), skills block (568), Hermes/Grok awareness (598), memory context (604), broker secrets (608), extra system context (615). The roster section already has a change-hash (`buildOrchestratorSection`, alfred.ts:194 — cached on `PROMPT_VERSION + agent IDs/names`), but the volatile blocks (inbox, memory context, user context) change the system prompt string **almost every turn**, so the provider-side prompt cache prefix is invalidated and the full system prompt + early history is re-billed at uncached input rates on every call. Both planes are affected: the Anthropic SDK path rebuilds identically (alfred.ts:420–435 + 540–616), and the OpenAI Agents backbone receives the same rebuilt string per run (alfred.ts:642–647).

### Hermes reference

- Hermes persists the **exact system prompt** per session in its session DB and restores it on continuation specifically to preserve Anthropic prefix-cache hits across turns and even process restarts (`agent/conversation_loop.py`).
- Hermes injects skill content as **user messages, not system prompt mutations**, for the same reason (`hermes_cli/commands.py` slash-command handling).

### Design

Split the system prompt into a **stable prefix** and a **volatile turn-context block**, and move the volatile block out of `history[0]`:

1. **Stable system prompt** = stored persona + roster section (already hash-cached) + static capability text (skills *catalog* if it changes rarely, Hermes/Grok awareness, broker secrets *names* only). Rebuild only when its input hash changes (extend the existing `buildOrchestratorSection` hash mechanism to cover the whole stable prefix).
2. **Volatile turn context** (inbox drain, memory context, per-turn user context, extra system context) moves to a **synthetic user-role message** prepended to the latest user turn (or a clearly delimited block inside it), e.g. `<turn-context>...</turn-context>` with an instruction in the stable prompt explaining the block. This matches how hermes and Claude Code itself (system-reminders) handle per-turn context without breaking the prefix.
3. **Persist the stable prompt string** per `sessionId::agentId` (new column or reuse of existing message persistence) so a process restart resumes with a byte-identical prefix.
4. **Anthropic path:** once the prefix is stable, add `cache_control: {type: 'ephemeral'}` breakpoint on the system prompt block (verify current SDK call shape in the Anthropic plane before implementing; consult Claude API docs for exact placement).
5. **Metric:** log `cache_read_input_tokens` / `cache_creation_input_tokens` from Anthropic usage payloads into the new spend logging (`src/system/model-spend.ts`) so the win is measurable on the usage page being built right now.

### Tasks

1. Extract `buildStableSystemPrompt(agent, roster)` + content-hash; only replace `history[0]` when hash changes. (alfred.ts:540–616 refactor)
2. Introduce `buildTurnContextBlock()` collecting inbox/memory/user-context/extra-context; inject as user-message block; strip/skip persistence of synthetic blocks where histories are saved (check `saveMessage` flow so turn-context doesn't pollute archived transcripts or memory extraction).
3. Persist stable prompt per session-agent key; restore in `getOrCreateHistory`/`getOrCreateAnthropicHistory` (alfred.ts:390, 420).
4. Anthropic plane: add cache breakpoint; verify with a live two-turn call that `cache_read_input_tokens > 0` on turn 2.
5. Wire cache token fields into `logSpend()` and surface on the usage dashboard page.

### Acceptance criteria

- Two consecutive turns with unchanged roster produce a byte-identical system prompt (assert via debug log of prompt hash).
- Anthropic usage payload on turn 2 shows nonzero `cache_read_input_tokens`.
- Memory extraction / session archiving output contains no `<turn-context>` artifacts.
- `npx tsc --noEmit` clean.

### Risks

- Models may weight user-role context differently than system-role; mitigate with explicit framing text in the stable prompt. Hermes ships this pattern in production.
- The Claude Agent SDK plane manages its own system prompt — confirm whether `--append-system-prompt`/options there already cache; scope WS1 to the legacy Anthropic SDK path + OpenAI-compat path first.

---

## WS2 — Provider health & cooldown layer

### Problem

`classifyProviderError()` (`src/agent/provider-error.ts`) already classifies 429/413/5xx/401 with `retryable`/`shouldFallback` flags, and `resolveChatModeClient()` (alfred.ts:302) returns an ordered `ChatModeCandidate[]` fallback chain. But the system is **memoryless**: a provider that just returned 429 with a `retry-after` of 30 minutes will be retried as first candidate on the very next message. There is no persistent per-provider health state, and the brand-new limit-window data (`src/infra/claude-usage.ts`, `src/infra/minimax-usage.ts`) isn't consulted during routing.

### Hermes reference

`agent/credential_pool.py`: per-credential `last_status`, `last_error_code`, `request_count` persisted to JSON; typed cooldowns — **401 → 5 min, 429/402 → 1 hr, provider-supplied `reset_at` overrides the default**; terminal failures (`token_revoked`, `invalid_grant`) marked `DEAD` and never retried; exhausted credentials are *skipped* during candidate selection until cooldown expiry; failures classified retryable-vs-not before failover triggers (we already have that half).

### Design

New module `src/infra/provider-health.ts` (in-memory map + SQLite table `provider_health` for restart survival):

```ts
type ProviderHealth = {
  provider: string;
  state: 'ok' | 'cooldown' | 'dead';
  cooldownUntil: string | null;   // ISO
  lastErrorClass: string | null;  // from classifyProviderError
  lastErrorAt: string | null;
  consecutiveFailures: number;
  requestCount: number;
};
```

- `reportProviderResult(provider, ok, errClass?, retryAfterMs?)` — called from the same code paths that call `classifyProviderError`. Cooldown table: `auth` → 5 min (NOT dead — keys get rotated/fixed; only mark `dead` on explicit revocation signals), `rate_limit` → `retry-after` header if present else 60 min, `server_error`/`overloaded` → 2 min with exponential bump on consecutive failures (cap 30 min).
- `isProviderAvailable(provider)` — consulted by `resolveChatModeClient()` to **reorder** (not remove) candidates: cooled-down providers sink to the end of the chain rather than being skipped entirely, so a fully-cooled roster still attempts something.
- **Usage-window integration:** when `fetchClaudeUsage()` / `fetchMinimaxUsage()` report a window ≥ ~95% used, set a soft cooldown until `resetAt`. This is the payoff for the fetchers built on this branch.
- Surface health state on the usage dashboard page (provider chips: ok/cooldown-with-countdown/dead) via a `GET /api/providers/health` route.
- Log all state transitions to hive mind (`provider_cooldown_set`, `provider_recovered`).

### Tasks

1. `provider-health.ts` + `provider_health` table migration (try/catch ALTER pattern per db.ts convention).
2. Hook `reportProviderResult` into the error paths that already call `classifyProviderError` (legacy Anthropic path, OpenAI-compat path, backbone error handler).
3. Reorder candidates in `resolveChatModeClient()` by health.
4. Usage-window → soft cooldown bridge (claude + minimax fetchers).
5. `GET /api/providers/health` + dashboard chips on the usage page (`src/dashboard/v2/src/page-usage.jsx` — already being modified on this branch).
6. Hive mind logging of transitions.

### Acceptance criteria

- Simulated 429 (mock or live) demotes the provider for the cooldown duration; next message routes to the second candidate without a failed first attempt.
- Cooldown survives a process restart.
- Dashboard shows cooldown countdown; hive mind records the transition.
- A roster where *every* provider is cooled still completes a chat (reorder, never empty).

---

## WS3 — Toolset profiles (chat mode + webhook-safe included)

### Problem

Tool visibility today is purely **gate-based per ToolContext** (`registry.ts:2618 visibleTools / 2631 visibleCoreTools`; `core: true` tools ship upfront, rest via `search_tools`/`call_tool`). There is no named, composable grouping. Two roadmapped needs collide with this: (1) the planned **plain-API chat mode** (bare completion, no tools/skills/MCP/decomposition) currently has no clean mechanism short of special-casing both planes; (2) webhook-triggered turns (`/webhooks/:slug`, routes.ts:788) run with the same tool surface as trusted operator chat.

### Hermes reference

`toolsets.py`: central `TOOLSETS` dict mapping name → `{description, tools, includes}`; toolsets **compose via `includes`**; `_HERMES_CORE_TOOLS` shared bundle; per-platform variants (CLI/Telegram/Discord pick base + overrides); `_HERMES_WEBHOOK_SAFE_TOOLS` locked-down set for untrusted webhook input (search/extract/vision only).

### Design

New `src/tools/toolsets.ts`:

```ts
export const TOOLSETS: Record<string, ToolsetDef> = {
  full:        { description: 'Everything (current behavior)', tools: '*'},
  core:        { description: 'Core bundle only', tools: [/* names */] },
  'webhook-safe': { description: 'Untrusted-input surface', tools: ['web_search', 'search_memory', /* read-only */] },
  chat:        { description: 'Bare completion — no tools at all', tools: [] },
  // composable: { includes: ['core'], tools: ['extra_tool'] }
};
```

- Resolution: profile filter applied **before** existing gates — `resolveToolset(name).has(tool.name) && t.gate(ctx).allowed`. Gates keep doing env/context work; profiles answer "is this tool even in scope for this surface/agent."
- `ToolContext` gains `toolset?: string`. Agents table gains a `toolset` column (default `full` → zero behavior change). Webhook route hardcodes `webhook-safe` unless the webhook config opts up.
- **Chat mode falls out for free:** `toolset: 'chat'` + a flag that also skips `decomposeTask()` and skill/MCP synthesis. Both planes already receive their tool arrays from `buildOpenAiTools` / `buildAgentsSdkTools` / the Claude plane's allowedTools — profile filtering happens at that single choke point per plane, so no two-plane special-casing.
- Dashboard: toolset dropdown in the agent editor (page-agents.jsx), values served from `GET /api/toolsets` (derived from the registry — no second hardcoded list; see WS4 principle).
- Validation: unknown toolset name → fall back to `full` + hive mind warning (never brick an agent).

### Tasks

1. `toolsets.ts` with resolver (includes-expansion, cycle guard) + unit-checkable pure function.
2. `toolset` column migration + agent CRUD + PATCH support.
3. Apply profile filter in `visibleTools`/`visibleCoreTools` and the Agents-SDK/Claude-plane tool builders.
4. `chat` profile end-to-end: skip decomposer + skills/MCP synthesis when active.
5. Webhook route defaults to `webhook-safe`.
6. Dashboard editor dropdown + `GET /api/toolsets`.

### Acceptance criteria

- Agent with `toolset: 'chat'` performs a completion with **zero** tools advertised on both planes (verify request payloads) and no decomposer call.
- Webhook-triggered turn cannot invoke `bash_run`/`spawn_agent`.
- Existing agents (no toolset set) behave byte-identically (`full`).
- Composed toolset (`includes`) resolves transitively; cycles detected and rejected at load.

---

## WS4 — Provider profile registry (single source of truth)

### Problem

The provider roster lives in (at least) two hardcoded lists that must be manually synced: `db.ts:1327 migrateDeprecatedProviders` (with a comment begging for sync) and the dashboard dropdown (`page-agents.jsx:468`). Past drift **force-deactivated live kimi agents on every restart** (documented incident). `resolveProviderClient()` (alfred.ts:260) is a third implicit list. The planned provider-prune session will touch all of these.

### Hermes reference

`plugins/model-providers/`: each provider is a self-registering `ProviderProfile` (env vars, base_url, default model, aux model); discovery is lazy; user profiles override bundled. One registry drives `/model` picker, credential pool, and routing.

### Design

New `src/providers/catalog.ts` — one exported `PROVIDER_CATALOG: ProviderProfile[]`:

```ts
type ProviderProfile = {
  id: string;                 // 'voidai' | 'anthropic' | ...
  label: string;              // dropdown text
  kind: 'api' | 'cli' | 'mcp';
  status: 'active' | 'deprecated';
  migrateTo?: string;         // when deprecated
  envKeys: string[];          // which env vars enable it
  defaultModel?: string;
  chatModeFallback?: string;  // for CLI providers (existing resolveChatModeFallback logic)
};
```

- `migrateDeprecatedProviders()` derives its list from `status: 'deprecated'` entries.
- Dashboard dropdown fetches `GET /api/providers` (catalog filtered to `active`), deleting the hardcoded jsx array.
- `resolveProviderClient()` keeps its switch but gains a startup assertion: every `active` catalog id must resolve to a client (fail loud at boot, not at first message).
- This is the **prerequisite refactor** for the planned provider-prune: pruning becomes flipping `status` to `deprecated` + setting `migrateTo`, in one file.

### Tasks

1. `catalog.ts` reflecting the current real roster (11 API + 4 CLI per recon).
2. Rewire `migrateDeprecatedProviders` to derive from catalog; delete hardcoded list.
3. `GET /api/providers`; dropdown consumes it.
4. Boot-time assertion catalog ⇄ `resolveProviderClient` coverage.

### Acceptance criteria

- Grep shows no provider id string list outside `catalog.ts` (except the resolve switch, which is boot-asserted).
- Marking a test provider `deprecated` migrates agents on restart AND removes it from the dropdown with no jsx edit.

---

## WS5 — Skill lifecycle curator

### Problem

`skill-forge.ts` auto-generates skills (complexity threshold: ≥3 tool calls or ≥1600 chars; novelty filter at 0.6 keyword overlap) and they accumulate in `.claude/skills/` **forever**. There is no usage tracking and no lifecycle. The symptom is live today: this Claude Code session loaded ~400 skills, most stale one-offs. Every advertised stale skill costs prompt tokens and degrades skill selection for both NeuroClaw agents and Claude Code sessions in this repo.

### Hermes reference

`agent/curator.py` + `~/.hermes/skills/.usage.json`: per-skill `use_count`, `view_count`, `patch_count`, `last_activity_at`; idle-triggered review agent; transitions active → stale (30d unused) → archived (90d stale); **never deletes** (archive dir = max destructive action); pinned skills exempt; atomic state writes; runs on auxiliary client to avoid prompt-cache interference.

### Design

- **Telemetry:** record skill invocations. Touch points: `run_skill_script` tool handler (registry.ts) and the skills block builder (alfred.ts:568) for "advertised" counts. Store in a `skill_usage` table (`skill_name, use_count, last_used_at, pinned`).
- **Sweep:** extend the existing nightly Curator (`src/system/curator.ts:32 runMemorySweep` runs ~02:00) with a `runSkillSweep()` sibling: skills with `last_used_at` older than `SKILL_STALE_DAYS` (default 45) AND not pinned → move directory to `.claude/skills/.archive/<name>/`; log `skill_archived` to hive mind. Never delete; restore = move back (add a `restore_skill` path or document the manual move).
- **Pinning:** `pinned` flag settable via dashboard (skills list page or agents page) and a `pin_skill` tool; seed pins for known-good skills on first run (one-time list reviewed by the user).
- **Forge feedback:** skill-forge's novelty filter should also check the archive (don't regenerate something we archived last week — or do, but log it as a resurrection signal).
- Config: `SKILL_CURATOR_ENABLED` (default true), `SKILL_STALE_DAYS` (45), `SKILL_ARCHIVE_BATCH_MAX` (20/night — gradual, reviewable).

### Tasks

1. `skill_usage` table + increment hooks in `run_skill_script`.
2. `runSkillSweep()` in curator.ts + archive dir move logic (atomic: rename, not copy-delete).
3. Pinning: column, tool, dashboard toggle.
4. Hive mind actions: `skill_archived`, `skill_pinned`, `skill_restored`.
5. First-run dry-run mode: log what *would* archive for one night before enabling moves (ship with `SKILL_CURATOR_DRY_RUN=true`, user flips after reviewing the list).

### Acceptance criteria

- Invoking a skill bumps `use_count`/`last_used_at`.
- Dry-run night produces a hive-mind report listing archive candidates; no files move.
- With dry-run off, a stale unpinned skill's directory relocates to `.archive/` and stops appearing in skills lists; a pinned stale skill does not.

---

## WS6 — Context compaction hardening

### Problem

NeuroClaw already compacts (`src/memory/context-compactor.ts:136 maybeCompactHistory`, 75% threshold, cold-turn summarization → vault, `compactOpenAi`/`compactAnthropic` splice guards). The recon found three hermes behaviors we lack: (1) **no summarizer-failure fallback** — if the summary LLM call fails, what happens? (verify; hermes copies recent turn snippets as a deterministic anchor instead of failing or silently truncating); (2) **no compaction preamble** — the spliced summary message doesn't carry framing that tells the model "this is lossy reference material; the latest user message overrides anything stale in here"; (3) **no compaction metrics** — ratio, tokens saved, still-over-limit detection are not logged, so we can't see whether compaction is effective or thrashing.

### Hermes reference

`agent/context_compressor.py` + `trajectory_compressor.py`: context-compaction preamble explaining summary is reference-only; latest-user-message-wins instruction; persistent memory files shielded from being treated as outdated; deterministic fallback on summarizer failure; per-compaction metrics (compression ratio, tokens saved, turns removed, still-over-limit flag); per-run timeout on summarization.

### Design (delta-only)

1. **Preamble:** prepend fixed framing text to the replacement summary message: provenance ("compacted from N earlier turns"), reference-only status, recency-wins rule.
2. **Fallback:** wrap the summarizer call with timeout (60s) + on failure splice a deterministic digest (first line of each cold turn, capped) instead of aborting compaction — the session must keep working even when the aux model is down.
3. **Metrics:** log `{sessionId, agentId, turnsRemoved, tokensBefore, tokensAfter, ratio, stillOverLimit, summarizerOk}` to hive mind (`context_compacted`) and optionally the analytics table; surface count on the usage page later.
4. **Head protection check:** verify the compactor never eats `history[0]` system prompt or the first user turn (hermes protects first system+human+assistant turns); add explicit guard if absent.

### Tasks

1. Read `context-compactor.ts` fully; confirm current failure behavior and head protection (recon didn't verify these — **first task is verification, not code**).
2. Preamble + recency-wins text.
3. Timeout + deterministic fallback path.
4. `context_compacted` hive mind metric.

### Acceptance criteria

- Kill the aux model (bad key) and force a compaction: session continues with deterministic digest, hive mind shows `summarizerOk: false`.
- Compacted history retains system prompt + first user turn.
- Hive mind records ratio/tokens for every compaction.

---

## WS7 — Cron / scheduled-run hardening invariants

### Problem

`cron-scheduler.ts` (node-cron + `cron_jobs` table) enqueues `cron_run` jobs into the job queue (`db.ts:3991–4091`). The queue just gained claim heartbeats (`touchJobClaim`) after the TTS triple-post incident — the same bug class hermes's invariants exist to prevent. Remaining gaps: no hard runtime cap on cron-triggered agent sessions (a runaway loop runs until generic timeouts), no catchup/missed-fire policy (server down at fire time = silent skip, or worse, node-cron pile-up), and no output suppression for watch-style jobs (every run posts to Discord even when nothing changed).

### Hermes reference

`cron/jobs.py` + `cron/scheduler.py`: **3-minute hard interrupt** on cron sessions; file lock for single tick; **catchup window = half the job period (clamped 120s–2h)** for missed fires; grace window 120s for one-shot jobs; cron sessions skip memory by default; pre-run script injection where stdout becomes agent context and a `[SILENT]` marker suppresses delivery.

### Design

1. **Hard runtime cap:** `cron_jobs.max_runtime_seconds` (default 300). The `cron_run` worker wraps the agent call with an abort that YIELDs a partial-result note (reuse the FAIL-based give-up machinery from the claude-cli give-up work — same "bail gracefully, never throw into the Discord stream" principle).
2. **Catchup policy:** persist `last_fired_at` per job; on scheduler startup, fire jobs whose missed window is within `min(period/2, 2h)`; log skipped-as-too-stale fires to hive mind.
3. **`[SILENT]` suppression:** if the agent's final output starts with `[SILENT]`, mark the run done but skip Discord/dashboard delivery. One-line check in the delivery path; enables "watch X, only ping on change" jobs.
4. **Memory skip:** cron-triggered sessions default `skipMemoryExtraction` (they're machine chatter; the nightly Curator shouldn't archive 48 identical watch-run transcripts). Flag on the session row.

### Tasks

1. `max_runtime_seconds` column + abort wrapper in the `cron_run` worker path.
2. `last_fired_at` + catchup-on-startup in cron-scheduler.ts.
3. `[SILENT]` delivery suppression.
4. `skip_memory` session flag honored by curator sweep dirty-query.

### Acceptance criteria

- A cron job whose agent loops is cut at its cap with a partial note delivered, run marked done (not failed-with-stream-error).
- Restarting the server 10 min after a missed hourly job fires it once; 3 days after, it does not (logged).
- A job returning `[SILENT]` produces no Discord message; hive mind still records the run.

---

## WS8 — Messages FTS5 search

### Problem

FTS5 exists for `memory_index` only; the raw `messages` table (db.ts:60–68) has no full-text search and the dashboard can only list messages per session (`/api/sessions/:id/messages`). Finding "where did we discuss X" means the memory system having extracted it, or nothing.

### Design

- `messages_fts` FTS5 virtual table (content-linked to `messages`, indexing `content`, with `session_id`, `agent_id` as unindexed columns) + insert/update/delete triggers, created idempotently in `initSchema()`. Backfill existing rows in the migration (chunked, one-time).
- `GET /api/messages/search?q=&agentId=&limit=` → snippet()-highlighted results with session links.
- Dashboard: search box on the sessions/messages page (v2 SPA).
- Optional follow-on: expose as a `search_transcripts` registry tool (gated, non-core) so agents can recall raw history beyond extracted memories.

### Acceptance criteria

- Searching a known phrase from an old session returns the message with session id; new messages searchable immediately (trigger-driven).
- Backfill completes on first boot without blocking startup unacceptably (measure; chunk if >2s).

---

## WS9 — Approval levels (once / session / always)

### Problem

The remote approval queue (routes.ts:4683–4754: pending → approved/denied, SSE stream) is binary and per-request. `TEMP_AGENTS_AUTO_APPROVE` is a global boolean. Repeatedly approving the same tool for the same agent is friction that pushes toward flipping the global to true — the all-or-nothing trap.

### Hermes reference

Gateway approval flow: resolutions carry scope — **once** (this request), **session** (this session id), **always** (persist an allowlist rule). Denylist + scoped allow gives control without per-request overhead.

### Design

- `approvals` resolution gains `scope: 'once' | 'session' | 'always'` (default `once` — current behavior unchanged).
- New `approval_rules` table: `(agent_id, tool_name, scope, session_id?, created_at)`. Before enqueueing a new approval, check rules: matching `always` rule or live-session `session` rule → auto-approve, log `approval_auto` to hive mind.
- Dashboard approval card gets three buttons; rules manageable (list/revoke) on a small settings section.
- `TEMP_AGENTS_AUTO_APPROVE=true` keeps working (superset behavior).

### Acceptance criteria

- Approving with `scope: 'session'` silences further prompts for that tool+agent+session; `always` survives restart; revoking a rule restores prompting.

---

## Sequencing

- **Phase A (attach to current `feat/provider-usage-tracking` branch or immediate follow-up):** WS1, WS2. Both consume/feed the usage instrumentation just built; WS1's cache metrics and WS2's health chips land on the usage page already under edit (`page-usage.jsx` is modified on this branch).
- **Phase B (the already-planned "prune providers + chat mode" session):** WS4 **first** (it makes the prune a one-file change), then WS3 (chat mode = toolset profile). These two replace the ad-hoc design work that session would otherwise start from scratch.
- **Phase C:** WS5, WS6 — independent, curator-adjacent.
- **Phase D:** WS7, WS8, WS9 — independent small wins, any order.

Each WS = one Archon project task-set (tasks above are sized 30min–4h per Archon convention). Suggested execution: subagent-driven per workstream with `npx tsc --noEmit` as the gate, matching how the usage-tracking plan is being executed.

## Open questions for review

1. **WS1:** OK to move memory context into a user-role turn-context block? (Alternative: keep memory in system prompt but only refresh it when the *memory set* changes — weaker cache win, smaller behavior delta.)
2. **WS2:** Reorder-don't-skip for cooled providers — agree? (Hermes skips outright; we have fewer fallbacks per agent, so skipping risks "no candidates".)
3. **WS5:** 45-day staleness + dry-run first night — comfortable defaults?
4. **WS3:** Should `chat` toolset also suppress the auto-classifier routing (`AUTO_DELEGATION`), or only tools/decomposer?
5. Anything here that should be cut to keep the roadmap focused? WS8/WS9 are the most cuttable.
