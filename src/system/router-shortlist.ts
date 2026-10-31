/**
 * router-shortlist.ts — Deterministic pre-filter from the full roster down to a
 * candidate set small enough for Kev-4B to actually read.
 *
 * ── Why a shortlist is mandatory, not an optimisation ───────────────────────
 *
 * `classifyRoute` is called with every active agent (~85 today, and the roster
 * only grows — the user has an explicit standing preference against hard-coded
 * agent lists for this reason). Kev-4B runs at `-ub 384` on a GTX 1060 it shares
 * with Kokoro, and that batch size is a hard ceiling, not a default: `-ub 512`
 * was measured to OOM the card's other tenant. Measured on the live endpoint:
 * 13 options answered at 365 input tokens, 16 returned HTTP 400. A full roster
 * dump is not slow, it is a guaranteed 400.
 *
 * ── The hazard this module introduces, and how it is contained ─────────────
 *
 * Any pre-filter has a recall ceiling: if the right agent is not in the
 * shortlist, Kev-4B cannot pick it — and because a wrong-but-isolated option can
 * still produce a wide margin, the margin gate would happily auto-execute a
 * confidently wrong route. The gate protects against ambiguity, not against
 * being handed the wrong menu.
 *
 * Containment is two conditions, not a cleverer scorer:
 *
 *   1. ZERO lexical signal -> refuse outright (return []). The caller must treat
 *      [] as "do not consult Kev-4B". With no signal any menu is arbitrary, and
 *      a decisive answer over an arbitrary menu is noise wearing a high margin.
 *      Messages like "can you help me with my project" need a model that can
 *      read the whole roster, so they go to the cloud classifier untouched.
 *   2. The caller must additionally require that the agent Kev-4B PICKS carried
 *      non-zero signal (`score > 0`). Padding (below) puts zero-signal agents on
 *      the menu as contrast material; this invariant means the model may only
 *      CONFIRM a candidate the message actually pointed at, never elevate a
 *      distractor. See `tryKev4bRoute` in router.ts.
 *
 * ── Why the menu is padded, and why the first design was wrong ─────────────
 *
 * The original rule here required TWO signal-carrying candidates before asking
 * Kev-4B. Measured against a realistic 20-agent roster it fired on 0 of 6 live
 * messages, because the roster is composed of deliberately DISJOINT specialists:
 * normally exactly one agent matches lexically. That rule therefore consulted
 * the model only when two or more specialists overlapped — precisely the
 * ambiguous case it cannot separate (the one live hit, two container
 * specialists, returned a 0.022 margin and correctly deferred to cloud). It was
 * a gate that fired only when it was useless, and because the failure mode is a
 * silent fall-through, it would have read as "enabled, mysteriously never used".
 *
 * So: one signal is enough to ASK, the menu is padded to MIN_MENU so a margin
 * can exist at all, and safety comes from condition 2 above rather than from
 * refusing to ask.
 *
 * Scoring is pure lexical overlap on purpose: no model call, no network, fully
 * deterministic, and trivially reviewable. A semantic shortlister would be a
 * second opaque ranking stage in front of the one we are already gating, with
 * its own failure modes and no margin to gate IT on.
 */

import { type AgentRecord } from '../db';
import { formatAgentCapabilities } from './agent-caps-format';

/** Words carrying no routing signal. Kept small — this is a scorer, not an NLP stack. */
const STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'this', 'that', 'these', 'those',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it', 'its', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'do', 'does', 'did', 'can', 'could', 'will', 'would', 'should',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'from', 'by', 'about', 'into', 'up',
  'please', 'help', 'need', 'want', 'get', 'got', 'make', 'let', 'have', 'has',
  'what', 'when', 'where', 'who', 'how', 'why', 'which', 'some', 'any', 'all',
  'now', 'just', 'also', 'not', 'no', 'yes', 'here', 'there', 'thing', 'things',
  'project', 'task', 'work', 'look', 'see', 'check', 'fix', 'run', 'use',
]);

/**
 * Crude singular-isation. Not linguistics — just enough that "container" and
 * "containers" are the same term.
 *
 * This matters more than it looks. Exact-token matching made a message about a
 * "container" miss an agent described as handling "containers", which dropped
 * that agent's score to zero; with too few scoring candidates the shortlister
 * refuses, so EVERY such message fell through to cloud. The fast lane would
 * have read as "enabled but mysteriously unused" rather than as broken — a
 * silent no-op is the worst failure mode available here, because nothing alerts.
 *
 * Applied identically to both sides, so correctness only needs the mapping to be
 * consistent, not correct English ("status" -> "statu" is harmless).
 */
function stem(t: string): string {
  if (t.length <= 3) return t;
  if (t.endsWith('ies')) return `${t.slice(0, -3)}y`;
  if (t.endsWith('es'))  return t.slice(0, -2);
  if (t.endsWith('s'))   return t.slice(0, -1);
  return t;
}

function terms(input: string): string[] {
  return input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(t => t.toLowerCase())
    .filter(t => t.length > 2 && !STOPWORDS.has(t))
    .map(stem);
}

