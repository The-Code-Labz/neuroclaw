# ExtTorznab — ext.to → Prowlarr Torznab Bridge

**Author:** A.S.A.G.I. (spec) · Owner: Jarvis (build, draft 1) → Asagi/Shorekeeper/Lisa (polish) ·
Date: 2026-08-25
**Status:** DRAFT — ready to hand to Jarvis for a first pass

Reference skill: `.claude/skills/torznab-indexer-bridge/SKILL.md` (generic pattern this spec
specializes for ext.to + an already-deployed solver, instead of standing up a new stealth-browser
worker).

---

## 1. Problem

`ext.to` has no native Prowlarr/Jackett Cardigann definition and sits behind a Cloudflare
**Turnstile managed challenge** — confirmed live (headless fetch returns a bare `Just a moment...`
page, zero content). Maintainers won't ship a YAML def for a site this aggressively CF-gated.

We already run **Byparr** (the FlareSolverr replacement — FlareSolverr is discontinued) on the
same box as Prowlarr, so the missing piece isn't a new solver, it's a service that:

1. Uses Byparr to clear the Turnstile challenge and pull search-result HTML.
2. Parses that HTML into structured torrent metadata.
3. Reverse-engineers ext.to's client-side hash/magnet mechanism (below) to get a real infohash per
   result — the list page never exposes it directly.
4. Serves all of it back to Prowlarr as a standard **Torznab** feed, so Prowlarr treats it exactly
   like any other custom indexer.

## 2. Reality check (verified live, this session, via the `WSL` registered SSH machine)

- Host: `WSL` (100.89.84.222:2424, root), kernel confirms `microsoft-standard-WSL2`.
- Prowlarr and Byparr are both running there as **Dokploy-managed** containers on the overlay
  network `dokploy-network` — no host ports published for Byparr.
  - `byparr` → `10.0.1.45:8191` (internal only)
  - `prowlarr` → `10.0.1.43` (internal)
- Byparr confirmed to **fully clear the Turnstile challenge**: `POST http://byparr:8191/v1` with
  `{"cmd":"request.get","url":"https://ext.to/browse/?q=ubuntu","maxTimeout":60000}` returns
  HTTP 200, a valid `cf_clearance` cookie, and real page HTML (no challenge markup). Byparr speaks
  the FlareSolverr-compatible `/v1` schema (`solution.response`, `solution.cookies`,
  `solution.userAgent`, etc.) — confirm exact field names against Byparr's own docs/response during
  build, don't assume 1:1 with legacy FlareSolverr without checking.
- **Search endpoint is `/browse/?q={term}&sort=seeds&order=desc`**, not `/search/?q=` (that 404s to
  `/advanced/`). Confirmed: `q=ubuntu` → page titled `"ubuntu Torrent (632 results)"`.
- **Result rows**: `table.search-table tbody tr` — columns present: title (+ detail-page link),
  size, files, age, seeds, leechs.
- **Detail page URL shape**: `https://ext.to/<slug>-<numeric-id>/`, e.g.
  `/ubuntu-the-complete-guide-11th-edition-2021-pdf-8696336/`. The numeric suffix is the
  `torrent_id` used in hash resolution.
- **Magnet/infohash is NOT in any page HTML.** It's resolved by a client-side JS call on the detail
  page:
  ```js
  function computeHMAC(torrentId, timestamp, token) {
    var data = torrentId + '|' + timestamp + '|' + token;
    return CryptoJS.SHA256(data).toString();   // plain SHA256, no server-side secret
  }
  ```
  `token` = `window.pageToken` (inline on the detail page, alongside `window.csrfToken`). The page
  then `POST`s to `/ajax/getTorrentMagnet.php` with
  `{ torrent_id, action: 'get_hash', timestamp, hmac, sessid: csrfToken }` and gets back
  `{"success":true,"hash":"<40-char infohash>"}`.
  **Reproduced successfully in plain Python/Node with no browser JS execution** — this is a static
  HMAC replication, not something that needs a headless browser to compute.
- **Token TTL is short** (~tens of seconds to ~1 minute, not measured precisely). A hash-resolution
  attempt using a `pageToken`/`csrfToken` pair pulled several tool-calls earlier failed with
  `"Invalid security token"`; fetching the detail page immediately before computing+posting the
  HMAC worked. **Do not cache tokens across requests** — always: fetch detail page → immediately
  compute → immediately POST.
- Once the hash is known, the magnet URI is built client-side as
  `magnet:?xt=urn:btih:{hash}&dn={title}&tr=...` with standard public trackers appended (no
  ext.to-specific tracker required — a standard public-tracker list is fine).

## 3. Scope

