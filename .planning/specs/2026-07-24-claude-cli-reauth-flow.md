# Claude CLI re-auth from the dashboard (+ fix the expiry signal)

**Status:** REVISED v2 — A.S.A.G.I approve-with-corrections, all folded in. Build-ready.
**Author:** Oracle
**Date:** 2026-07-24
**Branch (proposed):** `feat/claude-reauth-flow`

> **v2 changelog (A.S.A.G.I review, 2026-07-24).** Two BLOCKING bugs that would have made
> Component B *never function*, both independently re-verified by Oracle against live code:
> - **B1** — `ensureSession()` gates readiness on the REPL `❯` chevron (`claude-tmux.ts:106-110`)
>   and throws after 45s. `claude auth login` never draws a chevron → **every `start` call
>   would fail 100% of the time**, before the URL-poll step ever ran. → new no-chevron primitive.
> - **B2** — the `nc-reauth` session name is **guaranteed** to be killed: `listNcSessions()`
>   matches the `nc-` prefix, and `reapInteractiveSessions()` (`claude-interactive.ts:299-303`)
>   treats `lastActivity === 0` as *"orphan from a prior process"* and kills it
>   **unconditionally, no TTL check** — at boot (`server.ts:693`) *and* every 5 min (`:694`).
>   My proposed 10-min TTL was irrelevant. → rename outside the `nc-` namespace.
>
> Plus: **Q1 reclassified** from "deferred, gated" to "cheap, run in parallel" — A.S.A.G.I's
> binary-string analysis found the extra scopes gate only cloud-adjacent features, not the
> local flags `claude-interactive` actually uses. That answer may **invert** which component
> is the primary fix. And **#4 (redefining `expired`) confirmed SAFE** — all 5 consumers
> verified: only `claude-check.ts` branches on it, and this change updates it.

---

## 1. Problem

Operators periodically get "auto logged out" of the Claude CLI. Recovery today means
SSH-ing into the box and running an interactive `claude auth login` by hand. The ask:

> *click a button → get the URL → paste the code → done.*

Two separate defects sit behind that request:

**D1 — no re-auth affordance.** There is no dashboard surface for Claude CLI auth at
all. Recovery is a manual shell chore on the credential the entire system runs on.

**D2 — the expiry signal is wrong, and it cries wolf.** `src/agent/anthropic-auth.ts:43`
computes `expired` from the **8-hour access token**:

```ts
const expired = Date.now() > cliCreds.expiresAt;   // ← 8h token
```

The live credentials file (verified 2026-07-24) has both fields:

| field | value | meaning |
|---|---|---|
| `expiresAt` | `2026-07-24T23:04Z` | access token — **8 hours**, silently auto-refreshed |
| `refreshTokenExpiresAt` | `2026-08-22T04:12Z` | refresh token — **~28 days**, the *real* logout |

`refreshTokenExpiresAt` is not even declared in the `CliCredentials` interface. So
`expired: true` fires **every 8 hours on perfectly healthy auth**, and it is
user-visible today:

- `src/diagnostics/claude-check.ts:49` → red `OAuth token: EXPIRED — run 'claude' to refresh`
- `/api/status` → `auth: getAnthropicAuthStatus()` (4 consumer sites in `routes.ts`)

A re-auth button is only as good as the signal that tells you to press it. Shipping
the button on top of a signal that false-positives 3×/day would train operators to
ignore it. **D2 must be fixed in the same change.**

---

## 2. Grounding (all verified live, 2026-07-24)

**Binary:** `/root/.local/bin/claude` → `~/.local/share/claude/versions/2.1.218`

**Two distinct auth flows exist — this is the pivotal design fact:**

| | `claude auth login` | `claude setup-token` |
|---|---|---|
| CLI help | "Sign in to your Anthropic account" | "Set up a long-lived authentication token (requires Claude subscription)" |
| Flags | `--claudeai` (default) `--console` `--email <e>` `--sso` | — |
| Writes | `~/.claude/.credentials.json` (auto-refreshing) | emits `CLAUDE_CODE_OAUTH_TOKEN=…` |
| Scopes | **full** — `user:file_upload, user:inference, user:mcp_servers, user:profile, user:sessions:claude_code` | **inference-only** (see below) |
| Expiry | refresh token ~28d → the monthly logout | "long-lived" |