/**
 * Smallest menu we will send. Two is the arithmetic minimum for a margin, but a
 * 2-option menu makes the margin hypersensitive to a single distractor, so we
 * ask for a little contrast. Kept well under the measured 13-option ceiling.
 */
const MIN_MENU = 4;

export interface ShortlistEntry {
  agent: AgentRecord;
  score: number;
}

/**
 * Score every candidate by lexical overlap against the message and return the
 * best `limit`, highest first.
 *
 * Returns [] when fewer than two candidates have a non-zero score — see the
 * docblock. Callers MUST treat [] as "skip Kev-4B", not as "no candidates".
 */
export function shortlistCandidates(
  message: string,
  candidates: AgentRecord[],
  limit: number,
): ShortlistEntry[] {
  const messageTerms = new Set(terms(message));
  if (messageTerms.size === 0 || candidates.length === 0) return [];

  const scored: ShortlistEntry[] = candidates.map(agent => {
    const haystack = [
      agent.name,
      agent.description ?? '',
      formatAgentCapabilities(agent.capabilities),
    ].join(' ');

    const agentTerms = new Set(terms(haystack));
    let score = 0;
    for (const term of messageTerms) {
      if (agentTerms.has(term)) score += 1;
    }
    // A direct name hit is worth more than an incidental description overlap.
    if (terms(agent.name).some(t => messageTerms.has(t))) score += 3;

    return { agent, score };
  });

  const signal = scored.filter(s => s.score > 0);
  // The refusal condition: NO signal at all means any menu would be arbitrary.
  if (signal.length === 0) return [];

  // Sort by score, then by name — a stable, reproducible order so the same
  // message yields the same menu across calls and across processes.
  signal.sort((a, b) => (b.score - a.score) || a.agent.name.localeCompare(b.agent.name));

  const menu = signal.slice(0, limit);
  if (menu.length >= MIN_MENU || menu.length >= limit) return menu;

  // Pad with zero-signal agents purely as contrast, so a top-2 margin exists.
  // All padding candidates are tied at score 0, so "best" is meaningless and we
  // order by name — arbitrary but deterministic, which is what matters for
  // reproducibility. These can never WIN: the caller rejects a pick whose score
  // is 0.
  const padding = scored
    .filter(s => s.score === 0)
    .sort((a, b) => a.agent.name.localeCompare(b.agent.name))
    .slice(0, Math.min(MIN_MENU, limit) - menu.length);

  return [...menu, ...padding];
}

/**
 * Per-option character cap. ~110 chars ≈ 28 tokens, so a full 10-option menu
 * lands near 280 tokens and leaves room for the user message inside the 360
 * budget. Not env-tunable on purpose: it is one half of a measured hardware
 * limit, and the other half (KEV4B_MAX_OPTIONS_TOKENS) is enforced regardless.
 */
const MENU_DESCRIPTION_CHARS = 110;

/**
 * Render ONE option's description for the Kev-4B menu.
 *
 * ── Why this is not just `description + capabilities` ───────────────────────
 *
 * The obvious rendering — full description plus the formatted capability list,
 * i.e. exactly what the cloud classifier receives — does not fit. Measured
 * against the live 86-agent roster on 9 realistic messages, that rendering
 * produced menus of 317-865 tokens against a hard ~384-token server ceiling, so
 * `askChoice` rejected 6 of 9 on budget and the fast lane fired exactly once
 * (and only because those agents happened to have terse descriptions).
 *
 * That is the failure mode this feature's own docblocks warn about twice —
 * "enabled but mysteriously never used" — reintroduced one layer up, in the
 * presentation step rather than in the gate. The capacity constants were
 * validated against synthetic 5-word descriptions; real records are 10-20x that.
 *
 * ── What is dropped, and the evidence that it is safe to drop ───────────────
 *
 * Dropped: the capability list (the dominant cost) and every sentence after the
 * first. This IS information loss, so it was verified empirically rather than
 * assumed — same 9 messages, live endpoint, compressed menus of 84-172 tokens:
 *
 *   fired on 4/9, 4 correct, 0 incorrect
 *   deferred 5/9 to cloud, and in 4 of those 5 the model's top pick was still
 *     the right agent, merely under the 0.5 margin
 *
 * So compression costs recall (some correct picks fall under the gate and go to
 * cloud) and cost no precision on this sample. That is the right direction for a
 * fail-open optimisation: a deferral is a cloud call we were already making,
 * whereas a confident wrong pick is a misrouted conversation.
 *
 * Keep this terse. Spending tokens here does not buy accuracy, it buys 400s.
 */
export function describeForMenu(agent: AgentRecord): string {
  const description = (agent.description ?? '').trim();
  if (!description) return 'No description';
  // First sentence only: agent descriptions lead with the role and follow with
  // scope/caveats, so the opening sentence carries nearly all routing signal.
  const [first] = description.split(/(?<=[.!?])\s/);
  const lead = (first || description).trim();
  return lead.length > MENU_DESCRIPTION_CHARS
    ? `${lead.slice(0, MENU_DESCRIPTION_CHARS - 3)}...`
    : lead;
}
