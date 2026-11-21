/**
 * kev4b-tool-rerank.ts — Kev-4B tool-shortlist assist (Feature 2 of the v3 spec,
 * Notepad `dc6a0090` + `§12` correction).
 *
 * Seam: inside `handleSearchTools`, between `.sort()` and `.slice(0, limit)`.
 * The lexical scorer in meta-tools.ts has already produced a deterministic,
 * score-then-name-sorted candidate list; this module may REORDER that list by
 * promoting one entry to the front, never introduce a candidate the lexical
 * scorer did not already surface and never change what set of names the agent
 * actually receives. A re-rank cannot execute anything, so unlike the (cut)
 * retry-vs-escalate feature this needs no deny-list adapter.
 *
 * ── Why promote instead of asking for a full ranking ────────────────────────
 *
 * `askChoice` answers a single `choice` question with a probability vector
 * over the offered options — it has no "rank all N" mode. So the only
 * operation Kev-4B can perform here is "which one of these is the best match",
 * and the only safe way to apply that is to move its pick to position 0 when
 * the margin gate clears. Everything else keeps its lexical order.
 *
 * ── Why the menu is clamped to `limit`, not just KEV4B_MAX_OPTIONS ─────────
 *
 * Oracle's merged-code stress test (2026-11-20) caught a composition bug: the
 * menu was built from `results.slice(0, KEV4B_MAX_OPTIONS)` regardless of the
 * caller's `limit`. At `limit < KEV4B_MAX_OPTIONS` (any value under 10 — the
 * common case, default is 10 but agents may ask for fewer), a decisive pick at
 * lexical index 7 could be promoted to position 0 and EVICT the true lexical
 * #`limit` from the output while INTRODUCING a tool the agent would never have
 * seen. That is "Kev-4B replaces top-1 from a pool of 10," not "reorder the
 * shortlist" — a materially larger delegation than the spec authorized, and
 * structurally the same shape as the `router.ts` tail-drop this file exists to
 * avoid (silently changing output membership). Clamping the menu window to
 * `Math.min(KEV4B_MAX_OPTIONS, limit)` makes promotion provably incapable of
 * changing output membership — only order — which is what every docblock and
 * test here claims.
 *
 * ── The menu-fit bug this file must NOT reintroduce ─────────────────────────
 *
 * `router.ts`'s `tryKev4bRoute` fits an over-budget menu to
 * `KEV4B_MAX_OPTIONS_TOKENS` by dropping from the tail (`menu.slice(0, -1)`).
 * Oracle's v3 stress test found that policy produces an alphabetical tiebreak
 * that silently removed the CORRECT tool from a real query's menu once ported
 * naively. Feature 2 has no excuse to drop anything — the menu here is already
 * <= KEV4B_MAX_OPTIONS by construction — so this module shrinks DESCRIPTION
 * LENGTH to fit the token budget and never drops a candidate. If even the
 * floor description length doesn't fit, it skips Kev-4B entirely for this
 * call (falls through to the existing lexical order) rather than drop anyone.
 *
 * ── Concurrency ──────────────────────────────────────────────────────────────
 *
 * Stress test found a latency cliff that is menu-size dependent (5-6 concurrent
 * callers at ~300-token menus, 7-8 at ~150-token menus) — margin/correctness
 * held at every load level tested, only p99 latency degraded. A semaphore of 4
 * scoped to this call site keeps real traffic (777 search_tools calls / 14
 * days, peak 2/sec) well clear of that cliff without touching any other
 * Kev-4B call site (router.ts's semaphore, if it ever gets one, is a separate
 * decision for a separate call site — flagged as a follow-up).
 *
 * ── Every skip reason is logged, on purpose (2026-11-20 review, blocker 1) ──
 *
 * `askChoice`'s own per-skip logs are at debug, off in production, and this is
 * the THIRD call site to independently rediscover the same measurement-theater
 * failure `kev-type-classifier.ts` named on 2026-11-19: every failure mode —
 * disabled, timeout, HTTP error, malformed body, over-budget, off-menu — was
 * collapsing into the same silent null as "Kev agreed", which makes a dead lane
 * and unanimous lexical agreement indistinguishable in the telemetry §12's
 * pilot depends on. `onSkip` is wired below and every outcome (decisive,
 * abstain, no-opinion, breaker-open) is logged at INFO with the query attached,
 * mirroring `classifyMemoryType`'s shape exactly — copy that call site, don't
 * re-derive it a fourth time.
 *
 * ── Breaker (2026-11-20 review, should-fix 5) ───────────────────────────────
 *
 * `askChoice`'s timeout is 3s. With no breaker, a hung box means every
 * `search_tools` call pays 3s on the agent's critical path, and the 5th-8th
 * concurrent caller (bounded by the semaphore above) pays up to 6s queued
 * behind it. A small in-memory consecutive-failure breaker, scoped to this
 * call site only, turns a degraded box from "3-6s per call forever" into "3-6s
 * for 3 calls, then 0 for 30s". It trips only on TRANSIENT_FAILURE_REASONS
 * (timeout/transport-error/http-error — signals about the box, not about the
 * query), never on config/shape skips like `disabled` or `over-token-budget`,
 * which say nothing about availability and would otherwise cause one
 * oversized query to trip the breaker for every unrelated query that follows.
 */