Binary string, verbatim:
> *"Remote Control requires a full-scope login token. Long-lived tokens (from `claude setup-token` or `CLAUDE_CODE_OAUTH_TOKEN`) are limited to **inference-only** for security reasons. Run `claude auth login` to use Remote Control"*

**The headless paste path exists** (this is what makes the feature possible). Binary strings:
> *"Invalid callback URL: missing authorization code. Please paste the full redirect URL including the code parameter."*
> *"Invalid callback URL: missing authorization code. Ask the user to paste the full redirect URL from their browser's address bar, including the `?code=...&state=...` query string."*

**`claude auth status --json`** is a clean, read-only, machine-readable truth source:
```json
{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty",
 "email":"…","orgId":"…","orgName":"…","subscriptionType":"max"}
```
It returns **no expiry** — so status = `auth status --json`, countdown = `.credentials.json`.
Use both; neither alone is sufficient.

**Nothing in `src/` reads `CLAUDE_CODE_OAUTH_TOKEN`** (grep: zero hits in `src/` and `.env`).

**PTY precedent —** `src/system/claude-tmux.ts`: `ensureSession` / `sendLine` /
`capturePane` / `killSession` / `isAlive`. Already drives `claude` in tmux for
`claude-interactive`. `sendLine` collapses newlines (fine: a redirect URL is one line).

**OAuth-paste precedent —** the Canva flow is a near-exact template:
`/api/oauth/canva/{status,start,exchange}` (`routes.ts:5633-5743`) +
`CanvaConnectCard` (`page-settings.jsx:1054`, mounted `:1346`). Notably `exchange`
already does the right things: parses the pasted value **server-side**, accepts either
a full URL or a bare query string, and **never logs or echoes it**. Mirror it.

**Secret registry —** `SECRET_REGISTRY` in `src/broker/bootstrap.ts`
(`{ brokerNames: [...], envVar: '...' }`), hydrated to `process.env` at boot.

---

## 3. Non-goals

- Not replacing `claude auth login` semantics or reimplementing Anthropic's OAuth.
  We **drive the vendor CLI**; we do not speak its OAuth protocol ourselves.
- Not touching `ANTHROPIC_API_KEY` / `anthropic-api` backend paths.
- Not adding a "logout" button. `claude auth logout` is destructive to the credential
  the whole system runs on and must never be exposed. (§7 R1)
- Not auto-triggering re-auth on a timer. A human clicks; the system only *warns*.

---

## 4. Design

Three components. **A and B ship together** (the signal + the button). **C is a
strategic upgrade gated behind a hard verification.**

### Component A — fix the expiry signal (`anthropic-auth.ts`)

Small, pure, no new deps. This is the prerequisite for any banner.

1. Add the missing fields to `CliCredentials.claudeAiOauth`:
   `refreshTokenExpiresAt?: number`, `scopes?: string[]`.
2. Extend `AnthropicAuthStatus`:
   ```ts
   expiresAt?: number;              // access token (unchanged, 8h)
   refreshExpiresAt?: number;       // NEW — the real logout boundary
   expired?: boolean;               // REDEFINED — true only when re-login is required
   accessTokenStale?: boolean;      // NEW — 8h token past due; CLI auto-refreshes, informational
   daysUntilReauth?: number | null; // NEW — countdown for the banner
   scopes?: string[];               // NEW — surfaces inference-only vs full (feeds C)
   ```
3. **Redefine `expired`** to mean *"a human must re-login"*:
   ```ts
   const expired = refreshTokenExpiresAt
     ? Date.now() > refreshTokenExpiresAt
     : Date.now() > expiresAt;      // fallback: old creds file with no refresh expiry
   ```
   The fallback preserves today's behaviour for a credentials file that lacks the
   field — fail toward the louder signal, never silently report healthy.
4. `accessTokenStale` carries the *old* meaning, so no information is lost.

**Blast radius is intentional and positive:** the 4 `routes.ts` consumers +
`claude-check.ts` all stop false-alarming. `claude-check.ts:49` should be updated to
print the countdown (`OAuth token: healthy — re-login required in 29d`) instead of a
red EXPIRED every 8 hours.

