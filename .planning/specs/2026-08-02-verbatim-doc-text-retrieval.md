# Spec — Verbatim Document Text Retrieval (`doc_get_text`)

**Author:** Oracle · **Date:** 2026-08-02 · **Base:** `main@c60e0d52`
**Status:** DRAFT — awaiting A.S.A.G.I gate


---

## 0. BINDING MANDATE (A.S.A.G.I gate — APPROVE-WITH-CHANGES, 2026-08-02)

**This section OVERRIDES the spec body wherever they conflict.** Reviewed
against `main@1fad15cb`; every load-bearing claim independently re-verified.

### Corrections to the body (read these first)
- **§5 undersells the T2 defect.** Beyond the header-chain dupe
  (`kb-chunker.ts:112`), every V2 chunk also carries an `overlapChars` (~180char)
  seed copied from the previous chunk's tail (`kb-chunker.ts:120`, `:281`).
  Naive concatenation duplicates **both** a header **and** a text run at every
  boundary.
- **§6/D2's premise is FALSE.** There is **no notebook ACL in this codebase**.
  `getNotebook()` (`doc-notebooks.ts:197`) has zero ownership check;
  `listNotebooks()` (`:172`) is documented `"GLOBAL list — session not a filter"`;
  `gateNotebooks` (`registry.ts:253`) is a feature-flag gate only. `notebook_ask`
  ALREADY exposes every notebook to every agent. D2 is therefore **parity with an
  already-shipped zero-ACL surface, not a widening**.
- **§2 gap #4 root-caused.** `sweepExpiredRawDocs()`
  (`attachment-registry.ts:579`) runs only via `maybePruneDurable()` (`:274`),
  called **only from `registerAttachment()`** (`:457`) — gated on *new upload
  activity*, not wall-clock. A notebook only ever queried will never sweep.
- **§4 landmine is worse than stated.** `supabase/migrations/` **does not exist
  in this checkout at all**. Additionally `docs/specs/doc-chunks-schema.sql`
  (the "canonical apply script") is **untracked by git** yet already contains
  `metadata JSONB` inline — hand-edited source-of-truth with no commit trail.
  Two drift vectors, not one.
- **`get_attachment_parsed` returns UNCAPPED full markdown today**
  (`registry.ts:5234-5243`) — no cap exists anywhere yet.

### Mandates
1. **M1 — Fidelity contract.** Response carries `tier:1|2|3` +
   `fidelity:'exact'|'reconstructed'`. T2 → ALWAYS `'reconstructed'`.
   `verbatim:true` forces T3; on failure return `ok:false`, **never silently
   downgrade tier**.
2. **M2 — T2 must be version-aware + deduped.** Before concatenating by
   `chunk_index`: strip the repeated header-chain prefix AND the `overlapChars`
   duplicate via suffix/prefix match, branching on each row's `chunk_version`
   (V1/V2 differ). **Ship only after an automated eval**: T2-reconstruct the 3
   live books, diff vs T3 byte-exact re-parse, report a numeric diff ratio. If
   any book exceeds **~0.5%**, pull T2 from the default ladder (`verbatim:false`
   falls through to T1-or-fail) until fixed.
3. **M3 — Cap.** 40k-char default as a constant + env override, clamped to an
   absolute max (~80k) regardless of config. Response carries `truncated` +
   `next_cursor`.
4. **M4 — Authz volume guard.** Approved as parity; do NOT gold-plate an ACL
   here. Add a per-notebook served-char budget (per session/hour) logged via
   `logHive`, so sequential-cursor corpus draining is observable/rate-limited.
   File "notebooks have no ACL at all" as its **own** remediation ticket.
5. **M5 — Pin scope.** Auto-pin on `addNotebookSource` (`doc-notebooks.ts:415`)
   — not blanket-pin, not a manual `pin:true`. Bound via max-pinned-bytes per
   notebook + evict-oldest-unpinned on overflow; never silently un-pin a source.
6. **M6 — Sweep must be time-driven.** Add a real interval trigger independent
   of registration activity, else D3's goal is unmet.
7. **M7 — V3 guard rail (insurance, not a fix).** Do NOT flip
   `RAG_CHUNK_V3_ENABLED`. Add a fail-loud assertion near the `useV3` write path
   erroring if `useV3` is true while the live table lacks `metadata`. Applying
   the migration / reconciling the untracked drifted schema file is **OUT of
   scope** — separate ticket.
8. **M8 — Ship as `notebook_get_source_text`**, gated by `gateNotebooks`, authz
   structurally enforced via a join on `doc_notebook_sources.notebook_id` — NOT
   a global `doc_get_text` with a caller-supplied scope param. Non-notebook
   attachments keep using `get_attachment_parsed`; do not build a second
   parallel path.