import { askChoice, isKev4bEnabled, KEV4B_MAX_OPTIONS, KEV4B_MAX_OPTIONS_TOKENS, optionsTokenCost } from '../system/kev4b-client';
import { Semaphore } from '../utils/semaphore';
import { logger } from '../utils/logger';

export interface SearchToolCandidate {
  name: string;
  description: string;
  score: number;
}

/** Scoped to THIS call site only. See docblock. */
const KEV4B_SEARCH_TOOLS_SEMAPHORE = new Semaphore(4);

/** Starting per-option description cap, same order of magnitude as router-shortlist.ts's MENU_DESCRIPTION_CHARS. */
const INITIAL_DESCRIPTION_CHARS = 110;
/** Floor below which shrinking stops being worth it — just skip Kev-4B instead of sending noise. */
const MIN_DESCRIPTION_CHARS = 20;
const SHRINK_STEP_CHARS = 15;

// ── breaker state — in-memory, per-process, scoped to this call site only ──
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 30_000;
/** Box-health signals. Config/shape skip reasons (disabled, over-budget, off-menu, no-margin, too-few-options) are deliberately excluded — they say nothing about whether bumblebee is up. */
const TRANSIENT_FAILURE_REASONS = new Set(['timeout', 'transport-error', 'http-error']);

let consecutiveTransientFailures = 0;
let breakerOpenUntil = 0;

function breakerIsOpen(): boolean {
  return Date.now() < breakerOpenUntil;
}

/** Called with the skip reason (or undefined on a real answer) after every askChoice call. */
function recordOutcome(skipReason: string | undefined): void {
  if (skipReason && TRANSIENT_FAILURE_REASONS.has(skipReason)) {
    consecutiveTransientFailures += 1;
    if (consecutiveTransientFailures >= BREAKER_THRESHOLD) {
      breakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
      consecutiveTransientFailures = 0; // acted on the signal; start counting fresh after cooldown
    }
  } else {
    consecutiveTransientFailures = 0;
  }
}

/** Test-only: the breaker is module-level state and must not leak between test files/cases. */
export function _resetKev4bRerankBreakerForTest(): void {
  consecutiveTransientFailures = 0;
  breakerOpenUntil = 0;
}

function truncate(description: string, maxChars: number): string {
  const d = description.trim() || 'No description';
  return d.length > maxChars ? `${d.slice(0, Math.max(0, maxChars - 3))}...` : d;
}

/**
 * Build a Kev-4B criteria map that fits `KEV4B_MAX_OPTIONS_TOKENS` by shrinking
 * description length only. Returns null if even the floor length doesn't fit —
 * callers must treat that as "skip, do not ask", never as "drop a candidate".
 * Returns the `descriptionChars` it settled on so callers can log it — a menu
 * shrunk all the way to the floor is a materially weaker ask than one sent at
 * full length, and the pilot can't tell "Kev doesn't know" from "we starved it
 * to 20 chars" without that number.
 */
function fitMenu(
  state: string,
  instructions: string,
  menu: SearchToolCandidate[],
): { criteria: Record<string, string>; descriptionChars: number } | null {
  for (let chars = INITIAL_DESCRIPTION_CHARS; chars >= MIN_DESCRIPTION_CHARS; chars -= SHRINK_STEP_CHARS) {
    const criteria: Record<string, string> = {};
    for (const c of menu) criteria[c.name] = truncate(c.description, chars);
    if (optionsTokenCost(state, instructions, criteria) <= KEV4B_MAX_OPTIONS_TOKENS) {
      return { criteria, descriptionChars: chars };
    }
  }
  return null;
}

