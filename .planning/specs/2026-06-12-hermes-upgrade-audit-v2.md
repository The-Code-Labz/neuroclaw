# Hermes Upgrade Audit v2 — Full Re-Audit Against Live Repo

**Date:** 2026-06-12
**Status:** AUDIT COMPLETE — supersedes/extends `.planning/specs/2026-06-09-hermes-inspired-improvements.md` (the "v1 spec", 9 workstreams)
**Reference:** NousResearch/hermes-agent at HEAD `a118b94a` (2026-06-12 — same-day, 3 days newer than v1's `72154ad87`), clone at `/tmp/hermes-agent`
**Method:** 6 parallel deep audits — (1) core loop+context, (2) tools/skills/safety, (3) providers/credentials/usage, (4) gateway/cron/approvals, (5) new subsystems, (6) NeuroClaw anchor re-verification post today's 14 harness-fix commits.

---

## Part 1 — v1 spec verification results

| WS | Verdict | Notes |
|----|---------|-------|
| WS1 prompt-cache-stable prompts | ✅ VALID, richer detail below | NeuroClaw anchors confirmed (8 volatile blocks alfred.ts:547-616, roster hash-cache :194-216) |
| WS2 provider health/cooldown | ✅ VALID — still fully needed | Today's sub-agent 60s quota cache (84e3df5e) is sub-agent-only + ephemeral; main plane still memoryless |
| WS3 toolset profiles | ✅ VALID | Today's blocklist enforcement (f80a65d0) + externalSurface filter (454bb815) are complementary precursors, not profiles |
| WS4 provider catalog | ✅ VALID — unchanged pain | db.ts:1327 hardcoded list + page-agents.jsx:91-122/163-178 still drifting |
| WS5 skill curator | ✅ VALID — pain confirmed | **427 skill dirs** counted in .claude/skills/; advertised-telemetry hook exists (alfred.ts:561), nothing else |
| WS6 compaction hardening | ✅ VALID — open question ANSWERED | NeuroClaw compactor **silently aborts** when summarizer fails (context-compactor.ts:309-331 → returns '', caller aborts at :227). Head IS protected (`from = 1` at :174). Metrics lack summarizerOk |
| WS7 cron hardening | ⚠️ CORRECTED | Hermes cap is **10-min INACTIVITY (activity-based), not 3-min wall-clock** (scheduler.py:1759-1845, HERMES_CRON_TIMEOUT, polls activity every 5s). Spec's design should adopt idle-based, not wall-clock. File lock ✓, grace=period/2 clamp[120s,2h] ✓ (jobs.py:341-370), [SILENT] ✓, skip_memory ✓ |
| WS8 messages FTS5 | ✅ VALID (own design, no hermes ref) | Nothing exists yet |
| WS9 approval scopes | ✅ VALID | Hermes confirmed once/session/always + config.yaml `command_allowlist` persistence (approval.py:630-815) |

**Today's-fix overlaps (don't redo):** sub-agent any-error failover ≈ a slice of WS2; give-up report-back parity (all 5 planes) ≈ the "bail gracefully" half of WS7's runtime cap; blocklist-everywhere + external surface filter ≈ groundwork for WS3.

### WS1 implementation detail upgrade (from live code)
- Hermes persists the **exact prompt string in the session DB** and replays byte-identical every turn (`conversation_loop.py:225-338`, invariant documented :662-665).
- Cache layout = **`system_and_3`**: cache_control breakpoints on system + last 3 non-system messages, 4 total (`prompt_caching.py:49-79`) — adopt this exact layout on the Anthropic plane.
- All volatile context (memory prefetch, plugin context) is appended to the **current-turn user message only** (`conversation_loop.py:606-627`) — matches v1's `<turn-context>` design.
- Memory injection is fenced (`<memory-context>` tags) and a **streaming scrubber** strips the fences across chunk boundaries (memory_manager.py) — add fence + scrub to v1's design.

