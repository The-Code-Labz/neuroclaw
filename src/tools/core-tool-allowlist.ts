// Per-agent STATIC core-tool allowlist — the small/local-model switch.
//
// THE PROBLEM THIS SOLVES
// A frontier model with a 1M-token window doesn't notice that ~52 core tool
// schemas (~15.5k tokens, measured on Kuroka) ship upfront on every turn. A
// local model with a 48k window spends ~36% of its entire context on tool
// scaffolding before the conversation starts. Same cost, wildly different
// consequence. Universal installs need a switch; this is it.
//
// WHY STATIC AND NOT RETRIEVAL
// `tool-retrieval` already exists and narrows the set by relevance — but it
// embeds the user's query, and the embeddings config resolves to api.openai.com
// or VoidAI with no local-embedder option. For an owner running a local model
// specifically so their text never leaves the box, shipping every message to a
// cloud embedder is the opposite of the point. A static declaration needs no
// network, cannot leak, cannot miss, and is perfectly predictable.
//
// SAFETY MODEL — capability is never reduced, only upfront payload
//   1. Meta-tools (`search_tools` / `call_tool`) are appended by
//      buildOpenAiTools AFTER core selection, so they always ship. Any tool
//      left out of the allowlist is still REACHABLE, just not pre-loaded. The
//      cost of an omission is one extra turn, not a dead capability.
//   2. `respond` is pinned. An agent that cannot emit its reply is bricked, and
//      that failure is silent and total. No allowlist may remove it.
//   3. Gates still apply downstream — an allowlist is a filter, never an
//      escalation. It can only ever select from what the agent already has.
//   4. FAIL-OPEN on anything malformed. A corrupt JSON row, or an explicitly
//      empty array, resolves to 'default' (today's behavior) rather than to an
//      empty set. Failing closed here would blind an agent with no error
//      anywhere — the exact undiagnosable class we keep paying for.
//
// NULL/absent column ⇒ byte-identical to pre-feature behavior for every
// existing agent. This is non-negotiable: the feature must be invisible until
// an owner opts a specific agent in.

/** Tools no allowlist may drop. `respond` is how an agent delivers its answer;
 *  without it the turn produces nothing and nothing reports why. */
export const PINNED_CORE_TOOLS: ReadonlySet<string> = new Set(['respond']);

export interface CoreToolSelection {
  /** 'default' = registry `core` flag decides (pre-feature behavior).
   *  'allowlist' = only names in `allow` are pre-loaded. */
  mode: 'default' | 'allowlist';
  /** Names to pre-load. Only consulted when mode === 'allowlist'. Always
   *  contains the pinned tools. */
  allow: ReadonlySet<string>;
  /** Why we landed in this mode — surfaced in logs/diagnostics so an owner can
   *  tell "I didn't configure it" apart from "my config was rejected". */
  reason: 'no-allowlist' | 'empty-allowlist' | 'malformed-allowlist' | 'configured';
}

const DEFAULT_SELECTION: CoreToolSelection = Object.freeze({
  mode:   'default',
  allow:  new Set<string>(),
  reason: 'no-allowlist',
});

function defaultWith(reason: CoreToolSelection['reason']): CoreToolSelection {
  return { mode: 'default', allow: new Set<string>(), reason };
}

/** Parse a JSON string[] column into a de-duped name set. Returns null on
 *  anything that isn't a usable array of strings — callers fail open on null.
 *  Non-string members are dropped rather than poisoning the whole row: a
 *  single bad element shouldn't discard an otherwise valid allowlist. */
export function parseToolNameList(raw: string | null | undefined): Set<string> | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(parsed)) return null;
  const names = parsed
    .filter((x): x is string => typeof x === 'string')
    .map(s => s.trim())
    .filter(s => s.length > 0);
  return new Set(names);
}

/**
 * Resolve an agent's core-tool selection from its raw DB columns.
 *
 * `rawExtraCore` (agents.extra_core_tools) keeps its existing meaning —
 * "elevate these too" — and is unioned in. So an agent that sets BOTH gets
 * both, which is the non-surprising reading: every name an owner wrote down
 * appears. The allowlist's job is to replace the registry's `core` DEFAULT,
 * not to override the owner's other explicit declarations.
 *
 * Listing a non-core tool in the allowlist pre-loads it (the allowlist both
 * restricts and elevates). A name that matches no tool is silently inert —
 * it simply never matches, so a typo costs nothing.
 */
export function resolveCoreToolSelection(
  rawAllowlist: string | null | undefined,
  rawExtraCore: string | null | undefined,
): CoreToolSelection {
  if (rawAllowlist === null || rawAllowlist === undefined || String(rawAllowlist).trim() === '') {
    return DEFAULT_SELECTION;
  }

  const listed = parseToolNameList(rawAllowlist);
  // Unparseable: fail open. Better a too-large payload than a silently
  // crippled agent.
  if (listed === null) return defaultWith('malformed-allowlist');
  // Explicitly `[]`. Treated as "not configured", NOT as "strip everything":
  // an empty array is far more likely a serialization artifact or a cleared
  // form field than a deliberate request for a tool-less agent.
  if (listed.size === 0) return defaultWith('empty-allowlist');

  const allow = new Set<string>(listed);
  for (const name of parseToolNameList(rawExtraCore) ?? []) allow.add(name);
  for (const name of PINNED_CORE_TOOLS) allow.add(name);

  return { mode: 'allowlist', allow, reason: 'configured' };
}

/**
 * Should this tool be pre-loaded in the upfront payload?
 *
 * `isCore` is the registry's own `core` flag; `isExtraCore` is membership in
 * agents.extra_core_tools. Gate filtering is the CALLER's job and happens
 * independently — this answers selection only, so it can never widen access.
 */
export function isCoreToolIncluded(
  name: string,
  isCore: boolean,
  isExtraCore: boolean,
  sel: CoreToolSelection,
): boolean {
  if (sel.mode === 'default') return isCore || isExtraCore;
  return sel.allow.has(name);
}