/**
 * Pre-constrain the lexically-sorted `search_tools` shortlist: ask Kev-4B
 * which of the already-deterministic top candidates best matches the query,
 * and promote it to the front when the margin gate clears. No-op (returns
 * `results` unchanged) when Kev-4B is disabled, the breaker is open, there are
 * fewer than two candidates, the model is unavailable, the pick is off-menu, or
 * the answer is not decisive.
 *
 * `limit` MUST be the same limit the caller is about to `.slice(0, limit)`
 * with — the menu window is clamped to it so a promotion can only reorder the
 * candidates the agent was already going to see, never pull one in from
 * outside that window. See the composition-bug docblock above.
 */
export async function rerankSearchResults(
  query: string,
  results: SearchToolCandidate[],
  limit: number,
): Promise<SearchToolCandidate[]> {
  if (!isKev4bEnabled() || results.length < 2) return results;

  if (breakerIsOpen()) {
    logger.info('search_tools: kev4b no opinion', { reason: 'breaker-open', query });
    return results;
  }

  // The menu window is the top of the already lexically-sorted list, clamped
  // to BOTH the model's hard option-count ceiling AND the caller's `limit` —
  // promotion can only reorder candidates the agent was already going to
  // receive, never introduce one from outside that window (see docblock).
  const windowSize = Math.max(0, Math.min(KEV4B_MAX_OPTIONS, limit));
  const menu = results.slice(0, windowSize);
  if (menu.length < 2) return results;

  const state = `Agent tool search query: ${query}`;
  const instructions = 'Which tool is the single best match for this search query?';

  const fit = fitMenu(state, instructions, menu);
  if (!fit) {
    logger.info('search_tools: kev4b no opinion', {
      reason: 'menu-does-not-fit-budget', query, menuSize: menu.length,
    });
    return results;
  }
  const { criteria, descriptionChars } = fit;

  let skipReason: string | undefined;
  let skipDetail: Record<string, unknown> | undefined;
  const permit = await KEV4B_SEARCH_TOOLS_SEMAPHORE.acquire();
  let answer;
  try {
    answer = await askChoice(state, instructions, criteria, {
      label:  'tool_pick',
      onSkip: (reason, detail) => { skipReason = reason; skipDetail = detail; },
    });
  } finally {
    permit.release();
  }
  recordOutcome(answer ? undefined : skipReason);

  if (!answer) {
    // Mirrors classifyMemoryType's reference shape exactly (2026-11-19 review
    // finding, re-triggered here as blocker 1 on 2026-11-20): every failure
    // mode is logged at INFO with the reason attached, so "the lane is dead"
    // is never indistinguishable from "lexical was already right".
    logger.info('search_tools: kev4b no opinion', {
      reason: skipReason ?? 'unknown', ...(skipDetail ?? {}), query,
    });
    return results;
  }

  const lexicalFirst = results[0]?.name;
  if (!answer.decisive) {
    // §12's primary pilot metric also needs the abstain population: the
    // lexical-first entry these cases fall back to, so a later pass can see
    // whether it was actually fine (as both measured abstain cases were) or
    // leaving a real error on the table. Moved to INFO (was debug) per the
    // same blocker-1 reasoning above — an abstain is a real outcome, not noise.
    logger.info('search_tools: kev4b below margin gate, keeping lexical order', {
      query,
      margin: Number(answer.margin.toFixed(4)),
      kevTopPick: answer.choice,
      lexicalFirst,
      descriptionChars,
    });
    return results;
  }

  const pickIdx = menu.findIndex(r => r.name === answer!.choice);
  // §12's primary pilot metric: how often the rerank actually changes the top
  // entry vs. agreeing with the naive lexical-first pick. Logged on EVERY
  // decisive answer (pickIdx === 0 included), not only when it fires, because
  // "agrees with lexical" is itself a data point the pilot must reproduce —
  // the measured split is 1-of-4 agree / 3-of-4 promote, not the reverse.
  logger.info('search_tools: kev4b rerank', {
    query,
    pick: answer.choice,
    lexicalIndex: pickIdx,
    lexicalFirst,
    promoted: pickIdx > 0,
    margin: Number(answer.margin.toFixed(4)),
    descriptionChars,
    windowSize,
  });

  // `askChoice` already validates the choice is one of the offered keys
  // (`criteria`, built from `menu`), so pickIdx === -1 against `menu` here is
  // unreachable — kept as defense-in-depth, matching the classifier's identical
  // guard, not because it is expected to fire.
  if (pickIdx <= 0) return results; // unreachable off-menu, or already first: no-op either way

  const picked = menu[pickIdx];
  const rest = [...results.slice(0, pickIdx), ...results.slice(pickIdx + 1)];
  return [picked, ...rest];
}
