import { bgChatCompletion } from './openai-client';
import { config } from '../config';
import { logger } from '../utils/logger';
import { stripNegationTags } from '../system/agent-caps-format';
import { getDb, updateAgentRecord } from '../db';

/**
 * Agent-capability auto-extraction.
 *
 * Generates ROUTING METADATA (a small array of positive capability tags) from an
 * agent's own title + system_prompt, so the task-decomposer/router have real
 * signal instead of guessing off a thin title. Used by:
 *   - the one-time backfill script (scripts/backfill-agent-capabilities.ts)
 *   - the on-create / on-edit hooks in routes.ts (fire-and-forget regen)
 *
 * ── POSITIVE TAGS ONLY (reconciled with 2026-07-15 durable-fix) ──────────────
 * The original 2026-07-10 spec also emitted `not-*` / `-only` EXCLUSION tags.
 * That convention was deliberately reversed by the 2026-07-15
 * `decomposer-router-durable-fix`: negation tags render as POSITIVE skills on
 * substring match, inverting routing. A boot migration (db.ts) AND a read-time
 * filter (agent-caps-format.ts `formatAgentCapabilities`) now strip `not-*`/
 * `not_*` everywhere. So this extractor emits POSITIVE tags only, and — as
 * defense-in-depth — runs `stripNegationTags()` on its own output, so a stray
 * LLM-emitted negation tag can never be stored to collide with that migration.
 */

const MAX_TAG_LENGTH = 30;
const MAX_TOTAL_TAGS = 12;

function normalizeTag(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9\-_]/g, '');
}

/**
 * Lowercase, trim, collapse whitespace-to-dash, drop empties/duplicates, drop
 * over-length tags, strip any negation tag, and hard-cap the list. This is a
 * real clamp, not a prompt-only ask — LLMs don't reliably self-limit output
 * length under a "4-8 tags" instruction alone, and an unclamped list
 * permanently bloats the single shared routing prompt on every decompose call.
 */
export function clampTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const t = normalizeTag(raw);
    if (!t) continue;
    if (t.length > MAX_TAG_LENGTH) {
      logger.warn('capability-extractor: tag exceeds max length, dropping', { tag: t });
      continue;
    }
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  // Strip any negation tag the model may have slipped in despite instruction —
  // keeps stored data honest and consistent with the read path / boot migration.
  const positive = stripNegationTags(out);
  if (positive.length > MAX_TOTAL_TAGS) {
    logger.warn('capability-extractor: clamped tag list to max', {
      before: positive.length,
      after: MAX_TOTAL_TAGS,
    });
  }
  return positive.slice(0, MAX_TOTAL_TAGS);
}

/** Parse the model's JSON, with a regex fallback for truncated/fenced output. */
function tryRecoverCapabilities(raw: string): string[] | null {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned) as { capabilities?: unknown };
    if (Array.isArray(parsed.capabilities)) {
      return parsed.capabilities.filter((x): x is string => typeof x === 'string');
    }
    return null;
  } catch {
    // Fallback for truncated/wrapped responses. A response cut off at max_tokens
    // has an UNTERMINATED array (no closing `]`), so we can't match a complete
    // `[...]`. Instead, anchor on the "capabilities" key and harvest every
    // COMPLETE quoted string after it — a trailing unterminated quote (the cut-off
    // tag) is naturally ignored. The 12-tag clamp downstream makes over-harvest
    // harmless.
    const keyIdx = cleaned.search(/"capabilities"\s*:\s*\[/);
    if (keyIdx === -1) return null;
    const bracketIdx = cleaned.indexOf('[', keyIdx);
    if (bracketIdx === -1) return null;
    // Stop at the array's closing `]` if present, else scan to end (truncated).
    const closeIdx = cleaned.indexOf(']', bracketIdx);
    const segment = cleaned.slice(bracketIdx + 1, closeIdx === -1 ? undefined : closeIdx);
    const strings = segment.match(/"((?:[^"\\]|\\.)*)"/g);
    if (!strings || strings.length === 0) return null;
    return strings.map((s) => {
      try { return JSON.parse(s) as string; } catch { return s.replace(/^"|"$/g, ''); }
    });
  }
}

/**
 * Extract positive capability tags for one agent from its title + system prompt.
 * Returns a clamped (≤12), lowercased, deduped, negation-free array of tags.
 * Throws only if the model response is entirely unparseable.
 */
