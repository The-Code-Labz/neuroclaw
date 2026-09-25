# Spec: Memory Retrieval — Restore Time Decay, Kill Re-animation, Scope + Floor

**Date:** 2026-09-24
**Author:** Oracle (diagnosis co-developed with Jibril)
**Status:** DRAFT — awaiting A.S.A.G.I gate
**Severity:** HIGH — corrupts the context of every agent, every turn. Self-worsening.

---

## 1. Symptom (operator-reported)

Agents attach to conversations from **weeks or months ago**. Concrete case: Aiba was
discussing local LLMs; mid-conversation she pivoted to LiteRouter — a topic from a
*different* conversation about token usage for context, months prior. Operator also
reports the decomposer degrading.

## 2. Root cause — time decay is structurally disabled on the live path

A decay function exists and is correct (half-life 14 days). **It never executes.**

```sql
-- sql/mem-schema.sql:61-79 — match_memories RETURNS TABLE
  id text, type text, title text, summary text, tags jsonb,
  importance real, salience real, agent_id text, session_id text,
  last_accessed timestamptz, similarity float
  --  ^^^ created_at is NOT in the RETURNS TABLE list
```

```ts
// memory-store-supabase.ts:30   (toRow, applied to RPC rows at :140)
created_at: (r.created_at as string | null) ?? '',      // → '' (RPC never returns it)

// memory-scorer.ts:44-46
const ref = new Date(lastAccessedIso ?? createdAtIso).getTime();
if (!Number.isFinite(ref)) return 1;                    // new Date('') → NaN → decay = 1.0
```

`MEMORY_BACKEND=supabase` is live (verified), so `matchByVector` → `match_memories`
→ `toRow` → `rankScore` is the real path.

Final rank: `0.6 * cosine + 0.4 * baseline`, where
`baseline = salience*0.6*decay + importance*0.4` (`memory-scorer.ts:66`).
With `decay` pinned at `1.0`, **time is absent from ranking entirely.** A 3-month-old
memory competes with this morning's on pure semantic similarity.

This is the Aiba case: *"token usage for context"* is semantically adjacent to a live
conversation about local LLMs and context windows. Cosine ranks it high; nothing
penalises it for being 3 months stale; it is injected; the agent pivots.

## 3. Why it is getting WORSE — the re-animation loop

```ts
// memory-retriever.ts:98-100 — fires on EVERY returned hit, every retrieval
for (const hit of ranked) {
  if (hit.memory_id) void touchMemoryAccess(hit.memory_id).catch(() => {});
}
```

`touchMemoryAccess` writes `last_accessed = now()` (`memory-store-supabase.ts:74`).
Decay is anchored on `lastAccessedIso ?? createdAtIso` (`memory-scorer.ts:43`) —
i.e. on `last_accessed` when present.

⇒ **Anything retrieved once stops aging.** The more a stale memory hijacks a turn, the
fresher it looks, the more it is retrieved. Retrieval re-animates what it should bury.

Critically, retrieval here is **automatic** (preinject runs on every turn for every
agent, `memory-tools.ts:41-44`). So a `last_accessed` bump is **not evidence of
usefulness** — it is only evidence of having once been semantically near something.
The docstring's intent ("memories that are touched recover salience") assumes
deliberate access; the implementation gets automatic access.

Even once §2 is fixed, this loop alone re-breaks decay for every hit.

## 4. Compounding failures (all verified)

