import { bgChatCompletion } from '../agent/openai-client';
import { streamAntigravityChat } from '../providers/antigravity';
import { config } from '../config';
import { logger } from '../utils/logger';
import { combineImportance, clamp01, type ImportanceComponents } from './memory-scorer';
import { logHive } from '../system/hive-mind';
import { incrementMetric } from '../system/metrics';
import { searchMemoryIndex } from './memory-service';
import { repairTruncatedJson } from '../utils/json-repair';
import { isIncompleteTurnText, demoteIncompleteTurnMemory } from './incomplete-turn';
import { clampLocalExtractType } from './local-extract-clamp';
import { classifyMemoryType } from './kev-type-classifier';

// LLM-backed memory extractor. Reads a recent (user, assistant) exchange and
// classifies it into a structured memory candidate. Returns null when the
// extractor decides the content isn't worth remembering, or when the score
// falls below MEMORY_IMPORTANCE_THRESHOLD.

export type ExtractedMemoryType =
  | 'episodic' | 'semantic' | 'procedural' | 'preference' | 'insight';

/**
 * The exact five values this module's prompt and response schema offer. Kept
 * as a runtime array because the union alone cannot validate an LLM's answer.
 */
export const EXTRACTED_MEMORY_TYPES: readonly ExtractedMemoryType[] =
  ['episodic', 'semantic', 'procedural', 'preference', 'insight'] as const;

/**
 * Where an off-contract type lands. MUST be a 'full'-decay type: the failure
 * being guarded is over-retention, so an unrecognised answer has to fail toward
 * decay, never toward immortality. 'insight' matches the normalisation target
 * already used on the manual write path (memory-tools.ts) — the nine unmapped
 * types observed in production were all conclusion-shaped.
 */
export const EXTRACTED_TYPE_FALLBACK: ExtractedMemoryType = 'insight';

/**
 * Where an ABSENT type lands. Deliberately NOT the same value as
 * EXTRACTED_TYPE_FALLBACK: the pre-existing behaviour for a missing `type` was
 * `?? 'episodic'`, and changing it would be an unrequested behaviour change
 * with nothing measured to justify it. Silence and a wrong answer are different
 * failures, so they keep different defaults. Both are 'full'-decay, so neither
 * can promote a row toward immortality — which is the property that matters.
 */
export const EXTRACTED_TYPE_ABSENT_FALLBACK: ExtractedMemoryType = 'episodic';

/**
 * Validate the model's `type` against this module's OWN union.
 *
 * NOT `isKnownMemoryType` — deliberately. That helper gates on the scorer's
 * 14-type decay map, three of whose members are decay-EXEMPT (`procedure`,
 * `user_model`, `agent`). Using it here would let the model mint a permanent
 * row by naming a type the prompt never offered it, which is a wider hole than
 * the one being closed. The prompt offers exactly five values, so anything else
 * is off-contract by construction.
 *
 * Measured 2026-09-30 on 81,602 live rows: 42 rows across 9 unmapped types
 * reached the store verbatim through the unvalidated cast this replaces.
 */
export function normalizeExtractedType(raw: unknown): ExtractedMemoryType {
  if (raw === undefined || raw === null || raw === '') return EXTRACTED_TYPE_ABSENT_FALLBACK;
  if (typeof raw === 'string' && (EXTRACTED_MEMORY_TYPES as readonly string[]).includes(raw)) {
    return raw as ExtractedMemoryType;
  }
  return EXTRACTED_TYPE_FALLBACK;
}

export interface ExtractInput {
  source:      'chat' | 'task' | 'agent_result';
  agent_id?:   string | null;
  agent_name?: string | null;
  session_id?: string | null;
  user_text?:  string;          // last user turn
  assistant_text: string;        // current assistant turn / event payload
  context_hint?: string;         // optional extra context (e.g. "user said: 'remember this'")
  /**
   * The turn this exchange came from ended in a bail/abort, not a real answer.
   *
   * Only set it when you know from OUTSIDE `assistant_text` — specifically when
   * that field is a WINDOW of a longer message (session-archiver), since the
   * bail marker is appended and lives in the last window only. Leave it
   * undefined on the live path and extract() self-detects from the full text.
   *
   * See memory/incomplete-turn.ts for why this exists and what it bounds.
   */
  turn_incomplete?: boolean;
}

export interface ExtractedEntity {
  name:        string;          // canonical surface form, e.g. "Composio"
  entity_type?: string;         // optional category: tool | concept | person | project | service
}

export interface ExtractedRelationship {
  subject:     string;          // entity name (matches one of `entities`)
  verb:        string;          // relation: uses, depends_on, prefers, owns, replaces, …
  object:      string;          // entity name
  confidence?: number;          // 0–1
}

export interface ExtractedMemory {
  type:           ExtractedMemoryType;
  title:          string;
  summary:        string;
  content:        string;
  tags:           string[];
  importance:     number;          // composite 0–1
  confidence:     number;          // 0–1
  components:     ImportanceComponents;
  reasoning?:     string;
  entities?:      ExtractedEntity[];        // graph-lite (v1.7+)
  relationships?: ExtractedRelationship[];  // graph-lite (v1.7+)
}

