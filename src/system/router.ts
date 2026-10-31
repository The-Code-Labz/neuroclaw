import { getClient } from '../agent/openai-client';
import { config } from '../config';
import { type AgentRecord } from '../db';
import { logger } from '../utils/logger';
import { formatAgentCapabilities } from './agent-caps-format';
import { askChoice, isKev4bEnabled, KEV4B_MAX_OPTIONS, KEV4B_MAX_OPTIONS_TOKENS, optionsTokenCost } from './kev4b-client';
import { getLangfuse, estimateTokens } from './langfuse';
import { describeForMenu, shortlistCandidates } from './router-shortlist';

export interface RouteDecision {
  agent:      AgentRecord;
  confidence: number;
  reason:     string;
  /**
   * Which classifier produced this. Optional for backward compatibility.
   *
   * Load-bearing for telemetry rather than control flow: `confidence` means two
   * different things per source — a cloud LLM's self-reported 0..1 confidence,
   * or Kev-4B's computed top-2 probability margin. Those are not the same scale
   * and must not be averaged, compared, or alerted on as one series. Callers
   * currently only log the number (none re-threshold it), so this field exists
   * so the dashboard can keep the two populations apart.
   */
  source?:    'kev4b' | 'cloud';
}

/**
 * Kev-4B fast lane: ask the local System One model first.
 *
 * Returns a decision ONLY when the local model is both available and decisive
 * (top-2 probability margin >= 0.5, the floor cross-validated on two
 * independent datasets). Every other outcome returns null, which means "fall
 * through to the cloud classifier below" — the pre-existing behaviour.
 *
 * Routing/agent-selection is one of the three decision classes measured at 100%
 * accuracy above that margin, which is why this lane may auto-execute rather
 * than merely advise. Diff-triviality and failure-severity are NOT in that set
 * and are deliberately absent from this file; see `kev4b-denylist.ts`.
 *
 * Fail-open is the correct posture here and only here: the model is one local
 * box sharing a GTX 1060 with Kokoro, so unavailability is routine, and the cost
 * of falling through is a cloud call we were already making last week.
 */
async function tryKev4bRoute(
  message: string,
  candidates: AgentRecord[],
): Promise<RouteDecision | null> {
  if (!isKev4bEnabled()) return null;

  // The roster (~85 active agents) cannot be sent: 16 options already returns
  // HTTP 400 at the box's hard `-ub 384` ceiling. Shortlist first, always.
  const shortlist = shortlistCandidates(message, candidates, KEV4B_MAX_OPTIONS);

  // Empty means the shortlister REFUSED — no candidate had any lexical signal,
  // so any menu it built would be arbitrary. A wide margin over an arbitrary
  // menu is confidently wrong, not confidently right, so these go to the cloud
  // classifier which can read the entire roster.
  if (shortlist.length < 2) {
    logger.debug('router: kev4b skipped, shortlist not informative', { candidates: candidates.length });
    return null;
  }

  // Pre-fit the menu to the token budget using the client's own arithmetic.
  //
  // `askChoice` already refuses an over-budget menu, but refusing is a silent
  // null — so without this step a verbose roster produces a fast lane that is
  // enabled and never fires. Measured: the full cloud-classifier rendering of
  // real agent records blew the budget on 6 of 9 realistic messages.
  //
  // Shrinking drops from the TAIL, which is lowest-scored first (the shortlist
  // is sorted by score), so the agents the message actually pointed at are the
  // last to go and the zero-signal padding is the first.
  const state = `User message: ${message}`;
  const instructions = 'Which agent is best suited to handle this message?';

  let menu = shortlist;
  let criteria: Record<string, string> = {};
  for (;;) {
    criteria = {};
    for (const { agent } of menu) criteria[agent.name] = describeForMenu(agent);
    if (optionsTokenCost(state, instructions, criteria) <= KEV4B_MAX_OPTIONS_TOKENS) break;
    // Two options is the arithmetic floor for a margin. Below that there is no
    // decision to gate, so stop rather than send a menu that cannot be judged.
    if (menu.length <= 2) {
      logger.debug('router: kev4b menu cannot fit the token budget, escalating to cloud', {
        shortlist: shortlist.length,
        tokens:    optionsTokenCost(state, instructions, criteria),
        budget:    KEV4B_MAX_OPTIONS_TOKENS,
      });
      return null;
    }
    menu = menu.slice(0, -1);
  }

  const answer = await askChoice(state, instructions, criteria, { label: 'route' });
  if (!answer) return null;

  if (!answer.decisive) {
    logger.debug('router: kev4b below margin gate, escalating to cloud', {
      choice: answer.choice,
      margin: Number(answer.margin.toFixed(4)),
    });
    return null;
  }

  // Re-resolve against the menu we actually offered — `menu`, not `shortlist`,
  // because budget-fitting above may have dropped entries. `askChoice` already
  // rejects off-menu names; this maps the name back to the record without
  // trusting string equality against the full roster.
  const entry = menu.find(s => s.agent.name === answer.choice);
  if (!entry) return null;

  // The menu is padded with zero-signal agents so a margin can exist at all
  // (see router-shortlist.ts). They are CONTRAST, not candidates: Kev-4B may
  // confirm an agent the message actually pointed at, never promote a
  // distractor it was shown for comparison. Without this check, padding would
  // turn into a way to auto-route to an alphabetically-early bystander with a
  // reassuringly wide margin.
  if (entry.score <= 0) {
    logger.debug('router: kev4b picked a zero-signal distractor, escalating to cloud', {
      choice: answer.choice,
      margin: Number(answer.margin.toFixed(4)),
    });
    return null;
  }

  const matched = entry.agent;

  logger.info('router: classified locally (kev4b)', {
    to:        matched.name,
    margin:    Number(answer.margin.toFixed(4)),
    shortlist: shortlist.length,
    // Logged separately from `shortlist` so budget-driven shrinkage is visible
    // in prod: menu << shortlist means the roster's descriptions are crowding
    // real candidates off the menu, which degrades recall silently otherwise.
    menu:      menu.length,
  });

  return {
    agent:      matched,
    confidence: answer.margin,
    reason:     `local System One pick, top-2 margin ${answer.margin.toFixed(2)} over ${shortlist.length} shortlisted agents`,
    source:     'kev4b',
  };
}

