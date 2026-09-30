# Memory Retrieval Overload — Fix Spec (post-measurement revision)

**Date:** 2026-09-26
**Status:** SPEC ONLY — awaiting review, then staged implementation
**Predecessor:** `2026-09-24-memory-retrieval-decay-fix.md` (decay gates D1a/D2/D3/D5/D6/M2/M5 — all landed)
**Corpus measurements:** 79,127 `memory_index` rows (neuroclaw_kb schema), 285,062 entities, 125,754 relationships, dumped 2026-09-26 to `/tmp/memaudit/`.
**Token measurements:** live `searchMemoryTool()` calls via tsx, 3 queries, `est = chars/4`.

---

## 0. Measured problem statement (what the data actually says)

| Finding | Measurement | Anchor |
|---|---|---|
| `search_memory` payload | **10,280–11,711 tokens/call** — larger than the entire 32-tool core schema (8,302) | `src/memory/memory-tools.ts:106-112` via `src/tools/registry.ts:1055-1068` |
| Payload duplication | **~50%** (5,126–5,840 tok) is the same hit objects serialized twice: 4 grouped arrays **+** `raw: ranked` | `src/memory/memory-retriever.ts:167` |
| Preinject payload | 220 tokens, 3–5 items — **NOT the overload** | `src/memory/memory-tools.ts:44-67` |
| Vector candidate floor | 0.30 hardcoded; RPC itself unthresholded | `src/memory/memory-store-supabase.ts:187`, `src/memory/memory-store-sqlite.ts:172`, `sql/mem-schema.sql:64-81` |
| Configured floor | `preinjectMinScore = 0.45` — **zero consumers** (12th unwired lever) | `src/config.ts:180`, `.env.example:283` |
| Lexical scoring defect | FTS hits score `1.0 × baseline`, no query-relevance term; merged with vector hits on one sort | `src/memory/memory-retriever.ts:116-129` |
| Decay-exempt corpus share | 47.8% (procedural 33,453 / preference 1,979 / user_model …) — deliberate M2 tradeoff, now failing at scale | `src/memory/memory-scorer.ts:40-96` |
| Exact duplicates | 21.3% (16,829 rows); `42× [user_model] [domain] software development` | dedup at `src/memory/memory-pipeline.ts:16-24` → `findDuplicateId` |
| Near duplicates | 23.7% by normalized title signature | same |
| Entity graph | FK integrity fine; **zero readers at any layer**; 285,062 rows → 34,391 distinct names (87.9% redundant); 2,109 case-variant names; 11,303 distinct verbs | `src/memory/memory-store.ts:37-39` (interface), service wrappers `src/memory/memory-service.ts:143-155`, no callers |
| Embedding NULL | 1.7% (1,336) — not a problem | — |
| agent_id NULL | 45.3% (35,819) — matters for Fix 4, see §5 | — |

### Why duplicates accumulate despite `findDuplicateId`

Verified `findDuplicateId` is exact `.eq('title')` + type + agent within 7d
(`src/memory/memory-store-supabase.ts:190-197`, `src/memory/memory-store-sqlite.ts:178-190`),
called only from `isDuplicateMemory` (`src/memory/memory-pipeline.ts:16-24`, `withinHours: 7*24`).
Three verified bypass channels:

1. **agent_id NULL boundary** — the query distinguishes `agent_id IS NULL` from `agent_id = ?`
   (`memory-store-supabase.ts:193`). The same lesson written once by an agent-scoped path and
   once by a null-scoped path **duplicates freely**. With 45.3% NULL agent_id this is the
   dominant channel.
2. **Title drift** — near-dupes (23.7%) fail exact-title equality.
3. **7-day window vs re-derivation cadence** — at ~20k rows/month growth, lessons re-derived
   after 8+ days re-insert as fresh rows.

---

## 1. Where I disagree with the proposed ordering/conclusions

The proposed order (1→5) is correct. Four corrections to bake in:

**(a) Fix 3 will NOT remove the measured junk.** The mediocre cluster you measured sits at
blended **0.49–0.57** — above any plausible `preinjectMinScore` (0.45 default). The floor's
real value is (i) wiring lever #12 with a verified call site and (ii) bounding worst-case
injection. "Mid-range junk filling every slot" is fixed by Fix 2 (ranking) and Fix 4
(dedup), not Fix 3. Ship Fix 3, but sell it as lever-wiring + worst-case bound, and
**calibrate its default AFTER Fix 2 lands** (Fix 2 shifts the whole score distribution;
tuning the floor against pre-Fix-2 scores wastes a calibration cycle).

