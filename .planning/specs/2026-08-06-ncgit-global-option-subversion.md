# nc-git.sh — caller-supplied global options subvert the guard on mutations

**Status:** REVISED v2 — ASAGI reviewed, corrections folded, build-ready
**Author:** Oracle
**Reviewer:** A.S.A.G.I (1 BLOCKING finding, 1 framing correction, 1 factual correction — all folded)
**Date:** 2026-08-06
**Files:** `scripts/nc-git.sh`, `scripts/tests/nc-git-test.sh`
**Follows:** `.planning/specs/2026-08-06-ncgit-subcommand-resolution.md` (M7, shipped `bfe570b0`)

---

## 1. Summary

`nc-git.sh` exists to serialize and audit every mutation to **one** checkout
(`$REPO_ROOT` = `/home/neuroclaw-v1`). Two classes of *caller-supplied git global
option* defeat it, both on the mutation path only:

| # | Vector | Effect |
|---|--------|--------|
| **V1a** | `-C <path>`, `--git-dir` | The write lands in a **different repository**. The flock serializes the wrong repo, the audit reports `$REPO_ROOT`'s HEAD (which never moved), and the `reference-transaction` hook cannot fire because it lives in `$REPO_ROOT/.git/hooks`. |
| **V1b** | `--work-tree <path>` | **Content injection**, not foreign-repo write. Refs land in the *correct* git dir — hook fires, lock is real, `old_head != new_head` is honest — but the tree being committed is sourced from an arbitrary external directory. Distinct shape, same fix surface (§3.7). |
| **V2** | `-c core.hooksPath=<path>` | The write lands in **this** repository with the `reference-transaction` gate silenced. Lock and audit are correct; the last line of defence is simply switched off. |

> `--namespace` is **not** a member of this set on the commit path — verified in
> §3.7. It scopes ref *transport* visibility (push/fetch/for-each-ref), not local
> ref targets.

Both are **verified empirically**, not inferred (§3).

This is the fourth variation of the same incident pattern (deploy-tree clobber /
foreign-repo misdirection). M7 fixed *classification*; this fixes *targeting*.

---

## 2. Scope and honest threat model

**This is NOT a security boundary. Do not spec, build, or describe it as one.**

`/usr/bin/git` is directly executable by any agent and bypasses the wrapper
entirely — verified:

```
$ /usr/bin/git -C /tmp/hijack-target log --oneline -1
2440724 HIJACKED via -C          # wrapper never involved
```

The PATH shim (`scripts/git-shim/git`) is a convenience, not a jail. A caller
who intends to bypass nc-git can always do so.

What this fix actually buys, in priority order:

1. **Audit fidelity.** The log must not report a green, locked, successful
   no-op for a write that landed in a foreign repository. Today it does (§3.2).
2. **Accident prevention.** Every real incident in this family was an agent
   *accidentally* aiming an operation at the wrong tree — not an attack. The
   four historical foreign-repo mutations in §3.3 are all of this shape.
3. **Serialization integrity.** A mutation that takes `$REPO_ROOT`'s flock while
   writing elsewhere provides false mutual exclusion in both directions.

Framing it as a security control would be dishonest and would invite misplaced
trust in a wrapper that a single absolute path defeats.

---

## 3. Evidence

### 3.1 V1 mechanism — later `-C` wins

Git applies `-C` **cumulatively, later absolute path wins** (git 2.43.0):

```
git -C /tmp/ctest/a -C /tmp/ctest/b rev-parse --show-toplevel  →  /tmp/ctest/b
git -C /tmp/ctest   -C b            rev-parse --show-toplevel  →  /tmp/ctest/b
```

Every dispatch in `nc-git.sh` (lines 243, 267, 297, 380) is
`git -C "$REPO_ROOT" "$@"`. A caller-supplied `-C` therefore lands **after** the
wrapper's pin and overrides it.

`--git-dir` redirects equally:
```
git -C /home/neuroclaw-v1 --git-dir=/tmp/hijack-target/.git rev-parse --absolute-git-dir
  →  /tmp/hijack-target/.git
```