// Exported for the D1 prompt-content snapshot test (tests/memory-type-guide.test.ts).
// The snapshot asserts on the exact string the model receives, so it cannot be
// satisfied by source formatting that never reaches the request.
export const SYSTEM_PROMPT = `You are a memory extractor for an AI agent system.
Your job is to read a single (user, assistant) exchange and decide if it
contains anything worth remembering long-term. You ALSO extract the named
entities and subject/verb/object relationships, so the memory can be
queried both lexically and as a knowledge-graph node.

You MUST output a single JSON object with this exact shape:
{
  "memorable": boolean,
  "type": "episodic" | "semantic" | "procedural" | "preference" | "insight",
  "title": string,           // short, 4-8 words
  "summary": string,         // 1-2 sentences
  "content": string,         // 2-5 sentences, denser than summary
  "tags": string[],          // 2-5 lowercase keywords
  "components": {
    "relevance":         number,  // 0–1: is this relevant to ongoing work?
    "recurrence":        number,  // 0–1: does this look like a repeated pattern?
    "usefulness":        number,  // 0–1: would future-self benefit from this?
    "user_emphasis":     number,  // 0–1: did the user say "remember"/"important"/etc?
    "correction_weight": number   // 0–1: did the assistant correct a prior mistake?
  },
  "confidence": number,      // 0–1: how sure you are this is worth saving
  "reasoning": string,       // 1 sentence: why
  "entities": [              // 0-8 named things mentioned: tools, projects, people, services, concepts
    { "name": string, "entity_type": "tool" | "concept" | "person" | "project" | "service" | "framework" | "agent" }
  ],
  "relationships": [         // 0-6 subject/verb/object triples between entities you listed
    { "subject": string, "verb": string, "object": string, "confidence": number }
  ]
}

Entity rules:
- Use the canonical name as it appeared (e.g. "Composio", "NeuroClaw", "Discord", "gpt-5.5").
- Skip generic words ("user", "assistant", "memory", "task") unless they're a named project.
- Empty array is fine when nothing notable was named.

Relationship rules (READ CAREFULLY — relationships that break these are DISCARDED):
- Build the "entities" array FIRST. Then write relationships using ONLY names
  copied character-for-character from that array. Do not paraphrase, expand,
  pluralise, add articles, or introduce a name that is not already in "entities".
- If you want a relationship about something you did not list, add it to
  "entities" first, then reference it.
- verb is a short snake_case relation: uses, depends_on, prefers, replaces, owns, configures, integrates_with, mentions, decides_on, etc.
- Skip vague relations ("relates_to", "involves") — leave them out instead of guessing.
- Before you finish: re-read every subject and object and confirm each one is an
  exact string match to an entry in "entities". Delete any that are not.

Example — CORRECT (every subject/object is verbatim from entities):
  "entities": [
    { "name": "NeuroClaw", "entity_type": "project" },
    { "name": "Piper", "entity_type": "service" }
  ],
  "relationships": [
    { "subject": "NeuroClaw", "verb": "uses", "object": "Piper", "confidence": 0.9 }
  ]

Example — WRONG (both of these get thrown away):
  "entities": [ { "name": "Piper", "entity_type": "service" } ],
  "relationships": [
    { "subject": "the NeuroClaw system", "verb": "uses", "object": "Piper TTS", "confidence": 0.9 }
  ]
  ^ "the NeuroClaw system" is not in entities, and "Piper TTS" != "Piper".

Type guide:
- episodic     = a specific event, decision, or moment
- semantic     = an ESTABLISHED fact / piece of knowledge. A proposal,
                 projection, recommendation or not-yet-executed plan is NOT an
                 established fact — use "episodic" for those.
- procedural   = a STANDING RULE that applies to FUTURE situations: a reusable
                 how-to, convention, or check to run next time. It must be
                 actionable again on its own, without the original incident.
- preference   = something the user prefers or wants done a certain way
- insight      = a meta-pattern or learned heuristic

"procedural" is the ONLY type that never ages out, so it is deliberately narrow.
The test is FRAMING, not topic. A memory about fixing something can be either:
- "To run X in a VM, nested virtualization must be enabled"  -> procedural (a rule)
- "Implemented a fix for the X timeout in the previous turn"  -> episodic (a report)
Use "episodic" instead whenever the summary NARRATES what was done rather than
INSTRUCTING what to do:
- past-tense reports of work completed ("implemented", "fixed", "merged", "deployed")
- a plan, spec, or task record for one specific piece of work
- an incident write-up, even if a fix was found
Decision test: "would a DIFFERENT agent, months from now, in a DIFFERENT situation,
follow this as an instruction?" If no, it is NOT procedural.

SECOND GATE — CONTINGENT PREMISE. Passing the test above is necessary but not
sufficient. A rule that is only correct while some CHANGEABLE fact holds is not
time-invariant, even though it reads as an instruction. If the summary leans on
a specific inventory, capacity, version or which-machine-has-what claim to
justify itself, use "semantic" instead:
- "To use an iGPU inside a passthrough VM, dump the host VBT and load it via
   i915.vbt_firmware"                     -> procedural (a technique; no premise)
- "Optimus's RTX 3080 (10GB) is reserved for Resolve, so AI work belongs on
   Bumblebee, which has equal-or-greater VRAM"
                                          -> semantic (premised on which box
                                             holds which GPU, and on a VRAM
                                             comparison — both change)
Decision test 2: "if the hardware, versions or capacities named here were
different tomorrow, would this instruction become WRONG?" If yes, it is NOT
procedural. Write the contingent fact down as "semantic" so it can age out; a
rule that outlives its own premise is worse than no rule, because it keeps
being retrieved with the authority of a procedure.
Write procedural summaries as instructions, not as history.

Set "memorable": false for:
- small talk / greetings
- one-shot factual answers the user could trivially re-derive
- error chains where nothing was actually fixed
- anything where the user didn't engage with the response

When unsure, prefer "memorable": false. Saving noise is worse than missing a memory.

Respond with ONLY the JSON object — no prose, no code fences.`;

