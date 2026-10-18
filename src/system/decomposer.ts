import { bgChatCompletion } from '../agent/openai-client';
import { config } from '../config';
import { type AgentRecord } from '../db';
import { logger } from '../utils/logger';
import { extractYesNo } from '../utils/reasoning-strip';
import { formatAgentCapabilities, isNegationTag } from './agent-caps-format';
import { getLangfuse, estimateTokens } from './langfuse';
// Was a private log-line stub here. Promoted to ./metrics so the counters below
// are actually queryable (they gate removal of the fallbacks in this file) and so
// other modules stop reinventing it. Same log line, plus a persistent row.
import { incrementMetric } from './metrics';

// ── Partial JSON recovery ──────────────────────────────────────────────────
// See specs/decomposer-json-truncation-fix.md Fix 2.

function tryRecoverPartialDecomposition(raw: string): DecompositionResult | null {
  // Step 1: extract isComplex from the partial JSON
  const isComplexMatch = raw.match(/"isComplex"\s*:\s*(true|false)/);
  if (!isComplexMatch) return null;

  const isComplex = isComplexMatch[1] === 'true';

  // Step 2: attempt to recover steps array (may be truncated)
  let steps: TaskStep[] = [];
  try {
    const stepsMatch = raw.match(/"steps"\s*:\s*(\[[\s\S]*)/);
    if (stepsMatch) {
      // Strip trailing incomplete object before closing the array.
      const repaired = stepsMatch[1]
        .replace(/,?\s*\{[^}]*$/, '')  // remove trailing incomplete object
        .replace(/,?\s*$/, ']');       // close the array
      const parsed = JSON.parse(repaired);
      if (Array.isArray(parsed)) {
        steps = parsed;
      }
    }
  } catch {
    // steps recovery failed — isComplex is still usable
  }

  // Only return if we have enough to act on
  if (isComplex && steps.length < 2) {
    return null; // trigger second-chance retry instead
  }

  logger.warn('decomposer: parse failure recovered', {
    isComplex, stepsRecovered: steps.length, rawSnippet: raw.slice(0, 100),
  });
  return { isComplex, steps, reason: 'Recovered from truncated JSON' };
}

// ── Second-chance complexity retry ─────────────────────────────────────────
// See specs/decomposer-json-truncation-fix.md Fix 3.

async function retryComplexityCheck(userMessage: string): Promise<boolean> {
  const prompt = `Reply with only "yes" or "no". Is this task complex enough to need multiple specialized agents?\n\nTask: ${userMessage.slice(0, 500)}`;
  // Budget must cover the model's <think> preamble AND the answer; see the note
  // in config.decomposer for the measurement. The `?? 256` below is DEAD CODE —
  // that getter always returns a number, which is exactly why the earlier fix
  // that only changed this line left the real default (32) untouched and the
  // gate still structurally always-false. Change the default in config.ts.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const retryMaxTokens = (config as any).decomposer?.retryMaxTokens ?? 256;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (config as any).decomposer?.model ?? config.background.model;
  const callArgs = {
    model,
    messages: [
      { role: 'system' as const, content: 'You are a task classifier. Reply only "yes" or "no".' },
      { role: 'user'   as const, content: prompt },
    ],
    temperature: 0,
    max_tokens:  retryMaxTokens,
    stream:      false as const,
  };
  // Native MiniMax-M3 lane — off VoidAI's flaky proxy path.
  const response = await bgChatCompletion(callArgs, { preferMinimax: true, label: 'decomposer:complexity' });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const answer = ((response as any).choices[0]?.message?.content ?? '').trim();
  // Extraction, NOT startsWith. The old prefix match was unreachable while
  // <think> preambles went unstripped, and stays brittle afterwards: a correct
  // "Based on the above, yes" would still be discarded. Unparseable → false,
  // preserving today's conservative single-agent default.
  const decision = extractYesNo(answer);
  logger.info('decomposer: second-chance complexity check', { answer: answer.slice(0, 120), decision });
  return decision === true;
}

// ── Stage 1: complexity gate (C2) ──────────────────────────────────────────
// Carries the USER MESSAGE ONLY — deliberately no agent roster. With a 74-agent
// team the roster is ~5k input tokens, and it is paid on every call today even
// for "hi". Stage 1 answers the cheap question ("does this plausibly need 2+
// distinct specialists?") so the expensive roster-carrying plan generation runs
// only when it is warranted.
//
// Recall-biased on purpose. The two error directions are NOT symmetric:
//   • false "yes" → Stage 2 runs, sees the real roster, and returns
//     isComplex:false. Cost: one wasted call. Recoverable.
//   • false "no"  → we return single-agent and Stage 2 never runs. UNRECOVERABLE.
// So the prompt tells the model to prefer "yes" when genuinely uncertain, and
// Stage 2 remains the precision filter (it holds the roster and the
// over-decomposition guards).
//
// Returns null when no yes/no could be extracted, or the call failed — the
// caller falls through to Stage 2 rather than guessing. See the R2 note there.
async function complexityGate(userMessage: string): Promise<boolean | null> {
  const systemPrompt = 'You are a task classifier. Reply with exactly one word: yes or no.';
  const userPrompt =
    'Does this request require MULTIPLE DIFFERENT specialists working in sequence\n' +
    '(for example: research THEN writing THEN design)?\n\n' +
    'Answer "no" if it is one specialist\'s job — even when that job is large or\n' +
    'multi-part (e.g. "write a long report", "debug this whole module", "fix these\n' +
    '12 bugs"). Size is not complexity; DISTINCT specializations are.\n' +
    'Answer "no" for greetings, questions, status checks and small talk.\n' +
    'Answer "yes" only if 2+ clearly different specializations are needed.\n' +
    'If you are genuinely torn, answer "yes" — a later stage makes the final call.\n\n' +
    `Request: ${userMessage.slice(0, 1000)}`;

  // Budget must cover a hybrid-reasoning model's <think> preamble AND the answer.
  // The effective default lives in config.decomposer (see the note there about
  // `?? fallback` being dead code at the call site).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const maxTokens = (config as any).decomposer?.retryMaxTokens ?? 256;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const model = (config as any).decomposer?.model ?? config.background.model;

  const response = await bgChatCompletion({
    model,
    messages: [
      { role: 'system' as const, content: systemPrompt },
      { role: 'user'   as const, content: userPrompt   },
    ],
    temperature: 0,
    max_tokens:  maxTokens,
    stream:      false as const,
  }, { preferMinimax: true, label: 'decomposer:gate' });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const answer = ((response as any).choices[0]?.message?.content ?? '').trim();
  // Extraction, NOT startsWith — "Based on the above, yes" must resolve to true.
  const decision = extractYesNo(answer);
  logger.info('decomposer: stage1 complexity gate', {
    decision: decision === null ? 'ambiguous' : decision,
    answer:   answer.slice(0, 120),
  });
  return decision;
}

export interface TaskStep {
  task:     string;
  agent:    string;
  parallel: boolean;
}

export interface DecompositionResult {
  isComplex: boolean;
  steps:     TaskStep[];
  reason:    string;
}

export interface SpawnEvaluation {
  shouldSpawn:     boolean;
  reason:          string;
  expectedBenefit: number;
}

// 30s dedup cache — same message + same active team skips a redundant LLM call
const DECOMPOSE_CACHE_TTL_MS = 30_000;
interface DecomposeCacheEntry { result: DecompositionResult; expiresAt: number; }
const decomposeCache = new Map<string, DecomposeCacheEntry>();

function decomposeCacheKey(message: string, agents: AgentRecord[]): string {
  return agents.map(a => a.id).sort().join(',') + '\x00' + message;
}

function pruneDecomposeCache(): void {
  const now = Date.now();
  for (const [k, v] of decomposeCache) if (v.expiresAt <= now) decomposeCache.delete(k);
}

// ── Exclusion-tag validation guard ──────────────────────────────────────────
// Generic (no agent-name special-casing): a `not-*` capability tag (see
// agent-caps-format.ts's isNegationTag — same convention, kept in sync) means
// "this agent must not be assigned work matching these keywords". Nothing
// previously enforced that at routing time — the tag only ever affected how
// the capabilities bracket was *displayed* to the routing LLM, never whether
// an assignment the LLM made anyway was actually valid.
//
// Every keyword in a `not-<a>-<b>` tag must match the task text before it
// counts as a violation — requiring ALL of a tag's keywords avoids flagging
// on one common word alone. Matching uses a light stem (strip a trailing
// -ing/-ers/-tion/-ed/-s) so e.g. "not-coding" also catches a task that says
// "code" or "parser code" rather than only the literal word "coding" — real
// task text describing programming work rarely uses the tag's exact noun
// form. Generic across any tag's keywords; no agent/domain-specific lists.
function stem(word: string): string {
  const s = word
    .replace(/(ational|tional|ingly|edly|ation)$/i, '')
    .replace(/(ing|ers|tion|ment|ness|ship)$/i, '')
    .replace(/(ed|es|s)$/i, '');
  return s.length >= 3 ? s : word;
}

// Returns the first violated tag, or null.
export function findExclusionViolation(agentCapabilities: string[], taskText: string): string | null {
  const text = taskText.toLowerCase();
  for (const rawTag of agentCapabilities) {
    if (typeof rawTag !== 'string') continue;
    const tag = rawTag.trim();
    if (!isNegationTag(tag)) continue;
    const keywords = tag.replace(/^not[-_]/i, '').split(/[-_]/).map(w => w.trim()).filter(w => w.length > 2);
    if (keywords.length === 0) continue;
    const allPresent = keywords.every(kw => new RegExp(`\\b${stem(kw)}\\w*\\b`, 'i').test(text));
    if (allPresent) return tag;
  }
  return null;
}

export async function decomposeTask(
  message: string,
  agents: AgentRecord[],
): Promise<DecompositionResult> {
  const eligible = agents.filter(a => a.status === 'active' && !a.temporary);
  if (eligible.length === 0) {
    return { isComplex: false, steps: [], reason: 'No agents available' };
  }

  pruneDecomposeCache();
  const cacheKey = decomposeCacheKey(message, eligible);
  const cached = decomposeCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    logger.debug('decomposer: cache hit', { isComplex: cached.result.isComplex });
    return cached.result;
  }

  // ── Stage 1 — complexity gate (C2) ───────────────────────────────────────
  // Runs BEFORE the roster is built, so the roster provably cannot reach this
  // payload. On the common simple path this is the only LLM call made, and the
  // ~5k-token agent list is never constructed at all.
  //
  // Deliberate deviation from spec R2, recorded: R2 chose "ambiguous → false",
  // weighing it against "ambiguous → true" (which risks an unintended fan-out).
  // This takes a third option R2 did not evaluate — "ambiguous → run Stage 2" —
  // which dominates both:
  //   • It cannot cause an unintended fan-out, because Stage 2 IS today's logic,
  //     with the roster and the over-decomposition guards intact.
  //   • It cannot silently disable fan-out system-wide if Stage 1 breaks. That
  //     failure mode is not hypothetical here: it is precisely what the <think>
  //     outage did, and C1's own budget fix for it was itself dead on arrival
  //     (a `?? 256` behind a config getter that always returned 32).
  // A systematically broken Stage 1 therefore degrades to today's behaviour plus
  // one cheap wasted call — loud in the metrics, not silent in production.
  let gate: boolean | null = null;
  try {
    gate = await complexityGate(message);
    incrementMetric(`decomposer.stage1.${gate === null ? 'ambiguous' : gate ? 'complex' : 'simple'}`);
  } catch (gateErr) {
    incrementMetric('decomposer.stage1.error');
    logger.warn('decomposer: stage1 gate failed — falling through to full decomposition', {
      err: gateErr instanceof Error ? gateErr.message : String(gateErr),
    });
  }

  if (gate === false) {
    const result: DecompositionResult = {
      isComplex: false,
      steps:     [],
      reason:    'Single-domain request (complexity gate)',
    };
    logger.info('decomposer: stage1 short-circuit — skipped plan generation', {
      agentsSkipped: eligible.length,
    });
    decomposeCache.set(cacheKey, { result, expiresAt: Date.now() + DECOMPOSE_CACHE_TTL_MS });
    return result;
  }

  // ── Stage 2 — plan generation (roster-carrying, the expensive path) ───────
  const agentList = eligible.map(a => {
    const nick = a.canonical_prefix ? ` (nickname: ${a.canonical_prefix})` : '';
    return `- ${a.name}${nick}: ${a.description ?? 'General assistant'} [${formatAgentCapabilities(a.capabilities)}]`;
  }).join('\n');

  const systemPrompt =
    'You are a task decomposition system for a multi-agent AI orchestrator.\n' +
    'Analyze the user message and decide if it requires multiple specialized agents working in sequence.\n\n' +
    'RULES:\n' +
    '- Simple, single-domain requests → isComplex: false, empty steps array\n' +
    '- A single-domain request is ONE agent\'s job even when it is large or multi-part\n' +
    '  (e.g. "write a long report", "debug this whole module"). Do NOT split one\n' +
    '  specialist\'s work into artificial steps — that is over-decomposition.\n' +
    '- Requests clearly needing 2+ DISTINCT specializations in sequence → isComplex: true.\n' +
    '  If every step would go to the same agent, it is NOT multi-step → isComplex: false.\n' +
    '- Maximum 4 steps. Fewer is better. Prefer delegation over decomposition.\n' +
    '- Only assign agents that exist exactly in the list.\n' +
    '- parallel: true only for fully independent steps (not depending on each other\'s output)\n\n' +
    'Output ONLY strict JSON with no markdown:\n' +
    '{"isComplex":false,"reason":"one-line reason","steps":[]}\n' +
    'or\n' +
    '{"isComplex":true,"reason":"why this is multi-step","steps":[{"task":"specific task","agent":"ExactName","parallel":false}]}';

  const userPrompt = `Available agents:\n${agentList}\n\nUser message: ${message}`;

  const lf = getLangfuse();
  const start = Date.now();

  try {
    const model = config.voidai.decomposerModel ?? config.background.model;
    const messages = [
      { role: 'system' as const, content: systemPrompt },
      { role: 'user'   as const, content: userPrompt   },
    ];
    // A ≤4-step JSON plan is only ~300-400 tokens, but 900 could truncate a
    // verbose plan mid-`steps`, demoting a multi-agent task to a single agent
    // (see the re-decompose path below). The effective value is set in
    // config.decomposer; the `?? 1500` below is DEAD CODE — that getter always
    // returns a number. Change the default THERE, not here.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const baseMaxTokens = (config as any).decomposer?.maxTokens ?? 1500;

    // One decomposition attempt at a given token budget. Returns the cleaned text
    // plus the parsed result (null when the JSON didn't parse, so the caller can
    // try partial recovery on the raw text).
    const attemptDecompose = async (maxTokens: number): Promise<{ raw: string; parsed: DecompositionResult | null }> => {
      const response = await bgChatCompletion({
        model, messages, temperature: 0, max_tokens: maxTokens, stream: false,
      }, { preferMinimax: true, label: 'decomposer:decompose' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawText = (response as any).choices[0]?.message?.content?.trim() ?? '';
      const clean   = rawText.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
      try { return { raw: clean, parsed: JSON.parse(clean) as DecompositionResult }; }
      catch { return { raw: clean, parsed: null }; }
    };

    let { raw: cleaned, parsed } = await attemptDecompose(baseMaxTokens);

    if (!parsed) {
      // Attempt 1: partial JSON recovery from the truncated text.
      const recovered = tryRecoverPartialDecomposition(cleaned);
      if (recovered) {
        incrementMetric('decomposer.parse_failure.recovered');
        parsed = recovered;
      } else if (/"isComplex"\s*:\s*true/.test(cleaned)) {
        // The output claimed complexity but was truncated past recovery (<2
        // steps). Re-decompose ONCE at a larger budget so a genuine multi-agent
        // task isn't silently demoted to a single agent. Only when it actually
        // looked complex — a simple task has nothing worth recovering.
        incrementMetric('decomposer.parse_failure.redecompose');
        try {
          const wide = await attemptDecompose(baseMaxTokens * 2);
          parsed = wide.parsed ?? tryRecoverPartialDecomposition(wide.raw);
          if (parsed) cleaned = wide.raw;
        } catch (wideErr) {
          logger.warn('decomposer: wide re-decompose failed', { err: String(wideErr) });
        }
      }

      if (!parsed) {
        // Attempt 2: second-chance yes/no LLM call (confirms complexity even when
        // no usable step plan could be recovered).
        try {
          const isComplex = await retryComplexityCheck(message);
          incrementMetric('decomposer.parse_failure.retry_used');
          logger.warn('decomposer: second-chance retry used', { answer: isComplex ? 'yes' : 'no', rawSnippet: cleaned.slice(0, 100) });
          return { isComplex, steps: [], reason: 'Second-chance complexity check' };
        } catch (retryErr) {
          incrementMetric('decomposer.parse_failure.unrecoverable');
          logger.warn('decomposer: unrecoverable parse failure — treating as simple', {
            retryError: String(retryErr),
            rawSnippet: cleaned.slice(0, 100),
          });
          return { isComplex: false, steps: [], reason: 'Decomposition failed — unrecoverable' };
        }
      }
    }

    if (lf) {
      lf.generation({
        name:  'decomposer',
        model,
        input: messages,
        output: cleaned,
        metadata: {
          isComplex:  parsed.isComplex,
          steps:      parsed.steps?.length ?? 0,
          durationMs: Date.now() - start,
          inputTokens: estimateTokens(systemPrompt + userPrompt),
        },
      });
      lf.flushAsync().catch(() => {});
    }

    logger.info('decomposer: task decomposed', { isComplex: parsed.isComplex, steps: parsed.steps?.length, reason: parsed.reason });
    const rawSteps: TaskStep[] = Array.isArray(parsed.steps) ? parsed.steps : [];

    // Post-routing exclusion-tag guard: the LLM is only told to pick agents
    // "that exist exactly in the list" — nothing stops it picking one whose
    // own capabilities say it must NOT do this kind of work (e.g. Lucius,
    // tagged not-software-engineering, assigned a coding task). Flag + fall
    // back to the orchestrator rather than silently honoring the bad pick.
    const alfred = agents.find(a => a.role === 'orchestrator');
    const steps = rawSteps.map(step => {
      const stepAgent = eligible.find(a => a.name === step.agent);
      if (!stepAgent) return step;
      let caps: unknown;
      try { caps = JSON.parse(stepAgent.capabilities || '[]'); } catch { caps = []; }
      if (!Array.isArray(caps)) return step;
      const violation = findExclusionViolation(caps as string[], step.task);
      if (!violation) return step;
      logger.warn('decomposer: exclusion-tag violation — rerouting step to orchestrator', {
        agent: stepAgent.name, tag: violation, task: step.task.slice(0, 120),
      });
      incrementMetric('decomposer.exclusion_violation');
      return alfred ? { ...step, agent: alfred.name } : step;
    });

    const result: DecompositionResult = {
      isComplex: !!parsed.isComplex,
      steps,
      reason:    parsed.reason ?? '',
    };
    decomposeCache.set(cacheKey, { result, expiresAt: Date.now() + DECOMPOSE_CACHE_TTL_MS });
    return result;
  } catch (err) {
    logger.warn('decomposer: failed, treating as simple task', err instanceof Error ? err.message : err);
    return { isComplex: false, steps: [], reason: 'Decomposition failed' };
  }
}

export async function mergeResults(
  originalMessage: string,
  stepResults: Array<{ task: string; agent: string; result: string }>,
): Promise<string> {
  const resultsText = stepResults.map((s, i) =>
    `## Step ${i + 1} — ${s.agent}\nTask: ${s.task}\n\nResult:\n${s.result.slice(0, 6000)}`,
  ).join('\n\n---\n\n');

  const systemPrompt =
    'You are a result synthesis specialist. Multiple agents have completed steps of a complex task.\n' +
    'Merge their outputs into a single, coherent, comprehensive response:\n' +
    '- Eliminate duplicates and redundancy\n' +
    '- Combine complementary insights naturally\n' +
    '- Maintain a logical, readable flow\n' +
    '- Be concise but complete\n' +
    '- Do NOT mention "Agent X said" or reference the pipeline — just present the synthesized answer directly';

  const userPrompt = `Original request: ${originalMessage}\n\n${resultsText}`;

  const lf = getLangfuse();
  const start = Date.now();

  try {
    const model    = config.voidai.decomposerModel ?? config.background.model;
    const messages = [
      { role: 'system' as const, content: systemPrompt },
      { role: 'user'   as const, content: userPrompt   },
    ];

    const response = await bgChatCompletion({
      model,
      messages,
      stream:     false,
      max_tokens: 8000,
    }, { preferMinimax: true, label: 'decomposer:merge' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const merged = (response as any).choices[0]?.message?.content?.trim() || stepResults.map(s => s.result).join('\n\n---\n\n');

    if (lf) {
      lf.generation({
        name:  'merger',
        model,
        input: messages,
        output: merged,
        metadata: {
          stepCount:  stepResults.length,
          durationMs: Date.now() - start,
          outputTokens: estimateTokens(merged),
        },
      });
      lf.flushAsync().catch(() => {});
    }

    logger.info('decomposer: results merged', { steps: stepResults.length, chars: merged.length });
    return merged;
  } catch (err) {
    logger.warn('decomposer: merge failed, concatenating', err instanceof Error ? err.message : err);
    return stepResults.map(s => `**${s.agent}:**\n${s.result}`).join('\n\n---\n\n');
  }
}

export async function evaluateSpawn(
  task: string,
  existingAgents: AgentRecord[],
  threshold = 0.7,
): Promise<SpawnEvaluation> {
  const agentList = existingAgents
    .filter(a => a.status === 'active' && !a.temporary)
    .map(a => {
      const nick = a.canonical_prefix ? ` (nickname: ${a.canonical_prefix})` : '';
      return `- ${a.name}${nick}: ${a.description ?? 'General'} [${formatAgentCapabilities(a.capabilities)}]`;
    }).join('\n');

  const systemPrompt =
    'You are a spawn decision evaluator. Decide if a new temporary specialist agent should be created.\n' +
    'Spawn is ONLY justified when ALL of the following are true:\n' +
    '1. No existing agent has the required specialization\n' +
    '2. The task requires a very specific, narrow skill set\n' +
    `3. Expected quality improvement > ${threshold}\n\n` +
    'Output ONLY strict JSON:\n' +
    '{"shouldSpawn":bool,"reason":"one line","expectedBenefit":0.0}';

  const userPrompt = `Task: ${task}\n\nExisting agents:\n${agentList}`;

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = await bgChatCompletion({
      model:    config.voidai.decomposerModel ?? config.background.model,
      messages: [
        { role: 'system' as const, content: systemPrompt },
        { role: 'user'   as const, content: userPrompt   },
      ],
      temperature: 0,
      // Was 100 — structurally too small on MiniMax-M3, whose <think> preamble
      // alone can exceed it, so the JSON was never emitted and the parse below
      // always threw into `catch → shouldSpawn:false`. Sub-agent spawning was
      // disabled by budget, not by judgment.
      //
      // 1024 is MEASURED, not guessed (2026-09-23, real 74-agent roster):
      //   100 → preamble only, parses=false      512 → finish=length, parses=false
      //  1024 → finish=stop, completion 460-595, parses=true, shouldSpawn reachable
      // This call reasons over the whole roster, so its preamble is far larger
      // than the yes/no retry's — they are not interchangeable budgets.
      max_tokens:  1024,
      stream:      false,
      // NOTE: `model` above is always overridden by bgChatCompletion (every
      // branch spreads `...args` then sets its own model), so it is inert here.
    }, { preferMinimax: true, label: 'decomposer:spawn-eval' });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw     = (response as any).choices[0]?.message?.content?.trim() ?? '';
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    const parsed  = JSON.parse(cleaned) as SpawnEvaluation;

    const benefit     = parsed.expectedBenefit ?? 0;
    const shouldSpawn = !!parsed.shouldSpawn && benefit >= threshold;
    logger.info('decomposer: spawn evaluated', { shouldSpawn, benefit, threshold, reason: parsed.reason });
    return {
      shouldSpawn,
      reason:          parsed.reason ?? '',
      expectedBenefit: benefit,
    };
  } catch (err) {
    logger.warn('decomposer: eval failed, defaulting to no spawn', err instanceof Error ? err.message : err);
    return { shouldSpawn: false, reason: 'Evaluation failed', expectedBenefit: 0 };
  }
}