### 3.2 V1 exploit + audit blindness (reproduced live, 2026-08-06)

Run **from inside the deploy tree**, so the caller-cwd gate (line 68) passes:

```
$ bash scripts/nc-git.sh -C /tmp/hijack-target commit --allow-empty -m "HIJACKED via -C"
[master 2440724] HIJACKED via -C            rc=0

DEPLOY_HEAD:  bfe570b0  →  bfe570b0   (unchanged)
TARGET_HEAD:  1aea011   →  2440724    (written)
```

The audit line the guard produced:

```json
{
  "op": "commit",
  "args": "-C /tmp/hijack-target commit --allow-empty -m HIJACKED via -C",
  "old_head": "bfe570b046d8abe3…",
  "new_head": "bfe570b046d8abe3…",
  "lock_held": "1",
  "token_ok": "1",
  "mode": "normal",
  "result": "0"
}
```

Every guard field reports green. `old_head == new_head` because `head_sha()`
(line 173) independently hardcodes `-C "$REPO_ROOT"` — so it faithfully reports
*this* repo's HEAD for a write that never touched it. A reviewer scanning the
log sees a clean, locked, successful **no-op**.

The redirect *is* present in `args`, so the evidence is technically recoverable
— but nothing flags it, and any tooling keying on `old_head != new_head` to
detect "did this move a ref" sees nothing at all.

The hook cannot compensate: `/tmp/hijack-target/.git/hooks/reference-transaction`
does not exist. The gate lives in the repo you *aren't* writing to.

### 3.3 V1 historical impact — 730 audited ops

| | count |
|---|---|
| total ops | 730 |
| mutations / reads | 142 (19.5%) / 588 |
| ops passing `-C` | 64 |
| ops passing `--git-dir` | 2 |
| **mutations passing a redirect flag** | **6** |

The six, with the resolved verb (M7 semantics) and the audited head fields:

```
2026-07-29  push    -C /home/nclaw-external/research-vault-reading-room push -u origin …   791cf5ae → 791cf5ae
2026-07-30  commit  -C /home/nclaw-external/chapter-whisperer-72-parallel-pages commit …   791cf5ae → 791cf5ae
2026-07-30  push    -C /home/nclaw-external/chapter-whisperer-72-parallel-pages push …     791cf5ae → 791cf5ae
2026-07-31  fetch   -C /tmp/jellystream fetch --all --prune                                3ae1896a → 3ae1896a
2026-08-06  commit  -c user.name=Oracle … commit    (NOT a redirect — `-c`, in-repo)       aacb70a7 → bfe570b0
2026-08-06  commit  -C /tmp/hijack-target commit    (this spec's probe)                    bfe570b0 → bfe570b0
```

Four genuine foreign-repo mutations. The `2026-07-31 -C /tmp/jellystream fetch`
entry is **the documented jellystream incident** already recorded in project
memory (`project_ncgit_repo_root_hijack`), captured here in the guard's own log
with `old_head == new_head` — i.e. the guard watched it happen and logged
nothing unusual. One of the pushes carried a credential
(`push https://***REDACTED***@github.com/…`) to a repository the guard was not
tracking.

### 3.4 V1 legitimate usage — rejection must be surgical

Of the 64 `-C` ops, resolved by verb:

```
reads      : show 15, log 11, status 10, rev-parse 8, ls-files 6, remote 6, symbolic-ref 2, branch 2  = 60
mutations  : commit 3, push 2, fetch 1                                                                =  6
```

Targets include `/root/neuroclaw-agents` (21), `/home/nclaw-external/*` (23),
and `/home/neuroclaw-v1` itself (10 — all reads).

**A blanket ban on redirect flags would break 60 legitimate read operations.**
The fix must apply to mutations only.

### 3.5 V2 mechanism — hook disable (reproduced live)

Scratch repo with a `reference-transaction` hook that always fails:

```
$ git -c user.name=T -c user.email=t@t commit --allow-empty -m "should be blocked"
HOOK FIRED - blocking
fatal: ref updates aborted by hook
HEAD = 2440724                      # unchanged — gate held

$ git -c core.hooksPath=/dev/null -c user.name=T … commit --allow-empty -m "hook bypassed"
HEAD = 14bf11f                      # committed — gate silenced
```

