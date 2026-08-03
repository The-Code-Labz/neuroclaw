# Spec: Notebook ACL + Attachment Fail-Open P0

**Date:** 2026-08-03
**Author:** Oracle
**Reviewer (gate):** Nightwing (OpSec lead — owns the remediation track, ticket `c226f1f8`)
**Status:** APPROVED-WITH-CHANGES by Nightwing 2026-08-03 — cleared to build once §0 is honoured
**Grounded against:** `main @ 7c1043ee` / spec committed `803e5655`

---

## §0 — BINDING MANDATE (Nightwing gate, 2026-08-03)

**This section overrides the body wherever they disagree.** Verdict: APPROVE-WITH-CHANGES.
Four blocking amendments (C1–C4) + rulings + two additions.

### C1 — BLOCKING: §2 F5 is FALSE for the three most dangerous functions
`resolveNotebookId` is **not** called by every handler. The destroy/mutate-class handlers take
`args.notebook_id` **raw**:

| Handler | Line | Path |
|---|---|---|
| `nbUpdate` → `updateNotebook` | `registry.ts:302` | `{ notebookId: args.notebook_id }` — no resolver |
| `nbDelete` → `deleteNotebook` | `registry.ts:308` | `deleteNotebook(args.notebook_id)` — no resolver |
| `nbGet` → `getNotebook` | `registry.ts:295`, `:317` | `getNotebook(args.notebook_id)` — no resolver |
| `listNotebooks` | `registry.ts:289` | no args at all |

Only `325 / 395 / 403 / 411 / 423` use the resolver.

**Consequence:** implementing D2 literally (authorize *in the resolver*) covers
`deleteNotebookSource` but **silently misses `deleteNotebook` and `updateNotebook`** — the two
worst holes in P0-B. The fix would ship, pass its own tests, and leave unauthenticated delete live.

**REQUIRED:** enforcement lives **inside the lib functions** in `doc-notebooks.ts`
(`getNotebook`, `listNotebooks`, `updateNotebook`, `deleteNotebook`, `deleteNotebookSource`,
`askNotebook`). The authorizing resolver is the *ergonomic front door*, **not** the security
boundary. Restate D2 as: *resolver authorizes for handlers that use it; every lib mutator
independently authorizes its own `notebookId`.*
**Also explicitly in scope:** `routes.ts:2880` and `:2892` call `deleteNotebook` /
`deleteNotebookSource` **directly**, bypassing the tool layer. Lib-layer enforcement covers them
for free; resolver-layer enforcement does not.

### C2 — BLOCKING: D3 is simultaneously a tightening AND a widening; the fail-open is load-bearing
`doc-notebooks.ts:588` has the `DURABLE_SESSIONS` carve-out. The three registry guards
(`registry.ts:5180/:5225/:5268`) **do not**. Live data: every durable/pinned document on this box
is owned by `dashboard-notebooks` (3 attachments, 2 pinned).

Truth table for Akeno-reads-a-textbook-tomorrow, **today**:
- real sessionId → `≠ 'dashboard-notebooks'` → **DENIED** at all three registry tools
- absent sessionId → guard short-circuits → **ADMITTED**