9. **M9 — Sequencing.** D4 (`parse_status`/`parsed_markdown` write-back) lands
   **before or with** M1–M8 — without it every call skips T1 and R4's cost
   profile is worse than designed.
10. **M10 — Schema-level enforcement.** `fidelity`/`tier` are part of the typed
    (zod) return contract, with T2 **unable to produce `fidelity:'exact'` at the
    type level**. Same bug class as the `ok:true`-without-delivery incident —
    kill it structurally, not by convention.

### Resolved open questions
- **Q1** 40k default, clamped hard ceiling (~80k). **Q2** notebook membership is
  the only scoping primitive that exists; use it + M4 volume guard.
  **Q3** T2 gated behind M2's eval. **Q4** auto-pin on add (the act of adding IS
  the opt-in). **Q5** `notebook_get_source_text`, notebook-scoped.

---

## 1. Problem

Agents can **search** stored documents but cannot **quote** them.

Concrete failure: Akeno helping with homework off a stored textbook needs
*chapter 7, verbatim*. Today she can only call `notebook_ask`, which returns
RAG-retrieved *chunks selected by similarity* — the right passage is not
guaranteed to be in the result set, and nothing returns contiguous source text.

RAG answers "where is it / roughly what does it say".
Accuracy-critical work needs "give me exactly these words".
These are complementary, not competing. Only the first exists.

## 2. Current state (verified against `main@c60e0d52`)

### What already works ✅
| Capability | Location |
|---|---|
| Raw bytes in private `chat-docs` bucket | `src/system/doc-store.ts:17` (`DOC_BUCKET`) |
| Mint signed URL to raw object | `doc-store.ts:101` `mintDocSignedUrl()` |
| Re-parse raw → markdown via DocuFlow | `doc-store.ts:146` `parseDocViaUrl()` |
| Ordered chunks w/ full text | `doc_chunks` (3,028 rows live) |
| Raw TTL + touch-to-extend | `doc-store.ts:22` `RAW_TTL_MS`; `db.ts:6335` |
| Parsed content persists independent of raw | `db.ts:668-672` (documented invariant) |

Live verification: 3 books stored, **825,918 / 835,097 / 451,206 chars** of
chunk text — the corpus is fully reconstructable.

### The gap 🔴
1. **No full-text retrieval tool exists.** `doc-notebooks.ts` exports
   `askNotebook` (RAG) + 7 new eval fns — **no `getSourceText` equivalent**.
2. **`get_attachment_parsed` cannot serve this.** It reads the in-memory
   attachment registry: **30-min TTL + same-session ownership check**. A new
   session tomorrow is *hard-blocked*, not degraded.
3. **`parsed_markdown` is empty for notebook sources** — the notebook ingest
   path never writes back to `chat_attachments`. `parse_status` reads
   `pending` for documents that are demonstrably parsed and queryable.
   (Asserted state ≠ observed state.)
4. **Raw TTL sweep is not running.** All 3 objects show `EXPIRED` yet remain
   in-bucket. Silent storage accrual, and the stated contract is untrue.

## 3. Non-negotiable design constraint: **bounded, not a dump**

The stored books are 451–835 KB of markdown ≈ **120k–200k tokens each**.
A `get_full_text(doc)` tool would blow the context window on first call and is
therefore an anti-feature.

**Required shape:** `doc_get_text(doc, <range>)` — verbatim, contiguous,
**explicitly bounded**, with a hard server-side cap and pagination cursor.
RAG *locates*; this *quotes*.

## 4. Addressing — what is actually available today

⚠️ **Finding (latent landmine).** The V3 hierarchical chunker
(`kb-chunker.ts`) computes `section`, `page_start`, `page_end` and
`doc-rag.ts:301,411` writes `row.metadata` — but:
- the `metadata` column **does not exist** on live `doc_chunks`
  (live cols: `id, attachment_id, session_id, chunk_index, content_hash,
  content, token_count, embedding, created_at, content_tsv, chunk_version`);
- the migration sits at **`docs/specs/migrations/2026-08-02-doc-chunks-metadata.sql`**,
  i.e. in a *docs* folder — **never applied** to `supabase/migrations/`.

Currently harmless only because `RAG_CHUNK_V3_ENABLED` is unset (V3 OFF;
`RAG_CHUNK_V2_ENABLED=true`). **Flipping V3 on without applying that migration
will fail inserts.** Flagged for separate remediation; not fixed here.

**Consequence for this spec:** section/page addressing is **NOT available in
v1**. v1 addresses by what exists: `chunk_index` range and character offset.

