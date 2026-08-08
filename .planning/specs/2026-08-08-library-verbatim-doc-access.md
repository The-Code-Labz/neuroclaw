# Library — verbatim document access (backend units + UI surface)

Status: **APPROVED-WITH-CHANGES** (A.S.A.G.I gate, 2026-08-08) — §0 below is BINDING
Author: Oracle
Date: 2026-08-08

---

## §0 BINDING MANDATE (overrides the body wherever they disagree)

A.S.A.G.I gate verdict: **APPROVE-WITH-CHANGES**, verified against live code at
`main a8ba9db7`. Two of the body's grounding claims had drifted from live reality
and are corrected here. Items 1–6 and 8–10 are his, verbatim in substance. Item 7
is **REVOKED by post-gate verification** — see M7-VOID.

**M1 — L1's premise is FALSE; do not build it as scoped.** D4 write-back already
works. `DOC_ARCHIVE_ENABLED=true` (`.env:563`) flipped 2026-08-04, so
`doc-notebooks.ts:637 → parseAttachment() → parseViaBucket()`
(`attachment-registry.ts:524`) already calls `updateChatAttachmentStorage({parseStatus:'done'})`
at :570–578. Verified live: **7/7** `dashboard-notebooks` attachments are
`parse_status='done'` with `parsed_markdown` populated (11K–740K chars). **T1
already lights up today.** The one real residual gap is the legacy multipart
fallback branch (`attachment-registry.ts:645–724`), which sets `parsed_markdown`
but never `parseStatus:'done'`. Fold that 2-line fix into L2. **Drop "L1 must land
first" as a gate** — M9 of the 08-02 spec is corrected accordingly.

**M2 — L2's file list is undercounted.** Tool schemas live in `src/tools/schemas.ts`,
separate from `registry.ts`. L2's real scope: `src/system/doc-text.ts` (new) +
`src/tools/schemas.ts` + `src/tools/registry.ts` (thin handler, same pattern as
`nbAddSource` at `registry.ts:334`) + 1 test. Name all four up front.

**M3 — M10 needs an implementation rule, not just a type.** `ToolDef.handler`
returns `Promise<unknown>` (`registry.ts:130`) and there is **no runtime output-schema
validation** in this registry. So `fidelity:'exact'` is enforced only as a
compile-time discriminated union inside `doc-text.ts` (`tsconfig strict:true`
confirmed). The registry handler wrapper **must pass the typed object through
unmodified** — no `as any`, no manual `fidelity` default, no re-derivation.

**M4 — unit #2 is NON-BLOCKING for L2**, on one condition: L2's read-path authz
must import and call `authorizeAttachmentAccess()` (`attachment-registry.ts:179`)
directly and never re-derive an inline session/`DURABLE_SESSIONS` check.
`doc-notebooks.ts` already imports from that module (line 35).

**M5 — rate-limit T3 via the EXISTING breaker.** Add a `config.studio.costMap`
entry for the tool; `estimateCost()`/`checkSpendBreaker` (`spend-breaker.ts:24–29`)
are already wired into every `invokeTool()` (`tool-middleware.ts:391`). Write no
bespoke rate-limit code.

**M6 — the M4 volume guard lives inside `doc-text.ts`**, logged via `logHive` —
NOT in `invokeTool()`/`tool-middleware.ts`. Wrong blast radius to teach universal
middleware about per-notebook char budgets.

**M7-VOID — the R3 "live loaded gun" is REVOKED. Do not build the fail-loud
assertion.** The gate asserted `RAG_CHUNK_V3_ENABLED=true` was live against a
`doc_chunks` table lacking a `metadata` column, and called it an untested
production hazard. **Verified false.** The `metadata` column exists and is
populated on the live Supabase `neuroclaw_kb.doc_chunks` table:

```
chunk_version distribution:  v1=0  v2=0  v3=5  v4=2294
sample (book, chunk_index 843, v4):
  {"level":1,"headers":["…"],"section":"…","page_start":220,"page_end":220,"position":1}
```

Both the 08-02 spec and this gate inherited stale grounding — the column was added
by the notebook-RAG overhaul. V3 is working correctly; 2294 chunks written. No
assertion is needed and adding one risks breaking a healthy path.

**M8 — Q2 is CORRECTED (consequence of M7-VOID).** Body §3.1 and the gate both
concluded "char-offset only, section/page impossible." **Wrong.** Live chunks carry
`section`, `headers`, `level`, `page_start`, `page_end`. Therefore:
**section- and page-addressing are FIRST-CLASS in v1**, with `char_offset`/`char_limit`
as the universal fallback. "Give me pages 180–185 verbatim" is directly answerable.

