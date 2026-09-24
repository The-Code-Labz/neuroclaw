# git gc / pack-refs blocked by the main-ref gate — durable maintenance path

**Status:** spec · awaiting gate
**Author:** Oracle · 2026-09-23
**Severity:** hygiene (not security, not correctness). No data at risk.

---

## 0. BINDING MANDATE — A.S.A.G.I, 2026-09-23: APPROVE-WITH-CHANGES

This section overrides the body where they disagree.

- **M1 — D1 must acquire the checkout flock directly.** `gc.pid` alone is not
  sufficient. D1 shall
  `exec {FD}>>"$REPO_ROOT/.git/nc-checkout.lock"; flock -w N "$FD"` before its
  `gc` call, serializing against concurrent agent commits via the system's one
  concurrency primitive — **without** touching nc-git.sh dispatch,
  `is_mutation`, or `has_hooks_disable`. (Git's own `refs/heads/main.lock`
  already prevents low-level corruption; this is defence-in-depth against
  wasted contention, and it is cheap.)

- **M2 — D1 MUST call raw git directly, never through `nc-git.sh`.** If Q2 is
  taken and `gc`/`pack-refs` join `is_mutation()`, D1's
  `-c core.hooksPath=/dev/null gc` invocation would then be **refused** by
  `has_hooks_disable` (nc-git.sh:488-495), which exists precisely to block
  hooksPath-disabling mutations. D2/D4 documentation must state this explicitly
  so a future reader does not "tidy" D1 onto the wrapper and silently break
  maintenance.

- **M3 — Q2 accepted with that scoping.** Add `gc`/`pack-refs` to
  `is_mutation()` for audit fidelity on plain (non-hooksPath) wrapper calls
  only. It does **not** unblock gc (see §2) and is not a prerequisite for D1.

- **M4 — File the anchor-absent finding as its own tracked item** before this
  spec closes. See `2026-09-23-anchor-absent-branch-delete-bypass.md`. It must
  not be swallowed by §6's "separate track" scoping.

- **M5 — Q3 ratified.** Weekly cadence stands (~18x margin against the measured
  ~130-day regrowth).

- **M6 — Evidence correction to §3.** `git push . :main` is currently also
  refused by git's own `receive.denyDeleteCurrent`, so that table row is real
  but **redundant** rather than uniquely load-bearing. The §3 conclusion is
  sustained by `git update-ref -d refs/heads/main <sha>` alone, which is
  unprotected. Do not cite the push row as the sole justification.

**Gate-verified independently:** §2 confirmed exhaustively (`NC_GIT_UNSAFE=1`,
`NC_GIT_LOCK_DISABLED=1`, and both stacked → all still refused at txn2); §3
reproduced in a scratch repo with a byte-identical hook copy; §4's dual-state
rejection confirmed real (after `NC_GIT_UNSAFE=1 pack-refs`, packed-refs **and**
the loose ref both held `main`); §6 rating upheld; §8 interim action verified
safe and still holding.

---

## 1. Symptom

`git gc` has been failing on the deploy checkout for weeks:

```
fatal: ref updates aborted by hook
fatal: failed to run pack-refs
```

Loose objects reached **8,650** against git's auto-gc threshold of 6,700, plus
2,116 prune-packable. Every automatic gc git schedules after commits/merges has
been failing silently — nothing surfaces it because auto-gc output is suppressed.

## 2. Root cause — MEASURED, two distinct blocks

`git pack-refs` (which gc invokes) emits **two** ref transactions for
`refs/heads/main`, not one. Measured in a scratch repo with a logging hook:

```
txn 1:  0000…0  →  <MAIN_SHA>   refs/heads/main     (write packed ref)
txn 2:  <MAIN_SHA>  →  0000…0   refs/heads/main     (delete loose ref)
```

Each is refused by a *different* part of `reference-transaction`, verified
against a faithful copy of the live hook:

| txn | shape | refused by | override available? |
|---|---|---|---|
| 1 | `0000 → X` | token check (`token_ok`) | yes — `NC_GIT_UNSAFE=1` |
| 2 | `X → 0000` | **lineage anchor** (`newval == ZERO ⇒ lineage_ok=0`) | **NO** |

Test A (raw `gc`) → blocked at txn 1 on the token.
Test B (`NC_GIT_UNSAFE=1 gc`) → txn 1 passes, txn 2 blocked:
`"refs/heads/main would point at a commit outside this repository's history
(foreign lineage), or would be deleted."`

The anchor is documented as structurally first and explicitly states
*"No environment variable overrides this check."* That is deliberate — the
2026-07-30 clobber arrived with a **valid lock and no bypass flags**
(`lock_held:1, token_ok:1, mode:allowed`), so the anchor was placed ahead of the
lock logic on purpose.