**(b) Fix 5 as scoped (entity canonicalization) is engineering spend on a write-only
structure.** Verified: the graph has **zero readers** — `findMemoriesByEntity`,
`findRelationshipsForEntity`, `topEntities` exist as store methods + service pass-throughs
(`src/memory/memory-service.ts:143-155`) and nothing calls them. Meanwhile a **working kill
switch already exists and is wired**: `config.memoryGraph.enabled`
(`src/config.ts:1196-1203`) is consumed at `src/memory/memory-pipeline.ts:119` and
`src/memory/session-archiver.ts:128`. So Fix 5 splits in two:
- **5a (Stage 1, zero code):** set `MEMORY_GRAPH_EXTRACT_ENABLED=false`, stop writing
  ~410k dead rows/quarter.
- **5b (deferred, decision-gated):** case-fold canonicalization + verb controlled
  vocabulary **only if a graph reader is ever built**. Do not build canonicalization
  for a table nothing queries. If you reject this, the minimal viable 5b is
  case-fold-at-write only (lowercase + trim at insert in both store backends) — no
  backfill merge, no vocabulary.

**(c) Fix 1's cut is bigger than measured 50%.** Your number counts only the top-level
`raw: ranked` array. Each `RetrievalHit` **also** carries a per-hit `raw: safeRow` field
(`src/memory/memory-retriever.ts:63`) containing the full DB row minus embedding
(salience, importance, created_at, tags, session_id …). Verified **zero consumers** of
per-hit `raw` anywhere in `src/` or tests. Dropping both is safe and roughly doubles the
saving on the surviving hits.

**(d) Leave the 0.30 vector candidate floor alone — for now.** With blending
(`0.6·sim + 0.4·baseline`), a sim-0.29 row already lands ~0.49–0.53; the candidate floor's
marginal effect on final ranking is tiny. It is cheap and fail-closed (filters candidates,
never throws). Revisit only after Fix 2 calibration, and only if measured evidence says
raising it changes outcomes.

---

## 2. Proposed staging (impact ÷ risk, corrected)

| Stage | Fix | Impact | Risk | Why here |
|---|---|---|---|---|
| **1** | Fix 1 — kill payload duplication (+ 5a graph write-off, zero code) | ~50-60% token cut on every `search_memory` call | Near zero — payload-only | Biggest measured win, no ranking change |
| **2** | Fix 2 — lexical query-relevance term | Fixes the actual ranking defect (R2) | Medium — touches hot path scoring + store interface (2 backends) + one SQL RPC | Sharpest correctness finding |
| **3** | Fix 4 — write-time semantic dedup + supersede link | Stops 21.3% exact / 23.7% near-dup growth; relieves duplicate crowding | Medium — write path, must never block ingest | Root cause of slot-eating dupes |
| **4** | Fix 3 — wire `preinjectMinScore` at preinject boundary | Lever #12 retired; worst-case bound | Low — filter at render boundary | Calibrate after Fix 2; small measured effect, don't oversell |
| **5** | Fix 4b — one-time corpus cleanup (16,829 exact dupes) | Immediate retrieval quality lift | Low-medium — offline batch, reversible via backup | Benefits compound with Fix 2/3 |
| **defer** | Fix 5b entity canonicalization | Zero until a graph reader exists | — | Decision-gated, see §1(b) |

Order dependency: **Fix 3 calibration requires Fix 2 landed.** Fixes 1, 2, 4 are orthogonal.

Non-goal (explicit): re-tiering the decay-exempt classes. The 47.8% exempt share is the
deliberate M2 tradeoff documented in `memory-scorer.ts:40-60`; it no longer holds at scale,
but changing decay classes is a separate gate with its own regression surface. Fix 4
(dedup) relieves the worst pressure (exempt rows are exactly where dupes cluster). Flag
for a follow-up audit, do not scope-creep here.

---

## 3. Fix 1 — Kill payload duplication

### Exact change

1. `src/memory/memory-retriever.ts:36,167` — remove `raw: ranked` from
   `CategorizedRetrieval` and from `categorize()`'s return. Add a comment noting the
   removal date and why (measured 5,126–5,840 duplicate tokens/call).