`core.hooksPath` appears **10 times** in the audit log (from 2026-07-26), always
paired with `core.fsmonitor=` — a tooling signature, and always on `ls-files`
(reads). Reads never trigger a ref transaction, so `hooksPath` is irrelevant
there. Restricting the refusal to mutations preserves that tooling unchanged.

### 3.7 V1b — `--work-tree` is a *content-injection* shape (ASAGI Finding A)

Verified independently by both reviewer and author, in parallel, with identical
results:

```
baseline                          gitdir: /home/neuroclaw-v1/.git   toplevel: /home/neuroclaw-v1
--work-tree=/tmp/q2/other         gitdir: /home/neuroclaw-v1/.git   toplevel: /tmp/q2/other
                                          ^^^^^^^^ UNCHANGED
```

`--work-tree` alone leaves `--absolute-git-dir` **unchanged**. The `commit`
therefore writes refs into the *correct* git dir: the hook fires, the lock is
real, and `old_head != new_head` is honest. What is wrong is the **content** —
the committed tree is read from an arbitrary external directory.

This is a different threat from V1a (which misdirects the *write*), but it is
caught by the same check, provided the check is wide enough.

**Consequence for §4.2 as originally drafted:** a probe comparing only
`--absolute-git-dir` would have **allowed** this, directly contradicting test
(d) in §6, which requires it refused. The spec's design and its own acceptance
criteria disagreed. Corrected in §4.2.

Breakage check: the 730-op audit log contains **zero** uses of the `--work-tree`
flag (the four `work-tree` string hits are `git worktree list`, a subcommand,
plus `worktree-restore` mode entries). Tightening this costs nothing.

**`--namespace` correction.** The original draft listed `--namespace` alongside
the redirect flags. That is wrong for the commit path — verified:

```
git --namespace=foo rev-parse --absolute-git-dir  → /tmp/nstest/.git   (unchanged)
git --namespace=foo rev-parse --show-toplevel     → /tmp/nstest        (unchanged)
git --namespace=foo commit --allow-empty          → HEAD 436a505 → e57cab9
                                                     refs/heads/master moved (same git dir)
                                                     refs/namespaces/* created: 0
```

It is retained in the detection set for forward-risk on `push`/`fetch` (where it
*does* change ref transport visibility), but it must not be described as a
proven `commit`-path redirect.

### 3.6 Why the caller-cwd gate does not close either vector

The gate (lines 67–70) inspects the caller's **real process cwd**:

```bash
CALLER_TOPLEVEL="$(git rev-parse --show-toplevel)"
if [ "$CALLER_TOPLEVEL" != "$REPO_ROOT" ]; then exec real_git "$@"; fi
```

It never inspects argv. A caller standing *in* the deploy tree passes the gate,
then supplies `-C /elsewhere` in argv. The gate is doing its job correctly for
the case it was written for (2026-07-31, callers outside the repo); this is the
complementary case.

---

## 4. Design

### 4.1 Placement

Both checks run **only on the mutation path**, after `OP` resolution
(`nc-git.sh:223`) and `is_mutation` (line 240), **before** any lock acquisition
or dispatch. Reads keep the fast path untouched — the M2 read/write split exists
to prevent a long merge from hard-failing `git status` after 60s, and mutations
are only 19.5% of traffic, so one extra subprocess on that path is acceptable
where it would not be on the read path.

### 4.2 V1 check — let git resolve the target

Do **not** re-implement git's cumulative `-C` / `--git-dir` / `--work-tree`
precedence in shell. That is ~40 lines of path arithmetic with its own bug
surface, in a guard file. Ask git:

**Compare BOTH keys.** `rev-parse` accepts both in one invocation, so this is one
extra argument, not a second subprocess:

