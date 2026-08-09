# Spec: SSRF guard on unauthenticated notebook URL ingestion (ACL unit #5)

**Author:** Oracle · **Date:** 2026-08-09 · **Base:** `df554b48`
**Status:** GATED — Nightwing APPROVE-WITH-CHANGES 2026-08-09. §0 is binding and overrides the body.
**Predecessor:** ACL unit #2 (`df554b48`) closed the *attachment* side-door. This closes the *URL* door beside it.

---

## 0. BINDING MANDATE (Nightwing, APPROVE-WITH-CHANGES)

Severity framing **confirmed by live repro**, not analysis. Canary service on `127.0.0.1:45549`, ingested with `sessionId: null`:
`ok=true` → canary contacted from 127.0.0.1 → embedded → **`CANARY RECOVERABLE VERBATIM: true`** (`db_password=INTERNAL-ONLY-SECRET-…`). D3 also proven: a public URL 302→loopback returns the internal body. Corpus cleaned, 0 residual chunks. Harness retained at `/tmp/ssrf-gate/{repro,redirect}.ts` — reuse as the regression test; it must go red after 5c.

**M1 [CRITICAL] — guard `headUrlContentLength` too.** `registry.ts:391-402`, called from `nbAddSource` at `:367`, is a **second unguarded egress** (`fetch(url,{method:'HEAD',redirect:'follow'})`) that fires *before* `addNotebookSource`. Fixing only `fetchUrlSource` leaves an unauthenticated internal HEAD **and a reachability oracle echoed to the caller** via the `note` string at `:371` (`"…size is 12.4 MB"` vs `"unknown"`). Hono routes HEAD→GET handlers, so side effects fire. `safeFetch()` must cover it **and** the `note` must not differentiate reachable-vs-unreachable. (This is the exact oracle §D5 exists to prevent, surviving the fix.)

**M2 [MAJOR] — §1.1 reachability claim is WRONG for the HTTP path.** `routes.ts:868` `app.use('/api/*')` enforces `tokenMatches(...)` → 401. The route is `:2907` (not `:2897`) and is **authenticated**. It *is* privilege-escalating (hardcodes `NB_SESSION='dashboard-notebooks'`, which is in `DURABLE_SESSIONS` at `attachment-registry.ts:170`, so `authorizeAttachmentAccess` returns ok for any caller) — but that is a different claim. Restate as: **unauthenticated tool path + authenticated-but-privilege-escalating HTTP path.** Do not rest severity on a false premise.

**M3 [MAJOR] — declare `undici` in `package.json` (`^6`).** Currently absent; resolves only as a hoisted transitive (6.24.1). A prune/dedupe/major bump breaks the D4 import → `safe-fetch.ts` throws at load → **all URL ingestion dies.** R3 realized via an undeclared dependency.

**M4 [MAJOR] — D4 must use `buildConnector`, not a hand-rolled `connect`.** A naive `net.connect` hook **loses TLS and breaks every https ingest**. Wrap `buildConnector({})`, validate `socket.remoteAddress` in its callback, reuse the D2 range check. Verified working on Node v22.23.1 / undici 6.24.1: `fetch(url,{dispatcher})` is honored and the hook sees the real remote address. **Must handle IPv6 and IPv4-mapped forms** — `example.com` resolved to IPv6 in testing.

**M5 [MEDIUM] — acceptance test must assert on the WORKER, not the tool return.** `NOTEBOOK_ASYNC_INGEST_ENABLED` is on → `nbAddSource` enqueues and returns `ok:true, job_id` **before any fetch**. This is the unit #2 trap verbatim: a tool-path test shows `ok:true` whether the guard works or not. Bind acceptance to the ingest-job error / worker outcome, and confirm the generic D5 message is what surfaces via `/api/notebooks/:id/ingest-jobs` (`routes.ts:2912`) and `notebook_ingest_status` un-enriched.

**M6 [MINOR] — refresh drifted line numbers.** `reuseGlobalAttachment` = `:594` (not `:592`); `authorizeAttachmentAccess` = `:615` (not `:611-614`). `fetchUrlSource` `:695`/`:697` and branch `:584` are exact.