2. `src/memory/memory-retriever.ts:19,63` — remove the `raw: safeRow` field from
   `RetrievalHit` and the destructure at line 47. (Verified zero consumers.)
3. Migrate the two internal consumers of top-level `.raw`:
   - `src/memory/context-compactor.ts:415` — `result.raw.slice(0, limit)` → flatten the
     four groups in ranked order. Simplest correct migration: have `retrieve()` keep a
     private ranked ordering and expose it via a non-enumerable getter, OR have
     context-compactor call a new `retrieveFlat()` that skips `categorize`. **Prefer the
     latter** — an explicit second entry point keeps the tool payload clean by
     construction and gives the hot internal caller what it needs without reshaping.
   - `src/diagnostics/memory-check.ts:78` — `r.raw[0]?.score` → same `retrieveFlat()`
     entry (or top of the flattened list).
4. `src/memory/memory-tools.ts:106-112` — `searchMemoryTool` continues returning the
   categorized shape; after (1)-(2) the serialized payload is automatically
   `{query, total, memory[], procedures[], insights[], preferences[]}` with slim hits.

Do **not** add a verbose/opt-in config flag to restore the full payload. An env lever
with no verified caller is exactly how this codebase accumulated 12 unwired levers. If a
future debugging need arises, the data is one `retrieve()` call away in-process.

### Kill switch

Payload-only change; no behavioral switch needed. The preinject path
(`_buildMemoryContextBlockInner`) never consumed `raw` and is untouched — verified by
reading `src/memory/memory-tools.ts:44-67` (it reads only the four group arrays).

### How to prove it works

- Re-run the same 3-query tsx harness against `searchMemoryTool()`:
  **acceptance: payload ≤ 60% of the 10,280–11,711 baseline** (i.e. ≤ ~6,200 tokens worst
  case) with **identical hit titles and order** before/after (ranking must not move).
- Mutation test (must go RED on the pre-fix tree):
  - serialize `searchMemoryTool()` output, assert no title appears more than once across
    the payload;
  - assert `JSON.stringify(result).length` shrinks by ≥ 40% vs the pre-fix shape on a
    fixture of 18 hits;
  - assert `context-compactor`'s migrated call returns the same memory_ids as before for
    a fixed fixture (guard against the migration silently reordering/truncating).

### What could regress

- Any hidden consumer of `.raw` outside `src/` (dashboard, MCP stdio server). Mitigation:
  before merging, grep the whole repo (including `pydantic-agents/`, `scripts/`,
  `src/mcp/`) for `.raw` on retrieval results — done in this audit for `src/`; extend the
  grep at implementation time. TypeScript will surface type-level consumers at compile
  time since the field is deleted from the interface — this is the mutation guard.
- `memory-check.ts` diagnostics losing the top-score readout — covered by migrating it
  to the same flat entry point.

---

## 4. Fix 2 — Lexical path gets a real query-relevance term

### Exact change

**The relevance signal already exists and is thrown away at the interface.** SQLite's FTS
query already orders by `(-bm25(fts)) * 1.0 + salience*0.5 + importance*0.3`
(`src/memory/memory-store-sqlite.ts:~106-114`) but does not SELECT the bm25 score.
Supabase discards relevance twice: `textSearch('content_search', q, {type:'websearch'})`
then `.order('salience')` (`src/memory/memory-store-supabase.ts:147-157`).

1. `src/memory/memory-store.ts:26` — change the interface:
   `searchMemoryIndex(query, limit): Promise<Array<MemoryIndexRow & { lexScore?: number }>>`
2. `src/memory/memory-store-sqlite.ts` — SELECT `(-bm25(memory_index_fts))` alongside
   `mi.*` in the FTS branch; normalize with a saturating transform
   `lexNorm = bm25 / (bm25 + K)` (bm25 is unbounded; K default 3, tunable constant at top
   of file). LIKE-fallback rows get `lexScore: 0` (explicit, not undefined — fail toward
   "lexical hit with no evidence of relevance ranks on baseline only").
