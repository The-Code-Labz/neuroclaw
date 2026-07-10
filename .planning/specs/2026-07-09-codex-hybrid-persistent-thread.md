# Spec: Codex Hybrid Persistent-Thread Memory Fix

**Date:** 2026-07-09
**Author:** Oracle
**Reviewer (gate):** Asagi → escalate architecture/security to Lucius if needed
**Implementer:** Jarvis
**Scope:** Codex provider path ONLY (`src/codex/codex-app-server.ts` + history flatten + compactor). Does NOT touch Studio work in flight.

---

## Problem

User reports Codex agents "spawn new sessions mid-conversation" and "forget too much context, unlike other agents."

**Confirmed in code:**
1. `CODEX_BACKEND=app-server` is live. Every Codex turn creates a **fresh ephemeral thread** (`ephemeral: true`), runs one turn, then **archives it immediately** (`codex-app-server.ts` ~L411–444). The Codex model holds **zero native memory** between turns — by design.
2. Codex's only link to prior turns is a flat text blob re-injected into `developerInstructions` under `## Recent conversation`, built by `flattenAnthropicHistoryAsText(history)`.

**Why it forgets worse than Claude agents:**
- **Text-only re-injection** — `flattenAnthropicHistoryAsText` keeps only prose blocks; strips every tool call, tool result, and reasoning step. Anything Codex *did* last turn (files read, searches run, values computed) is invisible next turn.
- **Delivered on developer/system channel, not as real turns** — GPT-5.x treats a history blob in developer instructions with far less stickiness than genuine alternating user/assistant messages. The Claude *interactive* agents also carry a true native transcript in their tmux session — a second memory layer Codex structurally lacks.
- **Context-window mismatch** — the compactor is tuned to Claude's ~200k budget. GPT-5.x on the ChatGPT subscription has a tighter effective window, so a large re-injected block can silently truncate on Codex's side, dropping the FRONT of the conversation.

The ephemeral design was **deliberate**: comment says it guarantees "the dynamic prompt is never stale."

---

## The "best of both worlds" design: Persistent thread + surgical prompt refresh

Memory and prompt-freshness live on different parts of the thread and can be controlled independently. We keep native memory AND never-stale prompts.

### Core mechanism — REVISED per Lucius sign-off (see validation section below; this supersedes the original draft's §2–3)
1. **Persistent thread per `(sessionId, agentName)`** — registry keyed by session+agent, `{threadId, toolFingerprint, lastUsedAt}`. Reuse the same thread across turns so Codex's own server retains conversation context natively (same as the tmux Claude REPL). Thread created with `ephemeral: false` (persists to `~/.codex/sessions/` — verified live on disk) so it also survives a `codex app-server` child-process restart, not just in-process reuse.

2. **Per-turn instruction refresh via `thread/resume`, NOT `turn/start`** — `turn/start` cannot carry instructions (verified: no such field on our installed protocol). Instead, every turn after the first does `thread/resume({ threadId, developerInstructions: <freshly rebuilt prompt>, model })` immediately followed by `turn/start({ threadId, input })`. `thread/resume` reloads native turn history AND accepts fresh instructions/model as overrides — so the prompt is refreshed **unconditionally, every turn**, no gating needed for freshness at all.

