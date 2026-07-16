# Public `neuroclaw` main — Staged Branch Protection Commands

**STATUS: STAGED ONLY. NOT EXECUTED.** These commands touch the public repo
(`The-Code-Labz/neuroclaw`) and were deliberately withheld from this task per
mandate — Phase A is private-side only. This file is the reviewable artifact
for open item #4 in `README.md` §6, plus A.S.A.G.I finding #3 (require a
gitleaks re-scan on the PR diff before merge, not just at snapshot-build time).

A human (or a separate, explicitly public-scoped task) should review these,
then run them — or apply the equivalent via the GitHub UI
(Settings → Branches → Branch protection rules) if preferred.

---

## 1. Require PR review + block direct pushes/force-pushes to `main`

```bash
gh api \
  --method PUT \
  -H "Accept: application/vnd.github+json" \
  /repos/The-Code-Labz/neuroclaw/branches/main/protection \
  -f 'required_status_checks[strict]=true' \
  -f 'required_status_checks[contexts][]=gitleaks-pr-scan' \
  -F 'enforce_admins=true' \
  -f 'required_pull_request_reviews[required_approving_review_count]=1' \
  -F 'required_pull_request_reviews[dismiss_stale_reviews]=true' \
  -F 'required_pull_request_reviews[require_code_owner_reviews]=false' \
  -F 'restrictions=null' \
  -F 'required_linear_history=true' \
  -F 'allow_force_pushes=false' \
  -F 'allow_deletions=false' \
  -F 'required_conversation_resolution=true' \
  -F 'lock_branch=false'
```

Notes:
- `enforce_admins=true` — closes the gap the design's §6 item 4 exists to
  close: even an overprivileged token (ours currently has `admin` on both
  repos — see Step 0 finding) cannot bypass review by merging as an admin.
- `required_status_checks[contexts][]=gitleaks-pr-scan` wires in the check
  from step 2 below — the PR literally cannot merge until it reports success.
- `restrictions=null` means no push-allowlist restriction on top of the above
  (anyone with write access can still push *branches*, just not to `main`
  directly, and PRs still require review + the check). Tighten to a specific
  bot/team login list here if the org wants push access itself narrowed.

## 2. Add a gitleaks re-scan on the PR diff itself (A.S.A.G.I finding #3)

The existing `publish-sanitized.yml` gate scans the sanitized snapshot at
**build time**, before the PR is even opened. That does not protect against
someone pushing additional commits onto the bot's `automated/sync-*` branch
afterward (or a future workflow variant that skips the build gate). A
second, independent gitleaks check that runs on every push to any PR
against `main` closes that gap. This second workflow lives in the **public**
repo itself (`The-Code-Labz/neuroclaw`), not the private backup — it has
nothing to do with the private source tree, it only ever sees what's already
public in the PR diff.

`.github/workflows/gitleaks-pr-scan.yml` (public repo, new file):

```yaml
name: gitleaks-pr-scan

on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  pull-requests: read

jobs:
  gitleaks-pr-scan:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # full history of the PR diff range, not just HEAD
      - uses: gitleaks/gitleaks-action@v2
        env:
          GITLEAKS_CONFIG: .github/gitleaks.toml   # same rules as the private-side gate
```

This requires a copy of `gitleaks.toml` to also exist in the public repo (or
point `GITLEAKS_CONFIG` at a shared/reusable location) — recommend promoting
the same ruleset used in the private-backup `.github/gitleaks.toml` so both
gates agree on what a "finding" is. That promotion is itself a public-repo
change and should go through the same PR-and-review path, not be pushed
directly.

The job name `gitleaks-pr-scan` above must match the
`required_status_checks[contexts][]` value in the branch-protection command
in section 1, or the check will never be seen as required.

## 3. Verification commands (read-only, safe to run any time)

```bash
# Confirm current protection state before/after applying section 1
gh api /repos/The-Code-Labz/neuroclaw/branches/main/protection

# Confirm the workflow file landed (after section 2 is merged via normal PR)
gh api /repos/The-Code-Labz/neuroclaw/contents/.github/workflows/gitleaks-pr-scan.yml?ref=main
```

## 4. Sequencing recommendation

1. Land section 2's workflow file via a normal PR against public `main`
   first (so the check has run at least once and GitHub recognizes the
   context name).
2. Then apply section 1's protection rule, referencing that now-known
   context.
3. Only after both are live should the private-side pipeline's first real
   `workflow_dispatch` (with `dry_run: true`) be considered, per README §6
   item 5.

Reapplying section 1 is idempotent (`PUT` on the same resource) — safe to
re-run if settings drift.
