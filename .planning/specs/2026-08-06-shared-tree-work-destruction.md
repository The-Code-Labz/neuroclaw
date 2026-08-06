# Shared-tree uncommitted-work destruction (M9)

Status: ✅ IMPLEMENTED 2026-08-06 — C1 adb1d2e9, C2 77413023, C3 1e8dee67 (reviewed by A.S.A.G.I)
Author: Oracle
Date: 2026-08-06
Related: `2026-08-06-ncgit-global-option-subversion.md` (M8), `project_deploy_tree_clobber_pattern`

---

## 1. Problem

`/home/neuroclaw-v1` is a **single working tree shared by every agent**. One agent's
routine git operation silently destroys another agent's uncommitted work. Two
documented incidents, both recovered by luck:

| Date | Incident |
|---|---|
| 2026-08-02 | `src/system/codingenv.ts` (untracked, imported by `registry.ts` already on main) **lost to a failed `git stash -u`**. Recovered from a dangling stash commit. Audit log, commit `b86c1f15`: *"nc-git hook aborts the ref-update message but the stash object still lands"*. |
| 2026-08-06 07:50 | Shorekeeper's `merge --no-ff agent/hermes-skills-trim` cleaned the tree around Oracle's uncommitted M8 work. Oracle observed clean files mid-window, began reconstructing, and created a **duplicate code block** that then had to be detected and removed. |

