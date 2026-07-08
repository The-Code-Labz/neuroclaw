# System bug deep-dive — 2026-06-22

Parallel 8-agent audit of ~62k LOC. `npx tsc --noEmit` is clean. Findings below are
de-duplicated and re-ranked by the orchestrator. `[VERIFIED]` = re-checked against
source after the agent reported it; `[reported]` = agent finding, mechanism sound but
not individually re-verified by orchestrator.

---

## CRITICAL

### C1. `run_skill_script` has no exec gate — exec-permission bypass `[VERIFIED]`
`src/tools/registry.ts:1811`. Sibling tools `manage_skill` / `manage_skill_script`
carry `gate: gateExec`; `run_skill_script` carries none. An agent with
`exec_enabled=false` cannot *author* a skill script but can *execute* any script
already present in any skill's `scripts/` folder (py/sh/js/ts). The exec gate is
defeated for anyone who finds an existing executable skill script.

### C2. `runSkillScript` never boundary-checks `cwd` — FS sandbox escape `[VERIFIED]`
`src/system/skill-runner.ts:113,144`. `bash_run` calls `checkFsBoundary(cwd)`;
`runSkillScript` takes a fully agent-controlled `cwd` (`opts.cwd` "always wins") and
passes it straight to spawn with no boundary check. A skill script (which can be a
one-line bash wrapper) runs with its working dir set to any host path (`/root`,
`/etc`), defeating EXEC_ROOT. **C1 + C2 together = non-exec agent runs host code in
any directory.**

### C3. codex app-server cold-start race spawns/leaks duplicate processes `[reported]`
`src/providers/codex-app-server.ts:363` + `start()` 66-91. No in-flight `startPromise`
memo. Two parallel Codex turns both see `isRunning()===false`, both `spawn()`; the
second overwrites `this.proc`, orphaning the first subprocess and leaving the first
call's pending `initialize`/`thread/start` promises pointed at a dead process. Fix:
memoize a single `startPromise`.

### C4. codex app-server has no per-turn timeout — immortal hung turn `[reported]`
`src/providers/codex-app-server.ts:381,388,394`; `drain` 321. Unlike codex-cli (900s
SIGKILL) and claude-cli (abort), the app-server path has no watchdog. If codex emits
deltas then stalls without `turn/completed`, `drain` waits forever — SSE never closes,
session queue jams, run heartbeats "thinking" indefinitely.

### C5. decomposer truncation silently demotes a multi-agent plan to single-agent `[reported]`
`src/system/decomposer.ts:42` → `decomposeTask` 188 → `retryComplexityCheck` 198.
When recovered JSON is `isComplex:true` but only 1 step survives the `max_tokens:900`
truncation, the recovery returns `null`, the retry returns `steps:[]`, and
`orchestrateMultiAgent` (`decomp.steps.length < 2`) routes to the simple single-agent
path. Large plans lose their decomposition every time they hit the token cap.