const FORCE_NULL = (reason: string): null => {
  logger.debug('memory-extractor: skipped', { reason });
  return null;
};

// Attempts to recover valid JSON from a model response that may be wrapped in
// markdown fences or prefixed with prose (common with lite/flash models).
function repairJson(raw: string): string {
  // Strip ```json ... ``` or ``` ... ``` fences
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) return fenced[1].trim();
  // Find the first { and last } and extract that slice
  const start = raw.indexOf('{');
  const end   = raw.lastIndexOf('}');
  if (start !== -1 && end > start) return raw.slice(start, end + 1);
  return raw;
}

// entities/relationships are the LAST two keys in the prompt's JSON shape, so
// a response cut off by finish_reason:'length' truncates them first while the
// core fields (memorable/type/title/.../confidence) are already complete and
// valid. Both trailing arrays are optional downstream (empty-array fallback
// already exists), so recovering by dropping them and closing the object is
// safe — same class of fix as the proven decomposer truncation recovery.
function repairTruncatedTail(raw: string): string {
  const cut = raw.search(/,\s*"(entities|relationships)"\s*:/);
  if (cut === -1) return raw;
  return raw.slice(0, cut) + '}';
}

/**
 * Is a structurally-recovered prefix COMPLETE enough to keep?
 *
 * The marker is `confidence`, NOT `components`, and the difference is load
 * bearing. SYSTEM_PROMPT's key order is:
 *
 *   memorable, type, title, summary, content, tags, components, CONFIDENCE, ...
 *
 * `confidence` is emitted immediately AFTER `components` closes, so its
 * presence proves both that the body finished AND that the `components` object
 * is whole. `components` alone proves only that the object STARTED.
 *
 * That gap is not theoretical. `combineImportance` defaults every absent
 * component to 0 or 0.5 — it cannot distinguish "the model judged this 0" from
 * "the response was cut before this key existed". So a prefix cut INSIDE
 * `components` yields a systematically DEPRESSED score computed from partial
 * data, on a memory whose title/summary/content are perfectly complete.
 * Measured across every cut position of a realistic response:
 *
 *   gate = components present : 228 accepted -> 55 stored with a WRONG score,
 *                               17 good bodies discarded by the depressed score
 *   gate = confidence present : 138 accepted -> 0 stored with a wrong score
 *
 * The trade is 18 fewer correct stores against 55 fewer silently mis-scored
 * ones. A mis-scored memory is the worse outcome by a wide margin: it is
 * undetectable downstream, and it ranks and decays wrongly for the rest of its
 * life. A missing memory is at least honest.
 *
 * This is checked HERE rather than left to the `importance < threshold` gate
 * downstream because the two disagree about the FAILURE MODE:
 *
 *   importance gate -> `return FORCE_NULL(...)`  -> job completes -> NO RETRY
 *   this gate       -> falls through to the transient path
 *
 * NOTE on what that actually buys, because the commit that introduced this
 * gate overstated it: the transient path only THROWS (and therefore retries)
 * when `isTransientCause(cause)` holds, and TRANSIENT_CAUSES is exactly
 * {'finish_error'}. For `stopped_early` — the dominant cause in the 2026-09-29
 * population — the disposition is FORCE_NULL either way, deliberately (see the
 * evidence block above TRANSIENT_CAUSES: retrying a deterministic non-parse
 * buys three paid calls and the same failure). So this gate changes the
 * DISPOSITION only for `finish_error`; for everything else its value is
 * preventing a mis-scored store and labelling the log `partial`.
 */
export function reachedConfidence(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  return typeof (v as { confidence?: unknown }).confidence === 'number';
}

/** Output ceiling for one extraction. Named so the failure log can report the
 *  budget alongside the tokens actually spent — a truncation is only meaningful
 *  relative to the cap it hit. */
const EXTRACT_MAX_TOKENS = 4000;

/**
 * Structural shape of a completion, not the SDK type.
 *
 * `completion_tokens_details.reasoning_tokens` is a PROVIDER EXTENSION that the
 * OpenAI SDK typings do not carry, so the SDK type would force a cast here
 * anyway — and that field is the single most diagnostic value we collect.
 * Every member is optional because providers disagree about what they return.
 */
type CompletionLike = {
  model?: string;
  choices?: Array<{ finish_reason?: string | null }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  } | null;
};

/**
 * Capture WHY a response ended, so a truncated body is diagnosable.
 *
 * Both call sites below do `raw = resp.choices[0]?.message?.content ?? ''` and
 * then discard `resp`. By the time parsing fails ~30 lines later the completion
 * is out of scope, so the failure log could only ever report the *body* — never
 * the cause. That is why 143 truncations/day were uncountable and unexplained:
 * `unparseable` is the symptom of at least two unrelated faults —
 *
 *   finish='length' + high reasoningTokens → thinking ate the budget
 *                                            (raise the cap / disable thinking)
 *   finish='stop'   + low  completionTokens → aborted or malformed stream
 *                                            (provider-side; retry, don't tune)
 *
 * — which demand opposite fixes. This is the same diagnostic blindness fixed in
 * review-service: one message covering causes that are not the same problem.
 *
 * `servedModel` is NOT redundant with config, for TWO independent reasons — and
 * since 2026-09-30 it is the only way to tell which provider answered at all.
 *
 *  1. `bgChatCompletion` builds its request as `{ ...args, model }` with `model`
 *     AFTER the spread, so the lane's configured model SILENTLY OVERRIDES the
 *     `model` this module passes. MEMORY_EXTRACT_MODEL is dead on this path;
 *     reading it would mean debugging a model that never ran.
 *  2. This caller now rides `preferMinimax` + `fallbackToGemini`, so the serving
 *     provider is decided at call time — MiniMax normally, OpenRouter gemini on
 *     outage or quota cooldown. Config cannot know which happened.
 *
 * Only the provider's echo is ground truth.
 *
 * Pure and total: no throw path, so it is safe on a failure branch.
 */