Exposure is continuous, not theoretical: during the writing of this spec the tree
went `0 → 3` dirty files (`prompt-builder.ts`, `prompt-fragments.ts`,
`attachment-acl.failopen.test.ts` — another agent's in-flight work) while
Shorekeeper landed a merge two minutes earlier.

Three independent defects combine. **C1 is the sharp one** and causes outright
destruction; C2 and C3 are the surrounding gaps.

---

## 2. C1 (P0) — the hook blocks no-op ref updates, after the tree is already written

### Mechanism

`git stash` and `git reset --hard HEAD` emit a `refs/heads/main` reference
transaction whose **old and new OIDs are identical** — a pure no-op from the
internal reset phase. Captured live (`prepared` phase, `git stash -u`):

```
0000000000000000000000000000000000000000 → 733112a6…                refs/stash
fe4184799516fff317395c1270e74b696b683d3e → fe4184799516fff317395c1270e74b696b683d3e   ORIG_HEAD
fe4184799516fff317395c1270e74b696b683d3e → fe4184799516fff317395c1270e74b696b683d3e   refs/heads/main   ← NO-OP
```

`.git/hooks/reference-transaction:182` matches on ref **name only**:

```sh
if [ "$ref" = "refs/heads/main" ]; then main_hit=1; …
```

It then runs the full gate, finds no lock token, and **aborts the transaction** —
for a ref update that is structurally incapable of moving `main`.

### Why it destroys data

The hook's own comment (line ~216) records the measured ordering: *"git writes the
working tree BEFORE finalising the ref for `reset --hard`, `merge` and `pull`."*
So by the time the gate refuses, the tree is already modified. The abort rolls
back the **ref**, never the **tree**.

The caller sees `fatal: ref updates aborted by hook` and `rc=1` — a clear failure
signal — and reasonably concludes nothing happened. Their colleague's uncommitted
work is already gone.

### Reproduction (scratch repo, faithful: hook + `.git/nc-git-enforce=1` + anchor present)

```
agent A:  a.txt modified (tracked) + b.txt created (untracked)
agent B:  git stash -u
          → rc=1  "fatal: ref updates aborted by hook"
          → a.txt = base       (A's change reverted)
          → b.txt = DELETED    (A's untracked file destroyed)
          → stash entry DID land
```

With the proposed exemption applied, same scenario:

```
          → rc=0, stash created
          → git stash pop → a.txt = AGENT-A-WORK, b.txt = RECOVERED
```

### Affected operations (measured, not assumed)

| op | emits no-op `refs/heads/main` txn |
|---|---|
| `git stash` / `git stash -u` | **yes → blocked** |
| `git reset --hard HEAD` | **yes → blocked** |
| `git checkout .` | no |
| `git restore .` | no |

### Fix

Immediately after the existing `[ "$main_hit" = "1" ] || exit 0`:

```sh
# A ref update where old == new cannot move main. git emits these for the
# internal reset phase of `stash` and `reset --hard HEAD`. Blocking them aborts
# the transaction AFTER git has already written the working tree (see the
# ordering note below), destroying uncommitted work while reporting failure.
[ "$oldval" = "$newval" ] && exit 0
```

**Placement.** After `main_hit`, before the lineage anchor. Safe: `built_on_main`
already returns true for `old == new` (`merge-base --is-ancestor X X` succeeds), so
the anchor never fires on this shape today — the exemption removes no anchor
coverage. Placing it *before* the anchor keeps the exemption's justification
self-contained rather than depending on that property holding.

**Security.** None lost. The gate exists to stop `refs/heads/main` pointing
somewhere it should not. `old == new` leaves it pointing exactly where it already
was. Zero-width by construction.

---

## 3. C2 (P1) — nine tree-destructive verbs bypass the lock entirely

`scripts/nc-git.sh:328`:

```sh
is_mutation() {
  case "$1" in
    fetch|checkout|merge|reset|tag|stash|rebase|cherry-pick|push|commit|update-ref) return 0 ;;
    *) return 1 ;;
  esac
}
```

Absent, and therefore dispatched down the **read** path with no flock, no lock
token, and audited `mode:"read"`:

| verb | destroys |
|---|---|
| `clean` | untracked files (`-fd` wipes another agent's new modules) |
| `restore` | tracked modifications (modern `checkout --` ) |
| `switch` | tracked modifications (modern `checkout <branch>`) |
| `pull` | = fetch + merge; both halves are mutations |
| `am`, `apply` | rewrites tracked files |
| `revert` | commits + rewrites tree |
| `mv`, `rm` | index + tree |

`git clean -fd` is the acute one: `codingenv.ts` was untracked-but-imported, and
commit `b86c1f15` states plainly that *"a fresh clone or `git clean -fd` would have
broken the build outright."*

**Fix.** Add `clean|restore|switch|pull|am|apply|revert|mv|rm` to `is_mutation`.

**Cost.** These are rare, genuinely mutating verbs. The M2 read/write split exists
so a long merge cannot hard-fail `git status` after 60s — `status`, `log`, `diff`,
`rev-parse`, `show` stay on the read path untouched.

---

## 4. C3 (P2) — no recovery net for cross-agent capture

Even with C1 fixed, `git stash` **still takes the other agent's work** into the
stashing agent's stash. Recoverable only if that agent pops it. `stash drop`, a
conflicting pop, or simply moving on loses it — recovery then requires
`git fsck --unreachable`, which nobody runs because the operation *reported success*.

**Fix.** Before any tree-destructive mutation, when the tree is dirty, capture a
non-invasive full snapshot and pin it:

```sh
TMPIDX=$(mktemp)                     # real index/tree never touched
GIT_INDEX_FILE=$TMPIDX git read-tree HEAD
GIT_INDEX_FILE=$TMPIDX git add -A    # tracked AND untracked
TREE=$(GIT_INDEX_FILE=$TMPIDX git write-tree)
SNAP=$(git commit-tree "$TREE" -p HEAD -m "nc-git safety snapshot before <op>")
git update-ref "refs/nc-git/safety/$(date +%s)-<op>" "$SNAP"
```

**Why `commit-tree` over `git stash create`:** `stash create` does **not** capture
untracked files, and the 2026-08-02 loss *was* an untracked file. The temp-index
technique covers both and touches neither the real index nor the working tree
(verified: `git status` unchanged, `HEAD` unchanged after a run).

- **Cost:** measured **1.275s** on this repo (1481 tracked files). Runs only when
  `op ∈ tree-destructive` **and** the tree is dirty. Ordinary reads and clean-tree
  mutations pay nothing.
- **Audit:** emit `snapshot: <sha>` on the mutation record so the log says where
  the work went.
- **Retention:** prune `refs/nc-git/safety/*` older than 14 days. Refs keep the
  objects alive against GC; unpruned they would accumulate.

**Recovery UX:** `git show <sha>:<path>` or
`git restore --source=<sha> -- <path>`.

---

## 5. Explicitly out of scope

- **Preventing** cross-agent capture. Ownership of a dirty file is unknowable in a
  shared tree, and refusing every mutation while any file is dirty would deadlock a
  tree that is dirty most of the time. This spec makes destruction **recoverable
  and audited**, not impossible.
- **Not a security boundary.** `/usr/bin/git` bypasses the wrapper entirely
  (`.git/hooks` still fires, but C2/C3 do not). Same framing as M8: audit fidelity
  and accident prevention.
- **Per-agent worktrees.** The real structural cure, already documented in
  `project_multiagent_worktree_isolation`. Orthogonal and much larger.

---

## 6. Build order

1. **C1** — hook exemption (`.git/hooks/reference-transaction`). One line + comment.
2. **C2** — extend `is_mutation` (`scripts/nc-git.sh`).
3. **C3** — snapshot helper + call site + audit field + prune.
4. Tests (§7), run against **pristine HEAD first** to prove they detect the
   regression.

C1 is independently shippable and should not wait on C2/C3.

---

## 7. Tests (`scripts/tests/nc-git-test.sh`)

Assert on **audit fields and file contents**, never exit codes alone — the C1 bug
*reports failure* while succeeding at destruction.

| # | case | expect |
|---|---|---|
| t1 | dirty tree (tracked + untracked), `git stash -u` | rc=0; `stash pop` restores **both** |
| t2 | `git reset --hard HEAD` on dirty tree | rc=0, no `fatal` |
| t3 | real main move without token | still **blocked** (no regression in C1) |
| t4 | foreign-lineage main value | still **blocked** by anchor |
| t5 | `git clean -fdn` | classified `mutation`, `lock_held:1` |
| t6 | `git pull` / `restore` / `switch` | classified `mutation` |
| t7 | `git status` / `log` / `diff` | still `mode:read`, `lock_held:0` |
| t8 | dirty tree + destructive op | `refs/nc-git/safety/*` created; snapshot contains the untracked file |
| t9 | clean tree + destructive op | **no** snapshot ref (no cost when nothing at risk) |
| t10 | prune | refs older than 14d removed, newer kept |

---

## 8. Risks

| risk | mitigation |
|---|---|
| C1 exemption weakens the gate | Zero-width: `old == new` cannot move `main`. t3/t4 prove real moves and foreign lineage are still blocked. |
| C2 over-locks and reintroduces the 60s `git status` stall | Only genuinely mutating verbs added; every read verb untouched. t7 guards it. |
| C3 adds 1.275s to destructive ops | Gated on dirty-tree **and** destructive-verb. Rare by construction. |
| C3 snapshot refs bloat `.git` | 14-day prune; objects are shared with HEAD so incremental cost is small. |
| Snapshot fails (disk full, race) | **Warn and proceed** — never fail-closed. A snapshot failure must not block a legitimate merge; today's behaviour is the floor, not a regression. |

---

## 9. Open questions

- **Q1.** Should C3 snapshot on *every* dirty destructive op, or only when the
  dirty set is untracked/unstaged (highest loss risk)? Leaning every — staged work
  is equally unrecoverable and the cost gate already limits frequency.
- **Q2.** `git stash` legitimately *wants* to clear the tree. Should the snapshot
  suppress for `stash` specifically (the stash itself is the backup), or keep it as
  belt-and-braces given `stash drop` is the documented loss path? Leaning keep.
- **Q3.** Does any in-repo caller rely on `clean`/`pull`/`restore` being lock-free
  in a hot path where +flock latency matters? Grep before landing C2.


---

## 10. Implementation record (2026-08-06)

All three shipped to `main`. Suites: nc-git **65/65**, `tests/hooks` **ALL PASS**.

| | commit | verification |
|---|---|---|
| C1 | `adb1d2e9` | Reproduced in scratch (branch `main`, enforce=1, anchor present): tracked mod reverted, untracked file DELETED, rc=1. After fix: rc=0, `stash pop` restores **both**. Real main move without token and foreign-lineage value **still blocked** (rc=128). |
| C2 | `77413023` | `clean -fdn` → `mode=normal lock_held=1`; `status` → `mode=read lock_held=0` (M2 split intact). |
| C3 | `1e8dee67` | Scratch: untracked file captured, author `nc-git-safety`, clean tree ⇒ no ref, 0 tempfiles leaked. Live (1484 tracked, 2 dirty): **0.596s**, HEAD and `git status` verifiably unchanged. |

### A.S.A.G.I review corrections applied
1. **C1 placement** moved to *after* the lineage anchor (not before). The anchor is
   documented as structurally first for every `main_hit` event because the
   2026-07-30 clobber arrived with a valid lock and no bypass flags; keeping the
   exemption below it means a corrupted-main collision on a no-op is still
   detected and audited rather than going dark.
2. **C1 audits** as `mode:"noop-exempt"` instead of a bare `exit 0` — `stash` and
   `reset --hard` are common, and the 2026-08-02 postmortem was rebuilt from this
   log.
3. **C3** gained trap-based tempfile cleanup, `$NC_GIT_REAL_GIT` instead of ambient
   `PATH`, and a pinned `nc-git-safety` identity.
4. **Citation fix**: the `refs/heads/main` match is line 182; 189 is the `main_hit`
   gate-exit.

### Q4 — resolved empirically (new finding, pre-existing gap)
`git switch main` / `git checkout main` **from another branch** produces **zero**
audit lines: git updates the `HEAD` symref, not `refs/heads/main`, so `main_hit`
never fires and the gate is bypassed entirely. This predates C1 and is not a
regression.

Risk assessment: the **ref-integrity** half is nil — switching onto `main` cannot
change the value `refs/heads/main` points at, so anchor/lineage protection is not
applicable. The **data-loss** half is now covered incidentally by this work:
`switch` is classified a mutation (C2, takes the lock) and is tree-destructive
(C3, gets a safety snapshot). No further action proposed.

### Known remaining gap (unchanged, out of scope)
`GIT_DIR` / `GIT_WORK_TREE` / `GIT_CONFIG_*` **environment** redirects still bypass
the wrapper, and `GIT_DIR` additionally overrides `head_sha()`'s own pin — so the
audit reports the *foreign* repo's hashes with plausible movement, which is better
camouflage than a frozen no-op. Wants its own spec.