/**
 * Calls the LLM to classify which agent best fits the message.
 * Returns null if routing is disabled, confidence is below threshold, or parsing fails.
 *
 * Tries the local Kev-4B fast lane first (see `tryKev4bRoute`); falls through to
 * the cloud classifier whenever the local model is unavailable, inapplicable, or
 * not decisive enough to act on.
 */
export async function classifyRoute(
  message: string,
  candidates: AgentRecord[],
): Promise<RouteDecision | null> {
  if (!config.routing.enabled || candidates.length === 0) return null;

  const localDecision = await tryKev4bRoute(message, candidates);
  if (localDecision) return localDecision;

  const agentList = candidates.map(a => {
    return `- ${a.name}: ${a.description ?? 'No description'} [capabilities: ${formatAgentCapabilities(a.capabilities)}]`;
  }).join('\n');

  const systemPrompt =
    'You are a message routing classifier.\n' +
    'Given a user message and a list of agents, decide which agent is best suited to handle it.\n' +
    'Output ONLY strict JSON with no markdown, no code fences:\n' +
    '{"agentName":"<exact agent name>","confidence":<0.0-1.0>,"reason":"<one-line reason>"}';

  const userPrompt = `Agents:\n${agentList}\n\nUser message: ${message}`;

  const lf = getLangfuse();
  const routerStart = Date.now();
  
  try {
    const model = config.routing.model ?? config.voidai.model;
    const messages = [
      { role: 'system' as const, content: systemPrompt },
      { role: 'user' as const,   content: userPrompt },
    ];
    
    const response = await getClient().chat.completions.create({
      model,
      messages,
      temperature: 0,
      max_tokens:  120,
      stream:      false,
    });

    const raw = (response as { choices: Array<{ message: { content: string | null } }> })
      .choices[0]?.message?.content?.trim() ?? '';

    // Strip possible markdown code fences from models that ignore instructions
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    const parsed = JSON.parse(cleaned) as { agentName: string; confidence: number; reason: string };

    const matched = candidates.find(a => a.name.toLowerCase() === (parsed.agentName ?? '').toLowerCase());
    if (!matched) {
      logger.debug('router: agent name not in candidates', { agentName: parsed.agentName });
      return null;
    }

    if (parsed.confidence < config.routing.minConfidence) {
      logger.debug('router: confidence below threshold', { confidence: parsed.confidence, threshold: config.routing.minConfidence });
      return null;
    }

    // Log to Langfuse
    if (lf) {
      lf.generation({
        name: 'router-classify',
        model,
        input: messages,
        output: raw,
        metadata: {
          decision: { agentName: matched.name, confidence: parsed.confidence, reason: parsed.reason },
          durationMs: Date.now() - routerStart,
          inputTokens: estimateTokens(systemPrompt + userPrompt),
          outputTokens: estimateTokens(raw),
        },
      });
      lf.flushAsync().catch(() => {});
    }

    logger.info('router: classified', { to: matched.name, confidence: parsed.confidence, reason: parsed.reason });
    return { agent: matched, confidence: parsed.confidence, reason: parsed.reason, source: 'cloud' };
  } catch (err) {
    // Log failure to Langfuse
    if (lf) {
      lf.generation({
        name: 'router-classify',
        model: config.routing.model ?? config.voidai.model,
        input: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
        output: null,
        metadata: {
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - routerStart,
        },
      });
      lf.flushAsync().catch(() => {});
    }
    logger.warn('router: classification failed, falling back to Alfred', err instanceof Error ? err.message : err);
    return null;
  }
}
