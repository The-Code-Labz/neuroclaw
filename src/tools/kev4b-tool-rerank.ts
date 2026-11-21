/**
 * kev4b-tool-rerank.ts — Kev-4B tool-shortlist assist (Feature 2 of the v3 spec,
 * Notepad `dc6a0090` + `§12` correction).
 *
 * Seam: inside `handleSearchTools`, between `.sort()` and `.slice()`. The
 * lexical scorer in meta-tools.ts has already produced a deterministic,
 * score-then-name-sorted candidate list; this module may REORDER that list by
 * promoting one entry to the front, never introduce a candidate the lexical
 * scorer did not already surface. A re-rank cannot execute anything, so unlike
 * the (cut) retry-vs-escalate feature this needs no deny-list adapter.
 *
 * ── Why promote instead of asking for a full ranking ────────────────────────
 *
 * `askChoice` answers a single `choice` question with a probability vector
 * over the offered options — it has no "rank all N" mode. So the only
 * operation Kev-4B can perform here is "which one of these is the best match",
 * and the only safe way to apply that is to move its pick to position 0 when
 * the margin gate clears. Everything else keeps its lexical order.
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
 * decision for a separate call site).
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

function truncate(description: string, maxChars: number): string {
  const d = description.trim() || 'No description';
  return d.length > maxChars ? `${d.slice(0, Math.max(0, maxChars - 3))}...` : d;
}

/**
 * Build a Kev-4B criteria map that fits `KEV4B_MAX_OPTIONS_TOKENS` by shrinking
 * description length only. Returns null if even the floor length doesn't fit —
 * callers must treat that as "skip, do not ask", never as "drop a candidate".
 */
function fitMenu(
  state: string,
  instructions: string,
  menu: SearchToolCandidate[],
): Record<string, string> | null {
  for (let chars = INITIAL_DESCRIPTION_CHARS; chars >= MIN_DESCRIPTION_CHARS; chars -= SHRINK_STEP_CHARS) {
    const criteria: Record<string, string> = {};
    for (const c of menu) criteria[c.name] = truncate(c.description, chars);
    if (optionsTokenCost(state, instructions, criteria) <= KEV4B_MAX_OPTIONS_TOKENS) return criteria;
  }
  return null;
}

/**
 * Pre-constrain the lexically-sorted `search_tools` shortlist: ask Kev-4B
 * which of the already-deterministic top candidates best matches the query,
 * and promote it to the front when the margin gate clears. No-op (returns
 * `results` unchanged, same reference identity where nothing changes) when
 * Kev-4B is disabled, there are fewer than two candidates, the model is
 * unavailable, the pick is off-menu, or the answer is not decisive.
 */
export async function rerankSearchResults(
  query: string,
  results: SearchToolCandidate[],
): Promise<SearchToolCandidate[]> {
  if (!isKev4bEnabled() || results.length < 2) return results;

  // The menu is capped to KEV4B_MAX_OPTIONS by taking the TOP of the already
  // lexically-sorted list — this is the deterministic shortlist Kev-4B is
  // allowed to pick/reorder within, per spec. Candidates beyond this cap are
  // untouched and keep their lexical position.
  const menu = results.slice(0, KEV4B_MAX_OPTIONS);
  const state = `Agent tool search query: ${query}`;
  const instructions = 'Which tool is the single best match for this search query?';

  const criteria = fitMenu(state, instructions, menu);
  if (!criteria) {
    logger.debug('search_tools: kev4b menu does not fit token budget even at floor description length, skipping rerank', {
      query,
      menuSize: menu.length,
    });
    return results;
  }

  const permit = await KEV4B_SEARCH_TOOLS_SEMAPHORE.acquire();
  let answer;
  try {
    answer = await askChoice(state, instructions, criteria, { label: 'tool_pick' });
  } finally {
    permit.release();
  }
  if (!answer) return results;

  const lexicalFirst = results[0]?.name;
  if (!answer.decisive) {
    // §12's primary pilot metric also needs the abstain population: the
    // lexical-first entry these cases fall back to, so a later pass can see
    // whether it was actually fine (as both measured abstain cases were) or
    // leaving a real error on the table.
    logger.debug('search_tools: kev4b below margin gate, keeping lexical order', {
      query,
      margin: Number(answer.margin.toFixed(4)),
      kevTopPick: answer.choice,
      lexicalFirst,
    });
    return results;
  }

  const pickIdx = results.findIndex(r => r.name === answer!.choice);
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
  });

  if (pickIdx <= 0) return results; // off-menu (-1) or already first (0): no-op either way

  const picked = results[pickIdx];
  const rest = [...results.slice(0, pickIdx), ...results.slice(pickIdx + 1)];
  return [picked, ...rest];
}
