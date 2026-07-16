# Sanitized Public-Release Pipeline — Design + Dry-Run Report

Status: **DESIGN + REAL-TREE AUDIT DONE, GATE MECHANISM FIXED + PROVEN GREEN (2026-07-16). Not activated. Nothing pushed to real origin.**
The 2026-07-15 audit (see §4b) ran the gates against the ACTUAL private tree,
caught 4 real leaks the synthetic dry-run missed, and REDESIGNED the primary
defense from denylist → allowlist (fail-closed). Follow-up (§4c): gitleaks gate
is now **GREEN (0 findings, proven)** and the 17 stripped top-level entries have
been reviewed (tiered recommendation in §4c). The first live `dry_run:true`
dispatch (2026-07-15) reported green for the wrong reason — both gitleaks-action@v2
and trufflehog@main turned out to be git-history-only and silently scanned 0
bytes of the (deliberately .git-less) snapshot. **Fixed and re-proven on
branch `fix/gitleaks-filesystem-gate`** (§4d): both gates now run true
filesystem scans and were verified scanning 6.03 MB / 7.6 MB of real content
respectively, 0 findings. Remaining before activation: human confirm of the
per-path promotions + merge `fix/gitleaks-filesystem-gate` to private main +
items 2-5 in §6 (reconcile audit, push-token scope, branch protection, first
REAL (non-dry) dispatch). Asagi review: COMPLETE.

## 1. Objective

Automatically publish new features from the private working repository
(`The-Code-Labz/neuroclaw-private-backup`, 1,161 commits ahead of public on
features) to the public product repository (`The-Code-Labz/neuroclaw`,
currently 7 commits ahead of us on security), without ever exposing private
history, private-only packages, or secrets — including secrets buried in old
blobs that no longer appear in the current working tree.

## 2. Why a snapshot, not a merge

`git status` on the real repo confirms the exact shape of the problem:

```
## main...origin/main [ahead 1161, behind 7]
```

Our 1,161 commits carry operational history — old debugging, old key
rotations, old fixture data — that predates current hygiene. Even if HEAD's
tree looks clean today, a secret can still live in a blob three years back.
**Verified in this dry-run** (see §4): a synthetic private repo had an AWS
key removed from its current tree in a later commit, yet the key remained
fully recoverable via `git log --all -- <path>`. This is exactly the failure
mode the design avoids — we never push `--all`, never push the private
`.git`, and never merge private branches into public ones. We publish a
**squashed, working-tree-only snapshot** as a single new commit, built on
top of the public repo's current tip.

## 3. Pipeline (as designed)

```
[private repo, HEAD only]
        │
        ▼
  sanitize.sh  ──────────────► strips denylisted paths (private packages,
        │                       .env, secrets/, credentials/, keys)
        │
        ▼
  reconciliation guard ──────► aborts if output would regress a known
        │                       public-only security fix (config-driven,
        │                       see reconcile-markers.txt)
        │
        ▼
  gitleaks gate (hard) ──────► ANY finding = abort, nothing published
        │
        ▼
  trufflehog gate (hard) ────► defense in depth, verified-secrets only
        │
        ▼
  squash into ONE commit ────► built on top of current origin/main tip
        │                       (never rewrites public history)
        ▼
  push to bot branch ────────► automated/sync-<date>
        │
        ▼
  open PR against main ──────► NEVER auto-merged; branch protection +
                                 human review required
```

## 4. Dry-run results (synthetic throwaway repos, NOT the real repositories)

The real private tree was never cloned or archived for this test — early
attempts to `git archive HEAD` against the actual 1,161-commit working
tree stalled the sandbox (exit 144) and were abandoned. Correctly, they
should have been abandoned in favor of exactly what was built instead: two
small synthetic repos (`private-src`, `public-baseline`) mimicking the real
structure, built and torn down entirely under `/tmp/dryrun` in this session.

| Stage | Test | Result |
|---|---|---|
| History-blob danger | Removed a file from HEAD, then searched full history | **Confirmed**: file still recoverable via `git log --all` — proves why full-history push must never happen |
| Reconciliation guard | Ran sanitize against a private tree with the OLD pre-hardening `login.ts` | **Correctly aborted**, exit 3, before any push — flagged both the login fix and the redacted-key fix as at risk |
| Reconciliation guard (pass) | Cherry-picked the two public fixes into private, re-ran | **Passed** — both markers present |
| Denylist | Private tree included `packages/pydantic-agents/` and `secrets/` | **Correctly stripped** — absent from sanitized output entirely |
| Gitleaks gate | Sanitized output still had a live Slack webhook in `config/deploy.yml` | **Correctly caught**, exit 1, gate blocks — 1 finding, `slack-webhook-url` rule |
| Gitleaks gate (pass) | Replaced literal webhook with `${SLACK_WEBHOOK_URL}` env reference | **0 findings**, gate passes |
| Squash + push | Cloned public-baseline bare repo, built new branch on top of its tip | **1 new commit landed on top of all 7 preserved public security commits**; `origin/main` itself confirmed untouched (`git ls-remote` shows `main` still at the pre-sync SHA, new commit only on `automated/sync-*`) |
| Config-driven refactor | Rewrote sanitize.sh to read denylist/markers from external files instead of inline arrays | Re-ran, **byte-identical output** to the hardcoded version already gate-tested — refactor is behavior-preserving |