3. `sql/mem-schema.sql` — add RPC `search_memories_lexical(q text, match_count int)`
   next to `match_memories` (lines 64-81), using the existing `content_search` tsvector:
   `ts_rank_cd(content_search, websearch_to_tsquery('simple', q))` returned as `lex_score`,
   with the same saturating normalization applied in SQL or in the store wrapper.
   `src/memory/memory-store-supabase.ts:147-157` switches from PostgREST `textSearch` to
   the RPC (PostgREST cannot compute ts_rank in a plain select cleanly).
4. `src/memory/memory-retriever.ts:122-127` — lexical scoring mirrors the vector shape:
   ```
   blended = clamp01((0.6 * lexNorm + 0.4 * baseline) * affinityMultiplier(r, opts))
   ```
   where `baseline = rankScore(...)` exactly as today. Missing/NaN `lexScore` → 0, never
   throw.

### Calibration gate (do not skip)

bm25-normalized and raw cosine have **different live distributions**. Before merging:

- Measure both distributions on the live corpus for the same 3 audit queries
  (dump `similarity` and `lexNorm` per hit).
- Acceptance: a strong lexical hit (exact title match) must be able to outrank a weak
  vector hit, and a strong vector hit must be able to outrank a lexical hit that merely
  contains the tokens in passing. If the symmetric 0.6/0.4 fails this on measured data,
  adjust the lexical weight (keep it a named constant `LEXICAL_BLEND_WEIGHT`, not a config
  env — one tunable, verified call site, no lever #13).
- Re-run the "sourdough bread" negative control: must still return 0 hits.

### Kill switch

- `MEMORY_LEXICAL_RELEVANCE=off` (new env, consumed at exactly one verified call site:
  `searchStore` in `memory-retriever.ts`, where it restores today's `1.0 × baseline`
  scoring). Default **on**.
- Fail-closed by construction: RPC failure → store returns `[]` (already the pattern at
  `memory-store-supabase.ts:154-156`); `lexScore` absent → 0 → lexical hits rank lower,
  never higher, never throw.

### How to prove it works

- RED test (mutation-verified, `src/memory/` new test file or extend an existing one):
  seed store fixture with one high-salience lexical hit whose content barely matches the
  query and one strong vector hit; assert the vector hit outranks the lexical one. On the
  pre-fix tree this fails (lexical scores `1.0 × baseline` and wins on salience alone).
- Rank-order assertion on the 3 live audit queries: record top-10 before/after; expect
  the 0.776-identical-score dupe cluster (exact dupes, Fix 4 territory) to be unaffected,
  but popularity-only FTS hits to drop below genuine vector matches.
- Both backends exercised in tests (sqlite FTS5 in-memory; supabase RPC behind an
  interface mock — do not hit live Supabase in unit tests).

### What could regress

- FTS5 unavailable (`FTS5 missing — fall through` branch): LIKE fallback rows get
  `lexScore: 0` → lexical recall still works, ranks on baseline — strictly better than
  today (today they also rank on baseline), no regression possible on that branch.
- Supabase RPC migration: `sql/mem-schema.sql` is applied out-of-band — the spec's RPC
  must be applied before deploy. Rollback = drop RPC + flip kill switch; the old
  `textSearch` path is deleted only after the RPC is confirmed live.
- Over-promotion of exact-token matches on common words (bm25 saturation handles most of
  it; calibration gate is the guard).

---

## 5. Fix 4 — Write-time semantic dedup + supersede link

### Exact change

1. **Widen the dedup key, don't replace it.** Keep `findDuplicateId` (cheap exact
   pre-check) and add a semantic second stage in `src/memory/memory-pipeline.ts` after
   `isDuplicateMemory` returns false:
   - Embed candidate `title + " " + summary` (reuse `embedText`,
     `src/memory/embeddings.ts`; skip silently if embeddings disabled — fail toward
     inserting, never blocking ingest).
   - `matchByVector(candidateVec, 5)` → for each candidate, compute title-similarity
     (normalized: case-fold, collapse whitespace, strip punctuation). **Dup iff
     vector-sim ≥ 0.92 AND normalized-title match.** (High vector + title check avoids
     merging genuinely distinct lessons that happen to be semantically adjacent — the
     "sourdough" class of false positive.)
   - On dup: **update in place, don't insert** — bump `salience` of the surviving row
     (recurrence evidence), refresh `summary` only if the new one is longer, add a
     `supersedes`/`duplicate_of` link (store the loser... here there is no loser — store
     `duplicate_count` increment or a JSONB tags entry `merged:<id>` to keep provenance
     cheap). **Never touch `created_at`** — it anchors decay (D2 lesson: age must not be
     mutable by write-time bookkeeping).