export async function extractCapabilitiesFromPrompt(
  name: string,
  description: string | null | undefined,
  systemPrompt: string | null | undefined,
): Promise<string[]> {
  const prompt =
    'You are analyzing an AI agent\'s system prompt to generate ROUTING METADATA for an ' +
    'automated task-decomposition system. Another LLM will read ONLY the output you produce ' +
    '(not the full system prompt) to decide whether to route a task to this agent. Be precise ' +
    'and specific — vague tags cause misrouting.\n\n' +
    'HARD CONSTRAINT: Do NOT infer, generalize, or extrapolate any capability that is not ' +
    'literally described in the system prompt below. Do not derive tags from personality traits ' +
    '(e.g. "analytical", "precise") or from adjacent/vocabulary associations (e.g. a "workflow ' +
    'engineering" mention does NOT imply "code-generation"; an "analytical" personality does NOT ' +
    'imply "data-analysis"). If the prompt does not explicitly cover a domain, that domain is not ' +
    'a capability of this agent — full stop.\n\n' +
    'Output POSITIVE capability tags only. Do NOT output negation/exclusion tags ' +
    '(no "not-*" prefixes, no "-only" suffixes) — those are not used by the router.\n\n' +
    `Agent name: ${name}\n` +
    `Current title/description: ${description ?? ''}\n` +
    'Full system prompt:\n' +
    '---\n' +
    `${systemPrompt ?? ''}\n` +
    '---\n\n' +
    'Return ONLY valid JSON:\n' +
    '{\n' +
    '  "capabilities": ["4-8 short lowercase tags, specific not generic, each traceable to an explicit line in the system prompt"]\n' +
    '}';

  const response = await bgChatCompletion(
    {
      model: config.background.model,
      messages: [{ role: 'system' as const, content: prompt }],
      temperature: 0.2,
      max_tokens: 400,
      stream: false,
    },
    { label: 'capability-extractor', preferGemini: true },
  );

  const rawContent =
    (response as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content?.trim() ?? '';
  const parsed = tryRecoverCapabilities(rawContent);
  if (!parsed) {
    throw new Error(`Unparseable capability extraction response: ${rawContent.slice(0, 200)}`);
  }

  const tags = clampTags(parsed);
  logger.info('capability-extractor: extracted', { name, tags });
  return tags;
}

// ── Self-healing sweep ────────────────────────────────────────────────────
//
// The on-create/on-edit hooks in routes.ts (fire-and-forget regen) have been
// silently lost from the live checkout multiple times (2026-07-15, -22, -28)
// despite being committed — this is a shared, multi-agent, frequently-
// uncommitted working tree, and routes.ts gets clobbered by concurrent WIP
// edits/stashes independent of git history. Re-adding the hook a 4th time
// doesn't fix the actual failure mode (file drift), so this sweep makes the
// invariant self-healing instead of "must never regress": any active,
// non-temporary agent with a system_prompt but empty capabilities gets
// caught and backfilled automatically, regardless of whether the create/edit
// hooks are currently present. Runs on the existing 5-min cleanup tick.
let sweepInFlight = false;

export async function sweepMissingAgentCapabilities(): Promise<number> {
  if (sweepInFlight) return 0;
  sweepInFlight = true;
  try {
    const db = getDb();
    const rows = db.prepare(`
      SELECT id, name, description, system_prompt FROM agents
      WHERE status = 'active' AND (temporary IS NULL OR temporary != 1)
        AND (capabilities IS NULL OR capabilities = '[]' OR capabilities = '')
        AND system_prompt IS NOT NULL AND trim(system_prompt) != ''
    `).all() as Array<{ id: string; name: string; description: string | null; system_prompt: string }>;

    let fixed = 0;
    for (const row of rows) {
      try {
        const caps = await extractCapabilitiesFromPrompt(row.name, row.description, row.system_prompt);
        updateAgentRecord(row.id, { capabilities: caps });
        logger.info('capability-sweep: backfilled', { agentId: row.id, name: row.name, caps });
        fixed++;
      } catch (err) {
        logger.warn('capability-sweep: extraction failed for agent', {
          agentId: row.id, name: row.name, error: (err as Error).message,
        });
      }
    }
    return fixed;
  } finally {
    sweepInFlight = false;
  }
}
