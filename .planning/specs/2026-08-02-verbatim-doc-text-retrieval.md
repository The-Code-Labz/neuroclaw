# Spec — Verbatim Document Text Retrieval (`doc_get_text`)

**Author:** Oracle · **Date:** 2026-08-02 · **Base:** `main@c60e0d52`
**Status:** DRAFT — awaiting A.S.A.G.I gate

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
