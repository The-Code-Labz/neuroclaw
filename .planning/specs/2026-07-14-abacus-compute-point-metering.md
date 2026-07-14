# Abacus Compute-Point Metering — Spec

**Date:** 2026-07-14
**Author:** Oracle
**Status:** REVISED v2 (ARISU adversarial review folded in) → ready for implementation review (A.S.A.G.I / Lucius)
**Branch (planned):** `feat/abacus-metering` (isolated, off main)

---

## 1. Problem

Abacus AI (ChatLLM / RouteLLM) has **no programmatic usage or credit endpoint** — re-verified live this session:

- `describeUser` / `getUser` return account info, **no credit/compute-point field**.
- Every usage-shaped action (`getComputePointUsage`, `getCreditUsage`, `getBillingUsage`, `getOrganizationComputePointUsage`) → **404**.
- `POST routellm.abacus.ai/v1/chat/completions` returns **zero usage/ratelimit headers** (just Envoy/CF/CORS).

The compute-point balance lives **only in the abacus.ai web dashboard**. So — unlike Venice/KIE/fal — we **cannot read Abacus's remaining balance via API**. The only path to a usage number is to **meter our own consumption locally**.

---

## 2. The grounding correction that reshapes this spec

My original brainstorm framed #1 as "meter our token consumption via `provider-usage-tracking`." **Live data says that's the wrong frame.** Querying the actual `model_spend` ledger:

```
provider          calls   tokens        cost_usd
abacus_image        31       0            0.96      ← the ONLY real Abacus usage
(provider='abacus'  0        —            —)        ← ZERO chat rows, ever
```

**In practice, Abacus is used as an image/media provider (`abacus_image`), not a chat provider.** The `case 'abacus'` chat path exists in `resolveProviderClient` but no agent actually chats through it — 0 rows in 70 days. So metering *chat tokens* would meter nothing.

The real Abacus consumption is **image + speech generation**. But — **ARISU review correction, verified in source** — the `$0.96 / 31-call` ledger figure is **Studio-UI-only**. Two distinct paths call Abacus media, and they meter differently:

| Path | Call site | Writes to |
|------|-----------|-----------|
| **Studio `/gen` UI** (manual, human-driven) | `routes.ts:1589` `logSpend({provider:'abacus_image', cost_usd:estUsd})` | `model_spend` (USD estimate) ✅ |
| **Agent tool** (`abacus_image` — the doc-declared *"PRIMARY image generator"*, and `abacus_speech`) | `registry.ts:1561` / `:2043` `logHive('tool_result', …)` only | `hive_mind` (activity feed) — **NOT `model_spend`** ❌ |

So the `model_spend` query would see only the Studio path and miss every agent-invoked call — which, given the "PRIMARY" framing, is plausibly the *majority* of real usage. My original "#1 needs NO new instrumentation" claim was **wrong** — it's true only for the Studio path.

### The finding that makes the fix *better* than an estimate

**Abacus's API returns the actual compute points consumed per call.** `abacus-media.ts:254` reads `resp.usage.compute_points_used` → `media.computePoints` ("Verified live 2026-06-20"), and the agent path *already captures it* into `hive_mind` metadata (`registry.ts:1561`: `{ computePoints: media.computePoints }`). So we don't need a pricing map at all — **we record ground truth**. The only gap is that this real number lands in the ephemeral `hive_mind` activity feed, not the durable `model_spend` billing ledger.

So the honest scope is: **instrument the agent call sites to record the ground-truth `compute_points` into `model_spend`, then sum them over the monthly window against the plan allowance.** Small instrumentation, real numbers, no estimation.

---

## 3. Approach — ranked, with decision

| # | Approach | Verdict |
|---|----------|---------|
| **#1 Local ground-truth metering** | Instrument the agent call sites (`abacus_image`/`abacus_speech`) to `logSpend` the real `media.computePoints` into a new `compute_points` ledger column, then sum over the month. **Records Abacus's actual reported points — not an estimate.** | ✅ **PRIMARY — build this** |
| **#2 Headless dashboard reconciler** | Browserless/Playwright with a stored abacus.ai session reads the *true* remaining compute points off the billing page, periodically, to true-up the estimate. | 🟡 **OPTIONAL Phase 2** — the only source of the authoritative number, but carries the gemini_web cookie-staleness landmine |
| **#3 RouteLLM response headers** | Free metering from `x-ratelimit-*` headers. | ❌ **DEAD** — probed live, no usage headers returned |
| **#4 Tombstone tile** | Static "dashboard-only" + link. | Floor if #1 isn't worth it |

**Decision: build #1 as the primary gauge.** It records Abacus's own reported compute points (ground truth), can't go stale like a cookie, and needs only a thin instrumentation add — not a pricing map. **#2 is an optional Phase-2 reconciler** — deferred, not blocking.

