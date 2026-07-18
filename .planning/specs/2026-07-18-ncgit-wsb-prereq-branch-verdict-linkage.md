# nc-git WS-B Prerequisite — branch↔verdict linkage + HMAC-signed review notes

**Status:** SPEC — awaiting A.S.A.G.I gate
**Author:** Oracle
**Date:** 2026-07-18
**Parent:** WS-B (Q5 merge-gate) — BLOCKED by A.S.A.G.I pending these two prerequisites
**Sibling context:** Phase 1 lock (shadow-live), WS-A CLI-provider shim (merged `b7eb8429`, dormant until restart)

---

## §0 — BINDING MANDATE (overrides body on any conflict; folded from A.S.A.G.I gate — APPROVE-WITH-CHANGES)

**M1 — Signer is in-process trusted-path ONLY (the crypto gap).** The HMAC protects payload *integrity*, not *caller authority*. The D3 signer MUST NOT be exposed as an agent-callable tool/CLI that accepts free-form `reviewer`/`verdict` args — that lets any agent request a validly-signed note claiming `reviewer:"A.S.A.G.I", verdict:"APPROVE"` (signature verifies, claim fabricated). The signer is invocable **only in-process from the trusted verdict path** (`holdout-reviewer.ts` / `review-service.ts`), where `reviewer` is the pipeline-assigned identity (`tier1`/`tier2`/etc.), never a caller-supplied string. No tool registry entry, no bash CLI that takes reviewer+verdict.

**M2 — Pin canonical serialization NOW as a fixed-order delimited string (not JSON.stringify).** The future WS-B verifier uses local `openssl` HMAC (bash), not Node. Node signer and bash verifier must agree byte-for-byte. Define the canonical string explicitly now — fixed field order, explicit delimiter, no JSON key-order/whitespace/encoding ambiguity, e.g. `v1|<sha>|<verdict>|<reviewer>|<task_id>|<ts_iso8601>` — and document it as the frozen wire format. Do not defer to implementation.

**M3 — `branch_sha` is reviewer-computed provenance, never caller-supplied.** Per Q-A: `branch_sha` MUST be computed by the reviewer process itself via `git rev-parse` at verdict time — never accepted as an input parameter (a caller can lie about what was reviewed). Apply the same explicit try/catch/never-throw convention as D1 (make "best-effort" structural, not implied).

**M4 — D4 scopes to MUTATING notes subverbs only, not bare `notes`.** `is_mutation()` matches on `$1` only, so blanket-adding `"notes"` would force `git notes show`/`list` (pure reads) through the flock — an inert-today trap that becomes a **nested-flock self-deadlock** when the future WS-B hook verifies a note via `nc-git.sh notes show` while a merge already holds the lock (60s `LOCK_WAIT_S` hang; distinct from and uncaught by the M1 fork-bomb fix). Gate only `notes add|append|edit|remove|merge|prune`; leave `notes show|list` lock-free. Add tests **both ways** (add → locks; show → does not).

**M5 — Q-B / Q-C ratified as written.** Fail-closed on HMAC key rotation (re-review, no key-id/versioned-key scheme) and local-only `refs/notes/nc-review` namespace are the correct minimal calls for this stage.

**M6 — Code lands via branch + recorded verdict, NOT direct-to-main.** Meta-flag on record: this spec doc landed as a direct locked commit to `main` by Oracle (`ee53d826`) — acceptable for a spec-only doc, but the D1/D3/D4 **code** changes MUST land via a worktree branch + post-build gate verdict, never direct-to-main by any agent (Oracle included). The prereq-for-fixing-bypasses must not itself set the precedent of bypassing.

**Build order:** D1 + D4 (with M4 subverb scoping) are safe to build immediately. D3 requires M1 (caller-auth boundary) + M2 (canonical serialization) pinned in the implementation from the start — cheap at spec stage, expensive to retrofit once a trusted signer exists.

---

## 1. Purpose & scope

WS-B (the Q5 merge-gate — "a branch cannot merge to main unless it carries a valid review verdict for its exact SHA") is the only mechanism that actually *stops* the gate-bypass pattern that has recurred every time this thread. A.S.A.G.I **BLOCKED** WS-B on two structural prerequisites, both of which are greenfield:

1. **No branch↔verdict linkage exists.** The `tasks` table has `verification_mode` and `terminal_outcome` but **no branch/SHA column** (verified: `pragma_table_info('tasks')` has no branch entry). Merges are manual and completely decoupled from the verdict. There is nothing to check against.
2. **Review notes are forgeable.** The intended verdict-carrier is `git notes`, but `git notes` is **not** in `nc-git.sh`'s `is_mutation()` list (`nc-git.sh:114`) — so any agent can write/overwrite a note without taking the lock, and there is no signature, so any agent can fabricate its own APPROVE.