This is a **standalone microservice**, not a NeuroClaw app feature — it doesn't touch NeuroClaw's
own DB, tools, or dashboard. It lives and deploys entirely on the `WSL` box, on `dokploy-network`,
next to Byparr and Prowlarr, so it resolves `http://byparr:8191` by internal DNS with zero new
networking.

### Jarvis owns (draft 1 — the whole thing, it's small)
Everything in §4–§7 below: a new small Node/TypeScript service, Dockerfile, Dokploy deployment on
the `WSL` box, and Prowlarr indexer registration. **Ask Asagi if you need help with the Torznab XML
shape, the SHA-256 HMAC replication, or the Byparr `/v1` request/response schema** — the
groundwork above (endpoints, selectors, HMAC formula, live-tested magnet resolution) has already
been reverse-engineered and verified working; this build should not need to re-discover any of it.

### Asagi / Shorekeeper / Lisa own (polish pass, after Jarvis's draft 1)
- Asagi: code review, error handling, resilience (§7), confirm no secrets/creds leak into logs.
- Shorekeeper: Dokploy deployment hygiene, git repo hygiene, CI if warranted.
- Lisa: naming/output polish, any documentation for future indexer additions using this pattern.

## 4. Repo & deploy target

- **New repo**: `ext-to-torznab-bridge` (GitHub, `The-Code-Labz` org — use `ASAGI_GITHUB_PAT` /
  `SHARED_GITHUB_PAT` broker secret for push access). Standalone, not folded into the NeuroClaw
  monorepo — this has nothing to do with the agent runtime and shouldn't share its release cycle.
- **Stack**: Node.js + TypeScript, minimal HTTP framework (Express or Fastify — Jarvis's call,
  keep it light). No database — this service is stateless except for a small in-memory cache
  (§7).
- **Deploy**: Dokploy "Application" resource on the `WSL` host, git-connected to the new repo,
  attached to the **existing `dokploy-network`** (same network as `byparr`/`prowlarr` — this is
  what makes `http://byparr:8191` resolvable without exposing anything to the host or the public
  internet).
- **Container name convention**: `exttorznab` (mirrors `byparr`, `prowlarr` — short, lowercase, no
  hyphen, matches the pattern already in use on that box).

## 5. Service design