| Mode | v1 | Notes |
|---|---|---|
| `chunk_range: {start,end}` | ✅ | ordered `chunk_index`, exists today |
| `char_offset` + `limit` | ✅ | offset into reconstructed text |
| `cursor` (opaque, resume) | ✅ | for sequential reading |
| `section: "Chapter 7"` | ❌ Phase 2 | needs `metadata` col + V3 |
| `page_range: {from,to}` | ❌ Phase 2 | needs `metadata` col + V3 |

## 5. Design — three-tier retrieval ladder (cheapest → most accurate)

`doc_get_text` resolves text through a ladder, reporting **which tier served**:

- **T1 — `parsed_markdown` from DB.** Zero cost. Often empty today (gap #3).
- **T2 — reconstruct from ordered `doc_chunks`.** Fast, no re-parse.
  ⚠️ **Not byte-exact.** Observed 1–3 missing indices per book (~99.7%),
  and V2/V3 chunking **prepends header context into `content`**
  (`kb-chunker.ts:112`) — so concatenation can *duplicate* heading lines.
  Acceptable for reading; **NOT acceptable for a verbatim quotation claim**.
- **T3 — re-mint signed URL → re-parse raw via DocuFlow.** The gold standard,
  byte-fresh from the original PDF. This is *why keeping the raw file matters*.

**Truthfulness requirement (load-bearing):** the response MUST carry
`fidelity: 'exact' | 'reconstructed'` and `tier: 1|2|3`. An agent must never
present T2 output as byte-exact. `verbatim: true` in the request forces T3 and
**fails loud** if the raw object is gone — it never silently downgrades.
This is the same bug class as the `ok:true`-without-delivery incident: a tool
must not assert a guarantee it did not meet.

## 6. Deliverables

- **D1 — `doc_get_text` tool.** Args: `{ source_id | attachment_id,
  notebook_id?, chunk_range? | char_offset?+limit? | cursor?, verbatim? }`.
  Returns `{ ok, text, tier, fidelity, range, next_cursor, truncated,
  total_chars }`. Hard server-side cap (propose **40k chars** default,
  ceiling configurable) — never unbounded.
- **D2 — Authz by notebook membership.** Replace the session-ownership check
  for this path: an agent may read a doc's text if the doc is a source in a
  notebook it can access. Must NOT become "any agent may read any doc by
  guessing an id". Cross-session access is the *point* (Akeno, tomorrow).
- **D3 — Retention `pinned` flag.** Notebook-sourced raws exempt from the 24h
  raw sweep. A textbook deliberately added to a notebook must not evaporate —
  T3 is worthless without the raw object. Also **make the sweep actually run**
  (gap #4) so the stated TTL contract becomes true.
- **D4 — `parse_status` write-back.** Notebook ingest path writes real
  `parse_status` / `parsed_markdown` / `parsed_at` to `chat_attachments`,
  killing the false `pending` (gap #3) and lighting up T1.

**Out of scope:** section/page addressing (Phase 2, gated on §4 migration);
applying/relocating the metadata migration; the codex-plane `_onMeta` bug.

## 7. Risks

- **R1 — Context blowout.** Mitigated by D1's hard cap + cursor. Reviewer
  should sanity-check the 40k default.
- **R2 — Fidelity misrepresentation.** T2 presented as exact. Mitigated by
  §5 `fidelity`/`tier` + `verbatim` forcing T3. **Primary review target.**
- **R3 — Authz widening.** D2 must not degrade into an open read of any
  attachment. **Primary review target.**
- **R4 — Cost/latency of T3.** Full re-parse of a 10 MB PDF is slow; must be
  opt-in (`verbatim: true`) or last-resort, never the default path.
- **R5 — Retention regression.** D3 must not disable the sweep wholesale, only
  exempt pinned/notebook-sourced objects.

## 8. Open questions for review

- **Q1** Is 40k chars the right default cap, and should the ceiling be a
  config key or a hard constant?
- **Q2** For D2, is "source in an accessible notebook" sufficient authz, or is
  an explicit ACL needed given agents share a process?
- **Q3** Should T2 be allowed *at all* for `verbatim: false`, given the
  header-duplication artifact — or should T2 first strip repeated heading
  prefixes before concatenation?
- **Q4** Should D3 pin **all** notebook raws by default, or require an explicit
  `pin: true` at `notebook_add_source` time (storage-cost tradeoff)?
- **Q5** Is `doc_get_text` better as a **notebook** tool (`notebook_get_source_text`)
  scoped by notebook, rather than a global doc tool? Naming/scoping affects D2.