| # | Finding | Evidence |
|---|---|---|
| F1 | **Scoping silently dropped.** `memory-tools.ts:44` passes `agentId`; `RetrieveOptions` accepts `agentId`/`sessionId` (`memory-retriever.ts:25-26`); `retrieve()` calls `searchStore(opts.query, limit)` (`:94`) which has signature `(query, limit)` (`:68`) — both discarded. No agent or session boundary is applied anywhere. | Jibril's live query returned hits from 4 unrelated sessions |
| F2 | **Relevance floor is dead config.** `preinjectMinScore: 0.45` defined `config.ts:180`, **read nowhere** (grep: 1 hit, the definition). `_buildMemoryContextBlockInner` injects every hit ungated (`memory-tools.ts:44-65`). | Live repro returned and would inject a hit scoring **0.235** |
| F3 | **`importance` is undecayed.** `rankScore` (`memory-scorer.ts:66`) applies `decay` only to `salience`; `importance * 0.4` is time-invariant. A 3-month-old `importance=0.9` memory keeps 0.36 of its score forever, even with §2 fixed. | code read |
| F4 | **Corpus pressure.** 75,447 rows; ~20% older than 90 days with `importance >= 0.7`; ~4% exact-title dupes. Undecayed, these permanently dominate. | corpus query |
| F5 | **`source` label lies.** `rowToHit` hardcodes `source: 'sqlite'` (`memory-retriever.ts:45`); type `RetrievalSource = 'sqlite'` (`:8`) admits nothing else. Supabase results are labelled sqlite. **Cosmetic, but it actively misled this investigation.** | code read + live repro |
| F6 | **Zombie sqlite corpus — INERT, cleanup only.** `/home/neuroclaw-v1/neuroclaw.db` `memory_index` holds 19,565 rows frozen `2026-05-01 → 2026-06-25`. **Proven not read:** live repro returned a row `created_at 2026-07-07`, newer than that corpus's newest possible row. Not a contamination vector. | disproved by evidence |

**Decomposer link — UNPROVEN.** `prompt-builder.ts:623` injects memory into every
agent's system prompt every turn, so stale unscoped memories plausibly corrupt
decomposer plans the same way they corrupted Aiba's. Treated as a **strong lead, not a
finding.** Not in scope; re-measure after the fix.

---

## 5. Deliverables

### D1 — Restore `created_at` on the vector path (unblocks decay)

Two-part, so relief is **not blocked on a manual SQL paste**:

- **D1a (code, ships immediately):** in `supabaseStore.matchByVector`
  (`memory-store-supabase.ts:132`), after the RPC returns, if `created_at` is absent
  on the rows, batch-fetch it for the returned ids
  (`.from('memory_index').select('id, created_at').in('id', ids)`) and merge.
  ~20 ids, primary-key lookup, one extra round-trip.
- **D1b (SQL, applied later):** add `created_at timestamptz` to the
  `match_memories` RETURNS TABLE and select list. Once applied, D1a's batch-fetch
  short-circuits (rows already carry `created_at`) and the extra query disappears.

D1a must be written so D1b is a pure optimisation, never a breaking change.

### D2 — Anchor decay on `created_at`, not `last_accessed` (kills the loop)

`timeDecayMultiplier` (`memory-scorer.ts:42-51`) anchors on `created_at`.
`last_accessed` no longer feeds the decay anchor.

Rationale: automatic preinject retrieval is not a usefulness signal (§3). A memory's
age is a property of the memory; it must not be mutable by the act of reading it.

### D3 — Honour `agentId` / `sessionId` (soft, not hard)

Thread `opts.agentId` / `opts.sessionId` from `retrieve()` into `searchStore`
(`memory-retriever.ts:68,94`) and apply a **bounded same-agent / same-session score
boost** — NOT a hard filter.

Rationale: a hard agent filter would regress deliberately-shared knowledge. The system
explicitly instructs agents to reuse cross-agent procedures
(`memory-tools.ts:64`: *"Prefer reusing existing procedures over re-deriving them"*),
and procedures/preferences are frequently agent-agnostic. Hard-filtering trades one
regression for another.

### D4 — Enforce the relevance floor — **AFTER measurement, not blind**

Make `config.memory.preinjectMinScore` real: filter hits below it in
`_buildMemoryContextBlockInner` before building the block.

🔴 **Sequencing hazard — this is the main regression risk in the spec.**
D1+D2+D3 will *substantially lower* scores across the corpus (decay was 1.0; for a
90-day-old memory it becomes `0.5^(90/14) ≈ 0.012`). Applying the existing `0.45`
default simultaneously could filter out **nearly every memory** and silently empty
memory injection fleet-wide — a worse failure than the bug, and harder to notice
because it produces no error.