⇒ **The primary use case currently works *only* through the fail-open** (or through
`notebook_ask`'s total absence of a check). **The vulnerability is load-bearing.**

**REQUIRED:**
1. A bare fail-closed flip **without** the operator carve-out at `5180/5225/5268` removes the last
   working path and breaks Akeno completely. The carve-out ships in the *same commit*.
2. D3 must be documented as **both** a tightening (absent → deny) **and** a widening
   (cross-session durable → allow). The widening gets its own test and its own review line.
3. **D6.2 is insufficient** — extend it beyond `notebook_ask` to `search_document`,
   `get_attachment`, `get_attachment_parsed` against a `dashboard-notebooks`-owned attachment
   with a real agent sessionId. This **must fail against `803e5655`** (second proof-of-P0).

### C3 — BLOCKING: the principal is caller-asserted and spoofable
`mcp-route.ts:44-47` — `sessionId` comes from the `x-neuroclaw-session-id` header / query param,
authenticated only by `DASHBOARD_TOKEN`. Any token holder can assert
`x-neuroclaw-session-id: dashboard-notebooks` and **become the operator principal**.

Moot under `single` (everyone is the operator by design; the control bought is against *accidental*
cross-session reach and unattributed deletes — which it does deliver). But `strict` mode as written
would be **isolation theatre**.

**REQUIRED — add to §6 Non-goals verbatim:** *"`strict` mode partitions by a caller-asserted session
header and is NOT an authentication boundary. It must not be used for multi-tenant isolation until
sessionId is server-derived/signed rather than client-supplied."* Track as successor ticket.

### C4 — Q5 ANSWERED: three legitimate absent-`sessionId` callers exist
1. **MCP clients that omit the header** — `http-mcp.ts:106/:116` → `ctx = {}`. The header is
   *documented as optional* (`mcp-route.ts:36-37`). Live, supported path.
2. **The notebook ingest worker** — `db.ts:1309` `session_id TEXT` nullable; `registry.ts:330/344/352`
   enqueue `ctx.sessionId ?? null`; `notebook-ingest-worker.ts:64` replays it into `addNotebookSource`.
   Board is currently clean (2 jobs, 0 null) but schema+enqueue permit null ⇒ fail-closed converts this
   into a **deferred failure that dies later, in a worker, unwatched**.
3. `claude-sdk.ts:77` — `sessionId: opts.sessionId ?? null`.

**REQUIRED:** D3 must **not** bare-deny on absent sessionId. Absent-session callers resolve to the
**explicit operator principal** under `single` (deny only under `strict`). The ingest worker stamps an
explicit operator principal **at enqueue time** rather than persisting `null` — *"a null in a durable
queue is a landmine with a delay fuse."* Add D6 case: *ingest job with `session_id IS NULL` replays
successfully.*

### Rulings on the open questions
- **Q1 — CONFIRMED.** Single implicit operator principal is the correct reading of the
  principal-owned ruling: `dashboard-notebooks` is a *role*, not a session, and F4 shows the codebase
  already knew that. Subject to C3's honesty clause.
- **Q2 — Filter `listNotebooks` by principal.** No-op under `single`, so `strict` needs no second
  change. Take the principal as an **explicit parameter**, not ambient context, so the REST caller
  (`routes.ts:2864`) must state its principal out loud. **Delete the now-false comment** at
  `doc-notebooks.ts:172` (*"GLOBAL list … session not a filter"*) — stale comments are how we got F7.
- **Q3 — DROP the M4 volume guard.** It doesn't exist in code, so "retain" would mean "build new."
  A rate limit on deletes is a poor substitute for an ACL; D5's audit delivers the attribution that
  actually mattered. Backlog it.
- **Q4 — SPLIT D3 and ship first, WITH ONE CONDITION.** The D3 hotfix **must carry the operator
  carve-out from C2 in the same commit**. Sequence: **(1)** `D3 + operator-principal resolver`,
  **(2)** notebook CRUD authz. *"Do not let #1 land as a bare fail-closed flip — that is an outage
  with a security changelog entry."*
- **R2 — Atomic, no deprecated wrapper.** Blast radius is **5 call sites, all in `registry.ts`**
  (`325, 395, 403, 411, 423`), not 10+. Kill the old signature outright and let `tsc` find stragglers;
  a wrapper would leave the unauthorized path alive, contradicting R2's own requirement.

### Additions
- **A1** — Second stale comment, same defect class as F7: `routes.ts:2890-2891` repeats the false
  *"attachment and its chunks remain intact … only the membership row is deleted."* Fix **both** in the
  same commit as D4.
- **A2** — D5 audit must log the **principal source** (header / query param / absent-session default).
  Given C3, *"who claimed to be the operator and how did they claim it"* is the field that closes a case.

### Post-build gate condition
Nightwing reviews the built artifact and **requires seeing D6.1 and the extended D6.2 FAIL against
`803e5655` before passing against the branch** — *"a regression test that never demonstrated the bug
isn't proof of a fix."*

---

## 1. Problem

Two defects, discovered while grounding the `notebook_get_source_text` spec. Nightwing's
scoping ticket (`c226f1f8`) escalated the original "notebooks are readable by any agent"
report on three axes. All re-verified against live code below.

**P0-A — Attachment ownership checks are fail-open.**
All attachment ownership guards are written `if (ctx.sessionId && rec.sessionId !== ctx.sessionId)`.
When `ctx.sessionId` is absent (null/undefined), the condition short-circuits and the check
is **skipped entirely** — the caller is admitted. This defeats the control *everywhere it
exists*, not just in notebooks.

- `registry.ts:5180` — `get_attachment`
- `registry.ts:5225` — `get_attachment_parsed`
- `registry.ts:5268` — `search_document`
- `doc-notebooks.ts:589` — `addNotebookSource` (same pattern, `input.sessionId && …`)

**P0-B — Notebook CRUD has no authorization of any kind.**
Not a weak check — *no* check. These take a bare `notebookId` and act on it:

| Function | Line | Operation |
|---|---|---|
| `getNotebook` | `doc-notebooks.ts:198` | read |
| `listNotebooks` | `doc-notebooks.ts:173` | read — comment states *"GLOBAL list (§2 — session not a filter)"* |
| `updateNotebook` | `doc-notebooks.ts:208` | **mutate** |
| `deleteNotebook` | `doc-notebooks.ts:252` | **destroy** |
| `deleteNotebookSource` | `doc-notebooks.ts:290` | **destroy** |
| `askNotebook` | `doc-notebooks.ts:713` | read (full RAG content) |

Consequence: any agent that can guess or list a notebook id can read its entire document
corpus, rename it, or **delete it**. `notebook_list` requires no guessing — it enumerates
every notebook on the box.

**P0-C — It is a bypass, not merely an omission.**
`search_document` (`registry.ts:5268`) carries an explicit per-session authz check with the
comment *"an agent must not pull chunks from another session's document by guessing an
attachment_id."* `notebook_ask` reaches the same `doc_chunks` content with no check at all.
The control exists and is laundered around.

---

## 2. Verified findings that shape the design

Established by direct code/DB inspection this session. These constrain the fix more than
the defects do.

**F1 — There is no principal concept in this codebase.**
No users table, no tenants, no auth middleware, no `owner_id` anywhere. `sessionId` is the
*only* ownership axis that exists. "Principal-owned" therefore cannot mean "user account" —
a principal must be **introduced**.

**F2 — `NotebookRow.session_id` already exists and is populated.**
`doc-notebooks.ts:132`, written at `createNotebook:158` as `input.sessionId ?? 'orphan'`.
Creator data is already captured; it is simply never used as a filter. **No migration is
required to know who created a notebook.**

**F3 — The dashboard writes a synthetic constant, not a real session.**
`routes.ts:2860` — `const NB_SESSION = 'dashboard-notebooks'`. Live data confirms: the only
notebook on the box has `session_id = 'dashboard-notebooks'`.
**A naive session-equality ACL would deny every agent access to every dashboard-created
notebook**, because no agent ever holds that sessionId. This is the concrete reason Wing
ruled against session-ownership.

**F4 — A durable/shared-session precedent already exists.**
`doc-notebooks.ts:588` — `const DURABLE_SESSIONS = new Set(['dashboard-notebooks'])`, used
to allow cross-notebook sharing of durable uploads. This is an embryonic principal model and
should be generalized rather than duplicated.

**F5 — `resolveNotebookId` is the natural authz choke point.**
`doc-notebooks.ts:237`:
```ts
export async function resolveNotebookId(explicit: string | undefined, sessionId: string | null) {
  if (explicit?.trim()) return explicit.trim();   // ← returned verbatim, zero validation
  if (sessionId) return getActiveNotebook(sessionId);
  return null;
}
```
Every notebook tool handler calls it (`nbAsk`, `nbAddSource`, `nbSourceList`, `nbDeleteSource`,
`nbEvalCreateSet`, …). Converting it from a pass-through into an **authorizing resolver** covers
every handler in one place.

**F6 — Three alias families share the same handlers.**
`notebook_*`, `notebooklm_*`, `nb_*` (`registry.ts:5295–5330`) all point at the same handler
functions. **The fix must live in the handler/lib layer.** A per-tool guard would have to be
written three times and would rot.

**F7 — Deletion is now destructive to content.**
`deleteNotebook`'s docstring still claims *"doc_chunks are intentionally NOT touched…
no-data-loss design"* (`:248-251`), but the body now garbage-collects chunks for
unreferenced attachments (`:271+`), and commit `deb50dd2` is titled *"cascade-delete chunks
on source/notebook removal."* **The comment is stale and the operation is now lossy.** This
raises the severity of unauthenticated `deleteNotebook` from "annoying" to "data loss."

**F8 — Observed corpus shrinkage (context, not a proven incident).**
Two sessions ago this box had a notebook with 3 book sources (804 / 948 / 446 chunks).
Now: 1 notebook (`"demo"`), 1 source, 809 total chunks across 2 distinct attachment_ids —
one of which is orphaned (referenced by no source row). This may be legitimate operator
deletion or GC; **I am not claiming an unauthorized delete occurred.** It is recorded because
it demonstrates the blast radius of F7 + P0-B is not theoretical.

---

## 3. Design

**Principle: fail closed, single implicit principal, generalize the existing durable-session
precedent.** Do not invent multi-tenancy that has no consumer; do introduce the seam so the
portability work (multi-user deployments) inherits a real control instead of an open door.

### D1 — Introduce an explicit principal resolver *(new: `src/system/doc-principal.ts`)*

```ts
export type Principal = { kind: 'operator' | 'session'; id: string };
export function resolvePrincipal(ctx: { sessionId?: string|null; agentId?: string|null }): Principal
```

- Generalizes F4's `DURABLE_SESSIONS` into a named set of **operator-owned** session ids
  (seeded with `dashboard-notebooks`), driven by config, not a literal.
- On a single-operator deployment (`NOTEBOOK_ACL_MODE=single` — the **default**), every
  in-process caller resolves to the same `operator` principal. **Behaviour is unchanged for
  every current use case**, including Akeno reading a stored textbook in a new session
  tomorrow.
- `NOTEBOOK_ACL_MODE=strict` (opt-in, for multi-user deployments) resolves per-session
  principals and enforces real isolation.

Rationale: the *enforcement path* ships and is exercised today; only the *partitioning* is
deferred until a deployment actually has multiple principals. This avoids shipping a
permanently-untested code path.

### D2 — Convert `resolveNotebookId` into an authorizing resolver *(F5)*

New signature returns a discriminated result, never a bare `string | null`:

```ts
type NotebookAccess =
  | { ok: true; notebookId: string }
  | { ok: false; reason: 'not_found' | 'forbidden' | 'no_active_notebook' };

export async function resolveNotebookAccess(
  explicit: string | undefined,
  ctx: ToolContext,
  need: 'read' | 'write' | 'destroy',
): Promise<NotebookAccess>
```

- **`forbidden` must be distinguishable from `not_found`** internally for audit, but the
  agent-facing message for both is identical (`"no notebook with that id"`) so the tool
  surface is not an existence oracle for other principals' notebooks.
- Existing handlers currently collapse `null` into *"call notebook_use first"* — that
  message would be actively misleading for a denial. All call sites must be updated.
- `need` lets destroy-class operations require a stricter predicate than reads (D4).

### D3 — Close the fail-open guards *(P0-A)*

Replace `if (ctx.sessionId && rec.sessionId !== ctx.sessionId)` with a **fail-closed** helper
at all four sites (`registry.ts:5180/5225/5268`, `doc-notebooks.ts:589`):

```ts
if (!canAccessAttachment(rec, ctx)) return { ok:false, error:'…' };
```

- Absent `sessionId` must **deny**, not admit — except where the record's owner is an
  operator-owned durable session under D1 (which is what keeps dashboard/notebook-sourced
  documents reachable).
- Single shared helper so the fix cannot rot back into per-site divergence.

### D4 — Gate destructive operations tighter than reads *(F7)*

`deleteNotebook`, `deleteNotebookSource`, `updateNotebook` require `need:'destroy'`/`'write'`.
Under `ACL_MODE=single` these still succeed for the operator, but they become **auditable and
non-arbitrary**: a caller cannot delete a notebook it could not also resolve.

Also: **fix the stale docstring** at `doc-notebooks.ts:248-251` — it documents a no-data-loss
guarantee the code no longer provides.

### D5 — Audit the decisions

Emit a hive/log line on every `forbidden`, and on every destroy-class operation with
`{ notebookId, principal, agentId, sessionId, op }`. This is the observability Wing asked for
and the missing attribution that made prior incidents unresolvable.

### D6 — Regression tests

1. Fail-open proof: call each of the 4 guards with `ctx.sessionId = undefined` → **denied**
   (this test fails against current `main`, proving the P0).
2. Dashboard-notebook reachability: agent with a real sessionId can `notebook_ask` a
   `dashboard-notebooks`-owned notebook under default mode → **allowed** (proves F3 didn't
   regress).
3. Cross-principal denial under `ACL_MODE=strict` → **denied**, and the error is
   indistinguishable from `not_found`.
4. Destroy-path: `deleteNotebook` on an unresolvable id → denied, audited.
5. Alias coverage: assert `notebooklm_ask` / `nb_ask` inherit the guard (F6).

---

## 4. Risks

**R1 — Over-tight ACL breaks the primary use case (highest risk).**
Session-equality enforcement would break *both* the Akeno-reads-a-textbook-tomorrow case
**and** every dashboard-created notebook (F3). D1's default `single` mode exists specifically
to make the fix non-breaking. **Any build must prove D6.2 passes.**

**R2 — `resolveNotebookId` signature change is a wide blast radius.**
~10+ call sites across `registry.ts` handlers. Mitigation: keep the old function as a thin
deprecated wrapper during the change, or update all sites atomically with a typecheck gate.
No call site may silently keep the unauthorized path.

**R3 — Denial messaging as an existence oracle.**
Covered by D2 (identical agent-facing text for `not_found`/`forbidden`), but must be verified
in the built artifact, not just intended.

**R4 — Scope creep into the doc-text spec.**
`notebook_get_source_text` (spec `2026-08-02`) is **blocked on this** (its D2 was circular).
This spec must land first and must *not* absorb it.

---

## 5. Open questions for the reviewer (Wing)

- **Q1** — Is the *single implicit operator principal* (D1 default) the right call, or do you
  want per-agent principals enforced now? My position: single, because there is no second
  principal on this box (F1) and a partitioned model would ship untested. Your ticket said
  principal-owned rather than session-owned; D1 is my reading of that — confirm or correct.
- **Q2** — Should `listNotebooks` filter by principal, or stay global-but-audited? Filtering
  is more correct; it also changes dashboard behaviour (F3). Under `single` mode they are
  equivalent — I lean filter-by-principal so `strict` mode needs no second change.
- **Q3** — You ruled M4's volume guard insufficient as mitigation. Do you want it retained as
  defence-in-depth here, or dropped as redundant once D2/D3 land?
- **Q4** — Do the 4 fail-open sites (D3) warrant landing **first as a standalone hotfix**,
  ahead of the notebook ACL work? They are a live P0 affecting `get_attachment`,
  `get_attachment_parsed` and `search_document` independently of notebooks. My recommendation:
  yes — split D3 out and ship it first.
- **Q5** — Is there any legitimate caller that invokes these tools with a genuinely absent
  `sessionId` (cron, job-worker, peer hand-off)? If so, D3's fail-closed flip would break it
  and those paths need an explicit operator principal rather than a bare deny. **This is the
  single most likely way this fix breaks production** — it mirrors the `send_document`
  no-channel case exactly.

---

## 6. Non-goals

- Multi-user authentication / login. No consumer exists.
- Reworking `doc_chunks` retention or the GC path (separate track).
- `notebook_get_source_text` itself (spec `2026-08-02`, blocked on this).
- Retroactive investigation of F8's corpus shrinkage.
