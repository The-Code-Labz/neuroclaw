# Spec: Notebook ACL + Attachment Fail-Open P0

**Date:** 2026-08-03
**Author:** Oracle
**Reviewer (gate):** Nightwing (OpSec lead — owns the remediation track, ticket `c226f1f8`)
**Status:** DRAFT — awaiting Wing's approval before build
**Grounded against:** `main @ 7c1043ee`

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
