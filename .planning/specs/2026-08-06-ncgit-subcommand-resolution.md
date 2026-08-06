# nc-git.sh — correct subcommand resolution (flag-aware `is_mutation`)

**Status:** REVIEWED (A.S.A.G.I — APPROVE, corrections folded) — v2, build-ready
**Author:** Oracle
**Date:** 2026-08-06
**Touches:** the guard that protects the deploy tree (3 prior clobber incidents) — review is mandatory, not optional.

---

## 1. Problem

`nc-git.sh` classifies every invocation by looking at **literally the first argument**:

```bash
OP="${1:-unknown}"                                    # line 178

is_mutation() {
  case "$1" in
    fetch|checkout|merge|reset|tag|stash|rebase|cherry-pick|push|commit|update-ref) return 0 ;;
    *) return 1 ;;
  esac
}

if ! is_mutation "$OP"; then    # → read path: NO flock, NO lock token, mode:"read"
```

Any **git global option** placed before the subcommand — `-c`, `-C`, `--no-pager`, `--git-dir`, … — lands in `$1`. `is_mutation` falls through to `*)`, and a genuine mutation is dispatched down the **read path**: no flock acquired, no `NC_GIT_LOCK_TOKEN` exported, audited as `lock_held:0 mode:"read"`.

The `reference-transaction` hook then sees an unlocked write to `refs/heads/main` and aborts the transaction — **doing exactly its job**, reacting to an upstream misclassification.

## 2. Evidence (all from `logs/git-audit.log`, 725 entries)

### 2.1 Live reproduction — this session, with the workaround

```
02:35:57  reference-transaction  mode=would-block  result=1   ← hook BLOCKED
02:35:57  op='-c'  mode=read  lock=0  result=128              ← `-c user.name=Oracle … commit` misclassified
02:36:02  op='-c'  mode=read  lock=0  result=0                ← `--dry-run` probe: no ref write, so no block
02:36:06  reference-transaction  mode=would-block  result=1   ← blocked again
02:36:06  op='-c'  mode=read  lock=0  result=141              ← SIGPIPE
02:36:21  reference-transaction  mode=allowed      lock=1     ← env-var form
02:36:21  op='commit'  mode=normal  lock=1  result=0          ← correctly classified, locked, SUCCESS
```

Identical commit, identical author identity. The only difference is **whether the identity travelled as `-c` argv or as `GIT_AUTHOR_*` env**.

### 2.2 Scale

| Metric | Count |
|---|---|
| Audit entries recording a **flag** as `op` | **121 / 725 (16.7%)** — `-c` 57, `-C` 57, `--version` 3, `--no-optional-locks` 4 |
| Flag-op entries whose **real verb is a mutation** | **7** — `push` ×2, `commit` ×4, `fetch` ×1 — all `lock_held:0 mode:"read"` |

### 2.3 The structural instance: `self-update.ts`

```ts
const argv: string[] = needsLock
  ? [NC_GIT_PATH, ...preArgs, ...args]   // ← preArgs BEFORE the verb
  : ['-C', REPO_ROOT, ...preArgs, ...args];
```

`preArgs` is `['-c','credential.helper=', '-c','http.extraHeader=Authorization: Basic …']`, populated **only when a PAT is present**. `fetch` is in *both* `NC_GIT_LOCKED` and `NC_GIT_AUTHED`, so:

- **anonymous fetch** → `preArgs=[]` → `$1='fetch'` → **locked correctly**
- **authenticated fetch** → `$1='-c'` → **lock silently skipped**

The *more privileged* path is the *less protected* one. Confirmed in the log (`2026-07-31 real_verb=fetch lock_held=0 mode=read`). Note `origin` now points at the private backup repo, so the authenticated path is the live path.

### 2.4 Enforcement is real (not shadow)

`mode:"would-block"` is logged unconditionally at the denial point; `result` carries the enforce flag. Split: **72 would-block — 20 `result=1` (actually blocked), 52 `result=0` (pre-2026-07-29 shadow)**. `.git/nc-git-enforce` is currently `1`.