### Rulings
- **Q1 / D4 — APPROVE, keep it.** Verified on this exact runtime; not a reach. No D2+D3-only fallback needed. Conditional on M3 + M4.
- **Q2 — block `100.64/10`, safe for v1.** ⚠️ **Landmine recorded:** `src/system/reranker.ts:22` → `http://100.89.249.230:8001` with `RAG_RERANK_ENABLED` on. That IS inside `100.64/10`. Not an ingest source, so v1 is unaffected — but **broad `safeFetch` adoption would kill reranking.**
- **Q3 — AGREE, v1 = unauthenticated path only.** Upgraded from budget discipline to *correctness*: adopting `safeFetch` in agent egress today breaks the reranker.
- **Q4 — generic message sufficient, no rate limiting in v1.** The real oracle was `headUrlContentLength` (M1), not the message. Log the residual timing oracle as accepted.
- **Q5 — CONFIRMED.** `:589` returns early before `sourceHash` (`:591`) and `reuseGlobalAttachment` (`:594`). A rejected URL cannot bind an existing attachment. Guard is ahead of dedup.
- **R2 — VERIFIED.** No caller passes a loopback/localhost URL; the self-referential path uses `attachment_id` (`routes.ts:2950`). Nothing breaks.
- **R4 — half right.** `fetchUrlSource` is the single caller of that function and the lib IS the right layer (C1 holds) — but it is **not** the only egress. See M1.

### Mandatory build split (do NOT fold — 30-min budget history)
- **5a** — `safe-fetch.ts` (D1+D2+D3) + `undici` in package.json + unit tests. **No call-site change.**
- **5b** — D4 connect-pin via `buildConnector`, incl. IPv6.
- **5c** — wire **both** call sites (`doc-notebooks.ts:697` *and* `registry.ts:393`) + de-differentiate the `note` at `:371` + worker-level acceptance test. 5c carries the unit #2 verification trap and needs its own budget.

---

## 1. Problem

`addNotebookSource()` branches on the source string (`doc-notebooks.ts:584`):

| Branch | Guard |
|---|---|
| `attachment_id` (`:611-614`) | ✅ `authorizeAttachmentAccess(rec, input.sessionId)` — merged in unit #2 |
| **URL** (`:584-599`) | 🔴 **A YouTube regex. That is the entire validation.** |

The URL branch calls `fetchUrlSource()` (`:695`):

```ts
const res = await fetch(url, { signal: AbortSignal.timeout(URL_FETCH_TIMEOUT_MS), redirect: 'follow' });
```

No scheme allowlist beyond the `^https?://` dispatch test, **no host/IP validation, `redirect: 'follow'`**, 20s timeout, 50 MB cap.

Verified: `grep -rn "169.254|isPrivate|ssrf"` across `src/` returns **zero** SSRF guards anywhere in the codebase. This is not a weak guard; there is no guard.

### 1.1 Reachability — unauthenticated

- Tool path: `registry.ts:384` → `sessionId: ctx.sessionId ?? null`. Wing proved live that `sessionId: null` + a URL returns `ok:true` + `job_id`.
- HTTP path: `routes.ts:2897` → hardcoded `sessionId: NB_SESSION`.
- Neither path validates the URL. The unit #2 authz sits on the *sibling* branch and is never reached.

### 1.2 Severity — this is a read primitive, not blind SSRF

The fetched body does not vanish into a log. It is:
`fetch → registerAttachment → parseAttachment → chunkAndEmbedDocument → doc_chunks (pgvector)`

…and is then **retrievable in full** via `notebook_ask` and (as of `48e2135e`) `notebook_get_source_text`, which returns **verbatim text**. So the attacker reads the response body of any host the server can reach.

**Internal surface (measured, `ss -tlnp`): 19 loopback-bound listeners**, bound to `127.0.0.1` *precisely because they are treated as trusted-internal*:

| Port | Service |
|---|---|
| 3141 | **the dashboard itself** (incl. `/api/broker/agent/inject`, `mcpSpawner.ts:65`) |
| 8645 | hermes proxy |
| 20128 | omniroute |
| 7105–7113 | MCP sidecars (crawl4ai, image_agent, grok_web, …) |
| 7205 / 7207 | perplexity / sonar-smart |
| 4200, 8020, 8030, 9001, 38435 | misc |

Plus link-local `169.254.169.254` (cloud metadata) and the NetBird mesh (`100.x`, 22 peers) — the mesh being explicitly *the* private network.

SSRF inverts the loopback trust boundary: those services bind to `127.0.0.1` as their security model, and this hands an unauthenticated caller a proxy into it.

### 1.3 Secondary: RAG corpus poisoning

Same door lets any caller inject arbitrary fetched content into any notebook by id (notebooks have no ACL — see §5), which is embedded into the shared KB and served to agents as cited fact.

---

## 2. Non-goals

