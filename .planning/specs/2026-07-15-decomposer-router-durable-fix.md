# Durable fix: agent-capability de-poison + over-decompose threshold

**Status:** REVISED v2 — ASAGI-reviewed, build-ready (2 binding corrections folded in)
**Author:** Oracle
**Date:** 2026-07-15
**Depends on:** hotfix `25a977ed` (already on main — read-time negation filter in decomposer + router)

---

## 1. Problem (grounded in live code + DB)

A one-shot capability-extraction pass (Lis's "auto capabilities" fix) wrote **negation
tags** — `not-code-generation`, `not-user-interface-design`, `not-coding-help`, … — into
agents' `capabilities` JSON arrays, meaning "things this agent should NOT do."

But `decomposer.ts` (×2 sites) and `router.ts` render that array as a flat, comma-joined
list of **positive** skills the routing LLM reads as abilities. Unfiltered, an agent tagged
`not-code-generation` reads as a *code* agent on substring match — inverting the routing
signal.

**Live blast radius (neuroclaw.db, 2026-07-15):** 60 active agents → **30 negation-poisoned**,
1 empty, 29 clean-positive. A 50/50 mix of "what I do" and "what I don't do" in *identical*
`[tag, tag]` format the LLM cannot disambiguate.

**Symptoms (all accounted for):**
- **Decomposer misroutes** — can't match tasks to agents when half the tags are inverted.
- **Alfred over-decomposes → "spamming other agents"** — garbage routing signal means it
  never confidently says "one agent owns this," so `decomposeTask` returns `isComplex` and
  Alfred fans out. Trigger: `alfred.ts:2348` — `if (!isComplex || steps.length < 2)` is the
  *only* guard between "reply directly" and "create parent+child tasks and run full
  `chatStream`s on other agents inline" (2371-2448).
- **Alfred slow** — the fan-out runs those wrongly-chosen agents' streams inline before it
  can merge + reply.

**What's already fixed (hotfix `25a977ed`, on main, needs restart):** a shared
`formatAgentCapabilities()` filters `not-*`/`not_*` at *read time* in all 3 routing sites,
degrading to `general` when nothing positive remains. This neutralizes the routing symptom.

**What's NOT fixed (this spec):**
1. The **stored DB data still lies** — the agent-editor UI, exports, and any future reader
   still see negation tags as capabilities. Read-time filtering is a band-aid on top of
   corrupt data.
2. Those 30 agents now route on `description` alone (fine, but thinner than good positive caps).
3. **Over-decompose is structural, not just data-driven** — even with clean routing, the
   `isComplex && steps≥2` threshold fans out on single-domain requests, which is the real
   latency/spam driver.

**Confirmed: no live re-poisoning source.** Grepped `src` for
`generate|extract|backfill|regenerate|auto*Capabilit` — zero matches. Lis's pass was a
one-shot batch that already ran. Cleaning the DB is durable; nothing re-corrupts it.

---

## 2. Decision — discard negation tags, do NOT resurrect as an exclusions field

The negation tags were **auto-generated garbage from a broken extractor**, not curated
exclusion signal a human chose. Preserving them (even in a separate `exclusions` column)
would preserve noise and add schema + prompt complexity to honor data nobody vetted.

**Recommendation: discard entirely.** Agents route off human-authored `description` + any
genuine positive caps. If *intentional* exclusion signal is wanted later, that is a separate,
deliberate feature with curated data — not a rescue of this batch.

---

## 3. Lever 2 — deterministic DB cleanup (one-shot, no LLM)

Apply the *same* negation filter the read path uses, once, to the stored data — so the DB
stops lying instead of being filtered on every read.

- **Boot migration** (idempotent, WHERE-guarded, house-style): for each agent whose
  `capabilities` contains a `not-*`/`not_*` tag, parse → strip negation tags → keep any
  positive remainder → write back the cleaned JSON array (`[]` if nothing positive remains).
- **Deterministic** — reuses `formatAgentCapabilities`' filter logic (extract the predicate
  into a shared `stripNegationTags(caps: string[]): string[]` in `agent-caps-format.ts` so
  the migration and the read path share ONE definition — no drift).
- **No LLM, no network, no re-poison.** A row already clean is untouched (idempotent — safe
  to re-run every boot).
- **ASAGI correction — this RECOVERS positive caps, doesn't degrade to description.** The
  live poisoned rows are *mixed*: `Oracle: ["not-code-generation", …, "system-architecture-validation", …]`.
  Every sampled row has real positive caps sitting next to the garbage. So stripping negation
  tags recovers the genuine positive list that already existed — a stronger outcome than
  "worse but honest." (Cleaned rows that happen to have NO positive remainder fall to
  `description`, which the hotfix proved is a good signal.)
- **ASAGI correction — malformed JSON must SKIP, not blank.** The migration MUST mirror the
  read path's fail-open: if a row's `capabilities` is not a parseable JSON array, **leave the
  row untouched** — do NOT force-parse and rewrite to `[]`. A corrupted-but-differently-shaped
  row that merely contains the substring `not-` must not be destroyed. (`LIKE '%not-%'` SQL
  prefilter + `/^not[-_]/i` predicate confirmed no false-positives on real tags like
  `note-taking`, `notion-workspace` — the guard is purely for non-array JSON.)
