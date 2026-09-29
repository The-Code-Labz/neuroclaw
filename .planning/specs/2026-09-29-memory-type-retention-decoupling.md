# Memory: decouple retention from type, repair procedural classification

Status: DRAFT — awaiting A.S.A.G.I gate
Author: Oracle
Date: 2026-09-29
Grounded against: `main` (verified file:line below, not recalled)

---

## 0. Binding mandate (filled after gate)

_(reserved for A.S.A.G.I's required changes — overrides the body)_

---

## 1. Problem

`procedural` is **34,072 rows of an 81,481-row corpus (41.8%)**, is **permanently exempt
from time decay**, is **25.2% duplicated (8,588 redundant rows)**, and grows at
**~650 rows/day**. Nothing removes any of it.

Measured 2026-09-29 against live Supabase (`neuroclaw_kb.memory_index`):

| Metric | Value |
|---|---|
| corpus total | 81,481 |
| `procedural` | 34,072 (41.8%) |
| decay-EXEMPT tier total (`procedural`+`preference`+`user_model`+`agent`+`procedure`) | ~47% |
| `procedural` unique titles | 25,484 |
| `procedural` duplicate rows | 8,588 (25.2%) |
| worst single title | 18 copies (`set up immich booru tagger`) |
| `procedural` created last 7d | 4,573 (~653/day) |

Top duplicated titles — note **none is a standing rule**:

```
18x  set up immich booru tagger
18x  kimi provider bug fix plan
17x  decomposer json truncation recovery
15x  increase sub-agent tool budget
13x  neuroclaw discord bot timeout recovery spec
```

These are **incident records and one-off plans**, filed into the one tier that can
never age out.

### Why prune cannot address this (established, re-verified)

`dream-cycle.ts:679` prunes on `importance < 0.4 AND salience < 0.2`. Two ingest
floors make that window **arithmetically unreachable**:

1. `MEMORY_IMPORTANCE_THRESHOLD=0.5` (`.env:104`) → `memory-extractor.ts:458`
   `FORCE_NULL`s anything scoring lower. Live minimum importance: **exactly 0.5,
   0 rows below**.
2. `memory-scorer.ts:37` — `initialSalience = max(importance * 0.9, 0.4)`. With
   importance ≥ 0.5, salience ≥ **0.45**. Live minimum: exactly 0.45, 0 rows below.
   (The `0.4` literal there is dead — the derived floor always exceeds it.)

Prune-eligible rows across all 81,481: **zero**. This is why `memoriesPruned: 0` on
every observed run for 120+ consecutive nights, and why the `order:'asc'` repair
(`6f17516e`) — a genuine bug fix — could not move the number. **Prune is not the lever.**

---

## 2. Root cause — three parts, weighted by measured volume

### C1 — Over-broad type guide (≈79% of new volume)

`memory-extractor.ts:120`:

```
- procedural   = a how-to or repeatable fix
```

The clause **"or repeatable fix"** reads as *any fix*. Every incident, repair, and
debugging session routes into the decay-exempt tier.

Live exhibit, written today at 14:41, importance 0.74, `type: procedural`:

> **"Fixing dream-cycle JSON truncation and retry loop"**

That is a specific bug fixed on a specific day — `episodic` by the guide's own
definition ("a specific event, decision, or moment"). It is now immortal.

**Volume:** 4,573 procedural rows in 7 days; only 414 landed in the three observed
3AM dream-cycle windows. So **~79% (~515/day) originates on the live extractor path**,
not the nightly job.

> ⚠️ This corrects an earlier working assumption that the dream cycle was the
> dominant producer. It is not — it is ~21%. The live extractor is ~4× larger.
> Fix order below reflects the measurement, not the assumption.

### C2 — Dream cycle writes `procedural` with zero dedupe (≈21% of volume)

`dream-cycle.ts:890-907` iterates `aggProcedures` and calls `writeVaultNoteTool({
type: 'procedural', importance: 0.75 })` **unconditionally** — no check against
existing memory, no intra-batch dedupe. Each session contributes up to 10
(`slice(0, 10)`, line 351); ~64 sessions/night are analyzed.

The same incident discussed across N sessions yields N near-identical procedures,
every night. **This is the mechanism behind the 18× duplicates**, and it compounds:
consolidation merges are capped (`cfg.maxMerges`, hit its 500 ceiling on 2026-09-29).

Note its *prompt* is **tighter** than the extractor's — `dream-cycle.ts:256`:
`procedures = step-by-step how-tos worth saving as reusable rules`. So the defect
here is **dedupe, not wording**.

### C3 — Type is coupled to retention (architectural)

`memory-scorer.ts:66-80` — `DECAY_CLASS_BY_TYPE` marks `procedural`, `procedure`,
`preference`, `user_model`, `agent` as `exempt`.

The classifier is asked to choose a **category**; that choice silently determines
**lifetime**. A category mistake is therefore a permanent-retention mistake, with no
correction path. Jibril measured ~50 titles present in **both** `procedural` and
`insight` — the boundary is genuinely ambiguous and one side is immortal.

There are **three writer surfaces** that can emit `procedural`, each with independent
guidance:
1. `memory-extractor.ts:120` (LLM classifier, type guide)
2. `memory-tools.ts:150` `write_vault_note` (agent-chosen, free-form `type: string`,
   importance defaults 0.7 at `:166`)
3. `dream-cycle.ts:894` (hardcoded `type: 'procedural'`)

---

## 3. Deliverables

### D1 — Repair the extractor type guide *(smallest change, largest volume)*
`memory-extractor.ts:118-122`. Redefine `procedural` as a **standing rule that
applies to future situations**, and add explicit negative routing so one-time
incident fixes go to `episodic`. Must not silently reshape the other four types.

### D2 — Dedupe at the dream-cycle procedure write
`dream-cycle.ts:890`. Before writing, check for an existing near-identical title and
skip (or merge into) it. Include intra-batch dedupe. Kills the 18×-duplicate
mechanism at source rather than relying on nightly consolidation to clean up after.

### D3 — Decouple retention from type *(the recurrence fix)*
Introduce an explicit retention signal rather than deriving decay class from `type`.
Candidate shapes (Q2): a `durable: boolean` the classifier sets **separately** from
category, or a decay class stored per-row at write time. Must preserve today's
behaviour for existing rows until D4 runs.

### D4 — Reclassify the existing 34,072 rows *(HIGH RISK — see R1)*
One-way semantic change across 42% of the corpus. **Sampled + measured, never a bulk
UPDATE.** Sequencing relative to D3 is Q1.

### D5 — Supersession-based prune *(follow-up, may be deferred)*
Replace the unsatisfiable importance predicate with: *a newer near-identical title
exists AND the old row is untouched*. Targets where the bloat actually is.

**Proposed order:** D1 → D2 → D3 → D4, D5 deferred. D1+D2 stop the bleeding
(~100% of new volume) and are low-risk; D3+D4 are the structural work.

---

## 4. Risks

- **R1 (highest) — reclassification can starve genuine standing rules.** The
  exemption exists precisely to stop agents re-deriving procedures they were told.
  Getting the boundary wrong degrades every agent at once, silently, over ~14 days.
  Requires measured before/after on a held-out sample.
- **R2 — a type-guide edit changes classifier behaviour for ALL five types**, not
  just `procedural`. Volume may shift unexpectedly into `episodic`/`insight`.
  Needs a post-change volume-mix measurement, not just a spot check.
- **R3 — `tags` is jsonb holding a Python-repr STRING**, e.g.
  `"['git', 'shared-tree']"` — a JSON scalar, not a JSON array. `cs.` / array
  operators fail against it (verified: `operator does not exist: jsonb ~~ unknown`).
  Any dedupe keyed on tags will break. Separate data bug, found during grounding.
- **R4 — decay is multiplicative on a baseline that barely varies.** 19.4% of the
  corpus sits at exactly importance 0.7 (`memory-tools.ts:166` `?? 0.7`), so even
  correct decay has a weak gradient to work with.

---

## 5. Non-goals

- Retuning the prune thresholds. Established unsatisfiable-by-construction in §1;
  lowering them would select an arbitrary slice of material the ingest gate already
  judged worth keeping.
- Changing `MEMORY_IMPORTANCE_THRESHOLD` or the salience floor (would alter ranking
  semantics corpus-wide — separate spec).
- Fixing R3's tags serialization (separate, non-blocking).

---

## 6. Open questions for the gate

- **Q1** — Should D3 land before D4? Backfilling into a model we are about to change
  appears wasteful, but D3-first delays relief on 42% of the corpus.
- **Q2** — Is a separate `durable` flag the right decoupling, or should decay class
  be a stored per-row column? The flag keeps one classifier call; a column is
  auditable and backfillable.
- **Q3** — D4 scope: reclassify all 34,072, or only the 8,588 duplicates plus a
  sampled remainder?
- **Q4** — Is the 25.2% duplication better addressed by dedupe-at-write (D2) or by
  consolidation (already merging at its 500/night cap)? They overlap.
- **Q5** — `write_vault_note` takes `type: string` free-form with no enum. Should
  D3 constrain it, given agents currently pick the immortal tier unguided?

---

## 7. Verification requirements

Any build must:
1. Show a **discriminating** test — failing against pre-fix `main`, passing after.
   A test that never demonstrated the bug is not proof.
2. For D1/D2: report **measured volume mix before and after** on a real sample, not
   a claim that the wording is better.
3. For D4: report per-type row counts before/after and a **sampled accuracy read**
   on ≥40 reclassified rows.
4. Never bulk-UPDATE the corpus without a reversible path.