**M9 — L4 gets a `routes.ts` addition, not just the JSX.** A React panel cannot
invoke an MCP tool. Add `GET /api/notebooks/:id/sources/:attachment_id/text`
(range via query params) calling `doc-text.ts` directly. L4 = 2 files.
Bonus: `page-notebooks.jsx` is imported by **both** `v2` and `v4` memory hubs, so
one edit covers `/dashboard` and `/dashboard-v4`.

**M10 — L3 splits further (highest-risk unit).**
- **L3a** — dedup/reconstruction (header-chain strip + `overlapChars`-suffix strip,
  real defects at `kb-chunker.ts:112,120–121,281,325–326`), validated against small
  synthetic fixtures only, no network.
- **L3b** — the M2 measured eval: reconstruct + T3-diff the real corpus (**7
  substantial docs, 11K–740K chars — grown from the 3 assumed on 08-02**) and gate
  the 0.5% threshold. DocuFlow round-trips are wall-clock-slow; treat as a
  data-collection dispatch, with the ladder-flip as a tiny follow-up commit.
- Simplification from M7-VOID's evidence: **all live chunks are v3/v4** (v1/v2 = 0),
  so "version-aware dedup" has effectively one family to handle.

**M11 — 08-02 §0 mandates M1–M8 remain binding, unmodified.** Its M9 is superseded
by M1 above; its M10 is implemented per M3 above.

**Revised order: L2 → L4 → L3a → L3b.** (L1 is absorbed into L2 per M1.)
Supersedes-in-part: `.planning/specs/2026-08-02-verbatim-doc-text-retrieval.md` (that
spec's §0 mandate M1–M10 remains BINDING and is incorporated by reference; this
spec re-scopes its delivery into budget-sized units and adds the UI surface it
never had).

---

## 1. Problem

Two gaps, one user-visible outcome.

**Gap A — no verbatim retrieval.** Every path into stored documents is RAG-shaped.
`notebook_ask` returns *retrieved chunks* with citations. That is correct for
"find where this is discussed" and **wrong** for "quote this textbook exactly,"
which is the homework-help case (Akeno). There is no `notebook_get_source_text`;
`grep` confirms no `getSourceText` / `full_text` / `verbatim` symbol exists in
`src/`. Two build attempts (`4b38202c`, `c8baa0ca`) both died at
`runaway: exceeded 30m budget` with **zero commits** — the tasks were oversized,
not the design.

**Gap B — no way to see it.** The Notebooks sub-tab can add, upload, list, delete
and ask. It cannot show you a document's text.

**Non-problem (correcting a prior assumption):** a "Library tab" does not need to
be built. `page-memory-hub.jsx:13` already registers a `notebooks` sub-tab
rendering `page-notebooks.jsx` (272 lines), already wired to nine
`/api/notebooks*` routes. Building a parallel tab would fork the surface. This
spec **extends** that sub-tab.

---

## 2. Grounding (verified 2026-08-08 @ main a8ba9db7)

| Surface | Location | State |
|---|---|---|
| Notebooks sub-tab | `page-memory-hub.jsx:13` → `page-notebooks.jsx` | exists, 272 LOC |
| Notebook routes (9) | `routes.ts:2862–2960` | exist incl. `/upload`, `/ask`, `/sources` |
| Raw bytes | Supabase private bucket `chat-docs` | `doc-store.ts:17` |
| Signed URL mint | `mintDocSignedUrl()` | `doc-store.ts:109` |
| Re-parse (T3, byte-exact) | `parseDocViaUrl()` | `doc-store.ts:154` |
| Ordered chunk text (T2) | `doc_chunks` | 3 live books: 804/948/446 chunks, 825K/835K/451K chars |
| Attachment authz | `authorizeAttachmentAccess()` | `attachment-registry.ts:179` — canonical |