- **Forensics:** `logger.info` the per-agent stripped tags (name + removed list) at migration
  time — not stored durably, pure forensics, gives a future *proven* extractor a labeled
  corpus if that feature is ever built. Hourly `backups/*.db` snapshots also retain the
  pre-migration rows, so the discard decision is NOT a one-way door for the data.
- **Not a positive-regeneration.** We are NOT re-deriving *new* caps from prompts (that needs
  a proven extractor, which Lis's wasn't). Positive regeneration is an explicit non-goal
  (§7 Q2).

**Why a migration and not just leave the read-time filter:** the agent-editor PATCH
(`routes.ts`) reads/writes `capabilities` directly; a human editing a poisoned agent would
see and possibly re-save the negation tags. The stored data must be honest.

---

## 4. Lever 3 — over-decompose threshold hardening

Even with clean routing, `alfred.ts:2348` fans out whenever the decomposer returns
`isComplex && steps≥2`. Two guards, defense-in-depth:

**4a. Prompt hardening (decomposer.ts systemPrompt).** Raise the bar for `isComplex`:
only decompose when the request *genuinely* spans multiple distinct domains/specialists in
sequence. A single-domain request (even a big one) is ONE agent's job. Add explicit negative
examples ("draft a long doc" = single; "research X, then build Y, then write Z" = multi).

**4b. Hard structural guard (alfred.ts, deterministic — the load-bearing one).** After
decompose, before fan-out: if all steps resolve to the **same agent**, collapse to ONE call
to *that resolved agent*, regardless of `isComplex`. Monotonic: never adds a step, never
invents a target, only collapses N-calls-to-agent-X into 1-call-to-agent-X.

**⚠️ ASAGI BINDING CORRECTION — do NOT route the collapse into the existing line-2348 branch.**
That branch is **hardcoded to Alfred's persona + `alfredId`** (`chatStream(rawMessage, …,
alfred.system_prompt, alfredId, …)`). Literally "collapse to the single-agent path" would make
a 3-step Asia job get answered by *Alfred* in his own voice — a NEW silent misrouting bug,
worse than the original (no spam, no error, just the wrong agent's voice). The dominant
real-world case (decomposer over-splitting one specialist's job) hits exactly this.

**Correct implementation:**
```
resolved = decomp.steps.map(s => getAgentByName(s.agent) ?? alfred)   // reuse runStep's resolution
distinctIds = unique(resolved.map(a => a.id))
if (distinctIds.length === 1) {
  const target = resolved[0];
  if (target.id === alfredId) {
     // fall through to the existing line-2348 Alfred branch (correct — Alfred was the target)
  } else {
     // run ONE chatStream against target.system_prompt / target.id with the ORIGINAL rawMessage
     // (NOT the decomposer's fragmented per-step task strings — those exist to hand context
     //  between *different* agents; a same-agent collapse gets the intact original ask).
     // Skip mergeResults() entirely — one voice needs no synthesis. Stream directly to onChunk.
  }
}
```
This preserves BOTH monotonicity AND routing correctness (the invariant the whole spec protects).
Note: `mergeResults()` at ~line 2541 currently fires unconditionally even for the degenerate
single-voice case — the collapse skips it.

Both levers needed: 4a improves LLM judgment; 4b is the deterministic backstop. Per ASAGI Q4,
distinctness is enforced deterministically by 4b downstream, so 4a stays a light nudge (don't
over-invest the hardening budget in the probabilistic prompt lever).

---

## 5. Build order

1. Extract `stripNegationTags()` into `agent-caps-format.ts`; refactor `formatAgentCapabilities`
   to use it (no behavior change — pure refactor, hotfix stays green).
2. Boot migration (Lever 2) — WHERE-guarded UPDATE loop, idempotent, logs count cleaned.
3. Decomposer prompt hardening (Lever 3a).
4. Alfred same-agent collapse guard (Lever 3b).
5. `tsc` + live verification (below).

## 6. Verification

- **Lever 2:** run migration against a copy of the 30 poisoned rows → assert 0 rows contain
  `not-*` after; assert clean rows untouched; assert idempotent (2nd run = 0 changes).
- **Lever 3b:** unit — a decomp plan with all steps → same agent collapses to single path;
  a genuine cross-agent plan still fans out.
- **Lever 3a:** feed 3 single-domain + 2 cross-domain messages through `decomposeTask`,
  assert single-domain → `isComplex:false`.

## 7. Open questions (for ASAGI)

- **Q1 — migration scope:** clean ALL rows with negation tags (my rec), or only `active`
  agents? Inactive/temp agents can be reactivated, so I lean ALL.
- **Q2 — positive regeneration:** explicitly OUT of scope here (no proven extractor). Confirm
  we defer it rather than bundle a risky LLM re-derivation into a data-cleanup migration.
- **Q3 — Lever 3b strictness:** collapse when all steps → same agent (safe). Should we *also*
  collapse a 2-step plan where step 2 is just "Alfred summarizes step 1"? That's arguably
  over-decompose too, but riskier to detect. Lean: ship the same-agent guard, defer this.
- **Q4:** should 3a hardening also raise the minimum step count (≥3 distinct agents) rather
  than ≥2? ≥2 cross-agent is legitimately multi; I lean keep ≥2 but require *distinct* agents.