export function describeCompletion(
  resp: CompletionLike,
  /** The cap THIS call actually requested. Defaulted for extraction's own call
   *  sites, but required from anywhere else: a truncation is only meaningful
   *  relative to the budget it hit, so reporting a borrowed constant would make
   *  a 3000-token overrun look like a 4000-token one and send the reader after
   *  the wrong fix. */
  maxTokens: number = EXTRACT_MAX_TOKENS,
): Record<string, unknown> {
  const usage = resp?.usage;
  return {
    finish:           resp?.choices?.[0]?.finish_reason ?? null,
    servedModel:      resp?.model ?? null,
    promptTokens:     usage?.prompt_tokens ?? null,
    completionTokens: usage?.completion_tokens ?? null,
    reasoningTokens:  usage?.completion_tokens_details?.reasoning_tokens ?? null,
    maxTokens,
  };
}

/**
 * Name the likely fault so a week of rows is groupable by CAUSE, not just counted.
 *
 * Deliberately refuses to over-claim. A provider that omits `reasoning_tokens`
 * is indistinguishable from one that spent zero, so those collapse to
 * `budget_exhausted_reasoning_unknown` rather than being reported as a
 * non-reasoning truncation — asserting "thinking was not involved" from a field
 * that is merely ABSENT is how a confident wrong diagnosis gets shipped.
 */
export function classifyTruncation(meta: Record<string, unknown>): string {
  if (meta.transport === 'antigravity-stream') return 'stream_no_usage';

  const finish    = meta.finish;
  const reasoning = typeof meta.reasoningTokens === 'number' ? meta.reasoningTokens : null;

  if (finish === 'length') {
    if (reasoning === null)  return 'budget_exhausted_reasoning_unknown';
    return reasoning > 0 ? 'budget_exhausted_by_reasoning' : 'budget_exhausted_by_content';
  }
  // Provider declared the body COMPLETE, yet it does not parse — so the cap was
  // never the constraint and raising it would fix nothing.
  if (finish === 'stop')     return 'stopped_early';
  if (finish == null)        return 'no_finish_reason';
  return `finish_${String(finish)}`;
}

/**
 * Causes worth RETRYING: the provider aborted before producing anything.
 *
 * Everything else is deterministic — the model emitted a body that does not
 * parse, so a retry spends another LLM call to arrive at the same failure.
 * Retrying those would convert one lost memory into three paid calls and one
 * lost memory.
 *
 * Evidence — production `metric.memory_extractor.truncated.*`, 2026-09-25..28:
 *
 *   finish_error    55x   completionTokens min=0 max=0        -> ABORT. retry.
 *                         (rawLength varied 14..744, so bytes DID arrive on the
 *                          wire while usage reported nothing: a killed stream.)
 *   stopped_early   17x   completionTokens 620..2704, rt=0    -> model completed.
 *   budget_*        11x   only ever in the RECOVERED bucket   -> raise the cap.
 *
 * SUPERSEDED IN PART, 2026-10-03. That `budget_* only ever RECOVERED` observation was
 * measured while this caller ran on gemini-2.5-flash-lite, which does not reason — so a
 * `length` finish always meant real content had been truncated, and a partial body was
 * always there to salvage. It is NOT true of the MiniMax-M3 lane this caller moved onto
 * 2026-09-30: thinking draws from the same budget, so it can consume 100% of it and
 * leave `rawLength 0`. First 48h on MiniMax: 5 budget-class UNRECOVERABLE extractions
 * (of 395) and 2 unparseable dream analyses (of 65).
 *
 * Still deliberately NOT added to TRANSIENT_CAUSES. The cause is now addressed at the
 * REQUEST, not the retry: this caller passes `suppressReasoning` (reasoning_tokens 0
 * measured), and dream raised its cap. Retrying a reasoning overrun at the same budget
 * would mostly reproduce it, turning one lost memory into three paid calls and one lost
 * memory — the precise failure this set was written to avoid. Revisit only if the
 * unrecoverable rate stays non-zero AFTER those two changes have run a full day.
 *
 * This deliberately EXCLUDES `stopped_early`, contradicting the doc comment
 * above it, which reasoned from "finish=stop + LOW completionTokens -> aborted
 * stream". That precondition does not hold in production: every observed
 * stopped_early generated 620+ completion tokens with zero reasoning tokens,
 * i.e. the model really did produce a full body. Retrying a deterministic
 * malformed response is exactly the "burn budget for the same result" case.
 */
const TRANSIENT_CAUSES = new Set(['finish_error']);

/**
 * A retryable provider fault, as opposed to "nothing here worth remembering".
 *
 * Exists because those two outcomes were indistinguishable to callers: both
 * were `null`, so the job layer recorded a COMPLETED job and the exchange was
 * dropped permanently. Throwing is what lets job-worker's failJob() re-pend the
 * job (bounded by max_attempts, default 3).
 */