```bash
read -r BASE_GITDIR BASE_TOP < <(real_git -C "$REPO_ROOT" \
    rev-parse --absolute-git-dir --show-toplevel | paste -sd' ')
read -r EFF_GITDIR EFF_TOP < <(real_git -C "$REPO_ROOT" "${REDIRECT_FLAGS_ONLY[@]}" \
    rev-parse --absolute-git-dir --show-toplevel | paste -sd' ')
[ "$EFF_GITDIR" = "$BASE_GITDIR" ] && [ "$EFF_TOP" = "$BASE_TOP" ] || refuse
```

(Exact shell shape is an implementation detail; the requirement is that **both**
values are captured from a single `rev-parse` and **either** mismatch refuses.)

Verified to classify every form correctly:

| invocation | `--absolute-git-dir` | `--show-toplevel` | verdict |
|---|---|---|---|
| baseline | `/home/neuroclaw-v1/.git` | `/home/neuroclaw-v1` | — |
| `-C /tmp/hijack-target` | `/tmp/hijack-target/.git` | *(differs)* | **refuse** |
| `--git-dir=/tmp/hijack-target/.git` | `/tmp/hijack-target/.git` | *(differs)* | **refuse** |
| `--work-tree=/tmp/other` | `/home/neuroclaw-v1/.git` ⚠️ same | `/tmp/other` | **refuse** ← only the toplevel catches this |
| `-C /home/neuroclaw-v1` | `/home/neuroclaw-v1/.git` | `/home/neuroclaw-v1` | allow (same repo) |
| `-C src` (in-repo subdir) | `/home/neuroclaw-v1/.git` | `/home/neuroclaw-v1` | allow |

Both keys are load-bearing and neither is redundant:
- **git dir** catches V1a — `--git-dir` moves it while leaving the toplevel
  misleading, and refs live in the git dir.
- **toplevel** catches V1b — `--work-tree` moves the committed content while
  leaving the git dir identical (§3.7).

Note the in-repo subdir case: `git -C src commit` resolves to the same pair and
is correctly **allowed**. A blanket rejection would have broken it.

**Extraction rule.** Collect only the redirect flags and their values from
`"$@"`, preserving order, in both space (`-C /p`) and attached (`--git-dir=/p`)
forms. Scan the positional array directly — never `$*` (self-update.ts passes
`-c http.extraHeader=Authorization: Basic …` with spaces inside one argv, and
flattening destroys the word boundary). Do not pass any other caller argument to
the probe: `rev-parse` must not be handed arbitrary flags.

**Fail closed.** If the probe fails (invalid path, not a repo), refuse — the
real command would fail anyway, and an unresolvable target is not a target we
can vouch for.

### 4.3 V2 check — refuse `core.hooksPath` on mutations

Scan `"$@"` for a `-c` / `--config-env` value whose key is `core.hooksPath`
(case-insensitive; git config keys are case-insensitive in the section/key
parts). Refuse on match.

Also refuse `--exec-path=<path>` on mutations? **No — out of scope.** It
relocates git's own helper binaries, not the hook path, and has no audited usage.
Listing it here so the omission is a decision, not an oversight.

`GIT_CONFIG_*` / `GIT_DIR` / `GIT_WORK_TREE` **environment** variables can
produce the same redirect without appearing in argv. They are out of scope for
this spec (§9) — the wrapper does not currently sanitize its inherited
environment at all, and doing so is a larger change with its own breakage
surface. Recorded as a known residual gap, not silently ignored.

### 4.4 Refusal behaviour

Exit non-zero with an **actionable** message on stderr naming the alternative,
because there is a clean supported path:

```
nc-git: refusing `commit` — this argv redirects the write to another repository
        effective git dir: /tmp/hijack-target/.git
        guarded git dir  : /home/neuroclaw-v1/.git
        nc-git serializes and audits ONE checkout. To work on another repo,
        cd into it and run git normally — the caller-cwd gate hands off to
        real git unchanged.
```

The `cd` alternative is genuinely equivalent: from another repo the gate at
line 68 `exec`s real git with the caller's argv untouched. So the refusal costs
the caller nothing but a `cd`, which is why refusal (rather than a warning) is
proportionate here.

### 4.5 Audit