### 5.1 `GET /torznab/api?t=caps`
Static Torznab capabilities XML — advertise `search` (and `movie`/`tv`/`book` category IDs mapped
loosely; ext.to isn't strictly categorized, a generic "software/other" mapping is fine for v1).

### 5.2 `GET /torznab/api?t=search&q={term}&apikey={key}`
1. Validate `apikey` against a single static value (§6) — reject with 401 otherwise. This is the
   only auth layer; the service is internal-network-only anyway, but Torznab clients expect an
   apikey param and Prowlarr will send one.
2. Call Byparr: `POST http://byparr:8191/v1` with
   `{"cmd":"request.get","url":"https://ext.to/browse/?q=<url-encoded term>&sort=seeds&order=desc","maxTimeout":60000}`.
3. Parse `table.search-table tbody tr` rows → `{ title, detailUrl, size, files, age, seeds, leechs }`
   per row.
4. For **each row** (bounded — see §7 rate-limiting), resolve the magnet:
   a. Byparr-fetch the detail page (`solution.response` HTML).
   b. Extract `window.pageToken`, `window.csrfToken` via regex (values are inline JS literals, not
      DOM attributes — regex against the raw HTML, don't try to run the page's JS).
   c. `timestamp = Date.now()` (or whatever unit the site's JS actually uses — confirm during
      build by comparing against a real captured request; get this exact before shipping, a wrong
      unit silently breaks every hash).
   d. `hmac = sha256(\`${torrentId}|${timestamp}|${token}\`)` (hex digest).
   e. `POST https://ext.to/ajax/getTorrentMagnet.php` with
      `{ torrent_id, action: 'get_hash', timestamp, hmac, sessid: csrfToken }` — send it as a real
      browser would (via Byparr's request-post support if available, otherwise a direct HTTP POST
      using the `cf_clearance` cookie Byparr already obtained — confirm ext.to's ajax endpoint
      doesn't need its own fresh Turnstile pass; if it does, this step also needs to go through
      Byparr).
   f. Build `magnet:?xt=urn:btih:{hash}&dn={urlencoded title}&tr=...` with a short list of standard
      public trackers appended.
5. Emit a Torznab `<rss><channel><item>` XML response: `title`, `guid`/`link` (magnet URI in
   `<link>` and as an `enclosure` with `type="application/x-bittorrent;x-scheme-handler/magnet"`,
   matching how other magnet-only Torznab indexers do it), `size` (bytes — parse ext.to's
   human-readable size string, e.g. `"1.2 GB"`, into raw bytes), `seeders`/`peers` as
   `torznab:attr` fields, `pubDate` from `age` if parseable else omit.

### 5.3 `GET /health`
Trivial liveness check (200 OK) for Dokploy's health-check config — does **not** hit Byparr or
ext.to (keep it cheap).

## 6. Secrets

Only one credential this service needs to protect: its own Torznab API key (what Prowlarr sends
back). Generate a random key at deploy time and store it as an **environment variable on the
Dokploy service**, not hardcoded in the repo. No NeuroClaw broker secret is needed for this — it's
outside the NeuroClaw app entirely — but if Jarvis wants centralized tracking, a
`EXTTORZNAB_API_KEY` entry can be added to the broker for reference/rotation bookkeeping (optional,
not required for function).

No ext.to credentials exist (it's a public site) — the only "secret" in the whole flow is the
service's own API key gate.

## 7. Resilience (per the reference skill's §8, specialized here)

- **In-memory cache**: cache Byparr search results per `(term)` for ~2–5 min TTL — avoids
  re-solving Turnstile for repeated/auto-refresh Prowlarr queries. **Do not cache magnet
  hashes past their resolution** — they're cheap to re-derive per search and the tokens are
  short-lived anyway, so there's nothing to gain by persisting them.
- **Bound magnet-resolution fan-out**: resolving N rows means N extra Byparr detail-page fetches.
  Cap it (e.g. top 20–30 by seeders) rather than resolving all 632 results on a broad query —
  Prowlarr/Sonarr/Radarr only care about the top candidates anyway, and this keeps Byparr load and
  response latency sane.
- **Byparr failure handling**: if Byparr returns a non-200, a challenge-still-present response, or
  times out, return an **empty Torznab result set with a 200**, not a 5xx — Prowlarr treats a
  transport error as "indexer down" and will back off aggressively; an empty-but-valid feed is a
  softer failure signal for a single bad query.
- **Structured logging**: log solver failures (Byparr couldn't clear the challenge) distinctly from
  parse failures (page structure changed) — these need different fixes and the skill file
  specifically calls out watching for "the challenge type changed" as a maintenance signal.
- **No secrets/cookies in logs.** `cf_clearance` values and the HMAC token pair should never be
  logged at info level — debug-level only, and only if a `DEBUG` env flag is explicitly set.

## 8. Prowlarr wiring (last step, after the service is deployed and self-test passes)

1. Prowlarr → Indexers → Add → **"Torznab (Custom)"**.
2. URL: `http://exttorznab:<port>/torznab/api` (internal Dokploy network hostname — same trick
   already confirmed working for reaching `byparr` from a container on `dokploy-network`; no
   published host port needed since Prowlarr is on the same network).
3. API key: the value generated in §6.
4. Test → confirm caps + a live search (`ubuntu` is a safe, known-good test term already verified
   to return 632 results end to end in this session).

## 9. Non-goals / out of scope for v1

- No TV/movie/season-pack category-specific parsing beyond a generic mapping — ext.to isn't
  cleanly categorized, don't over-engineer category IDs before there's a real need.
- No persistence/DB — fully stateless service, restart-safe by design.
- No UI — Prowlarr is the only consumer.
- No handling for other Cloudflare-gated sites in this repo — if another site needs the same
  treatment later, that's a new indexer module in the same service (or a new one), not scope creep
  on this build.

## 10. Acceptance criteria

1. `exttorznab` container deployed on `WSL` / `dokploy-network`, `/health` returns 200.
2. `GET /torznab/api?t=caps` returns valid Torznab caps XML.
3. `GET /torznab/api?t=search&q=ubuntu&apikey=<key>` returns a Torznab XML feed with ≥1 `<item>`
   containing a real `magnet:?xt=urn:btih:...` link — hash must be a genuine 40-char infohash
   resolved via the live HMAC flow, not a placeholder.
4. Wrong/missing `apikey` → 401, not a crash or an unauthenticated pass-through.
5. Byparr unreachable/challenge-not-cleared → empty valid Torznab feed (200), not a 5xx.
6. Prowlarr, configured per §8, successfully tests the indexer and returns real search results for
   at least one manual test query.
7. No `cf_clearance`, HMAC tokens, or the service's own API key appear in default-level logs.

## 11. Open questions for Jarvis to resolve during build

- Exact Byparr `/v1` response schema field names (`solution.response` vs something else) — confirm
  against a live call rather than assuming FlareSolverr parity.
- Exact `timestamp` unit/format ext.to's JS uses (ms epoch vs seconds vs a formatted string) —
  get this from a real captured request before generalizing the HMAC builder.
- Whether `/ajax/getTorrentMagnet.php` needs its own Turnstile clearance (routed through Byparr) or
  accepts a direct POST once `cf_clearance` is set — test both, use whichever actually works.
- Confirm public tracker list to append to magnet URIs (a standard, commonly-used list is fine;
  don't need ext.to-specific trackers since none were exposed).
