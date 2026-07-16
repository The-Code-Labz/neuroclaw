# Spec: Auto-populate `verification_mode` at task creation

**Status:** REVISED v2 — ASAGI APPROVED (contingent on the binding correction below)
**Author:** Oracle
**Date:** 2026-07-15
**Scope:** Durable follow-up to the reconcile-gate hotfix (`13923c54`).

## ⚠️ ASAGI binding correction (v2)

The review-time fallback in `holdout-reviewer.ts` currently guards on
`verification_mode == null && REVIEW_MARKER_RE`. With creation-time populate, a
task auto-classified `'reconcile'` at birth but **later retitled/re-described as
review-only** would have a non-null mode → the `== null` guard blocks the fallback
→ it fail-closes, whereas the hotfix (mode always null) would have bypassed it.
That re-introduces the exact false-force-fail class this chain closes.

**Fix (mandatory): drop the `verification_mode == null` restriction** from the
fallback. The *current* title/description reading becomes authoritative for the
bypass regardless of the stored mode — so a retitle-to-review is honored. An
explicit dispatcher `'reconcile'` still fail-closes only when the current text
does NOT read as review. This restores full hotfix parity and makes the design
truly monotonic.

ASAGI confirmed clean: single write-site (all callers funnel through `createTask`),
leaf-module import safety, immutability-guard non-interaction, skip-backfill (Q1),
title+description parity (Q2).

## Problem

The deterministic reconcile gate (`holdout-reviewer.ts`) decides whether a
review→done transition must assert "main HEAD moved during the task." It keys off
`tasks.verification_mode` (`'reconcile'` | `'review'` | NULL).

**`verification_mode` is never populated.** It is a creation-only field that a
dispatcher was *supposed* to set, but nothing in the codebase writes it. So every
reconcile/merge/review-titled task hit the fail-closed branch and was
force-failed — including a task literally titled *"review-only, do NOT merge"* and
the meta-task to fix this very bug. Empirically confirmed against the live task DB
(all failed reconcile-matching rows carry `verification_mode = NULL`).

The hotfix `13923c54` added a **review-time title heuristic** as a fallback: when
mode is NULL and the title reads as review/audit/gate, bypass the HEAD-moved
assertion. That stops the force-fails, but it re-derives the classification on
every review and leaves the column meaningless.

## Goal

Make `verification_mode` an actual, populated, auditable column by classifying it
**once at task creation**, using logic **shared** with the review-time path (no
drift). The review-time title heuristic stays as a legacy safety net for rows
created before this fix.

## Non-goals

- No change to the gate's *decision* for any task (this is behaviorally a no-op
  for new tasks vs. the hotfix — it only moves the classification earlier and
  makes it durable). Strictly monotonic: cannot introduce a new failure or
  deadlock.
- No retroactive backfill of existing NULL rows (the review-time fallback already
  covers them; a backfill is optional future work, called out below).
- No change to the immutability guard (update path already strips
  `verification_mode` — `registry.ts:3053`).

## Design

### 1. New shared module `src/system/task-classification.ts`

Extract the two regexes (currently duplicated inside `holdout-reviewer.ts`) into a
single pure module both creation and review import. No dependencies (takes plain
strings) → zero circular-import risk (`task-manager` is low-level; importing a
leaf module is safe).

```ts
// Gate-relevant reconcile/merge detector (git-context required).
export const RECONCILE_RE = /* moved verbatim from holdout-reviewer */;
// Broader review/audit/gate marker.
export const REVIEW_MARKER_RE = /* moved verbatim */;

/** Classify a task for the reconcile gate. Returns the mode to STORE, or null
 *  when the gate does not apply (task is not a reconcile/merge at all). */
export function classifyVerificationMode(
  title: string, description?: string | null,
): 'reconcile' | 'review' | null {
  const text = `${title} ${description ?? ''}`;
  if (!RECONCILE_RE.test(text)) return null;        // gate does not apply
  if (REVIEW_MARKER_RE.test(text)) return 'review'; // review/audit/gate → bypass
  return 'reconcile';                               // genuine merge → assert HEAD moved
}
```

**Order is load-bearing:** review-marker check comes *after* confirming
reconcile-relevance but *before* defaulting to `'reconcile'`, so
`"review the merge gate"` → `'review'` (matches the hotfix precedence exactly).

**Scope note:** we only populate the column for *gate-relevant* tasks
(RECONCILE_RE match). A normal `"review the logs"` task returns `null` — it never
matches RECONCILE_RE at review time either, so the gate is irrelevant to it and we
avoid polluting the column on thousands of unrelated rows.

### 2. `createTask` (task-manager.ts) — populate when absent

Precedence:
1. explicit `opts.verification_mode` (dispatcher override) wins
2. else `classifyVerificationMode(title, opts.description)`
3. (that returns null for non-gate tasks — unchanged behavior)

```ts
const resolvedVerificationMode =
  opts.verification_mode ?? classifyVerificationMode(title, opts.description);
// ... INSERT uses resolvedVerificationMode instead of `opts.verification_mode ?? null`
```

Add a `logAudit('task_verification_mode_autoset', ...)` only when auto-classified
non-null, for traceability.

### 3. `holdout-reviewer.ts` — import the shared regexes, keep the fallback

- Delete the local `RECONCILE_RE` / `REVIEW_MARKER_RE`, import from the new module
  (single source of truth — no drift).
- Keep the existing review-time NULL-fallback block verbatim. It now only fires
  for **legacy rows** (created before this fix) since new gate-relevant tasks
  carry an explicit mode. Belt-and-suspenders — harmless, still monotonic.

## Why this is safe (monotonicity argument)

For any **new** task:
- non-reconcile → `null` (same as today; gate never runs)
- reconcile + review-marker → `'review'` → gate bypasses (identical to hotfix)
- reconcile, no review-marker → `'reconcile'` → gate asserts HEAD moved (identical
  to hotfix's fail-closed branch)

So the *decision* is unchanged; only the *storage location* of the classification
moves from review-time re-derivation to creation-time. The value becomes durable
and auditable. No task that passed before fails now, and vice-versa.

## Verification

1. `tsc --noEmit` clean.
2. Unit-style probe (in-tree, no DB writes needed): assert
   `classifyVerificationMode` returns the right mode for: a genuine merge title, a
   "review-only do NOT merge" title, a "GATE REVIEW: ..." title, and a plain
   "fix the parser" title (→ null).
3. Live probe: create a task titled "reconcile worktrees onto main" → confirm the
   stored row has `verification_mode='reconcile'`; create "review-only: do NOT
   merge X" → confirm `'review'`. Delete both probe rows.
4. Confirm holdout-reviewer still compiles and the legacy NULL-fallback path is
   intact.

## Open questions (for ASAGI)

- **Q1 — Backfill?** Should we one-time backfill existing NULL rows via the same
  classifier at boot? Leaning **no**: the review-time fallback already covers them,
  and a boot UPDATE touching the whole tasks table is more risk than value for a
  field only the gate reads. Called out as optional.
- **Q2 — Description weight.** The classifier reads `title + description`. A long
  description could false-match a review marker and downgrade a genuine merge task
  to `'review'`. Mitigation options: (a) title-only classification, or (b) keep
  title+desc (matches the review-time path exactly). Leaning **(b)** for parity —
  but flag if title-only is safer.
