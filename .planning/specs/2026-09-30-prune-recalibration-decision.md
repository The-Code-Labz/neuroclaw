# Decision: do NOT recalibrate the memory prune predicate

**Status:** DECIDED — no predicate change. Safety infrastructure built instead.
**Date:** 2026-09-30
**Reviewed by:** A.S.A.G.I (design review before build)
**Commits:** `2112a5b2` (archive + verified delete), `cb780193` (double-delete fix + tests)

---

## The task as originally framed

`dream-cycle` step 5 (`prune`) reports `memoriesPruned: 0` on every run and always
has. The plan was to make the predicate satisfiable by scoring against the
*effective* (read-time decayed) value instead of the stored column.

**That plan was abandoned after measurement. The predicate is unchanged.**

---

## Diagnosis — CONFIRMED (independently verified by A.S.A.G.I against source)

The predicate is mathematically unsatisfiable, not merely narrow.

Prune requires `importance < 0.4 AND salience < 0.2`. Measured against the live
corpus (81,604 rows, 2026-09-30):

| | value |
|---|---|
| rows with `importance < 0.4` | **0** |
| rows with `salience < 0.2` | **0** |
| NULLs in either column | **0** |
| actual floor | importance **0.5**, salience **0.45** |

Cause: prune was written assuming stored salience decays downward. It does not.

- `timeDecayMultiplier` (`memory-scorer.ts:122`) is a pure function used only by
  `rankScore`, called only from the READ path (`memory-retriever.ts:153,171`).
  Nothing writes its output back. The file header's reference to a "decay
  scheduler … lands in P2d" is stale — that migration never happened.
- Creation floor is `max(importance*0.9, 0.4)` (`memory-scorer.ts:36`).
- Every post-creation write is ADDITIVE: `+0.1*group.length`
  (`dream-cycle.ts:454`), `+0.05` sibling (`:465`), `+0.05` dedupe winner (`:547`).
- `importance` has **zero** post-creation writes anywhere.

Stored salience only ever climbs from 0.45. It cannot reach 0.2.

---

## Why the fix was rejected

### 1. It deletes what retrieval already ignores

74.1% of decayable rows (31,990 of 43,174) already score below the 0.30 vector
floor. They are *already* invisible to recall. Deleting them buys storage, not
retrieval correctness — a much weaker justification for an irreversible
operation than "this row is measurably wrong."

### 2. It is structurally blind to half the corpus

Decay-exempt types are **47.1%** of the corpus (38,430 rows) across five type
strings — `procedural, procedure, preference, user_model, agent`
(`memory-scorer.ts:66-82`). `procedural` alone is 41.5%. A decay-based predicate
can never reach any of them, whatever the threshold.

| type | rows | share | decay class |
|---|---|---|---|
| procedural | 33,828 | 41.5% | exempt |
| insight | 24,559 | 30.1% | full (14d) |
| semantic | 9,882 | 12.1% | slow (90d) |
| episodic | 8,054 | 9.9% | full |
| user_model | 2,513 | 3.1% | exempt |
| preference | 2,041 | 2.5% | exempt |

### 3. Blast radius is large even at the most conservative threshold

Staleness is no longer the limiter — 73,279 rows (89.8%) are older than 7d after
the `order:'asc'` fetch fix. Rows that would be deleted (`stale>7d AND rankScore < T`):

| threshold | rows | share of corpus |
|---|---|---|
| 0.01 | 11,101 | 13.6% |
| 0.05 | 18,614 | 22.8% |
| 0.30 | 31,990 | 39.2% |

`T=0.01` is already near-zero effective score (~78 days for a `full` type) and
still selects 11k rows.

### 4. Dedupe is the mechanism actually reclaiming the corpus

Dedupe deletions carry an invariant prune's do not: **a dedupe delete always
leaves a near-identical survivor**, so information loss is bounded near zero by
construction. Prune deletes singletons. There is no survivor.

Observed: `memoriesMerged` 1 → 12 → 500 → 500 (cap-bound), exact-title redundant
rows 16,829 → 16,218 while new duplicates are still being created. Growth is
being held without prune firing at all.

---

## What was built instead

Both gaps below were on the **currently-running** dedupe path, which hard-deletes
up to 500 rows a night.

### Verified delete count
`deleteMemory()` returned `void`, and the supabase adapter swallowed its error
into a `logger.warn` (`memory-store-supabase.ts:148`). Both destructive callers
incremented immediately after awaiting it, so an RLS or transient failure would
report a full "500 merged" while deleting nothing. Now returns boolean and both
callers count only CONFIRMED deletes.

Latent, not active: **zero** `deleteMemory failed` in 7 days of logs.

### Archive before delete (fail closed)
Nothing mirrored a row before `DELETE FROM memory_index`. `memory-archive.ts`
appends the full row as JSONL to `backups/memory-deletions/<UTC-day>.jsonl`
before any delete and **refuses the delete if it cannot record**. No kill switch
— one that allows unarchived deletes only removes the property on the night it
is most wanted.

### Prune dry-run defaults TRUE
Asymmetric with dedupe (false) on purpose: the day someone makes prune's
predicate satisfiable, an opt-OUT default takes it from never-fired straight to
live on a corpus where 89.8% already passes the staleness filter.

---

## If prune is ever revisited

Do **not** start with the predicate. In order:

1. **Quantify the cost first.** Measure retrieval latency or storage attributable
   to prune-eligible rows. Deletion risk should not be accepted to fix a cost
   nobody has measured.
2. **Prefer signals that reach the exempt half.** `last_accessed IS NULL` after N
   days (53,699 rows / 65.8% never accessed; 46,234 also >7d old) is a harder
   signal than a type-based decay heuristic, and it is type-agnostic.
   `correction_weight` — a row later corrected — is cleaner still.
3. **Add a cumulative ceiling**, not just the per-run cap: pause after N total
   deletes or M consecutive nights without human re-arm.
4. **Alert on the first real run.** Zero real deletes have ever happened, so the
   first night it fires is exactly when eyes are wanted on it.

---

## Corrections to earlier claims in this thread

- "47.8% exempt" was from three type strings. The real set is **five**; measured
  share is **47.1%**.
- "72,000 stale-eligible" — actual **73,279**.
- A.S.A.G.I flagged the runtime dedupe figures as user-asserted rather than
  code-verified. They have since been verified from journald and a corpus
  re-count, and are reproduced above.