Therefore D4 **must** be gated on a measured post-D1/D2/D3 score distribution, and the
default re-derived from that distribution. Do not ship `0.45` on faith.

### D5 — Fix the `source` label (cosmetic, near-zero risk)

Widen `RetrievalSource` to `'sqlite' | 'supabase'` and have `rowToHit` report the
active store. Included because mislabelled data actively obstructs diagnosis (§F5).

### D6 — Decay `importance` too (F3)

`rankScore` applies decay to the `importance` term as well as `salience`, so age
affects the whole baseline rather than 60% of it.

### OUT OF SCOPE (file separately)
- Corpus hygiene: dedupe / prune the ~4% exact-title dupes and aged low-value rows (F4).
- Deleting the inert sqlite zombie corpus (F6).
- Decomposer degradation (unproven downstream).

---

## 6. Mandatory verification — measured before/after

This is the ranking function **every agent's context flows through**. A wrong fix
degrades all 75 agents at once, silently. "Looks better" is not acceptance.

Required evidence before merge:

1. **Fixed query set** (≥10 queries, including the operator's reproduction:
   an Aiba-style *local LLM / context* query that currently surfaces the LiteRouter
   memory). For each: the top-10 hits **with `score`, `created_at`, `last_accessed`,
   `agent_id`** — before and after.
2. **Demonstrate the specific symptom dies:** the stale hit must be shown ranked high
   BEFORE and demoted or floored AFTER, by id.
3. **Post-fix score distribution** (p10/p50/p90 of injected-hit scores) used to derive
   the D4 floor. State the chosen value and the distribution it came from.
4. **Non-emptiness guard:** across the query set, report how many queries return **zero**
   injectable memories after D4. If a material fraction return zero, the floor is wrong.
5. **Discriminating regression tests** for `timeDecayMultiplier` / `rankScore`:
   must **fail** against current `main` and pass after. A test that never demonstrated
   the bug is not proof of a fix.
6. `npx tsc --noEmit` clean.

Read-only measurement against production is acceptable. **No test rows may be written
to the production corpus** (prior incident: fixture rows left in a live store).

---

## 7. Risks

| # | Risk | Mitigation |
|---|---|---|
| R1 | **Over-filtering → memory injection silently empties fleet-wide.** No error is raised; it presents as agents "forgetting". | D4 gated on measured distribution + §6.4 non-emptiness guard |
| R2 | D2 removes the intended "useful memories stay fresh" signal | Accepted for v1 — the signal is currently derived from *automatic* access and is therefore meaningless. A deliberate-access signal may be reintroduced later, sourced from explicit `search_memory` / citation, never from preinject |
| R3 | D1a adds a round-trip to every vector retrieval | ~20-id PK lookup; disappears once D1b is applied |
| R4 | D3 boost mis-tuned → cross-agent knowledge suppressed | Soft boost only, no hard filter; §6.1 reports `agent_id` per hit so suppression is visible |
| R5 | Newly-corrected scores change which memories the **decomposer** sees | Desired direction, but explicitly re-measure decomposer behaviour after deploy |

## 8. Open questions for the gate

- **Q1** Should explicit `search_memory` (deliberate) still bump `last_accessed`, even
  though it no longer feeds decay — retained as a usage statistic? Or is a write on
  every read pure cost now?
- **Q2** Is a same-agent score *boost* the right shape for D3, or should `session_id`
  be a hard filter for session-scoped types (e.g. `working`) while other types stay
  global?
- **Q3** Half-life is 14 days. With decay genuinely on for the first time, is 14d
  correct for a 75k-row corpus, or does it need re-derivation from the age histogram?
- **Q4** Should D4's floor apply to the **preinject** path only, or also to explicit
  `search_memory` calls (where a low-scoring hit may still be what the caller wants)?
- **Q5** D1a vs D1b sequencing: ship D1a alone now for speed, or hold for the SQL apply?