export class TransientExtractionError extends Error {
  /** Not named `cause` — Error.cause (ES2022) already owns that field. */
  readonly faultCause: string;
  readonly meta: Record<string, unknown>;

  constructor(faultCause: string, meta: Record<string, unknown>) {
    super(`memory-extractor: transient provider fault (${faultCause}) — retryable`);
    this.name       = 'TransientExtractionError';
    this.faultCause = faultCause;
    this.meta       = meta;
  }
}

/**
 * Structural check, NOT a bare `instanceof`.
 *
 * If this class ever ends up duplicated across two module instances the
 * `instanceof` silently returns false, retries stop engaging, and nothing looks
 * broken — the exact silent-degradation shape that let tier-1 review
 * rubber-stamp for weeks. The name check is the cheap insurance.
 */
export function isTransientExtractionError(err: unknown): err is TransientExtractionError {
  return err instanceof TransientExtractionError
    || (err instanceof Error && err.name === 'TransientExtractionError');
}

/** Exported for test/ops so the retry policy is inspectable, not folklore. */
export function isTransientCause(cause: string): boolean {
  return TRANSIENT_CAUSES.has(cause);
}

export async function extract(input: ExtractInput): Promise<ExtractedMemory | null> {
  const text = input.assistant_text ?? '';
  if (text.length < config.memory.extractMinChars) {
    return FORCE_NULL(`assistant_text below ${config.memory.extractMinChars} chars`);
  }

  const userBlock = (input.user_text ?? '').slice(0, 4000);
  const asstBlock = text.slice(0, 6000);
  const ctx       = input.context_hint ? `\n\nContext: ${input.context_hint}` : '';

  // Fetch related memories as context so the LLM can detect duplicates and
  // calibrate importance against what's already stored. Searches the live
  // memory store (Supabase pgvector) via memory-service — never blocks or
  // throws upstream (recall context is optional).
  let recallCtx = '';
  try {
    const recallQuery = `${(input.user_text ?? '').slice(0, 120)} ${text.slice(0, 120)}`
      .replace(/[\[\]\(\)"'`*\\,;]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (recallQuery.length >= 4) {
      const hits = await searchMemoryIndex(recallQuery, 5);
      if (hits.length > 0) {
        const snippets = hits.slice(0, 4).map(h =>
          `- ${String(h.title ?? 'memory').slice(0, 80)}: ${String(h.summary ?? '').slice(0, 200)}`
        ).join('\n');
        recallCtx = `\n\nRelated memories already stored (use to calibrate importance and detect duplicates):\n${snippets}`;
      }
    }
  } catch {
    // recall context is optional — never block or crash extraction
  }

  const userPrompt = `Source: ${input.source}\nAgent: ${input.agent_name ?? 'unknown'}\n\n[user]\n${userBlock}\n\n[assistant]\n${asstBlock}${ctx}${recallCtx}`;

  const useAntigravity = config.memory.extractProvider === 'antigravity';
  const antigravityModel = config.memory.extractAntigravityModel;
  const fallbackModel    = config.memory.extractModel ?? config.background.model ?? config.voidai.model;
  // Self-hosted extraction lane. Read from env DIRECTLY and named with a _LOCAL_
  // infix rather than reusing MEMORY_EXTRACT_MODEL, for two reasons. First,
  // MEMORY_EXTRACT_MODEL is currently SET in production (to a gemini id) and
  // reaches nothing — repurposing a live-but-inert var would make an existing
  // deployment start routing on a value nobody chose for this purpose. Second, a
  // distinct name keeps the dead knob diagnosable as dead instead of quietly
  // acquiring a meaning. Unset (the default) = remote, exactly as today.
  const localExtractModel = process.env.MEMORY_EXTRACT_LOCAL_MODEL?.trim() || undefined;
  let raw: string;
  // Declared out here deliberately: the completion is scoped to the try blocks
  // below, but the parse failure that needs it happens after them.
  let respMeta: Record<string, unknown> = { transport: 'unknown' };

  if (useAntigravity) {
    try {
      const chunks: string[] = [];
      for await (const chunk of streamAntigravityChat({
        prompt:       userPrompt,
        systemPrompt: SYSTEM_PROMPT,
        model:        antigravityModel,
      })) {
        chunks.push(chunk);
      }
      raw = chunks.join('').replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, '').trim();
      // Streaming transport yields no usage/finish_reason. Recorded explicitly so
      // absent fields read as "this transport cannot report them" rather than as
      // a provider returning nulls — a distinction the log otherwise loses.
      respMeta = { transport: 'antigravity-stream', servedModel: antigravityModel, chunks: chunks.length };
    } catch (agErr) {
      logger.warn('memory-extractor: antigravity failed, falling back to OpenRouter', { error: (agErr as Error).message });
      try {
        const resp = await bgChatCompletion({
          model:           fallbackModel,
          max_tokens:      EXTRACT_MAX_TOKENS,
          temperature:     0.2,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user',   content: userPrompt },
          ],
        }, { label: 'memory-extractor', preferMinimax: true, fallbackToGemini: true,
           suppressReasoning: true,
           preferLocal: !!localExtractModel, localModel: localExtractModel,
           fallbackToRemote: !!localExtractModel });
        raw = resp.choices[0]?.message?.content ?? '';
        respMeta = { transport: 'minimax-fallback', ...describeCompletion(resp) };
      } catch (fbErr) {
        logger.warn('memory-extractor: fallback LLM call also failed', { error: (fbErr as Error).message });
        return null;
      }
    }
  } else {
    try {
      const resp = await bgChatCompletion({
        model:           fallbackModel,
        max_tokens:      EXTRACT_MAX_TOKENS,
        temperature:     0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user',   content: userPrompt },
        ],
      }, { label: 'memory-extractor', preferMinimax: true, fallbackToGemini: true,
           suppressReasoning: true,
           // preferLocal takes priority inside bgChatCompletion; the minimax
           // opts stay set deliberately so fallbackToRemote's degrade target is
           // MiniMax (flat-fee) rather than metered OpenRouter.
           preferLocal: !!localExtractModel, localModel: localExtractModel,
           fallbackToRemote: !!localExtractModel });
      raw = resp.choices[0]?.message?.content ?? '';
      // `transport` names the LANE requested, not the provider that answered —
      // `servedModel` (from describeCompletion) carries that. A row reading
      // transport:'minimax' + servedModel:'google/gemini-…' is a fallback, and is
      // the only way to see the fallback rate in the extraction logs.
      respMeta = { transport: 'minimax', ...describeCompletion(resp) };
    } catch (err) {
      logger.warn('memory-extractor: LLM call failed', { error: (err as Error).message });
      return null;
    }
  }

  let parsed: Partial<ExtractedMemory> & { memorable?: boolean };
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(repairJson(raw));
      logger.debug('memory-extractor: recovered JSON after repair');
    } catch {
      try {
        parsed = JSON.parse(repairTruncatedTail(repairJson(raw)));
        const cause = classifyTruncation(respMeta);
        logger.warn('memory-extractor: recovered JSON after dropping truncated entities/relationships tail', {
          rawSnippet: raw.slice(-120), cause, ...respMeta,
        });
        // Counted too: these are the SAME fault as the unrecoverable branch,
        // caught late enough to salvage. Measuring only the failures would
        // understate the real truncation rate by ~30%.
        incrementMetric('memory_extractor.truncated.recovered', { cause, ...respMeta });
      } catch {
        // TIER 4 — shape-AGNOSTIC structural recovery.
        //
        // Tier 3 knows exactly ONE shape: it cuts at `,"entities":` or
        // `,"relationships":`, so it only fires when the response happened to be
        // cut off inside those two trailing arrays. Measured against production
        // traffic 2026-09-29: 12 truncations/day land there and recover, while
        // 27/day are cut off SOMEWHERE ELSE (observed: mid-string inside
        // `reasoning`) and this branch discarded every one of them. The walker
        // below replays every position at which the document could legally close
        // and lets JSON.parse arbitrate, so it does not care WHERE the cut fell.
        //
        // Called on `raw`, NOT on repairJson(raw), deliberately: repairJson takes
        // the slice up to the LAST `}`, which in a TRUNCATED body is an INNER
        // brace — the `components` object — so composing them would silently
        // discard `confidence`. repairTruncatedJson does its own leading-prose /
        // fence skip via indexOf('{'), so those cases stay covered without the
        // data loss.
        //
        // COMPLETENESS IS GATED ON `confidence` — see reachedConfidence above.
        // Key order in SYSTEM_PROMPT:
        //     memorable, type, title, summary, content, tags, components,
        //     CONFIDENCE, reasoning, entities, relationships
        // `confidence` is emitted right after `components` closes, so reaching
        // it proves the body finished AND the scoring object is whole. Gating
        // on `components` instead admits prefixes cut INSIDE it, which score
        // from partial data (combineImportance defaults absent keys to 0/0.5)
        // and store a complete memory with a silently wrong importance.
        // That safety is emergent from prompt ORDER, not from a check — moving
        // `confidence` above `summary` would start admitting husks. Pinned by
        // 'SYSTEM_PROMPT keeps components after summary/content' in
        // memory-extractor.diag.test.ts; do not reorder without reading it.
        const rescue = repairTruncatedJson(raw);

        // A recovery is only accepted when it reached `confidence`. An earlier
        // cut is an unfinished response, NOT a low-value memory, so it must take
        // the !usable path below rather than be scored from partial components.
        const usable = !!rescue && reachedConfidence(rescue.value);

        if (!usable) {
          const cause = classifyTruncation(respMeta);
          // `partial` separates "no structure at all" from "structure recovered
          // but cut before the body finished". Same disposition (retry), very
          // different meaning: a rising `partial` share means responses are
          // dying EARLY, which points at the provider rather than the cap.
          const partial = !!rescue;
          logger.warn('memory-extractor: JSON parse failed, raw response unrecoverable', {
            rawLength: raw.length, rawSnippet: raw.slice(0, 200), rawTail: raw.slice(-120),
            partial, cause, ...respMeta,
          });
          incrementMetric('memory_extractor.truncated.unrecoverable', {
            cause, partial, rawLength: raw.length, ...respMeta,
          });
          // A provider ABORT is not "nothing worth remembering" — it is a memory
          // we failed to capture. Returning null here reported SUCCESS to the job
          // layer (job completes -> no retry), so a recoverable hiccup became
          // permanent, silent data loss ~12x/day. Throw instead: job-worker's
          // failJob() re-pends the job, bounded by max_attempts.
          if (isTransientCause(cause)) {
            incrementMetric('memory_extractor.transient_fault', {
              cause, rawLength: raw.length, ...respMeta,
            });
            throw new TransientExtractionError(cause, { rawLength: raw.length, ...respMeta });
          }
          return FORCE_NULL('JSON parse failed');
        }

        parsed = rescue!.value as typeof parsed;
        const cause = classifyTruncation(respMeta);
        logger.warn('memory-extractor: recovered JSON by structural repair', {
          droppedChars: rescue!.droppedChars, rawLength: raw.length,
          rawTail: raw.slice(-120), cause, ...respMeta,
        });
        // Distinct metric from the tier-3 recovery on purpose: these two answer
        // different questions. tier-3 counts "cut off in the trailing arrays",
        // this counts "cut off anywhere else" — collapsing them would hide which
        // half of the fault is growing.
        incrementMetric('memory_extractor.truncated.recovered_structural', {
          cause, droppedChars: rescue!.droppedChars, ...respMeta,
        });
      }
    }
  }

  if (parsed.memorable === false) return FORCE_NULL('extractor said memorable=false');
  if (!parsed.title || !parsed.type) return FORCE_NULL('missing title/type');

  const components: ImportanceComponents = parsed.components ?? {};
  const importance = combineImportance(components);
  if (importance < config.memory.importanceThreshold) {
    return FORCE_NULL(`importance ${importance.toFixed(2)} < threshold ${config.memory.importanceThreshold}`);
  }

  const entities: ExtractedEntity[] = [];
  if (Array.isArray(parsed.entities)) {
    for (const e of parsed.entities.slice(0, 8)) {
      const name = String(e?.name ?? '').trim().slice(0, 80);
      if (!name) continue;
      const entity_type = e?.entity_type ? String(e.entity_type).trim().toLowerCase().slice(0, 30) : undefined;
      entities.push({ name, entity_type });
    }
  }

  // REPAIR, don't discard. This used to hard-drop any relationship whose
  // subject/object wasn't verbatim in `entities`. Measured against production
  // traffic 2026-09-25: ~16% of extractions lost at least one edge that way,
  // 69 edges in a single boot window, including obviously-good ones like
  // "Lala Satalin Deviluke -handles-> 3D modeling". The model names a real
  // thing and merely forgets to also list it under `entities` — the knowledge
  // is sound, the bookkeeping isn't, so throwing the edge away is the wrong
  // trade. Prompt tightening helped but did not close it (models keep doing
  // this), so repair at parse time instead:
  //   1. exact match           -> use as-is
  //   2. near-miss variant     -> resolve to the entity it meant, so we don't
  //                               fragment the graph into "Piper"/"Piper TTS"
  //   3. genuinely missing     -> promote it to an entity (capped)
  //   4. unrepairable          -> drop, and say so
  // Model is asked for <=8 entities and <=6 relationships, so the true worst
  // case is 8 + (6 x 2 novel endpoints) = 20. 16 covers every real case
  // measured (the widest, an 8-entity team roster, needed 14) while still
  // bounding how many nodes one memory can add. At 12 it clipped 2 good edges.
  const MAX_ENTITIES = 16;

  // Strip articles/punctuation so "the NeuroClaw system" can find "NeuroClaw system".
  const normEntity = (s: string) =>
    s.toLowerCase().replace(/^(?:the|a|an)\s+/, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

  const entityIndex = new Map<string, string>();   // any spelling -> canonical name
  for (const e of entities) {
    entityIndex.set(e.name.toLowerCase(), e.name);
    const n = normEntity(e.name);
    if (n) entityIndex.set(n, e.name);
  }

  const repaired: string[] = [];    // resolved to an existing entity
  const promoted: string[] = [];    // added as a new entity
  const unrepairable: string[] = [];

  /** Canonical entity name for a relationship endpoint, or null if hopeless. */
  const resolveEndpoint = (raw: string): string | null => {
    const hit = entityIndex.get(raw.toLowerCase());
    if (hit) return hit;
    const norm = normEntity(raw);
    if (!norm) return null;
    const aliased = entityIndex.get(norm);
    if (aliased) { repaired.push(`${raw} -> ${aliased}`); entityIndex.set(raw.toLowerCase(), aliased); return aliased; }
    // Near-miss: one name fully contains the other at a word boundary
    // ("Piper TTS" vs "Piper"). Min length 3 so stopword-ish fragments
    // ("ai", "3d") can't collapse two genuinely distinct entities together.
    if (norm.length >= 3) {
      for (const e of entities) {
        const en = normEntity(e.name);
        if (en.length < 3) continue;
        if (norm.startsWith(en + ' ') || norm.endsWith(' ' + en)
         || en.startsWith(norm + ' ') || en.endsWith(' ' + norm)) {
          repaired.push(`${raw} -> ${e.name}`);
          entityIndex.set(raw.toLowerCase(), e.name);
          return e.name;
        }
      }
    }
    if (entities.length >= MAX_ENTITIES) { unrepairable.push(raw); return null; }
    entities.push({ name: raw });          // the model treated it as an entity; so do we
    entityIndex.set(raw.toLowerCase(), raw);
    entityIndex.set(norm, raw);
    promoted.push(raw);
    return raw;
  };

  // The 6-relationship cap matches the prompt and keeps any single memory from
  // blowing up the relationship table.
  const relationships: ExtractedRelationship[] = [];
  const dropped: string[] = [];
  if (Array.isArray(parsed.relationships)) {
    for (const r of parsed.relationships.slice(0, 6)) {
      const rawSubject = String(r?.subject ?? '').trim().slice(0, 80);
      const verb       = String(r?.verb    ?? '').trim().toLowerCase().replace(/\s+/g, '_').slice(0, 40);
      const rawObject  = String(r?.object  ?? '').trim().slice(0, 80);
      if (!rawSubject || !verb || !rawObject) continue;
      const subject = resolveEndpoint(rawSubject);
      const object  = resolveEndpoint(rawObject);
      if (!subject || !object) { dropped.push(`${rawSubject} -${verb}-> ${rawObject}`); continue; }
      if (subject.toLowerCase() === object.toLowerCase()) continue;   // self-loop after aliasing
      relationships.push({ subject, verb, object, confidence: clamp01(typeof r?.confidence === 'number' ? r.confidence : 0.7) });
    }
  }
  // Telemetry is how we found this in the first place — these drops were
  // completely silent before. Keep it: `dropped` should now be ~always 0, and
  // a non-zero trend means the repair itself has regressed.
  if (repaired.length || promoted.length || dropped.length) {
    logger.info('memory-extractor: relationship endpoint repair', {
      kept:      relationships.length,
      repaired:  repaired.slice(0, 6),
      promoted:  promoted.slice(0, 6),
      dropped:   dropped.slice(0, 6),
      agent_id:  input.agent_id ?? undefined,
    });
  }

  // Validated, not cast. The bare `as` this replaces let any string the model
  // emitted reach the store verbatim — including decay-EXEMPT types the prompt
  // never offered, which is a path to a permanent row with no writer intending it.
  //
  // Then clamped if a SELF-HOSTED model served this call: a local type error on
  // one of the two exempt types mints a permanent row, which is the only
  // extraction mistake this system cannot heal automatically. Keyed on the
  // provider's echoed model, so a fall-through to the remote lane is NOT
  // penalised. See local-extract-clamp.ts.
  const typeClamp = clampLocalExtractType(
    normalizeExtractedType(parsed.type), respMeta.servedModel, localExtractModel);
  if (typeClamp.clamped) {
    logger.info('memory-extractor: clamped decay-exempt type on local lane', {
      from: typeClamp.from, to: typeClamp.type, servedModel: respMeta.servedModel,
      title: String(parsed.title ?? '').slice(0, 80), agent_id: input.agent_id ?? undefined,
    });
  }

  // Then a margin-gated SECOND OPINION from Kev-4B, which — unlike the extractor
  // — returns a probability vector and can therefore say "I am not sure" about
  // the one field whose mistakes are permanent. See kev-type-classifier.ts.
  //
  // Runs AFTER the clamp so it judges against the type that would actually be
  // stored, and BEFORE the incomplete-turn guard below so that guard still has
  // the last word. Ordering is safe in any case: all three of these stages can
  // only move a claim toward FASTER decay, never slower.
  //
  // Never throws and never raises permanence. Disabled, unreachable, over
  // budget, indecisive or permanence-raising all return `typeClamp.type`
  // unchanged, so a GPU outage costs latency and nothing else.
  const kevType = await classifyMemoryType(
    typeClamp.type,
    String(parsed.title ?? ''),
    String(parsed.summary ?? ''),
    { agent_id: input.agent_id },
  );

  const memory: ExtractedMemory = {
    type:           kevType.type,
    title:          String(parsed.title).slice(0, 120),
    summary:        String(parsed.summary ?? '').slice(0, 600),
    content:        String(parsed.content ?? parsed.summary ?? '').slice(0, 4000),
    tags:           Array.isArray(parsed.tags) ? parsed.tags.slice(0, 10).map(t => String(t).slice(0, 30)) : [],
    importance,
    confidence:     clamp01(parsed.confidence ?? 0.5),
    components,
    reasoning:      parsed.reasoning ? String(parsed.reasoning).slice(0, 240) : undefined,
    entities,
    relationships,
  };

  // INCOMPLETE-TURN GUARD — see memory/incomplete-turn.ts.
  //
  // Bail paths complete the turn instead of throwing, so by here a 45-minute
  // abandoned investigation looks exactly like a finished answer. Worse, the
  // prompt above only saw `assistant_text.slice(0, 6000)` and the bail note is
  // appended, so on a long turn the model never had the evidence either.
  //
  // Detection runs over the FULL text, not the prompted slice, for that reason.
  // `turn_incomplete` wins when the caller set it: the archiver passes windows
  // of a longer message and knows something this function cannot.
  //
  // This is the shared choke point for BOTH write paths (memory-pipeline's
  // ingestExchange and session-archiver's direct indexMemory), which is exactly
  // why the guard lives here rather than at either call site.
  const turnIncomplete = input.turn_incomplete ?? isIncompleteTurnText(text);
  const guarded = demoteIncompleteTurnMemory(memory, turnIncomplete);
  if (guarded.demoted) {
    logger.info('memory-extractor: demoted permanent memory from an incomplete turn', {
      title: memory.title, from: memory.type, to: guarded.memory.type,
      importance: memory.importance,
      detected: input.turn_incomplete === undefined ? 'self' : 'caller',
      session_id: input.session_id ?? null, agent_id: input.agent_id ?? null,
    });
  }

  try {
    logHive('archivist_extracted', `memory-extractor: Archivist extracted "${guarded.memory.title}" (${guarded.memory.type}, importance ${guarded.memory.importance.toFixed(2)})`, input.agent_id ?? undefined, {
        type:       guarded.memory.type,
        importance: guarded.memory.importance,
        confidence: guarded.memory.confidence,
        tags:       guarded.memory.tags,
        session_id: input.session_id ?? null,
        agent_name: input.agent_name ?? null,
      });
  } catch { /* never let hive logging crash extraction */ }

  return guarded.memory;
}