**Still-open dependency (unit #2, NOT this spec):** `doc-notebooks.ts:612–613`
holds a *duplicate local* `DURABLE_SESSIONS` and the fail-open
`if (input.sessionId && …)` shape. This spec must not add a second reader of
document text while that side door is open — see §6 sequencing.

---

## 3. Design

### 3.1 Ranged, not a dump (load-bearing)

The three live books are 451K–835K chars ≈ **120k–200k tokens**. A
`get_full_text(doc)` returning that blows the context window on the first call
and is unusable for the very case it exists to serve.

The tool is therefore **ranged by default**:

```
notebook_get_source_text({
  notebook_id, attachment_id,
  section?      // heading match, when metadata exists
  page_start?, page_end?
  char_offset?, char_limit?   // fallback addressing, always available
})
```

RAG *finds* where the passage is; this retrieves it *exactly*. They compose —
`notebook_ask` returns chunk indices, which map to a range.

### 3.2 Tier ladder (from the 08-02 spec, unchanged)

| Tier | Source | Fidelity |
|---|---|---|
| T1 | `chat_attachments.parsed_markdown` | `parsed` |
| T2 | reconstruct from ordered `doc_chunks` | `approximate` |
| T3 | re-mint signed URL → `parseDocViaUrl()` | **`exact`** |

**M10 (binding):** `fidelity: 'exact'` must be **structurally unreachable** from
T1/T2 — enforced in the return type, not by convention. This is the same bug
class as `ok:true`-without-delivery; we kill it in the type system.

**M2 (binding, ship gate):** T2 concatenation duplicates *both* a header chain
and an `overlapChars` (~180 char) seed at every boundary. The builder must
reconstruct all 3 live books, diff against a T3 re-parse, and **report numeric
drift ratios**. If any exceeds **0.5%**, T2 is removed from the default ladder.

### 3.3 UI — extend the Notebooks sub-tab

Add to `page-notebooks.jsx`, no new tab, no new route file:

- Each source row gets a **View text** action → panel showing the retrieved range
- Range controls: section / page / char-offset, defaulting to the first N chars
- A **fidelity badge** rendering the tier actually used (`exact` / `parsed` /
  `approximate`) — the user must never be told "verbatim" for a T2 read
- **Copy** button for the retrieved range
- Existing `parse_status` surfaced honestly per source

**Optional (Q1):** relabel the sub-tab `Library`. Cosmetic; deferred to the gate.

---

## 4. Deliverables — split into budget-sized units

The 30-minute budget is the binding constraint. Two prior single-task dispatches
carrying full 10-item mandates produced **nothing**. Units are sized to land.

| Unit | Scope | Files |
|---|---|---|
| **L1** | D4 write-back — populate `parse_status` / `parsed_markdown` on notebook ingest. **Must land first (M9)**: without it every call skips T1 and the cost profile is wrong. | `doc-notebooks.ts` (+1 test) |
| **L2** | Tool skeleton + **T1 and T3 only** + ranged addressing + M10 type enforcement + M4 volume guard. Ships a working, honest tool. | new `doc-text.ts`, `registry.ts` (+1 test) |
| **L3** | T2 chunk reconstruction + version-aware dedup + **the M2 measured eval** (3 books, numeric ratios). Gated: fails → T2 stays out. | `doc-text.ts` (+1 test) |
| **L4** | UI — View-text panel, range controls, fidelity badge, copy | `page-notebooks.jsx` |

Each unit: own worktree, stop-at-checkpoint, ≤3 files. **If a builder is editing
more than 3 files, STOP and report** rather than expanding scope.

---

## 5. Risks

**R1 — context blowout.** Mitigated by ranged-by-default + M4 volume guard +
a hard `char_limit` ceiling. `get_attachment_parsed` currently returns *uncapped*
full markdown with no cap anywhere — that latent blowout is pre-existing and
should not be replicated here.

**R2 — false "verbatim" claim.** The whole point is accuracy; a T2 read labelled
`exact` is worse than no tool. M10 makes it type-unreachable.

**R3 — schema drift (latent).** The V3 chunker writes `section`/`page_start`/
`page_end` into a `metadata` column that **does not exist** on the live
`doc_chunks` table; it is flag-gated off. L2 must **fail loud**, not silently
degrade, if `RAG_CHUNK_V3_ENABLED` is on without the column. Section/page
addressing is therefore *conditional* on that metadata; char-offset is the
always-available fallback.

**R4 — raw TTL.** Raws carry a 24h touch-to-extend TTL and T3 depends on the raw
still existing. Notebook-sourced raws must be exempt from the sweep (auto-pin on
`addNotebookSource` — the 08-02 spec's Q4 ruling: adding a source *is* the
opt-in; a separate `pin:true` flag would repeat the asserted-vs-observed pattern).
Note the sweep is currently **not running** (`sweepExpiredRawDocs()` fires only
from `registerAttachment()`, so it is gated on new-upload activity, not
wall-clock) — so this is latent today and must not be relied on either way.

---

## 6. Sequencing

**L1 → L2 → L4 → L3.** L4 before L3 deliberately: T1/T3 alone deliver a correct,
honest tool, and the UI proves the surface before the riskiest tier is added.

**Prerequisite:** unit #2 (`doc-notebooks.ts:612–613` fail-open + duplicate
`DURABLE_SESSIONS`) should close before or alongside L1 — both touch the same
file, and L2 adds a new reader of document text that should sit behind the
canonical `authorizeAttachmentAccess()`, not a second local copy.

---

## 7. Open questions for the gate

- **Q1** Relabel the sub-tab `Library`, or keep `Notebooks`?
- **Q2** Is `char_offset`/`char_limit` sufficient addressing for v1, given
  section/page metadata is flag-gated off and the column is missing?
- **Q3** Should L2 expose T3 (re-parse) unconditionally, or rate-limit it? It is
  the expensive tier — a signed-URL mint plus a full DocuFlow re-parse per call.
- **Q4** Does the M4 volume guard belong in the tool, or at the `invokeTool()`
  boundary where the existing compression/classification middleware already sits?