- **Refusals must be audited** — `mode:"refused"`, plus `violation` (`redirect`
  or `hooks_disabled`) and, for V1, `target` (the effective git dir). A guard
  that silently refuses is as opaque as one that silently permits.
- **Reads with a redirect** keep working, but add `target` to the audit line
  when a redirect flag is present, so `old_head`/`new_head` reporting
  `$REPO_ROOT` is no longer misleading without context. Cheap, and closes the
  fidelity gap for the 60 legitimate read cases.
- Existing `redact()` handling applies unchanged; `target` is a path, not a
  credential, but must still pass through the same audit writer.

### 4.6 Non-goals

- Do **not** touch `head_sha()`. Making it follow the redirect would make the
  audit *more* accurate for an operation we are refusing anyway, and it is used
  on the read path where the extra subprocess is not warranted.
- Do **not** change the caller-cwd gate. It is correct.
- Do **not** add a bypass env var. `NC_GIT_LOCK_DISABLED` already exists as the
  audited kill switch; a second, narrower escape hatch invites use.

---

## 5. Build order

1. `redirect_flags_of "$@"` — extract redirect flags + values, order-preserving,
   both space and `=` forms, positional-array scan only.
2. `has_hooks_disable "$@"` — detect `core.hooksPath` in `-c` / `--config-env`.
3. `effective_gitdir` probe + comparison, fail-closed.
4. Wire both into the mutation path only, before lock acquisition.
5. Refusal path: stderr message + `mode:"refused"` audit + non-zero exit.
6. `target` field on read-path audit when a redirect is present.
7. Tests (§6).

---

## 6. Verification

Extend `scripts/tests/nc-git-test.sh` (839 lines, existing field-level audit
helpers from M7). Assert on **audit fields and target-repo HEAD**, never on exit
code alone — a zero exit proves nothing about where the write landed.

Required cases:

| # | invocation | expect |
|---|---|---|
| a | `-C <other-repo> commit` | refused, other-repo HEAD **unchanged** |
| b | `-C <other-repo> push` | refused |
| c | `--git-dir=<other>/.git commit` | refused |
| d | `--work-tree=<other> commit` | refused — **caught by the toplevel key only** (§3.7); this case is the regression guard for ASAGI Finding A and MUST fail if the probe is ever narrowed back to git-dir alone |
| e | `-C <REPO_ROOT> commit` | **allowed** (same repo) |
| f | `-C <in-repo subdir> commit` | **allowed** |
| g | `-C <other-repo> status` | **allowed** (read), audit carries `target` |
| h | `-C <other-repo> log` | **allowed** (read) |
| i | `-c core.hooksPath=/dev/null commit` | refused |
| j | `-c core.hooksPath=/dev/null ls-files` | **allowed** (read) |
| k | `-c user.name=X commit` (no redirect) | **allowed**, `lock_held:1` — M7 regression guard |
| l | plain `commit` | **allowed**, unchanged behaviour |
| m | `-C` with no value | no crash (`set -euo pipefail` safe) |
| n | refusal | audit line present with `mode:"refused"` |

**Run the new cases against pristine `HEAD` first** and confirm a/b/c/d/i fail
there — a test that passes before the fix is not testing the fix.

Two pre-existing failures in this harness (enforce-mode direct merge; drift
guard) are **known and unrelated**: the hook reads `.git/nc-git-enforce` from
disk and deliberately ignores the env var, while the harness never creates that
file in its scratch repo and sets `NC_GIT_ENFORCE=1` as env. They fail
identically on pristine HEAD. Fixing them is ~2 lines and is **folded into this
spec** (§7) because it means the guard's enforcement path currently has no
passing coverage — and this spec adds a refusal path that sits beside it.

---

## 7. Folded-in fix: test harness enforce-mode drift

Create `.git/nc-git-enforce` containing `1` in the harness scratch repo for the
two enforce-mode tests, instead of exporting `NC_GIT_ENFORCE=1`. Test-only
change; no production file touched. Restores coverage of the enforcement path.

---

## 8. Risk