**This spec builds ONLY those two prerequisites. It does NOT build the Q5 enforcement gate.** After this lands, WS-B becomes buildable as a separate, small spec (the hook check that reads the signed note). Enforce (`NC_GIT_ENFORCE=1`) is **out of scope** and stays `0` throughout.

**Non-goals (explicit):**
- No `reference-transaction` hook change. (That is WS-B proper.)
- No enforce flip.
- No change to Phase 1 / WS-A shim behavior.
- No auto-merge automation.

---

## 2. Deliverables

### D1 — `tasks.branch_ref` + `tasks.branch_sha` columns (the linkage)
Two nullable columns via the **exact idempotent migration pattern** at `db.ts:1994-2001` (`pragma_table_info` guard → `ALTER TABLE tasks ADD COLUMN`, wrapped in try/catch, never fails boot):
- `branch_ref TEXT` — the worktree branch a build task produced (e.g. `agent/coordination-lock`).
- `branch_sha TEXT` — the commit SHA that was reviewed.

Both nullable, no CHECK constraint, no backfill (existing rows stay NULL — inert).

### D2 — branch/SHA capture at the dispatch + review seams
- **Capture at build dispatch:** when a build task is created for an agent worktree, record `branch_ref` on the task row. (Best-effort — if unknown, leave NULL. NULL must never block anything.)
- **Stamp `branch_sha` at review time:** when the reviewer (`holdout-reviewer.ts` / review-service verdict path) records a verdict, capture the branch tip SHA it actually reviewed onto the task row, so the note and the row agree.

### D3 — HMAC-signed review-note writer (anti-forgery)
A server-side helper that writes the review verdict as a `git notes` entry **signed with an HMAC** over `{branch_sha, verdict, reviewer, ts}` using a **server secret from the broker** (mirror the `INGEST_SIGNING_KEY` pattern — new registry entry e.g. `SHARED_NCGIT_REVIEW_HMAC_KEY` → `NCGIT_REVIEW_HMAC_KEY`, resolved live via broker, **never in `.git/config` or logs**).
- Note namespace: `refs/notes/nc-review` (dedicated, not `refs/notes/commits`).
- Note payload: JSON `{ v:1, sha, verdict, reviewer, task_id, ts, sig }` where `sig = HMAC-SHA256(key, canonical(v,sha,verdict,reviewer,task_id,ts))`.
- A matching **verify** helper that WS-B will later call: recomputes the HMAC and rejects on mismatch/absent/tampered.
- The writer routes its `git notes add` **through `nc-git`** (so it takes the lock + is audited).

### D4 — close the `git notes` forgery hole in nc-git
Add `notes` to `is_mutation()` in `nc-git.sh:114`. After this, *any* `git notes` write in the main checkout must hold the lock (or use `NC_GIT_UNSAFE=1`), so a raw agent can no longer silently forge/overwrite a review note. Include a test asserting `git notes add` now takes the lock.

---

## 3. Why this is safe to land now (no behavior change)

- **D1/D2** add nullable columns + best-effort writes — zero effect on any existing flow; NULL is the safe default.
- **D3** is a *new* helper nothing calls in an enforcing way yet — it produces signed notes that only WS-B (future) will consume. Writing a note is inert until something reads it.
- **D4** extends the *shadow* lock's mutation list — in shadow mode it only *logs* would-block for lockless `git notes`; it cannot brick anything (enforce=0).
- No hook logic changes. No enforce flip. The Q5 gate that *acts* on any of this is a separate spec.

---

## 4. Open questions for the gate

- **Q-A:** Should `branch_sha` be captured from the reviewer's actual checkout tip, or passed explicitly by the dispatcher? (Reviewer-tip is truthful to what was reviewed; dispatcher-passed is simpler but can drift if the branch advances mid-review.)
- **Q-B:** HMAC key rotation — if the broker key rotates, previously-signed notes fail verify. Acceptable (verdicts are short-lived, re-review is cheap), or do we need a key-id/versioned-key scheme in the note payload?
- **Q-C:** Should the note namespace `refs/notes/nc-review` be pushed to the backup remote (durable audit) or stay local-only (like the audit log)? Local-only is simpler and matches current audit posture.
- **Q-D:** `git notes` reentrancy — the D3 writer calls `git notes` *through* nc-git, and nc-git's own internal calls use `NC_GIT_REAL_GIT` (the M1 fork-bomb fix). Confirm the note-writer path can't re-enter the shim. (Should be fine — it's an explicit `nc-git.sh notes add`, not a bashRun git — but the gate should verify.)

---

## 5. Rollout

Ships behind the same shadow posture as everything else — **no enforce flip**. This is pure infrastructure: columns + a signer + one mutation-list entry. It makes WS-B *buildable*; it does not change what merges are allowed today. The Q5 gate (which reads the signed note in the `reference-transaction` hook and, in enforce mode, blocks an unreviewed merge to main) is the follow-up spec that finally closes the bypass class — but only after this prerequisite is merged and the HMAC key is provisioned in the broker.