2. **Fix the agent_id NULL dedup bypass** (verified defect, §0): change the dedup match
   clause from "same agent only" to "same agent OR both-unscoped": the duplicate
   predicate should treat `agent_id IS NULL` and a specific agent as *compatible* for
   dedup purposes (knowledge is content-addressed, not owner-addressed). Concretely:
   drop the agent clause from `findDuplicateId` entirely (type + title + window only) —
   simplest correct change, one line per backend, and it closes the largest bypass
   channel. Note: this also makes agent-scoped and null-scoped writes of the same lesson
   coalesce, which is the desired behavior per D3's soft-affinity rationale.
3. **Extend the dedup window** from 7d to 30d in `isDuplicateMemory`
   (`src/memory/memory-pipeline.ts:22`) — measured re-derivation cadence exceeds 7d at
   current corpus growth. (Constant at top of file, not env.)

### One-time cleanup (Fix 4b, offline)

- Script under `scripts/` (not on the hot path): group live rows by
  `(type, lower(trim(title)), coalesce(agent_id,''))` — this catches the exact-dup
  16,829 including the NULL/specified agent split; keep the row with max salience,
  prefer non-null embedding; hard-delete losers (they are content-identical; the winner
  retains the knowledge; take a Supabase snapshot first — Rossweisse's standard backup
  gate applies).
- Near-dup (23.7%) cleanup: offline embedding-cluster pass over the ~62k remaining rows,
  batch cosine via pgvector, threshold 0.92 + title check as above, **report-only first
  run**; human/agent reviews the merge list before any delete. Do not auto-delete
  near-dupes.

### Kill switch

- `MEMORY_SEMANTIC_DEDUP=off` → pipeline skips stage 1 (exact-title dedup remains, now
  with the widened agent clause — that part ships unconditionally as a bug fix).
- Every dedup path is wrapped in the pipeline's existing try/catch
  (`ingestExchange` already fails closed to `reason: 'extractor_error'` patterns); the
  semantic stage must follow the same rule: **any dedup failure → insert as today.**

### How to prove it works

- RED tests:
  - insert same title+summary twice, second with `agent_id='x'` first and `null` second →
    assert row count does not grow (pre-fix: grows — this is the verified NULL bypass);
  - insert same normalized title with different case/punctuation within 30d → single row;
  - force `embedText` to throw → assert insert still succeeds (kill/fail-closed guard).
- Live measurement after cleanup + 1 week soak: corpus growth rate should drop from
  ~20k/month toward the non-duplicate share; re-run the audit query that produced the
  `0.776 ×4` cluster and assert ≤1 representative per dupe set.

### What could regress

- Over-merging distinct lessons (mitigated by the title-match requirement + report-only
  first run for near-dupes).
- Write-path latency: one extra embedding call per ingest candidate. Embedding calls are
  already made for indexing on this path (`MEMORY_EMBEDDINGS_ENABLED` gating) — measure;
  if > +200ms median, batch or gate behind the existing enabled flag.
- The 7d→30d window + widened agent clause could suppress legitimately agent-specific
  re-statements. Low risk: the update-in-place path still records the recurrence.

---

## 6. Fix 3 — Wire `preinjectMinScore` (at the preinject boundary only)

### Exact change

1. `src/memory/memory-tools.ts:44-67` (`_buildMemoryContextBlockInner`) — after
   `retrieve()` returns, filter each group's hits:
   `hits.filter(h => h.score >= config.memory.preinjectMinScore)` before rendering.
   This is the **one verified call site** for the config. Empty-after-filter → return ''
   (same as `result.total === 0` today).
2. Do **not** apply the floor inside `retrieve()` itself — the tool path and the
   compactor path have different signal needs, and a filter inside `retrieve()` would be
   a second, hidden consumer. One consumer, one behavior, no lever ambiguity.
3. Leave `memory-store-supabase.ts:187` / `memory-store-sqlite.ts:172` 0.30 candidate
   floor untouched (§1d).
4. `.env.example:283` — annotate `MEMORY_PREINJECT_MIN_SCORE=0.45` with its actual
   semantics (post-Fix-2 blended-score floor on preinject groups) so the next reader
   doesn't re-audit this as unwired.