Every stage that should abort, aborted. Every stage that should pass once
remediated, passed. Public `main` was never rewritten — the sanitized
commit is only ever added on a bot branch, on top of whatever the public
tip currently is.

## 4b. REAL-TREE AUDIT (2026-07-15) — the proof the synthetic run couldn't give

The synthetic dry-run (§4) validated the *mechanism* but reported "all pass."
Running the SAME gates against the ACTUAL private tree (gitleaks 8.21.2 installed,
`sanitize.sh` over the live 1362-tracked-file working tree, read-only on source)
told a very different story:

| Check | Synthetic said | Real tree said |
|---|---|---|
| `pydantic-agents/` (root) | n/a | 🔴 **LEAKED** — denylist path was `packages/pydantic-agents` (wrong); real dir is at ROOT → silent no-op. Entire private sidecar stack (gemini_web_agent, grok_image_agent, github_agent, image_agent…) present in output |
| `packages/pi-pack/` | n/a | 🔴 **LEAKED** — not in denylist; the listed `packages/private-internal` never existed |
| `.gemini/skills/` | n/a | 🔴 **LEAKED** — 288 files; denylist only covered `.claude/skills/private/` |
| root `.env.example` | n/a | 🔴 **OVER-STRIPPED** — `.env.*` glob deleted the template public users need |
| `**/*.key` / `**/*.pem` globs | "worked" | 🔴 **DEAD** — `find -path` treats `**` literally → matched nothing |
| gitleaks gate | 0 findings | **6 findings, exit 1** (gate correctly BLOCKS) |

**Asagi's verdict: flip to allowlist.** Every leak was a *new/unknown* top-level
dir the denylist never anticipated — that failure mode repeats forever. The
primary defense is now an **ALLOWLIST gate in sanitize.sh** (`allowlist.txt`):
only explicitly human-reviewed top-level entries survive; everything else is
stripped (default) or hard-fails with `STRICT_ALLOWLIST=1`. The denylist remains
as a *second layer* inside allowlisted dirs (stray `.pem` in `src/`), with the
glob bug fixed (`find -name`, not `-path`) and `.env.example`/`.env.sample`
explicitly preserved.

**Re-run proof (allowlist gate):** all 4 confirmed leaks stripped, `.env.example`
preserved, **17 unreviewed top-level entries fail-closed** with a review notice,
tree reduced 1362 → 900 reviewed files. Fail-closed confirmed.

## 4c. GATE GREEN + per-path review (2026-07-15, follow-up)

Re-ran the full pipeline (gitleaks 8.21.2) against the current tree — **7 findings
this pass** (tree moved: Venice/theme merges landed). The distribution was the real
finding: **6 of 7 lived in `docs/design/` + `docs/superpowers/`** — INTERNAL
planning/design docs, not public product docs (one is literally *this* pipeline's
own design, which describes the private repo layout). De-fanging placeholder
fixtures inside docs that shouldn't ship was the wrong fix.

**Resolution — two changes, gate now GREEN (0 findings, proven):**
1. `denylist.txt` now excludes internal docs subtrees `docs/design/`,
   `docs/superpowers/`, `docs/reports/`, `docs/specs/` (keeps `docs/wiki` user
   docs, `docs/api` typedoc, `docs/ops` public runbook). This auto-resolved 6/7.
   Output 901 → 771 files; surviving `docs/` subdirs = api, ops, wiki only.