### WS2 implementation detail upgrade
- 3-state machine ok/exhausted/**dead** with terminal-reason set (`token_revoked`, `invalid_grant`, …) — dead is never retried (credential_pool.py:55-114).
- **Error classifier v2** (error_classifier.py:441-1261): 27-category taxonomy; each ClassifiedError carries **action flags** `retryable / should_compress / should_rotate_credential / should_fallback` — richer than our `{retryable, shouldFallback}`. Includes a 402 disambiguator (transient quota vs real billing via "resets at/try again" patterns) and retry-after parsing ("resets in 4hr 5min"). **Fold classifier-v2 into WS2.**
- Aux-model chain (auxiliary_client.py): cheap model for compression/vision/search with per-task overrides + 402 chain-fallback — we have ad-hoc equivalents (decomposerModel, BG_MODEL); formalize while in here.

### WS5 implementation detail upgrade
- Sidecar `.usage.json` (NOT frontmatter) with atomic writes + file lock (skill_usage.py:81-123); `agent_created` provenance flag — **curator only touches agent-created skills**; PROTECTED_BUILTIN set; tar.gz **snapshot+rollback before every sweep** (curator_backup.py); first run deferred one full interval.
- Two-layer skills-index cache (in-process LRU + disk snapshot validated by mtime manifest, prompt_builder.py:1118-1172) — directly applicable to our `renderSkillsForAgent()` and to WS1's stable-prefix goal.

### WS6 implementation detail upgrade
- Adopt hermes's SUMMARY_PREFIX verbatim-ish (context_compressor.py:43-69): reference-only framing + **"latest user message WINS, do not resume Historical Task items"** — battle-tested text.
- Deterministic fallback `_build_static_fallback_summary` (:1059-1246): extracts user asks/tool actions/files/errors from dropped turns, 8K char cap — port shape directly.
- **Tool-result pruning pass** (:811-977): before summarizing, dedupe identical results + replace old tool results with one-line digests (`[terminal] ran npm test -> exit 0, 47 lines`) + shrink >500-char tool args. Cheap, deterministic, big token win — add as WS6 task.
- Anti-thrashing: ineffective-compression counter (<10% savings) — add to metrics.

### WS7 implementation detail upgrade (with correction)
- **Inactivity-based cap** (poll activity every 5s, default 600s idle, env-overridable; long jobs fine while streaming/tooling) — replaces v1's flat `max_runtime_seconds` design.
- New (not in v1): **job chaining** `context_from: <jobId>` injects prior job's output (8K cap) into next job's prompt; **script pre-run wake gates** — `script` runs first, stdout becomes context, JSON `{"wakeAgent": false}` skips the LLM call entirely; **no_agent mode** (pure script job, output delivered verbatim); **cron_mode approvals** auto-approve → allowlist.

---

## Part 2 — NEW workstreams (missed by v1)

| # | Workstream | Impact | Effort | Why |
|---|-----------|--------|--------|-----|
| WS10 | Background review fork (self-learning loop) | HIGH | M-L | The standout pattern of the whole repo |
| WS11 | File-safety read/write denylists | MED-HIGH | S | Security; urgent-ish now that sub-agents have fs_read |
| WS12 | Webhook hardening (HMAC, idempotency, rate-limit) | MED-HIGH | S-M | Our /webhooks/:slug is token-only; pairs with WS3's webhook-safe toolset |
| WS13 | Registry hardening pack (check_fn TTL probes, per-tool result caps, truncation retry) | MED | M | Several small loop/registry wins bundled |
| WS14 | Context references (@file/@url/@diff in chat) | LOW-MED | M | QoL; dashboard + Discord power feature |

### WS10 — Background review fork (`agent/background_review.py:327-597`)
After every turn, hermes spawns a **daemon-forked agent** that replays the conversation snapshot and asks "should any skill/memory be saved or updated?" Key properties to port:
- Fork **inherits the parent's live runtime AND `_cached_system_prompt` + session_id** → its request hits the same prompt-cache prefix (hermes cites 26% cost reduction, PR #25322).
- **Tool whitelist**: memory/skill management only; writes go straight to disk; main conversation untouched; compression disabled in fork.
- Review prompts explicitly forbid capturing: environment-dependent failures, "tool X is broken" negatives (they harden into refusals), transient errors, one-off narratives. Preference order: update loaded skill > umbrella skill > support file > new skill.
- NeuroClaw fit: we have skill-forge (threshold-triggered) + nightly memory extraction (cron). This replaces "extract at session death" with "review while context is hot," and gives skill-forge a quality gate. Run on aux model OR same model w/ inherited cache. Integrates with WS5 telemetry (`agent_created` provenance).

### WS11 — File-safety denylists (`agent/file_safety.py:28-308`)
Hermes blocks **writes** to ~/.ssh/, ~/.aws/, shell rc files, .netrc/.npmrc/.git-credentials, /etc/{sudoers,passwd,shadow}, own control-plane files; and blocks **reads** of credential stores and **any project `.env*` file anywhere on disk** — explicitly "defense-in-depth, not a security boundary" (terminal can bypass; the point is to make the LLM stop). NeuroClaw's `checkFsBoundary` does path-root checks only; `fs_read` happily serves `.env`/`~/.ssh/id_rsa`, and sub-agents now carry fs_read. Port: `buildWriteDeniedPaths/Prefixes` + `getReadBlockError` into exec-tools, cover fs_read/fs_write/fs_search + skill-script runner. Small, self-contained, high value.

### WS12 — Webhook hardening (`gateway/platforms/webhook.py:376-697`)
Auth-before-body (Content-Length cap → raw read → HMAC verify → THEN json parse); supports GitHub `X-Hub-Signature-256` / GitLab token / Svix / generic HMAC; **fail-closed when route has no secret**; refuses no-auth mode on non-loopback binds; per-route 60s-window rate limit; **delivery-id idempotency cache** (TTL 1h, X-GitHub-Delivery / svix-id); event-type filter returns 200-"ignored". Also: subscription model with per-route `prompt` template, `skills` list, `deliver` target, `deliver_only` mode. Our `/webhooks/:slug` has none of this. Pairs with WS3's webhook-safe toolset to make webhooks actually safe to expose.

### WS13 — Registry hardening pack (`tools/registry.py`, `conversation_loop.py:1411-1522`)
- **check_fn TTL-cached availability probes** (~30s): tools declare a zero-arg availability check (Docker up? binary present?); registry caches; unavailable tools drop from listings instead of failing at dispatch. Our gates are static env checks — same shape, add TTL probe support.
- **Per-tool `max_result_size_chars`** + global output caps (50KB bytes / 2K lines / 2K per line, config-overridable): we cap browserless HTML ad-hoc; make it a registry-level field enforced at dispatch.
- **finish_reason=length recovery**: text-only truncation → "continue where you left off" retry (≤3); truncated tool_calls → boost max_tokens and retry (≤3); **thinking-exhaustion detection** (think-tags but no content after) → targeted user-facing error. Port into both planes' loops.
- Registry `_generation` counter for cache invalidation on MCP refresh — we rebuild lists every turn; cheap optimization.

### WS14 — Context references (`agent/context_references.py:62-203`)
`@file:path[:start-end]`, `@folder:`, `@diff`, `@staged`, `@git:`, `@url:` parsed out of the user message and expanded into fenced context blocks at turn time, with token budgets (50% hard / 25% soft of context) and a sensitive-path blocklist. Natural fit for dashboard chat + Discord. Builds on WS11's read denylist.

### Noted but NOT adopted (with reasons)
- **AsyncLocalStorage session context** — hermes needed it because adapters used process-global env; our context flows through function params already. No race to fix.
- **Multi-process OAuth token-race resync** — single-process; our claude-interactive OAuth is delegated to the CLI itself.
- **ACP adapter / OpenAI-compatible server / MoA / kanban tools / computer_use** — out of scope for harness stability; revisit if we want NeuroClaw as a backend for external frontends.
- **Codex Responses event-stream assembly + cross-issuer reasoning guards** — relevant only to our codex app-server backend (CODEX_BACKEND=app-server, non-default); park until that's promoted.

---

## Part 3 — Revised sequencing

Priority logic: cost/reliability first (cache + health), then security quick wins, then the platform refactors, then the learning loop.

1. **Phase A — cost & reliability (pairs with usage-tracking work):**
   - WS1 (with system_and_3 layout + fenced turn-context + streaming scrubber)
   - WS2 (+ classifier-v2 action flags, aux-model chain formalization)
2. **Phase A.5 — security quick wins (small, independent, do anytime):**
   - WS11 file-safety denylists
   - WS12 webhook hardening
3. **Phase B — platform refactors (the planned provider-prune/chat-mode session):**
   - WS4 catalog → WS3 toolset profiles (chat + webhook-safe; webhook-safe now backed by WS12)
4. **Phase C — hygiene:**
   - WS5 skill curator (427 skills and counting) with snapshot/rollback + provenance
   - WS6+ compaction hardening (preamble, deterministic fallback, tool-result pruning pass, metrics)
5. **Phase D — capability:**
   - WS10 background review fork (depends on WS1's stable cached prompt to get the cost win)
   - WS7+ cron hardening (idle-based cap, catchup, [SILENT], wake gates, context_from)
   - WS13 registry pack
   - WS8 FTS5, WS9 approval scopes, WS14 @references — any order

## Open questions
1. WS10 cadence: every turn (hermes) vs every N turns vs idle-triggered? Hermes does post-turn always; our volume is lower — post-turn likely fine on aux model.
2. WS11: block `.env` reads even for the *project's own* `.env`? (Hermes blocks all `.env*` everywhere; our agents sometimes legitimately read project envs — suggest: block by default, allow via existing allowedToolOverrides.)
3. WS2 cooldown persistence: SQLite table (v1 spec) confirmed as right call — hermes persists pool state to disk too.
4. Keep v1's WS8/WS9 in scope or cut? (Unchanged recommendation: keep, Phase D.)