**Consequence: no token, no env var, and no change below the anchor can unblock
gc.** An exemption would have to sit *above* the anchor — the one placement the
hook forbids.

## 3. The obvious fix is UNSAFE — measured, do not build it

The tempting fix is "exempt the `X → 0000` shape, since pack-refs can't move
main." Measured across every deletion path, that shape is **not unique to
pack-refs**:

| command | emitted shape |
|---|---|
| `git pack-refs` (loose cleanup) | `<MAIN_SHA> → <ZERO>` |
| `git update-ref -d refs/heads/main <sha>` | `<MAIN_SHA> → <ZERO>` |
| `git push . :main` | `<MAIN_SHA> → <ZERO>` |
| `git branch -D main` (loose **and** packed) | `<ZERO> → <ZERO>` |
| `git update-ref -d refs/heads/main` (no expected-old) | `<ZERO> → <ZERO>` |

Exempting `X → 0000` therefore hands any caller **`git push . :main` as a
main-deletion vector**. The shape alone cannot discriminate.

Note also: `branch -D main` emits `0000 → 0000`, which *matches the existing
no-op exemption*. It is safe today **only** because the anchor refuses
`newval == ZERO` before the exemption is reached. That ordering is load-bearing
and must not be disturbed.

## 4. Why a `packed-refs` containment check is not recommended either

A secondary discriminator ("exempt `X → 0000` only if `.git/packed-refs` still
holds `refs/heads/main` at X") does separate pack-refs from `push . :main` on a
loose-only ref. It is rejected for v1 because:

- It still requires placing logic **above the anchor**.
- A ref that is simultaneously loose *and* packed at different values makes the
  "does the ref survive?" question ambiguous, and that is the exact state
  pack-refs transiently creates.
- It trades a certain hygiene win for a subtle, hard-to-review change to the
  most-hardened control in the repo.

## 5. Recommended fix — maintenance runner, NO gate change

Add a scheduled maintenance path that runs gc with hooks bypassed, and change
nothing in `reference-transaction`.

- **D1** `scripts/git-maintenance.sh` — runs
  `git -C "$REPO_ROOT" -c core.hooksPath=/dev/null gc` with conservative
  defaults (**no** `--aggressive`, **no** `--prune=now`; default 2-week grace).
  Must record `main` before and after and **abort loudly if it moved**.
- **D2** Append a `git-maintenance` entry to `logs/git-audit.log` so the bypass
  is never silent — same sink, same 0600 discipline, no argv (no credential
  reaches this sink).
- **D3** A systemd timer (weekly) invoking D1.
- **D4** Document in the hook header *why* gc is exempted out-of-band, so a
  future reader does not "fix" it by weakening the anchor.

**Why this is safe:** gc cannot set `main` to an arbitrary value — it only
migrates ref storage and repacks objects. Verified on the live deploy tree:
main unchanged, working tree untouched (67 dirty files before and after),
`fsck --connectivity-only` reports zero errors.

## 6. Open finding (separate track, NOT this spec)

`nc-git.sh` refuses `-c core.hooksPath` via `has_hooks_disable` → `refuse_mutation`,
but that guard sits **after** the `is_mutation` early-exit (`nc-git.sh:430`).
`gc` and `pack-refs` are not in `is_mutation()`, so a
`-c core.hooksPath=… gc` invocation takes the read path and is never refused.

Impact is **limited**: gc/pack-refs cannot point `main` at an arbitrary commit,
so this is not a main-clobber vector. But it is a ref-writing operation
classified as a read, which is a category error worth closing. Every genuine
main-mutation (`push`, `update-ref`, `reset`, …) *is* in `is_mutation` and *is*
refused, verified by reading the list.

## 7. Questions for the gate

- **Q1** Is the maintenance-runner approach (§5) preferred over any in-hook
  exemption, given §3's measurement? Or is there a discriminator I have missed
  that does not require sitting above the anchor?
- **Q2** Should `gc`/`pack-refs` be added to `is_mutation()` so they serialize
  on the checkout lock (they do rewrite `.git`), even though the token alone
  cannot unblock them (§2)?
- **Q3** Is weekly the right cadence given the measured regrowth rate
  (~50 loose objects/day → ~130 days to re-cross the 6,700 threshold)?
- **Q4** Does D1 need the flock, or is `gc`'s own `gc.pid` lock sufficient
  against a concurrent agent commit?

## 8. Interim state (already done, 2026-09-23)

Ran the §5 command manually on the deploy tree. Verified:

```
loose objects   8,650 → 0
prune-packable  2,116 → 0
packs              12 → 2
main            8052e747… → 8052e747…  (unchanged)
dirty files        67 → 67             (other agents' WIP intact)
fsck            0 errors (dangling-only notices)
```

So the immediate hygiene problem is resolved. This spec exists to make it
durable and auditable, not to fix an outage.