2. `tests/broker/run-all.ts:400` — the deterministic HMAC test vector (needs a
   fixed value for a stable signature assertion) got an inline
   `// gitleaks:allow` with justification (the sanctioned mechanism per
   gitleaks.toml — the value CAN'T be placeholdered without breaking the test).

**Per-path review of the 17 stripped top-level entries.** All candidate-public
entries were gate-scanned (gitleaks) and grepped for internal-host refs
(NetBird 100.x, private domains, render-node) — **0 secrets, 0 host refs**. So the
call is content-appropriateness, not secrets:

| Recommendation | Entries | Rationale |
|---|---|---|
| **PROMOTE (include)** | `setup.sh`, `update.sh`, `sql`, `supabase`, `bin` | product-essential; the install/update scripts are exactly what public end-users need (update.sh pairs with the self-update feature); clean of secrets + host refs |
| **REVERSED 2026-07-16** | `docker-start-all.sh` | was PROMOTE here on "0 secrets, 0 host refs"; deeper content review found it hardcodes this deployment's private topology (absolute path, port map, container naming) — see §4d |
| **KEEP STRIPPED (exclude)** | `.gemini`, `pydantic-agents`, `packages`, `huashu-design`, `infra`, `.planning`, `skills`, `skills-lock.json` | private sidecar stacks / internal infra / internal specs |
| **EXCLUDE (license)** | `integrations` | vendors AGPLv3 OpenMontage tree — bundling into the public MIT/product repo creates copyleft obligations; keep out |
| **USER DECISION** | `CLAUDE.md`, `scripts` (48 files) | CLAUDE.md = internal agent operating instructions (leans exclude); `scripts/` is a mixed bag of dev-helpers + ops — needs a sub-file pass before wholesale include |

Promotion into `allowlist.txt` is deliberately NOT auto-applied — per design, a
human confirms each path. The recommendation above is the reviewed input to that
decision.

**Gitleaks triage — 0 live secrets.** All 6 findings are placeholders/fixtures:
`Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==` (RFC 6455 "the sample nonce"),
`x-dashboard-token: change-me`, two localhost curl examples, `Bearer wrong-token`
(an explicit auth-rejection test), and an HMAC **test vector** in
`tests/broker/run-all.ts:400`. The gate can't tell a fixture from a live key by
entropy, so it correctly blocks — remediation is to de-fang each (obvious
placeholder value or an inline `# gitleaks:allow` with justification), NOT to
blanket-ignore `docs/`/`tests/`.

## 4d. GATE MECHANISM FIX (2026-07-16) — both scanners were git-history-only

The first live `dry_run:true` dispatch on the installed Action (run `29468670164`)
came back green, but for the wrong reason: `gitleaks/gitleaks-action@v2` has no
`path` input (a `path:` we passed was silently ignored — the log showed
`Unexpected input(s) 'path'`) and always runs `gitleaks detect` in git-history
mode. Pointed at `sanitized-out/` (`.git` deliberately stripped by design —
see §1), it hit `fatal: not a git repository`, scanned **~0 bytes**, and
reported a false PASS. A gate that never inspects the content it's supposed to
gate is not a passed gate.

**Fix, verified over two re-dry-runs on `fix/gitleaks-filesystem-gate`:**

1. Replaced the gitleaks marketplace action with a pinned + checksum-verified
   gitleaks CLI (8.24.3) run in true filesystem mode (`gitleaks dir`, no git
   involved) — run [`29469107400`](https://github.com/The-Code-Labz/neuroclaw-private-backup/actions/runs/29469107400).
2. That same re-run then surfaced a **second instance of the identical bug
   class**: `trufflesecurity/trufflehog@main` also runs `git status` as a
   precondition and always scans via `git file:///... --since-commit --branch`
   — same "not a git repository" failure against the snapshot. Replaced with
   the trufflehog CLI's own `filesystem` subcommand via its official
   `ghcr.io` image (no git required) — verified in run
   [`29469209160`](https://github.com/The-Code-Labz/neuroclaw-private-backup/actions/runs/29469209160), which passed **both** gates cleanly:
   - gitleaks: **scanned 6,026,676 bytes** (6.03 MB) of the sanitized snapshot, 0 findings.
   - trufflehog: **1,185 chunks / 7,617,028 bytes** scanned, 0 verified secrets, 0 unverified secrets.
   - Pre-scan file-count guard: **783 files** present in `sanitized-out/` before either scanner ran.
3. Added a **hard bytes-scanned guard** on the gitleaks step (parses `scanned ~N bytes`
   from the CLI's own log and hard-fails if `N` is missing or zero) and a
   **deterministic pre-scan file-count guard** ahead of trufflehog, computed by
   `find`, independent of either tool's internal log format — so an empty scan
   target can never again be silently mistaken for a clean pass, even if a
   future release of either tool changes what it prints.
4. Fixed the audit-trail artifact upload, which still referenced the old
   `results.sarif`/`gitleaks-report.json` filenames from the marketplace
   action; it now uploads `gitleaks-report.sarif`, `gitleaks-scan.log`, and
   `trufflehog-scan.log`.

Both fixes live on branch `fix/gitleaks-filesystem-gate` in the private repo
(not yet merged to private `main`). Only `dry_run:true` dispatches were run —
no push/PR step executed, zero public exposure.

**Also reversed while re-reviewing the 3 flagged root-file allowlist calls**
(`.npmrc`, `docker-start-all.sh`, `bin/`):

| Path | Verdict | Why |
|---|---|---|
| `.npmrc` | **unchanged, keep allowlisted** | 8 lines, one comment + `legacy-peer-deps=true`. No token/secret content to strip — the earlier "strip token lines" concern doesn't apply to the actual file. |
| `bin/nc-broker`, `bin/with-secrets` | **unchanged, keep allowlisted** | Reviewed line-by-line: only reference env-var *names* (`DASHBOARD_TOKEN`, `NC_BROKER_*`) and `127.0.0.1` localhost defaults. No hardcoded credentials or internal hosts. |
| `docker-start-all.sh` | **REVERSED: moved allowlist → denylist** | Carries no credentials, but hardcodes this deployment's private topology verbatim: absolute host path (`/home/pydantic-compose/...`), the exact port map (7100-7113, 7107, 7205-7207), and the `pa-`/`nc-` container-naming convention. The public repo has also previously and deliberately not shipped this file. Not a secrets finding — an operational-topology one. See `allowlist.txt`/`denylist.txt` for the recorded rationale. |

## 5. Files in this design

- `github-files/workflows/publish-sanitized.yml` — the Action, lives in the
  **private** repo, runs on `workflow_dispatch` (schedule commented out until
  trusted). Checks out private + public, runs the gates, pushes a bot branch,
  opens a PR. Never auto-merges.
- `github-files/scripts/sanitize.sh` — sanitize + reconciliation logic,
  config-driven (reads the two files below rather than hardcoding lists).
- `github-files/scripts/denylist.txt` — paths that must never reach public.
  **Needs an actual audit pass against the real private repo** — the dry-run
  only proved the mechanism, not the completeness of this specific list.
- `github-files/scripts/reconcile-markers.txt` — the two known public-ahead
  fixes (login-page auth, redacted NanoBanana key). Add a line here for any
  future public-only security fix.
- `github-files/gitleaks.toml` — hard gate config: default ruleset +
  NeuroClaw-specific key patterns (nb_*, VoidAI-style) + a narrow allowlist
  for template placeholders only.

## 6. Open items before this goes live

1. ~~**Asagi's review of the sanitization surface**~~ ✅ **DONE 2026-07-15** —
   verdict: flip denylist → allowlist (fail-closed). Real-tree audit run,
   4 leaks + glob bug + over-strip caught and fixed. See §4b.
   (a) ✅ **DONE 2026-07-15** — gate now GREEN (0 findings, proven). 6/7 findings
       resolved by excluding internal docs subtrees; the 1 genuinely-public
       finding (test HMAC vector) de-fanged with inline gitleaks:allow. See §4c.
   (b) ✅ **REVIEWED 2026-07-15** — all 17 gate-scanned + host-ref-grepped
       (0 secrets). Tiered recommendation in §4c: promote 6 product-essential
       entries, keep 8 private stripped, exclude `integrations` (AGPL), and
       `CLAUDE.md`/`scripts` are user decisions. Promotion NOT auto-applied —
       awaiting human confirm per design.
2. **Real reconciliation audit** — confirm whether the 7 public-ahead
   commits should be cherry-picked into private now (recommended: keeps
   private from silently drifting further from public security posture),
   or left to the reconciliation guard to catch each time.
3. **Push token scope** — `PUBLIC_REPO_PUSH_TOKEN` should be a deploy PAT
   scoped to `The-Code-Labz/neuroclaw` only, contents:write + pull-requests:write,
   nothing broader. Store as a GitHub Actions secret on the private repo;
   never in code, never in `.git/config`. `PRIVATE_REPO_READ_TOKEN` needs
   read-only on the private backup repo.
4. **Branch protection on public `main`** — required so the opened PR
   cannot merge itself even if a token were ever overprivileged. This is
   the safety net behind the gates, not a replacement for them.
5. First real run should be triggered manually (`workflow_dispatch`,
   `dry_run: true`) with the push/PR steps skipped, so the gate output can
   be read before anything lands even on a bot branch.

## 7. What was NOT done (by design)

- No git command was run against `origin` or `backup` remotes of the real
  repository in this session — confirmed via `git status --short --branch`
  showing `ahead 1161, behind 7` unchanged, and no fetch/push history.
- No workflow file was placed into `.github/workflows/` of the live repo —
  everything sits under `docs/design/` as a proposal, untracked.
- No real secrets were scanned or touched. All secret material in this
  report is synthetic/fake, generated for the test.

A sustainable system should not require faith that it works — only proof,
recorded once, and trusted from then on. This is that proof. The next step
is Asagi's eyes on the denylist, not mine on a push button.