- **Not** fixing notebook CRUD authz (unit #3) or ingest-worker principal stamping (unit #4).
- **Not** retrofitting every URL-fetching agent tool (`browserless_fetch`, `crawl_and_index`, `upload-asset-from-url`, `parse_document_url`). Those are *authenticated agent egress* — deliberate, different threat model. v1 exports a reusable helper so they can adopt it later; it does not change them.
- **Not** an egress allowlist/proxy. Denying private space is the v1 boundary; a positive allowlist is a later hardening.

---

## 3. Design — `safeFetch()`

New module `src/system/safe-fetch.ts`, exported for reuse. Four layers, because any one alone is bypassable:

### D1 — Scheme allowlist
Only `http:` / `https:`. Reject `file:`, `ftp:`, `gopher:`, `data:`, `blob:` explicitly rather than relying on `fetch` to fail.

### D2 — Resolve-and-validate ALL addresses
`dns.promises.lookup(host, { all: true })`, reject if **any** returned address is in a blocked range. Blocked (IPv4): `0.0.0.0/8`, `10/8`, `100.64/10` (CGNAT — **also NetBird's `100.x` mesh**), `127/8`, `169.254/16`, `172.16/12`, `192.0.0/24`, `192.168/16`, `198.18/15`, `224/4`, `240/4`. IPv6: `::1`, `::`, `fc00::/7`, `fe80::/10`, plus **IPv4-mapped/compatible forms** (`::ffff:127.0.0.1`) which are a classic bypass. Also reject a literal-IP host that parses into any of the above (no DNS needed).

### D3 — Manual redirect loop
`redirect: 'manual'`, bounded to **≤3 hops**, re-running D1+D2 on every `Location`. Today's `redirect: 'follow'` means a *public* URL can `302 → http://127.0.0.1:3141/...` and string validation of the original URL is worthless.

### D4 — Connect-time IP pin (kills DNS rebinding)
D2 alone is TOCTOU: validate the hostname, then `fetch()` re-resolves and a low-TTL attacker record returns `127.0.0.1` on the second lookup. Node 22.23.1 ships undici, so use a custom `Agent({ connect })` dispatcher that **re-checks the actual socket address at connect time**. This is the layer that makes the guard sound rather than merely inconvenient; D2 stays as fail-fast + clear errors.

### D5 — Apply
`fetchUrlSource()` (`doc-notebooks.ts:697`) calls `safeFetch()` instead of bare `fetch`. On rejection, return a **generic** error (`'url rejected: host not permitted'`) — do **not** echo which range matched, or the error message becomes an internal port-scanner oracle.

Config: `NOTEBOOK_URL_SSRF_GUARD` (default **on**), `NOTEBOOK_URL_MAX_REDIRECTS` (default 3). Kill switch present but defaults secure.

---

## 4. Risks

- **R1 — Legit public URLs must keep working.** Ingesting a public PDF is the feature. Blocking only private/reserved space preserves it. Mitigation: test with a real public URL both directions.
- **R2 — Self-referential ingest breaks.** Anything today ingesting `http://127.0.0.1:PORT/...` (e.g. our own `/uploads/...`) will now be denied. Believed nonexistent (that path uses `attachment_id`, not URL) but **must be grep-verified before merge**, not assumed.
- **R3 — Touching a hot path.** `safe-fetch.ts` is new + one call-site swap. Keep it that small; a bug here breaks all URL ingestion.
- **R4 — Guard placement.** Must sit inside `fetchUrlSource` (the choke point), not at the tool layer — otherwise the HTTP route at `routes.ts:2897` bypasses it. **This is exactly the C1 lesson from unit #2**: enforce in the lib, not the front door.

---

## 5. Known-adjacent, explicitly out of scope

Notebooks have **no ACL at all** (`doc-notebooks.ts:18` — *"session_id is provenance only, NOT an access-control gate"*; `getNotebook`/`listNotebooks` have no session filter). So poisoning-by-notebook-id remains open after this lands. That is unit #3, tracked separately (`15f9500c`). This spec deliberately fixes the **network** primitive, which is the sharper of the two.

---

## 6. Open questions for the gate

- **Q1** Is D4 (undici connect-hook) correct for Node 22.23.1, or is there a simpler supported API? If D4 is materially risky, is D2+D3 acceptable for v1 with rebinding logged as accepted residual?
- **Q2** Block `100.64/10`? It is CGNAT *and* the NetBird mesh. Blocking is right for SSRF; confirm no legitimate mesh-hosted ingest source exists.
- **Q3** Should `safeFetch` be adopted by the authenticated agent tools now, or is per-tool intent enough for v1 (my position: v1 = unauthenticated path only)?
- **Q4** Is a generic rejection message (D5) sufficient, or should rejected hosts also be rate-limited to blunt timing-based scanning?
- **Q5** Does the guard belong ahead of *dedup* too? `reuseGlobalAttachment(sourceHash)` (`:592`) short-circuits on content hash — confirm a rejected URL cannot still bind an existing attachment.
