# FINDING: anchor-absent state lets `git branch -D main` bypass the gate entirely

**Status:** open finding · not scheduled · **NOT live today**
**Found by:** A.S.A.G.I, 2026-09-23, during the gate on
`2026-09-23-git-maintenance-gc-unblock.md` (surfaced by an explicit
"sanity-check this thing I ruled benign" prompt — it was not the subject of
that spec).
**Severity if it ever goes live:** high — single-file-deletion attack chain
against `refs/heads/main`.

---

## The chain

```
rm .git/nc-git-anchor
git branch -D main        →  "Deleted branch main (was 9554161)."  exit 0
```

Measured by A.S.A.G.I in a scratch repo with a byte-identical copy of the live
hook, **with `enforce=1` and no override flags set**. Audit trail:

```
mode:anchor-absent   result:0
mode:noop-exempt     result:0
```

## Why it works

Two behaviours compose into a hole that neither has on its own:

1. **`git branch -D main` emits `0000 → 0000`** (measured — true whether the
   ref is loose *or* packed; it is never `X → 0000`). That shape matches the
   no-op exemption at the bottom of the hook (`oldval == newval`).
2. **The anchor-absent branch (hook lines ~310-327) falls through instead of
   exiting.** It is permissive *by design* — the comment says
   *"Behaviour stays permissive on purpose — a fresh clone has no anchor yet
   and must still be usable"* — and it audits as `anchor-absent` rather than
   refusing.

With the anchor present, deletions are caught first: `newval == ZERO` means
`lineage_ok` never becomes 1, so the anchor refuses with
`foreign-lineage-refused`. That ordering is the **only** thing protecting the
no-op exemption from the deletion shape.

Remove the anchor and control flow reaches the no-op exemption directly —
**bypassing the token check, the enforce flag, and the kill switch, none of
which are ever evaluated.**

## Why it is NOT live today

Verified on the deploy tree 2026-09-23:

- `.git/nc-git-anchor` = `c928eb6e…` — the repo's actual root commit
- `.git/nc-git-enforce` = `1`

So the anchor path is taken and deletions are refused. This is a **latent**
defect, not an active one.

## Why it is worth tracking anyway

The protection depends on the continued existence of one unversioned file in
`.git/`. `.git/` is not covered by the repo, not covered by the backup remote,
and `rm` of a single file is not an operation anything currently alarms on.
The hook's own permissive-on-missing design means the degradation is **silent**
— it audits, but it does not refuse, and nothing reads that audit line in real
time.

Contrast with the sibling case the hook already handles well: an anchor that is
present but *unresolvable* fails **closed** (`mode:anchor-unresolvable`,
exit 1) with a detailed operator message. Absent and unresolvable are treated
oppositely, and absent is the easier state to induce.

## Candidate fixes (not yet designed or gated)

- **A — Refuse deletions unconditionally**, independent of anchor state. A
  deletion of `refs/heads/main` is never legitimate on the deploy checkout;
  it does not need the anchor to be judged. Narrowest fix, and it closes the
  chain at the shape rather than at the anchor.
- **B — Make anchor-absent fail closed for `newval == ZERO` only.** Preserves
  the fresh-clone ergonomics the comment cares about (ordinary commits still
  work with no anchor) while removing the deletion path.
- **C — Alarm on anchor loss.** Surface `mode:anchor-absent` somewhere a human
  actually sees, rather than only in the audit file.

A and B are not mutually exclusive; A is the stronger statement and probably
the right v1.

## Explicitly out of scope of the gc spec

The gc/maintenance spec must not absorb this. Recorded separately per its
**M4** so it survives that spec closing.