### C6. dream-cycle memory consolidation is non-idempotent → unbounded index growth `[reported]`
`src/memory/dream-cycle.ts:223-237, 252-274, 283-297, 449-497`. `transform()` retypes
only the head row and never deletes/links siblings, so the same group re-promotes every
night and head salience compounds toward 1.0; `prune()` exempts everything with a
`vault_note_id` (i.e. everything the cycle writes when MCP is on). Net: `memory_index`
grows nightly for any recurring theme and `SkillForge.generateFromMemory` re-fires
repeatedly for the same concept. (C6 absorbs the agent's #1/#2/#6.)

---

## HIGH

### H1. Dashboard auth token is non-constant-time + leaks into URLs/logs `[VERIFIED mechanism]`
`src/dashboard/routes.ts:896`, `server.ts:257,288` use `token !== config...` (early-exit
compare). `server.ts:417` logs the full `?token=` startup URL; `347,411` build redirects
with the token; `routes.ts:895` accepts `?token=`. Secret lands in logs, proxy logs,
browser history, `Referer`. Mitigated by 127.0.0.1-only bind but still the wrong
primitive — use `crypto.timingSafeEqual` and move to the cookie/header path; stop logging it.

### H2. recoverStaleClaims re-runs in-flight jobs across a restart → duplicate side effects `[reported]`
`src/db.ts:4374` + `src/system/job-worker.ts:80`. `touchJobClaim` only heartbeats every
20s and does nothing across a process restart. On restart, jobs claimed+running in the
dying process get re-claimed and re-run. Only `_runTtsJob` has an idempotency ledger;
`workflow_run`, `memory_extract`, `embedding_generate` have none → duplicated effects.

### H3. Sentinel can reassign a busy-but-briefly-silent agent's task `[reported]`
`src/system/sentinel.ts:460-463,325-339`. `touchTaskHeartbeat` only writes every 20s for
`status='doing'` rows; a long single tool call exceeding the stale window without a task
heartbeat trips level-1 reassignment. The original `_runAgentTask` keeps running
(compute/tokens wasted) and two agents process the task concurrently until the old one
finishes. `stillOwner()` read + `updateTask` write are not atomic (TOCTOU).

### H4. Orphaned user message: saved to DB on a failed turn, never reconciled `[reported]`
`src/agent/alfred.ts:612-636` (and same shape in `src/agent/mcp-backed-agent.ts:64,108`).
In-memory pruning of trailing user messages doesn't reach the DB; on rehydrate via
`getSessionMessages`, the orphan returns, re-creating consecutive-user-message state and
corrupting transcript + memory extraction. MCP path throws after saving the user row with
no assistant reply and no sanitizer.

### H5. opencode-cli semaphore over-admits past the concurrency limit `[reported]`
`src/providers/opencode-cli.ts:42-52`. Same bug codex-cli's comment says it fixed:
`release()` decrements then wakes a waiter, but a fresh `acquire()` can slip in between,
so `>limit` opencode processes run with `concurrencyLimit>1`. Port codex-cli's slot-handoff.

### H6. claude-interactive timeout → cross-turn answer bleed `[reported]`
`src/providers/claude-interactive.ts:202-247`. On turn timeout, `pending` is deleted and
`lastMsgCount` is not advanced; the late Stop hook from the timed-out turn (higher count)
can resolve the *next* turn with the *previous* turn's text.

### H7. ~10 dashboard routes 500 on non-numeric `limit`/`offset` `[reported]`
`src/dashboard/routes.ts:1738-1739,1885,2011,3821,3849-3850,4054,4124,4152`.
`Math.min(2000, parseInt(q ?? '100',10))` → `NaN` on `?limit=abc`; better-sqlite3 rejects
non-finite LIMIT bindings → 500. Guard with `Number.isFinite` (pattern already used at
`/api/sessions/search` 1204-1209).

### H8. `POST /api/tools/execute` breaks its documented always-200 contract on bad JSON `[reported]`
`src/dashboard/routes.ts:5847`. `await c.req.json()` with no try/catch; a malformed body
from the Gemini Live / LiveKit tool relay throws → 500 with no `{result}` field, exactly
the contract the route exists to honor. (Same unguarded-parse class at 4777, 4791.)

### H9. Per-utterance voice subscriptions leak on every speech burst `[reported]`
`src/integrations/discord-voice.ts:257-298`. Each `speaking 'start'` creates a fresh
`receiver.subscribe` (Opus stream + listeners); the `end` handler enqueues but never
destroys `sub`, and `unsubscribeUser`/`leave` only remove the outer listener. Long voice
sessions accumulate orphaned Opus decoders/subscriptions until restart.

### H10. Discord `'ready'` handler re-registers all slash commands on every reconnect `[reported]`
`src/integrations/discord-bot.ts:1584-1627`. Deliberately `on('ready')` (not `once`) for
status flips, but the whole body — including `guild.commands.set(catalog)` for every guild
— re-runs each gateway resume (rate-limit churn) and fires a spurious `discord_connected`
each blip. Split: status uses `on`, command registration runs once per login.

---

## MEDIUM

### M1. DB deletes create orphans (FK is OFF at runtime) `[VERIFIED correction]`
**Correction to db-agent #1/#2/#3.** `foreign_keys` is enabled only transiently inside
one-time migration blocks (`src/db.ts:1234,1290,1367`) and left at the better-sqlite3
default (OFF) on a migrated server. So `deleteSession` (2701-2709), `deleteAgentHard`
(2415-2462), `deleteMcpServer` (3770-3773) do **not** throw — they leave dangling
references: `tasks/runs/memories.session_id`, `discord_bots.{default,created_by}_agent_id`,
`agents.mcp_server_id` pointing at deleted rows. Real bug (orphan rows, later confusing
failures), but MEDIUM not CRITICAL, and the fix is to NULL/cascade the children, not catch
a throw. (If FK is ever turned on globally, these become hard delete failures.)

### M2. `resolveApproval` has no status guard — denied can be flipped to approved `[reported]`
`src/db.ts:3833-3843`. UPDATE has only `WHERE id=?`, no `AND status='pending'`. A retry or
two racing dashboard clients can overwrite a resolved decision, including `denied→approved`.
Security-relevant for a tool-call approval gate. Add `AND status='pending'` and check rowcount.

### M3. `startRun` swallows the insert failure but returns a usable id `[reported]`
`src/db.ts:2996-3016`. `sessionId` is passed through without external_id→UUID resolution
(unlike sibling helpers); on FK/constraint failure the INSERT is caught+logged but the id is
still returned, so every later `bumpRunTokens`/`updateRunHeartbeat`/`appendPartialOutput`/
`endRun` silently no-ops — token accounting and terminal status lost with no error surfaced.

### M4. `call_tool` MCP branches accept non-object `args_json` and silently coerce to `{}` `[reported]`
`src/tools/meta-tools.ts:40,176-242`. `args_json:z.any()`; for MCP-backed-agent and
MCP-registry tools the schema is `z.looseObject({})`, which accepts `42`/`["x"]`, then
handlers coerce to `{}`. The Composio branch guards "must be a plain object"; the two MCP
branches don't — malformed args are dropped, not reported.

### M5. Heartbeat scheduler has no reentrancy guard `[reported]`
`src/system/heartbeat.ts:630`. `setInterval(runHeartbeats, …)` with no in-flight guard
(unlike Sentinel's `scanRunning` / session-cleanup's `cleanupRunning`). With many agents and
a 30s ping timeout, batches can overlap, doubling load on shared provider clients — the very
VoidAI stall the concurrency cap targets.

### M6. Unbounded in-memory growth: step-session histories, failStreaks, running BG tasks `[reported]`
- `src/agent/alfred.ts:2334,2584`: each multi-agent `runStep` creates a one-shot
  `stepSess`, populating `sessionHistories`/`sessionHistoriesAnthropic`; nothing clears them.
- `src/system/heartbeat.ts:426`: `failStreaks` keyed by agent id, never deleted for
  deactivated/temp agents.
- `src/system/background-tasks.ts:167-174`: eviction requires `completedAt`; a task stuck in
  `running` (crash/hang) is never evicted.

### M7. Large-file upload path is effectively broken without a non-default env var `[reported]`
`src/system/attachment-registry.ts:436-445,617-641` vs `src/system/session-uploads.ts:138-148`.
`buildAttachmentContextBlock` tells the agent to `curl -F file=@<disk_path>`, but `diskPath`
is only set when `ATTACHMENT_DISK_MIRROR=1` (default off); meanwhile `parseAttachment` eagerly
`Buffer.from(base64)` and POSTs the whole file with a 30s timeout regardless of size (OOM/413
risk on a 50 MB doc). Large-file uploads dead-end unless the operator flipped the env var.

### M8. `clearHistory(sessionId)` uses `startsWith(sessionId)` without a `::` boundary `[reported]`
`src/agent/alfred.ts:2588-2592`. History keys are `sessionId::agentId`; a session id that is a
prefix of another (or any non-UUID derived id) gets unrelated histories cleared. Use
`key === sessionId || key.startsWith(sessionId + '::')`.

### M9. Discord skill slash-command reply can expire (15-min token) or silently truncate `[reported]`
`src/integrations/discord-bot.ts:1659-1673`. `deferReply` then a full `streamChatResponse`
with no coordination with Discord's 15-min interaction token; long skill turns leave the token
expired (`editReply` throws, user gets nothing) and output is hard-sliced to 2000 chars with
no chunking (unlike `liveEditLoop`).

### M10. ElevenLabs `wav` returns raw PCM mislabeled `audio/wav` `[reported]`
`src/audio/tts.ts:123-146`. `format==='wav'` sets `outputFormat='pcm_16000'` (headerless) but
returns `mimeType:'audio/wav'`; consumers treat it as a RIFF container → static/failure.
Request `wav` output or wrap a RIFF header.

### M11. Canvas `iterate()` never persists terminal project status `[reported]`
`src/skills/canvas/engine.ts:488-489` vs `393`. `generate()` writes
`updateProject(status:'complete')`; `iterate()` emits `project.complete` but never persists
status, so an iterated project's history badge stays stuck at `building`.

---

## LOW (selected)

- **L1** `src/system/router.ts:67`: `parsed.confidence` used in `<` without numeric validation;
  a missing/string confidence → route accepted with `undefined` → `Math.round(undefined*100)=NaN`
  in the hive log. `[reported]`
- **L2** `src/system/session-cleanup.ts:366-393`: retention-day constants string-interpolated into
  SQL; `HIVE_RETENTION_DAYS` from env → if non-numeric, `'-NaN days'` → predicate matches nothing →
  hive_mind table never pruned (silent unbounded growth). Validate the parse. `[reported]`
- **L3** `src/db.ts:4127-4140`: `pruneAudioCache` compares ISO (`T…Z`) `created_at` against
  `datetime('now',…)` (space-separated); the cutoff day under-prunes by up to ~24h (lexical). `[reported]`
- **L4** `isDeniedCommand` (`src/system/exec-tools.ts:84-88`): non-slash patterns use substring
  `includes` — evadable (`rm -rf "$HOME"`, `${HOME}`, `rm -fr ~`) and can false-positive on benign
  text. Best-effort defense-in-depth; inherent to a denylist. `[VERIFIED]`
- **L5** Subprocess providers (opencode/codex/antigravity) clear the SIGKILL timer in `finally` but
  don't `child.kill()` when the consumer breaks the generator early → leaked live subprocess until
  self-exit (claude-cli does this correctly). `[reported]`
- **L6** `src/memory/importers/chatgpt.ts:41-44`: `parts.filter(typeof===string)` drops multimodal/
  object content parts → entire exchanges vanish from modern exports with no error. `[reported]`
- **L7** `src/system/config-watcher.ts:59-78`: mtime poll + immediate `dotenv override:true` with no
  settle delay → a non-atomic `.env` write caught mid-update blanks live keys. `[reported]`

---

## Notes / non-issues confirmed clean
- No SQL injection: all dynamic SQL builds fragments from fixed column allowlists, binds values.
- `claimNextJob` / `claimNextTaskForAgent` correctly use IMMEDIATE txn + conditional WHERE re-check.
- Sub-agent lockdown applied uniformly across all four dispatch planes.
- spawn depth enforced at both gate and `spawnAgentAsync`.
- `POST /api/skills/install` hardening (regex specs, shell:false, SIGKILL timer, output caps) is solid.
- Path-traversal blocked on file-serving + cookie-sync (startsWith(DIR) + UUID/regex filename allowlist).