### Component B — the re-auth button (the ask)

**Flow chosen: `claude auth login`**, not `setup-token`. Rationale: it restores
*exactly* the credential that expired, preserves all five scopes, and requires **zero
secret handling on our side** — the CLI writes `.credentials.json` itself. We never
touch, store, or log a token. That is a materially smaller security surface than
capturing a token out of a terminal pane.

Three routes, mirroring Canva:

| Route | Behaviour |
|---|---|
| `GET /api/auth/claude/status` | `claude auth status --json` (+ `.credentials.json` for the countdown) → `{ loggedIn, email, subscriptionType, authMethod, refreshExpiresAt, daysUntilReauth, expired, scopes, flowState }` |
| `POST /api/auth/claude/start` | Begin PTY flow → returns `{ ok, url }` (the authorize URL scraped from the pane) |
| `POST /api/auth/claude/complete` | Body `{ pasted }` → writes it to the pane → returns `{ ok }` or `{ ok:false, error }` |

**B1 (BLOCKING, fixed) — `ensureSession()` cannot be reused.** It gates readiness on the
REPL chevron and throws otherwise:
```ts
// claude-tmux.ts:106-110
if (/\n[│|]?\s*❯\s/.test(pane) || /\n❯\s/.test(pane)) return;
...
throw new Error(`claude-tmux: session ${opts.name} did not reach ready state in ${readyTimeoutMs}ms`);
```
`claude auth login --claudeai` never draws a `❯` — it prints an authorize URL and waits on
a paste. So `ensureSession` would block then throw at 45s, and the URL-poll step in my
original pseudocode would **never execute**. `start` would fail 100% of the time.

→ Add a sibling primitive to `claude-tmux.ts`: **`launchSession(opts)`** — create session,
`send-keys` the command, **return immediately, no readiness wait**. Readiness for this flow
is *"the authorize URL appeared in the pane,"* which `claude-reauth.ts` owns. `ensureSession`
is left untouched (it is correct for the REPL case).

**B2 (BLOCKING, fixed) — session name must live outside the `nc-` namespace.** Verified
kill chain:
- `claude-tmux.ts:31-34` — `listNcSessions()` filters `startsWith('nc-')` → `nc-reauth` matches.
- `claude-interactive.ts:295-303` — `sid = name.replace(/^nc-/,'')` → `'reauth'`;
  `lastActivity.get('reauth') ?? 0` → `0`; and `last === 0` is an explicit
  *"orphan from a prior process"* branch → **`killInteractiveSession()` unconditionally,
  no age check.**
- `server.ts:693-694` — runs at **boot** *and* on a **5-minute interval**.

So the pane dies within ≤5 min guaranteed, or instantly if a restart lands mid-flow.
→ Name it **`claude-reauth`** (no `nc-` prefix). This also satisfies the original
Studio-watch-view concern for free: `listManagedSessions()` (`claude-tmux.ts:51-61`) only
classifies `nclaw-agy-`/`nc-` prefixes and drops everything else. **Do not** special-case
the reaper for one magic string — that's the fragile option.

**PTY driver** — new `src/system/claude-reauth.ts`:

```
start:
  singleFlight()                        # module-level lock; single-process systemd → sufficient
  refuseIfInteractiveSessionsLive()     # M3 — conservative default until R3 has data
  backupCredentials()                   # copy .credentials.json → .credentials.json.bak-<ts>
  launchSession(name='claude-reauth',   # B1 — no chevron wait
                command='claude auth login --claudeai',
                env=buildChildEnv())    # M1 — strip ANTHROPIC_API_KEY like claude-interactive
  poll capturePane() for /https:\/\/\S*(anthropic|claude)\S*authorize\S*/  (timeout 60s)
  return { url }, hold session, state='awaiting_paste'

complete({pasted}):
  parse server-side (require a `code` param; accept full URL or bare query string)
  forward the ORIGINAL pasted value verbatim via sendLine(name, pasted)   # M2
  poll capturePane() for success/failure  (timeout 60s)
  success → verify independently: `claude auth status --json` → loggedIn && email
         → killSession, state='idle', discard backup
  failure/timeout → killSession, RESTORE backup, state='idle', return CLI's last pane lines
```