### Calibration note

Default stays 0.45, but **re-measure the blended-score distribution after Fix 2 lands**
and adjust the default then if the data says so. Document the measured distribution in
this file when that happens. Expectation set honestly: with the measured junk cluster at
0.49–0.57, this floor trims little today; its value is retiring lever #12 and bounding
the worst case (e.g., a degenerate query returning 5 weak hits).

### Kill switch

`MEMORY_PREINJECT_MIN_SCORE=0` → filter is a no-op (every score ≥ 0). This already works
with the existing parse at `src/config.ts:180`; no new env needed.

### How to prove it works

- RED test: fixture with hits scoring 0.30/0.50 and `preinjectMinScore=0.45` → rendered
  block contains only the 0.50 hit; with `=0` both appear. Pre-fix tree: both always
  appear.
- Assert the 45s prefetch cache (`memory-tools.ts:21-33`) is unaffected — the filter runs
  after cache-key computation; cache key stays `agentId:query` (do NOT add sessionId to
  the key — the trap documented at `memory-retriever.ts:83-90` remains live).

### What could regress

- Preinject silently returning fewer items on low-signal turns (intended, fail-closed).
- If Fix 2's calibration lowers typical blended scores across the board, 0.45 could
  over-prune — hence the calibration ordering requirement.

---

## 7. Fix 5a — Graph write-off (zero-code, Stage 1)

Set `MEMORY_GRAPH_EXTRACT_ENABLED=false` in the fleet env. Verified wiring:
`src/config.ts:1196-1203` → consumed at `src/memory/memory-pipeline.ts:119` and
`src/memory/session-archiver.ts:128`. Stops ~410k dead rows/quarter.

Optional companion: one-time `DELETE FROM neuroclaw_kb.memory_relationships; DELETE FROM
neuroclaw_kb.memory_entities;` after the flag has been off for a full extraction cycle
(verify zero new writes first via row counts). Snapshot first. This is a Rossweisse-gated
operation.

**Deferred (5b):** entity case-fold / verb vocabulary — revisit only when a graph reader
ships. See §1(b).

---

## 8. Test discipline (applies to all fixes)

Repo precedent: `src/memory/memory-decay.test.ts` — every assertion written against the
*specific broken behavior*, so it fails on the pre-fix tree and passes after. Each fix
above includes its RED test. Rules:

1. No test asserts on comments, docblocks, or presence of identifiers — assert on
   behavior (payload contents, rank orders, row counts, rendered blocks).
2. Every RED test must be run against the pre-fix tree and shown failing before the fix
   merges (mutation verification, both directions).
3. Hot-path changes (Fix 2, Fix 3) must include a fail-closed test: force the store/RPC
   to throw → assert retrieval returns fewer/nothing, never rejects into the chat loop.
4. Live re-measurement after each stage with the same 3-query tsx harness; record numbers
   in this file.

## 9. Rollback plan

- Fix 1: revert commit (payload-only; no data touched).
- Fix 2: flip `MEMORY_LEXICAL_RELEVANCE=off` (instant) → revert commit.
- Fix 4: flip `MEMORY_SEMANTIC_DEDUP=off`; cleanup is one-way but snapshot-gated.
- Fix 3: set `MEMORY_PREINJECT_MIN_SCORE=0` (instant) → revert commit.
- Fix 5a: set `MEMORY_GRAPH_EXTRACT_ENABLED=true`; entity purge is one-way, snapshot-gated.

---

## 10. Acceptance summary (measured)

| Metric | Baseline (2026-09-26) | Target after all stages |
|---|---|---|
| `search_memory` payload | 10,280–11,711 tok | ≤ ~5,500 tok (Fix 1), same hits |
| Lexical hit ranking | popularity-only (R2 defect) | relevance-blended, scale-comparable (Fix 2) |
| Exact-dup share | 21.3% | growth → ~0; corpus cleaned (Fix 4/4b) |
| `preinjectMinScore` | 0 consumers | 1 verified consumer (Fix 3) |
| Graph rows written/quarter | ~410k | 0 (Fix 5a) |
| Negative control ("sourdough bread") | 0 hits | still 0 hits after every stage |
| Preinject payload | 220 tok | unchanged (Fixes must not touch it) |