| risk | mitigation |
|---|---|
| Refusing a legitimate mutation | Only fires when the effective git dir differs from `$REPO_ROOT`'s. All 60 legitimate `-C` reads unaffected; in-repo `-C src`/`-C $REPO_ROOT` explicitly allowed (§4.2 table, tests e/f). |
| Probe subprocess cost | Mutation path only (19.5% of ops). Read path untouched. |
| Probe itself hijacked | Probe receives **only** extracted redirect flags + `rev-parse --absolute-git-dir` — never arbitrary caller argv. |
| Guard-file complexity | Resolution delegated to git; no path arithmetic in shell. |
| `set -euo pipefail` abort | Every helper returns 0 explicitly; `shift 2` guarded (M7 precedent, line 211). |
| False sense of security | §2 states plainly this is not a security boundary. |

---

## 9. Known residual gaps (explicitly out of scope)

1. **Environment-variable redirect — LESS auditable than the bug this spec
   fixes. Do not read this as parity of risk.** `GIT_DIR`, `GIT_WORK_TREE`,
   `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_COUNT/KEY/VALUE` reproduce both V1 and V2
   without touching argv. The wrapper does not sanitize its inherited
   environment.

   Verified independently (ASAGI reproduced end-to-end; author confirmed the
   mechanism): `GIT_DIR` **takes precedence over `head_sha()`'s own hardcoded
   `-C "$REPO_ROOT"`** —

   ```
   git -C /tmp/envtest/guarded rev-parse HEAD                          → eb364380  (guarded)
   GIT_DIR=/tmp/envtest/foreign/.git git -C /tmp/envtest/guarded ...   → bd5be3d1  (foreign)
   ```

   So the audit does not merely omit the redirect from `args` (which only ever
   captures `$*`) — it reports the **foreign repo's own before/after hashes**,
   producing a plausible `old_head != new_head` movement under
   `mode:"normal" lock_held:1 token_ok:1`. That is *better* camouflage than V1,
   whose frozen `old_head == new_head` at least trips a "why didn't this move"
   heuristic.

   Deferring it is a defensible scope cut — ship this spec first — but the next
   spec in this family should be the env-sanitization one, not a further argv
   refinement.
2. **Direct `/usr/bin/git`.** Unclosable by design (§2).
3. **`head_sha()` reports `$REPO_ROOT` on the read path** even when a redirect is
   present. Mitigated by the `target` audit field (§4.5), not by changing
   `head_sha()`.

---

## 10. Review outcome — all questions resolved

| Q | Resolution |
|---|---|
| **Q1** refuse vs. warn | **REFUSE — confirmed.** No counter-example exists: a git mutation targets exactly one git dir per invocation, so "this repo" needs no redirect and "another repo" is served identically by `cd` (reviewer re-verified the caller-cwd gate `exec`s real git unchanged from outside `$REPO_ROOT`). The only thing `cd` cannot express is one invocation atomically writing two repos — and git has no such command. |
| **Q2** git-dir sufficient? | **NO — BLOCKING, fixed.** `--work-tree` alone leaves `--absolute-git-dir` unchanged. Probe now compares **both** git dir and toplevel (§4.2, §3.7). Author and reviewer verified in parallel with identical results. |
| **Q3** `--config-env` form | **Symmetric — already covered.** Reviewer confirmed `--config-env=core.hooksPath=VAR` (attached) and space form both bypass the hook identically to `-c`. §4.3's "key is `core.hooksPath` regardless of which flag" language stands. |
| **Q4** audit-schema consumers | **None.** No downstream JSON consumer of `git-audit.log`'s `mode`/`op` outside `scripts/tests/nc-git-test.sh` — same result M7 got for `op`. Safe to add `mode:"refused"` and `target`. |
| **§2 framing** | Confirmed correct — do not strengthen. The `/usr/bin/git` bypass is trivially true; anything beyond "audit fidelity + accident prevention" would be a lie the first time someone reads it. |
| **§7 bundling** | Approved — two lines, test-only, restores coverage of the enforcement path this spec adds a sibling refusal to. |

**Reviewer verdict:** ship after widening the §4.2 probe (Finding A) and
sharpening §9's `GIT_DIR` language. Both are folded into this revision.