**The honest caveat (must be on the tile):** #1 measures *what we consumed through our tools*, summed from Abacus's per-call figures. It is NOT Abacus's authoritative remaining balance — any out-of-band dashboard usage, or the plan-allowance denominator being wrong, makes it drift. Directionally accurate for "how hard are we burning this month"; the true remaining balance lives in the dashboard until #2 reconciles it.

---

## 4. What already exists (DO NOT rebuild)

| Piece | Location | Reuse |
|-------|----------|-------|
| `model_spend` ledger (provider, model_id, tokens, **cost_usd**, created_at) | `src/db.ts:427` | query source |
| `logSpend()` + `SpendInput` | `src/system/model-spend.ts:23` | **add** `compute_points` to `SpendInput`; call it at the 2 agent sites |
| `resp.usage.compute_points_used` → `media.computePoints` | `src/agent/abacus-media.ts:254` | **the ground-truth source** — pass through to `logSpend` |
| ⚠️ `spendByProvider(hours)` and ALL spend queries | `src/system/model-spend.ts:90-209` | **DO NOT copy as-is** — every one computes cost via a `model_catalog` token-rate JOIN; NONE read the raw `cost_usd`/`compute_points` columns. Those columns are **write-only** in the current codebase. A literal copy → `0` for every 0-token image row. New query must `SUM(compute_points)` directly. |
| `ProviderLimits` / `LimitWindow` types | `src/infra/provider-limits.ts` | fetcher return type |
| `QUOTA_PROVIDERS` registry (`{key,label,color,endpoint,style:'windows'}`) | `src/dashboard/v2/src/page-usage.jsx:60` | tile registration |
| Usage route pattern (`/api/providers/*/usage`) | `src/dashboard/routes.ts:1046-1149` | route template |
| bootstrap `SHARED_* → env` mapping | `src/infra/bootstrap.ts` | (only needed for #2's session cookie, not #1) |

**#1 needs a thin instrumentation add** (2 call sites + 1 migration column) — NOT a pricing map. The compute-point figures already exist in code; we just route them into the durable ledger.

---

## 5. Build order (Phase 1 = #1 metering) — ARISU-corrected sequence

1. **Migration: `compute_points` column on `model_spend`** — one `ALTER TABLE model_spend ADD COLUMN compute_points INTEGER DEFAULT 0`, placed next to the existing `cost_usd` ALTER (`db.ts:752`). Add `compute_points?: number` to `SpendInput` (`model-spend.ts:9`) and to the `logSpend` INSERT.
2. **Instrument the two agent call sites** — at `abacus_image` (`registry.ts:~1561`) and `abacus_speech` (`registry.ts:~2043`), add a `logSpend({ provider: 'abacus_image'|'abacus_speech', model_id: model, compute_points: media.computePoints, agent_id, session_id })` alongside the existing `logHive`. The value is Abacus's **real reported** figure, not an estimate. *(Also pass `compute_points` on the Studio `/gen` path if `media.computePoints` is reachable there, for parity — but that path is generic; if not trivially reachable, leave it on `cost_usd` and note the mixed-unit caveat.)*
3. **NO pricing map.** `abacus-pricing.ts` is **not built** — Abacus returns the actual points. Keep only a tiny **fallback default-points-per-call constant** for any *future* abacus tool someone adds and forgets to instrument (cheap insurance, logged as a warning so the gap is visible), not the primary mechanism.
4. **`src/infra/abacus-usage.ts`** — the fetcher:
   - Query `SELECT SUM(compute_points) FROM model_spend WHERE provider IN ('abacus_image','abacus_speech','abacus') AND created_at >= '<start-of-UTC-month ISO>'`. **`SUM(compute_points)` directly** — do NOT reuse the `spendByProvider` token-rate JOIN (it returns 0 for 0-token image rows — see §4 write-only caveat). Strike `abacus_video` — the tool was **removed** (`registry.ts:1989`; RouteLLM has no video).
   - `pointsUsed = SUM`; window = `{ label:'Compute Points', usedPercent: allowance>0 ? min(100, pointsUsed/allowance*100) : 0, resetAt: <start-of-next-UTC-month>.getTime() }`. **`resetAt` MUST be a unix-ms number** (`LimitWindow.resetAt: number`, `provider-limits.ts:8`) — pass `.getTime()`, not a `Date`/ISO string (matches `venice-usage.ts`).
   - `note`: `"~{pointsUsed} / {allowance} pts this month"` (or `"~{pointsUsed} pts this month · set allowance"` if allowance unknown).
   - 60s cache + fail-soft, mirror `venice-usage.ts`.
5. **Route** `GET /api/providers/abacus/usage` in `routes.ts` (after the fal/venice block) → `fetchAbacusUsage()`.
6. **Tile** — `QUOTA_PROVIDERS` entry `{ key:'abacus', label:'Abacus', color:'#a78bfa', endpoint:'/api/providers/abacus/usage', style:'windows' }`.
7. **Honest labelling** — tile note carries "local meter · not authoritative."
8. *(Phase 2, optional)* **`abacus-reconciler.ts`** — Browserless/Playwright reads the true remaining compute points off the abacus.ai billing page on an interval; writes a `reconciledAt`/`reconciledRemaining` the fetcher blends in. **Fail-soft to "unavailable," never phantom-zero** (gemini_web lesson). Needs a stored abacus.ai session cookie in the broker.

**Data-source note:** the ground-truth points already exist in `hive_mind` (agent path) today — but `hive_mind` is an activity feed pruned on a short window (`session-cleanup`), too ephemeral to back a *monthly* meter. `model_spend` is the durable billing ledger with a longer retention — hence instrument into it rather than query `hive_mind`.

---

## 6. Telemetry / verification

- **After instrumentation**, drive one real `abacus_image` agent call → confirm a `model_spend` row lands with `provider='abacus_image'` and `compute_points = media.computePoints` (non-zero, matching the value simultaneously logged to `hive_mind`).
- **Live-verify `fetchAbacusUsage()`**: `SUM(compute_points)` over the current UTC month returns non-zero; `resetAt` is a unix-ms number equal to next-month boundary; the query does NOT read 0 (the token-JOIN trap guard).
- **Back-check the existing $0.96 figure**: pre-instrumentation, `abacus_image` rows have `compute_points=0` (column didn't exist) — so the meter starts counting from instrumentation forward. Note this on the tile so a low first-day number isn't mistaken for a bug (it's cold-start, not zero usage).

---

## 7. Open questions / risks — reprioritized post-review

1. **🔴 THE load-bearing unknown (ARISU-promoted): monthly allowance + reset day.** The compute-point budget and reset boundary are **plan-specific and NOT obtainable from the API**. Is it calendar-month UTC, or the subscription anniversary day? **The user must supply the allowance number and confirm the reset cadence** — or the tile shows raw points-used with no denominator ("~N pts this month · set allowance"), or #2 scrapes it. This is the one fact that gates the percentage gauge. **Need from user before wiring the denominator.**
2. **✅ RESOLVED — billing granularity.** Was flagged as the big unknown; instrumentation with Abacus's real `compute_points_used` makes it moot for image/speech (we record the actual figure). Only resurfaces if Abacus chat is ever used at volume (then a per-token capture at the chat `logSpend` site is the analog).
3. **Mixed units on the Studio path.** The Studio `/gen` path meters `cost_usd` (USD); the agent path will meter `compute_points`. If the Studio path can't easily reach `media.computePoints`, the ledger holds two units for `abacus_image`. Decision: the fetcher sums `compute_points` only — Studio-path USD rows simply contribute 0 points (undercount) until Studio is also instrumented. Acceptable v1? Recommendation: yes, note it; instrument Studio in a fast-follow.
4. **Cold-start.** Pre-instrumentation rows have `compute_points=0`, so the meter counts forward from deploy. First-day number will be low-but-real, not a bug. Tile note should say "since {deploy date}."
5. **Estimate ≠ authoritative balance.** Even with ground-truth per-call points, out-of-band dashboard usage isn't captured, and the allowance denominator may be stale. Labelled "not authoritative"; #2 (scrape) is the only true-up. Ship #1 now, #2 Phase 2.
6. **Is Abacus chat truly dead, or just idle?** 0 rows in 70 days. If the intent is to *start* using Abacus for chat, add a `compute_points` capture at the chat `logSpend` site too (the response carries `usage.compute_points_used` there as well, presumably — verify). Confirm intent so we don't under-build.

**Implementation-review handoff:** the actual diff (1 migration, 2 `logSpend` call-site edits, the fetcher, route, tile) goes to **A.S.A.G.I or Lucius** for code review — ARISU explicitly scoped round-two to them, not strategy.

---

## 8. Scope boundary

- **Montage / Studio-only?** No — this becomes a *global* Abacus consumption meter, but only for the paths we **instrument** (§5.2: `abacus_image` + `abacus_speech` agent tools; Studio `/gen` as a fast-follow). "Any path that calls an `abacus_*` tool" is only true once each site has a `logSpend` — it is NOT free from the existing ledger. Surfaced in Observability → Usage next to Venice/KIE/fal.
- **Not in scope:** changing how Abacus is invoked, adding Abacus chat routing, or the #2 scraper (Phase 2).