## 3. Root cause

One line. `OP` is derived positionally instead of by resolving the git subcommand.

## 4. Fail-direction analysis (why precision matters both ways)

This is **not** a "bias it safe" fix. Both misclassifications cause real harm:

**mutation → read** (today's bug)
- `refs/heads/main` writes: hook catches them → **fails closed** (blocked, noisy, recoverable).
- Everything the hook does *not* gate: **fails open**. The gate is ref-name-ONLY (`refs/heads/main` exactly, deliberately — see hook M1). So an unlocked `fetch` (writes `refs/remotes/*`), `stash`, `tag`, or a `checkout -b` of another branch proceeds **silently unserialized**. §2.3 is exactly this.

**read → mutation** (the over-correction)
- Takes the flock unnecessarily → `git status` can hard-fail after `LOCK_WAIT_S=60` during a long merge. That is precisely the failure the M2 read/write split was introduced to prevent. Regressing it is not acceptable.

**⇒ The resolver must be accurate, not conservative in either direction.**

## 5. Design

Replace positional `OP` with a resolver that scans argv for the first non-flag token, correctly skipping global options **and the values they consume**.

### 5.1 Empirically verified on this box (git in `/usr/lib/git-core`)

Space-form value consumption was tested, not assumed:

| Global option | Consumes next arg? | Evidence |
|---|---|---|
| `-c <name>=<value>` | **yes** | `git -c user.name=X rev-parse` → `true` |
| `-C <path>` | **yes** | `git -C /tmp/… rev-parse` → `true` |
| `--git-dir <path>` | **yes** | `fatal: not a git repository: '/tmp/gitargtest'` |
| `--work-tree <path>` | **yes** | `true` |
| `--namespace <path>` | **yes** | `true` |
| `--config-env <name>=<env>` | **yes** | `fatal: invalid config format: /tmp/gitargtest` |
| `--attr-source <tree-ish>` | **yes** | `--attr-source HEAD rev-parse` runs; `--attr-source rev-parse` → `unknown option: --show-toplevel` (it ate `rev-parse`) |
| `--super-prefix <path>` | n/a | `unknown option` — absent in this git; include for forward-compat |
| `--exec-path` (bare) | **no** | prints `/usr/lib/git-core` and **exits** — never reaches a subcommand |
| `--literal-pathspecs`, `--no-optional-locks`, `--paginate`, `--bare` | **no** | boolean — `rev-parse` ran normally |

`--foo=bar` forms are self-contained → skipped as a single token.

> **`--attr-source` was missed in v1** and added on A.S.A.G.I review, then independently re-verified above. Without it, `git --attr-source HEAD commit -m x` resolves to `HEAD` → unlocked mutation, the §2.1 failure class. No current caller uses it (exposure theoretical), but it is a live, zero-cost gap to close.

### 5.2 Algorithm

```
resolve_subcommand(argv):
  i = 0
  while i < len(argv):
    t = argv[i]
    if t does not start with '-':  return t          # ← the subcommand
    if t in VALUE_FLAGS:           i += 2             # skip flag AND its value
    else:                          i += 1             # boolean / --k=v form
  return ""                                           # all flags (e.g. `git --version`)

VALUE_FLAGS = { -c, -C, --git-dir, --work-tree, --namespace,
                --config-env, --super-prefix, --attr-source }
```

`OP` becomes the resolved verb (or `unknown` when empty). `is_mutation` is unchanged — only the value fed to it changes.

### 5.2.1 Implementation constraints (BLOCKING — A.S.A.G.I diff-review items)

1. **Scan the literal `"$@"` array — never a flattened string.** `ARGS="$(redact "$*")"` destroys word boundaries; a `-c` value containing spaces (e.g. `http.extraHeader=Authorization: Basic …`, which is exactly what `self-update.ts` passes) would misalign any `set -- $ARGS` reimplementation. Use positional shifting / `${@:i:1}` indexing only.
2. **Empty resolution must coerce to `unknown`, not `""`.** `OP` is written as space-delimited **column 5** of `STATE_FILE` and read back with `awk '{print $5}'` for `HOLDER_OP`. An empty field misaligns that parse. (Note: an empty resolution can only occur on the read path — `is_mutation ""` is false, so `STATE_FILE` is never written — but the coercion preserves the existing `${1:-unknown}` contract and the audit field's shape regardless.)

### 5.2.2 Attached short-flag form — unreachable, not unverified (Q2 resolved)

git 2.43.0's top-level parser **rejects** attached short forms outright:
```
git -cuser.name=X rev-parse   → unknown option: -cuser.name=X   (129)
git -C/tmp rev-parse          → unknown option: -C/tmp          (129)
```
So there is no "skip 1 vs skip 2" ambiguity to resolve. Traced through the algorithm: `-cuser.name=X` fails the exact-match → boolean bucket → the *next* token resolves as the verb → a mutation would over-lock a call that git then fails with 129 anyway. Safe direction, on a doomed call. Documented as **currently unreachable**; if a future git accepts the attached form it must be treated as self-contained (skip 1).

### 5.3 Unknown-flag fallback (deliberate)

Every non-allowlisted `-`-prefixed token is treated as boolean. If a future git adds an unknown value-consuming flag, we would latch onto its **value** as the subcommand → won't match the mutation set → read path → *today's exact behaviour*, with the hook still catching `refs/heads/main`. **The fallback degrades to the status quo, never worse.** The alternative (unknown ⇒ assume mutation) would re-introduce the §4 read-path regression on every unrecognised flag.

### 5.4 Audit correctness

`op` records the **resolved verb**. The flags are not lost — `args` already carries the full redacted argv. This removes the 121 flag-op entries from future forensics.

### 5.5 Explicit non-goals

- **`self-update.ts` is NOT modified.** The resolver fixes its authenticated-fetch lock skip automatically. Reordering `preArgs` would be a second, redundant fix in a file with its own review surface.
- **`is_mutation` membership unchanged.** Adding/removing verbs is a separate decision with its own blast radius.
- **The read/write split, the caller-cwd gate, the hook, and `NC_GIT_UNSAFE` are untouched.**

## 6. Known residual gap (documented, not fixed)

**Aliases.** `git ci` (alias for `commit`) resolves to `ci`, misses the mutation set, and hits the read path — the same failure class. Resolving it needs `git config --get alias.<verb>` (a subprocess, in the hot path of *every* wrapper call, with its own recursion hazard through the shim). Out of scope; flagged so it is a known limitation rather than a surprise. No alias is currently configured in this repo.

## 7. Verification

Extend `scripts/tests/nc-git-test.sh` (disposable scratch repo — the real tree is never mutated). Must assert **`mode`/`lock_held` from the audit line**, not just exit code, since a passing exit proves nothing about whether the lock was taken.

| # | Invocation | Expected |
|---|---|---|
| 1 | `commit -m x` | `op=commit` `mode=normal` `lock=1` (no regression) |
| 2 | `-c user.name=X -c user.email=Y commit -m x` | `op=commit` `mode=normal` `lock=1` ← **the bug** |
| 3 | `--no-pager merge --ff-only b` | `op=merge` `lock=1` |
| 4 | `-C /other/repo status` | `op=status` `mode=read` `lock=0` ← value skipped, not read as verb |
| 5 | `status` / `log` | `mode=read` `lock=0` (read path preserved) |
| 6 | `--version` | resolves empty → read path, no lock, no crash |
| 7 | `-c foo=bar status` | `mode=read` `lock=0` ← must NOT over-lock |
| 8 | `-c http.extraHeader=…TOKEN… fetch` | `op=fetch` `lock=1` **and** token redacted in `args` |
| 9 | `--attr-source HEAD commit -m x` | `op=commit` `mode=normal` `lock=1` ← the flag A.S.A.G.I caught |

Plus: full existing suite green; `bash -n` clean; a live `-c … commit` on the real tree succeeds without the env workaround.

**Harness note:** the three existing audit-log test consumers grep for substrings; none has a field-level accessor. §7 needs `mode`/`lock_held` assertions, so add a helper rather than five ad-hoc greps:
```bash
last_audit_field() { tail -1 "$MAIN/logs/git-audit.log" | python3 -c "import json,sys;print(json.load(sys.stdin)['$1'])"; }
```

## 8. Review answers (A.S.A.G.I — all four resolved)

- **Q1 — boolean fallback is correct, but the table was incomplete.** The fallback invariant holds (degrades to today's behaviour, never worse). However `--attr-source` was missing and *is* space-consuming — now added to VALUE_FLAGS (§5.1, independently re-verified). A full enumeration of git 2.43.0's documented top-level options found nothing else missing; `--list-cmds` looked like a candidate but its space form is rejected, so it is self-contained.
- **Q2 — moot on this git.** Attached short forms are rejected with exit 129 (§5.2.2). Documented as unreachable rather than unverified.
- **Q3 — no downstream consumer.** Only `nc-git.sh` writes `op`; `nc-git-test.sh` and `tests/hooks/*.sh` read the log but grep `would-block`/mode strings, not `op` values. No dashboard route surfaces this log. Safe to change the field's shape.
- **Q4 — keep it local.** The hook is deliberately ref-name-only (its M1 comment records that adding cwd/verb awareness caused a prior bypass class). A shared sourced helper would also make the hook — which fires on *every* ref transaction including from worktrees — depend on a file needing the same shim-immunity treatment as `NC_GIT_REAL_GIT`. Duplicating a ~10-line pure function is the cheaper trade.

**Call-path completeness:** a fourth forwarding site exists — `update.sh:48` `ncgit() { NC_GIT_SELF_UPDATE=1 ./scripts/nc-git.sh "$@"; }`. Its three call sites (`checkout`, `fetch --tags --prune`, `checkout`) prepend no global flags, so it is not presently exploitable, and the resolver auto-fixes it identically. No action. `nc-git-env.ts`/`maybeInjectGitShim` is not a distinct path — it is the mechanism that puts the already-covered shim on `PATH`.

## 10. Adjacent pre-existing vector — SEPARATE TICKET, not this change

A.S.A.G.I surfaced this while tracing dispatch. **Out of scope here; recorded so it is tracked rather than rediscovered after an incident.**

Every dispatch branch runs `"$NC_GIT_REAL_GIT" -C "$REPO_ROOT" "$@"`. git applies `-C` cumulatively and a **later absolute `-C` wins**:
```
git -C /tmp/a -C /tmp/b rev-parse --show-toplevel   → /tmp/b
```
So a caller-supplied `-C /elsewhere` inside `"$@"` overrides the wrapper's `-C "$REPO_ROOT"` pin — the pin is not authoritative. Worse: `head_sha()` independently hardcodes `-C "$REPO_ROOT"`, so `old_head`/`new_head` would faithfully report `$REPO_ROOT`'s HEAD while the actual write landed elsewhere — **audit blindness, not merely a bypass**.

This is the same threat class as all three prior clobber incidents, and the caller-cwd gate does **not** close it (that gate inspects the real process cwd, never `-C` embedded in argv). Test case §7-4 exercises `-C /other/repo` but deliberately asserts only on classification, not on this. Needs its own spec.

## 9. Build order

1. Empirically resolve **Q2** (attached short-flag form) — decides the skip arithmetic.
2. Implement `resolve_subcommand` + rewire `OP` in `nc-git.sh`. `bash -n`.
3. Extend `scripts/tests/nc-git-test.sh` with cases 1–8; full suite green.
4. Live check on the real tree: `-c user.name=… commit` succeeds, audit shows `op=commit mode=normal lock=1`.
5. Commit as Oracle via the env-var form (the workaround remains valid until the fix is live).