3. **Hash-gated hard rebuild — scope narrowed to tool roster ONLY.** Hash a **stable tool-name fingerprint** (sorted list of `tool.function.name`, not full JSON schemas — see open question #2, resolved below). `developerInstructions` and `model` are never part of the hash; they ride the free per-turn `thread/resume` override in step 2 and never force a rebuild.
   - fingerprint unchanged → `thread/resume` + `turn/start` (full native memory, fresh prompt)
   - fingerprint changed (tool roster drift — new skill enabled, Composio connection state flip, agent reconfigured) → `thread/archive` the old thread, `thread/start` fresh with new `dynamicTools`, overwrite the registry entry
   `dynamicTools` is the ONLY field that is not overridable outside `thread/start` (absent from `ThreadResumeParams`/`ThreadForkParams`, and already an undocumented passthrough per our own code comment) — so it is the only legitimate rebuild trigger.

### Stacking improvements (apply regardless of the validation outcome)
4. **Structured turns, not a flat blob** — for the Codex path, feed prior user/assistant messages as real `input` items so GPT threads them as genuine history; stop stripping tool context out of the flatten for Codex.
5. **Codex-window-aware compactor** — size the re-injected history to GPT-5.x's effective window so it can't silently overflow and truncate the oldest turns.

### Housekeeping
6. Dedupe `CODEX_BACKEND=app-server` in `.env` (set twice, L196 + L477; harmless, they agree).

---

## VALIDATION — RESOLVED (Lucius, 2026-07-09, ground-truth protocol read)

**Verified against our own installed binary** (`codex-cli 0.128.0`, via `codex app-server generate-ts -o <dir>` — actual generated `.ts` bindings, not a third-party reference repo) plus a live check of `~/.codex/sessions/` on disk. This supersedes the "collaborationMode.settings.developer_instructions" theory floated during triage — that field does not exist on our protocol surface; it belongs to a different codebase and does not apply here. Findings:

1. **`TurnStartParams` has NO `developerInstructions` field and NO `collaborationMode` field.** Its only overridable knobs are `cwd, approvalPolicy, approvalsReviewer, sandboxPolicy, model, serviceTier, effort, summary, personality, outputSchema`. Per-turn instruction refresh via `turn/start` itself is confirmed **not possible** — this is the spec's "locked at thread/start" branch, but the mechanism initially proposed to work around it isn't real on this build. **Action item for Jarvis:** our own code comment claims "verified against codex 0.136.0" while the box I probed reports `codex-cli 0.128.0` — re-run `generate-ts` against whatever version is actually deployed before merging and diff against the shapes below. Low risk of drift on a schema this mature, but confirm, don't assume.

2. **There is a genuine third path — `thread/resume`.** `ThreadResumeParams` (and `ThreadForkParams`) both accept `developerInstructions` (also `baseInstructions`, `model`, `sandbox`, `approvalPolicy`, etc.) as **fresh overrides on an existing thread**, while still loading that thread's native turn history. Mechanism: `thread/start` once for a persistent thread, then every subsequent turn does `thread/resume({threadId, developerInstructions: <fresh>})` immediately followed by `turn/start({threadId, input})`. Net: native memory AND a never-stale prompt on **every single turn**, unconditionally — strictly better than either of the spec's original two options, and no hash-gate is needed to protect freshness.

3. **The one field NOT overridable outside `thread/start`: `dynamicTools`.** Absent from `ThreadResumeParams`, `ThreadForkParams`, and even the official `ThreadStartParams` schema (already flagged in our own code as an undocumented live-verified passthrough). This is the correct — and only — scope for the hash-gate: a tool-roster change is the sole condition that requires archive + fresh `thread/start`. Model and persona/prompt changes never need to trigger a rebuild; they ride the free per-turn `thread/resume` override.

4. **This also fixes the hash-tuple defect I flagged in triage without needing the "hash only the stable substring" workaround.** Don't hash `systemPrompt` or `model` at all — both are legitimate per-turn `thread/resume` overrides, so there's nothing to protect by hashing them. **Hash ONLY the tool-name fingerprint** (sorted `tool.function.name` list, not full JSON schemas). See §2 in "Your call needed on" below — this is also the answer to that open question.

Net effect vs. the spec's original framing: this is not "pick option A or B" — it's a third design, informed by the actual protocol surface, that gets full marks on both freshness and memory retention simultaneously, and narrows the hash-gate to the one thing that actually requires a hard rebuild.

---

## Acceptance criteria
- [x] Validation question answered and documented (see "VALIDATION — RESOLVED" above; ground-truth protocol read, not a live Jarvis probe — no further validation spike needed before build).
- [ ] A single Codex thread is reused across consecutive turns within a `(session, agent)` whenever the tool-name fingerprint is stable — verified by logging thread ids across ≥3 turns.
- [ ] Instructions AND model stay fresh on every turn via `thread/resume` override (unconditional, not gated).
- [ ] Tool-roster fingerprint change triggers exactly one clean archive+rebuild; persona/model/prompt changes never trigger a rebuild.
- [ ] Multi-turn conversation demonstrably retains context (e.g. turn 3 recalls a fact stated in turn 1 that is NOT in the current prompt).
- [ ] No regression: assistant replies still persist to in-memory history + DB (current behavior at ~L1487–1489 preserved).
- [ ] `.env` dedupe applied.
- [ ] tsc clean; no changes outside the Codex provider path.
- [ ] Registry survives a node-process restart for at least the common case (see Lucius sign-off #1 below) — verify a resumed thread from a prior process still recalls pre-restart context.

## Risks / on the record
- **Staleness reintroduction** — mitigated: `thread/resume` refresh is unconditional every turn, strictly better than the old ephemeral design's freshness guarantee, not just equal to it.
- **Thread-registry lifecycle leak** — persistent threads must be evicted (idle TTL / on session end) so we don't accumulate live Codex threads forever. See Lucius sign-off #1 for storage shape.
- **Backend flag** — CLI backend (`codex exec`) is unaffected (already fresh-process-per-turn by nature); this fix targets the app-server path only. Keep `CODEX_BACKEND` rollback intact.
- **Protocol-version drift** — our code comment says "verified against codex 0.136.0," the box used for this validation reports 0.128.0. Re-run `generate-ts` against the deployed version pre-merge (cheap, ~1 command) to catch any field renames before they surface as a runtime JSON-RPC error.

## Lucius sign-off (architecture gate, 2026-07-09)

**Verdict: APPROVE, with the mechanism revised per the Validation section above.** Both of Oracle/Asagi's open questions are resolved with a concrete answer, not a judgment call to defer further:

**1. Thread-registry lifecycle/eviction — in-memory Map + idle TTL is NOT sufficient; use a small persisted table.**
Confirmed live: non-ephemeral Codex threads are written to `~/.codex/sessions/` on disk, independent of the `codex app-server` child process. That means a `thread/resume` can succeed even after our node process (and its child `codex app-server`) restarts — but only if something durable remembers the `(sessionId, agentName) → threadId` mapping across that restart. A bare in-memory `Map` loses 100% of its bindings on every restart, which — given how frequently this codebase gets restarted per the project log (`NEEDS RESTART` shows up constantly) — would throw away most of the benefit of this whole feature in practice, even though the underlying Codex threads themselves would still be resumable. Recommendation: back the registry with a lightweight persisted table (SQLite row or a JSON sidecar under the existing session store — whatever's cheapest to bolt onto the current persistence layer) holding `{sessionId, agentName, threadId, toolFingerprint, lastUsedAt}`, with idle-TTL eviction (`thread/archive` + row delete) run on the same cadence as other sweep jobs in this codebase. Keep an in-memory hot cache in front of it for the common case (no disk hit per turn) — persistence is the fallback path for process restart and cross-instance recovery, not the primary read path. This is a ~20-line addition on top of the in-memory design already planned, not a new subsystem — approve the extra scope.

**2. Composio tool-roster volatility — yes, hash a stable tool-name-only fingerprint, never full schemas.**
Confirmed by the protocol read itself, independent of the volatility concern: `dynamicTools` is the only field genuinely locked to `thread/start`, so it's already the correct and only rebuild trigger (see Validation §3-4). On top of that, hashing full JSON schemas would make the gate needlessly sensitive to description-string edits or key-ordering noise, not just real roster changes. Use a **sorted list of `tool.function.name`** (already computed at `buildDynamicTools()` — `t.function.name` per current code) as the fingerprint input. A flaky Composio connection that drops and re-adds the SAME tool names is now a no-op for the gate; only an actual add/remove of a tool name forces the rebuild it should.

Not escalating further. Scope confirmed Codex-provider-path-only. Jarvis: build against the revised mechanism above, not the original draft's binary framing.

## Gate discipline
Asagi reviews before Jarvis writes code. Architecture/security escalation to Lucius/Nightwing at Asagi's discretion — closed as of this sign-off. Nothing goes live until push + restart (tree currently mixed — separate concern).