**Guards:**
- **Single-flight.** A module-level lock; second `start` returns `409 flow_in_progress`.
  Confirmed sufficient: the dashboard is a **single process** under systemd
  (`ExecStart=tsx src/dashboard/server.ts`, no pm2/cluster) — no distributed-lock gap.
- **Backup/restore.** `.credentials.json` is copied before the flow and restored on any
  failure/timeout/abort. A failed re-auth must never leave the system *worse* than a
  merely-expired credential. (§7 R2)
- **TTL.** An `awaiting_paste` flow older than 10 min is force-killed and rolled back,
  so an abandoned flow can't pin the lock or leave a live pane. *(Note: with B2's rename
  this TTL is now the **only** thing bounding the pane's life — under the old `nc-` name
  the reaper would have killed it, which was the bug, not the safety net.)*
- **M1 — strip `ANTHROPIC_API_KEY` from the pane env.** `claude-interactive.ts:119-125`
  `buildChildEnv()` deliberately removes it so the CLI uses subscription OAuth ("the whole
  point of the interactive path"). `resolveAuth()` (`anthropic-auth.ts:38`) prefers the API
  key whenever present, so an unstripped env could make `auth login`'s billing-mode
  detection ambiguous. Mirror `buildChildEnv()` explicitly — do not pass a bare env.
- **M2 — forward the pasted value verbatim.** The CLI runs its **own** in-pane parser
  (*"paste the full redirect URL including the code parameter"*), separate from our
  server-side validation. Our validation is a *guard*, not a transform: `sendLine` the
  original string. **Unresolved until build time:** whether the CLI's pane parser accepts a
  bare `code=…&state=…` fragment or demands the full URL. If it demands the full URL, the
  UI must either require a full URL, or `claude-reauth.ts` must reconstruct one from the
  scraped `start` URL + the pasted query string — never forward a bare fragment blindly, or
  the operator hits a confusing CLI-side error our server-side check passed. (§6 step 3b)
- **Never log `pasted`.** Not in logs, not in the response, not in the audit trail.
  (Canva precedent, `routes.ts:5722` comment.)
- **Session name `claude-reauth`** — outside the `nc-` namespace (see B2 above).
- **Auth-gated route.** These sit behind the dashboard token like every other
  `/api/*` route; no new auth surface.

### Component C — `setup-token` as a durability upgrade (GATED, likely deferred)

The strategically interesting option: a long-lived `CLAUDE_CODE_OAUTH_TOKEN` in the
environment could **eliminate the monthly logout entirely** rather than merely making
recovery one click. Store → broker `SHARED_CLAUDE_CODE_OAUTH_TOKEN` → `SECRET_REGISTRY`
→ `process.env` at boot.

**The concern:** the token is **inference-only**, while current auth carries
`user:mcp_servers` and `user:sessions:claude_code`, and `claude-interactive` runs a full
REPL with `--mcp-config` and `--session-id/--resume`.

**A.S.A.G.I's scope analysis (v2) substantially weakens that concern.** Tracing every
scope-gated error string in binary 2.1.218, exactly three features are gated — and **none
is a flag `claude-interactive` uses**:

| Gated feature | What it actually gates | Used by us? |
|---|---|---|
| Remote Control (str@543868) | `claude remote-control` / `--rc` mobile-web bridge | ❌ |
| `user:mcp_servers` (str@311227-311265, `[claudeai-mcp]`) | fetching MCP servers registered on the **claude.ai account** (cloud connector registry) | ❌ — we pass a **local** `--mcp-config <file>` |
| `user:sessions:claude_code` (str@483589) | claude.ai session-sync / `Claude-Session` PR trailer | ❌ — `--session-id`/`--resume` are purely local transcript files (`claude-interactive.ts:43-46`) |

And directly on point (str@559091): *"env-var and setup-token sessions **default to
user:inference only**"* — phrased as the expected baseline, with those three cloud-adjacent
features as the exceptions. **Nothing ties `--mcp-config` / `--session-id` / `--resume` to
any scope check.**

**Verification gate (unchanged in substance, reclassified in priority):** run `setup-token`
in a throwaway pane, export the token in an *isolated* env, and confirm a
`claude --mcp-config … --session-id … --print` round-trip succeeds. This is **cheap and
non-destructive** — it never overwrites `.credentials.json`.

**Revised recommendation:** run **Q1's gate in parallel with (or before) B's
implementation**, not after. If it passes, the picture inverts:
- **C becomes the primary, durable fix** — the monthly logout stops happening at all, and
  we skip the entire PTY-scraping surface (B1, B2, M2, R5 all evaporate).
- **B downgrades to the manual fallback** for full-scope needs / the rare inference-only
  break.

Given that B1 and B2 were both *"would never work"* bugs in exactly that PTY-scraping
surface, letting a cheap test possibly delete the whole surface is the highest-leverage
move in this spec. **A ships regardless** — the signal fix is needed under either outcome.

### Component D — UI

`ClaudeAuthCard` in Settings, modelled on `CanvaConnectCard` (`page-settings.jsx:1054`):

- **Healthy:** `CONNECTED` tag, email, `max` plan, *"re-login required in 29 days"*.
- **≤7 days:** amber warning + `Re-authenticate` button (proactive — the whole point is
  finding out *before* agents start failing).
- **Expired / not logged in:** red + `Re-authenticate`.
- **Flow:** click → `start` → render the URL (copy button + `target=_blank`) → paste box
  → `complete` → success re-renders the healthy state.
- Mount next to `<CanvaConnectCard/>` (`:1346`). `.jsx` change → needs `build:dashboard`.

---

## 5. Files touched

| File | Change |
|---|---|
| `src/agent/anthropic-auth.ts` | **A** — read `refreshTokenExpiresAt`/`scopes`, redefine `expired`, add countdown |
| `src/agent/anthropic-auth.test.ts` | **A** — cases for the redefined semantics |
| `src/diagnostics/claude-check.ts` | **A** — countdown instead of the 8-hourly red EXPIRED |
| `src/system/claude-reauth.ts` | **B** — NEW: PTY driver + single-flight + backup/restore |
| `src/dashboard/routes.ts` | **B** — 3 routes (`/api/auth/claude/{status,start,complete}`) |
| `src/dashboard/v2/src/page-settings.jsx` | **D** — `ClaudeAuthCard` + mount |

`routes.ts` and `page-settings.jsx` are high-churn shared-tree files → stage surgically
(`update-index` per-file), never `git add -A`.

---

## 6. Verification

**A (unit, cheap):**
- fresh creds (refresh 28d away) → `expired:false`, `daysUntilReauth:28`
- access token past due, refresh valid → `expired:false`, `accessTokenStale:true` ← *the bug*
- refresh token past due → `expired:true`
- creds file **without** `refreshTokenExpiresAt` → falls back to old behaviour
- no creds + no API key → `source:'none'`

**B (live, sequenced — highest blast radius in the change):**
1. `GET status` on healthy auth → `loggedIn:true`, correct countdown. *(safe)*
2. `POST start` → a real `https://…/authorize?…` URL comes back within 60s. *(safe: it
   only opens a login prompt; abandoning it changes nothing, and the backup exists)*
3. **Negative first:** `complete` with garbage → clean error, session killed,
   `.credentials.json` **byte-identical** to the backup. This proves rollback before we
   ever risk a real credential.
   - **3b (M2):** in the same negative pass, feed a *bare* `code=…&state=…` fragment and
     read the pane — does the CLI's own parser accept it, or demand the full URL? This
     settles whether `complete` may forward a fragment or must reconstruct a full URL.
     Free to determine here (the code is invalid either way, so nothing is consumed).
4. Only then a real end-to-end re-auth, with `auth status --json` confirming after.
5. Confirm a running `claude-interactive` session survives the flow (§7 R3) — this is the
   data that decides whether M3's refusal can relax to a warning.

**D:** `build:dashboard` clean + card renders in all three states.

---

## 7. Risks

**R1 — blast radius (HIGH).** This drives auth for the subscription the *entire system*
runs on. Mitigations: never expose `logout`; back up + restore around every flow; a
negative test before any real run; single-flight. Precedent: the OpenArt token family
was destroyed this session by being cavalier with a live OAuth flow — do not repeat it
on the credential that matters most.

**R2 — a failed flow leaves auth worse than before.** Mitigated by mandatory
backup/restore. This is the single most important guard in the spec.

**R3 — concurrency with live agents (UNRESOLVED, conservative default).** `claude-interactive`
panes may be mid-turn while `auth login` runs. A.S.A.G.I could not determine statically
whether Anthropic revokes/disturbs a prior session's tokens on a fresh login — it's
**vendor server-side behaviour**, not visible in binary strings. Given R1's blast radius,
**M3: `start` refuses by default while any `nc-<id>` interactive session is live** (cheap
check via `listManagedSessions()`, already imported at `routes.ts:26`). Relax to
warn-only *after* a live test proves it benign — not the other way around.

**R4 — tmux namespace collision (CONFIRMED BUG, fixed in v2).** Not a hypothetical:
`listNcSessions()` matches `nc-`, and `reapInteractiveSessions()` kills any such session
whose `lastActivity === 0` **unconditionally** (`claude-interactive.ts:299-303`), at boot
and every 5 min (`server.ts:693-694`). `nc-reauth` would have been killed within ≤5 min,
every time. Fixed by naming the session `claude-reauth` (outside the namespace). Re-verified
independently by Oracle against the live source.

**R5 — pane-scraping brittleness.** The URL regex and success/failure detection are tied
to CLI 2.1.218's output. A CLI upgrade can change it. Mitigate: match loosely
(`https://\S*(anthropic|claude)\S*authorize\S*`), always time out rather than hang, and
surface the raw last pane lines in the error so a format change is diagnosable rather
than mysterious.

**R6 — secret leakage via the pasted URL.** The pasted value contains a live auth code.
Never log, never echo, never persist. (Canva precedent already does this correctly.)

---

## 8. Build order (v2 — reordered per A.S.A.G.I)

1. **A** — expiry fix + tests + `claude-check` message. *(independent; ships value alone,
   needed under every outcome below)*
2. **Q1 GATE (cheap, non-destructive, run early)** — throwaway `setup-token` + isolated-env
   `claude --mcp-config … --session-id … --print` round-trip.
   - **PASS →** go to **C** as the primary fix. B becomes an optional fallback; steps 3-7
     may be dropped entirely along with the whole PTY surface (B1/B2/M2/R5).
   - **FAIL →** continue to step 3; B is the answer.
3. **B.0** — `launchSession()` primitive in `claude-tmux.ts` (**B1**, no chevron wait).
4. **B.1** — `claude-reauth.ts`: session `claude-reauth` (**B2**), single-flight,
   backup/restore, TTL, `buildChildEnv()` (**M1**), interactive-live refusal (**M3**).
5. **B.2** — the 3 routes.
6. **Verify** §6 steps 1-3 — negative/rollback **before** any real credential is risked.
7. **D** — `ClaudeAuthCard` + `build:dashboard`.
8. **Verify** §6 steps 4-5 — real re-auth + interactive-session survival (**R3** data).

---

## 9. Questions — resolved in review

| # | Question | Resolution |
|---|---|---|
| **Q1** | Is inference-only sufficient for `claude-interactive`? | **Evidence says likely YES** — the three scope-gated features are all cloud-adjacent, none is a flag we use. Not proven; **promoted to build step 2** because the answer may delete Components B & D wholesale. |
| **Q2** | Is `nc-reauth` safe in the `nc-` namespace? | **NO — confirmed kill.** Renamed `claude-reauth`. (R4) |
| **Q3** | Warning threshold? | **Scaled**: amber at ≤7d, red/escalate at ≤2d. Cheap, and the whole point is finding out *before* agents fail. |
| **Q4** | Refuse or warn while interactive panes are live? | **Refuse** (M3) — conservative until R3 has live data, given R1's blast radius. Relax later, never the reverse. |
| **#4** | Is redefining the shared `expired` field safe? | **SAFE, verified.** All 4 `routes.ts` sites (282/673/890/940) spread the status into JSON with **zero branching**; `claude-check.ts:47-49` is the only logic consumer and this change updates it; zero frontend `.jsx` consumers. No hidden 6th consumer, no partial-rollout hazard. Redefine in place — a parallel field would be pure churn. |
