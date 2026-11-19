import { bgChatCompletion } from '../agent/openai-client';
import { streamAntigravityChat } from '../providers/antigravity';
import { config } from '../config';
import { logger } from '../utils/logger';
import { logHive } from './hive-mind';
import {
  listSkills, createSkill, updateSkill, getSkill,
  renderSkillMarkdown, sanitizeSkillName,
} from '../skills/skill-loader';
import {
  buildSkillEmbedText,
  embedSkillText,
  findNearestSkill,
  upsertSkillEmbedding,
  type NearestSkill,
} from '../skills/skill-index';
import { getDb } from '../db';
import type { MemoryIndexRow } from '../memory/memory-service';
import fs from 'fs';
import path from 'path';

export interface SkillForgeInput {
  sessionId:     string;
  agentId?:      string;
  userText:      string;
  assistantText: string;
  toolCallCount: number;
}

// Thresholds and write-rate caps live in config.skillForge — see the measured
// rationale there. Nothing in this file hardcodes them.

/**
 * Extract the first balanced JSON object from a model response.
 * Chatty bg models (gemini-3.5-flash / haiku) often return the required
 * `{...}` object followed by a trailing sentence ("This excerpt doesn't
 * contain a reusable skill..."). Naive JSON.parse succeeds on the object
 * then throws "Unexpected non-whitespace character after JSON". This
 * brace-depth scanner (string/escape aware) grabs just the object and
 * ignores any trailing prose — recovering real skills that come wrapped
 * in commentary and silencing the empty-sentinel noise.
 */
function extractJsonObject(raw: string): string {
  const start = raw.indexOf('{');
  if (start === -1) return raw;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < raw.length; i++) {
    const c = raw[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (!inStr) {
      if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return raw.slice(start, i + 1);
    }
  }
  return raw.slice(start);
}

function tokenize(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/\b\w{3,}\b/g) ?? []);
}

// ── Admission gate (T0: deterministic, no model call) ───────────────────────
// Runs BEFORE generate() on purpose — authoring is an LLM call, so declining
// early saves the spend as well as the skill directory.

export type DeclineReason =
  | 'below_tool_floor'
  | 'below_char_floor'
  | 'per_session_cap'
  | 'per_hour_cap';

export interface AdmitResult {
  ok:       boolean;
  reason?:  DeclineReason;
  observed?: number;
  cap?:     number;
}

// In-process per-session counter. A session is handled by one process, so this
// is exact. Pruned on read so a long-lived process does not accumulate keys.
const _sessionForges = new Map<string, { n: number; ts: number }>();
const SESSION_TTL_MS = 6 * 3600_000;

function _pruneSessionForges(): void {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [k, v] of _sessionForges) if (v.ts < cutoff) _sessionForges.delete(k);
}

/** Record a successful authoring against the session budget. Exported so the
 *  gate's cap behaviour is testable and so any future authoring path can
 *  report its writes — an unreported write leaves the session counter reading
 *  as permanently unspent, which is how checkMemoryWriteBudget's caps sat
 *  dormant for months. */
export function recordForge(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  const e = _sessionForges.get(sessionId);
  if (e) { e.n++; e.ts = Date.now(); }
  else _sessionForges.set(sessionId, { n: 1, ts: Date.now() });
  if (_hourCache) _hourCache.n++;   // keep the cache honest between refreshes
}

/** Writes-in-the-last-hour, counted from hive_mind: authoritative and
 *  correct across processes, unlike an in-process ring. Short TTL so a cap
 *  releases promptly.
 *
 *  BOTH write actions are counted. recordForge() is called on the patch path
 *  AND the create path, and it bumps _hourCache.n on both -- so if this query
 *  counted only 'skill_authored', a patch would spend the hourly budget for
 *  up to HOUR_CACHE_TTL_MS and then silently stop spending it once the cache
 *  refreshed from the DB. That is two counters disagreeing about one quantity,
 *  which is how the hive span data became untrustworthy. Keep this IN list in
 *  sync with every logHive() call that follows a recordForge(). */
const FORGE_WRITE_ACTIONS = ['skill_authored', 'skill_patched'] as const;
let _hourCache: { n: number; ts: number } | null = null;
const HOUR_CACHE_TTL_MS = 60_000;

function authoredLastHour(): number | null {
  if (_hourCache && Date.now() - _hourCache.ts < HOUR_CACHE_TTL_MS) return _hourCache.n;
  try {
    const row = getDb().prepare(
      `SELECT COUNT(*) AS n FROM hive_mind
        WHERE action IN ('skill_authored','skill_patched')
          AND created_at > datetime('now','-1 hour')`,
    ).get() as { n: number };
    _hourCache = { n: row?.n ?? 0, ts: Date.now() };
    return _hourCache.n;
  } catch {
    return null;   // unreadable — see the fail-CLOSED note in admit()
  }
}

export function admit(input: SkillForgeInput): AdmitResult {
  return admitWith(input, config.skillForge.perHourMax > 0 ? authoredLastHour() : 0);
}

/**
 * The policy decision, with the one I/O-dependent input passed in.
 * `hourCount` is null when the count could not be read.
 *
 * Split out so the gate's behaviour — including the fail-closed branch — is
 * testable without a database. admit() above is the production entry point;
 * tests drive THIS function so they exercise real policy code rather than
 * re-deriving the rules, which is how an ordering guard ends up passing
 * against an assembly it no longer describes.
 */
export function admitWith(input: SkillForgeInput, hourCount: number | null): AdmitResult {
  const cfg = config.skillForge;

  // Both signals required. The old gate OR'd them, and a long reply is
  // evidence of verbosity, not of a reusable procedure.
  if (input.toolCallCount < cfg.minToolCalls) {
    return { ok: false, reason: 'below_tool_floor', observed: input.toolCallCount, cap: cfg.minToolCalls };
  }
  if (input.assistantText.length < cfg.minChars) {
    return { ok: false, reason: 'below_char_floor', observed: input.assistantText.length, cap: cfg.minChars };
  }

  if (cfg.perSessionMax > 0 && input.sessionId) {
    _pruneSessionForges();
    const n = _sessionForges.get(input.sessionId)?.n ?? 0;
    if (n >= cfg.perSessionMax) {
      return { ok: false, reason: 'per_session_cap', observed: n, cap: cfg.perSessionMax };
    }
  }

  if (cfg.perHourMax > 0) {
    const n = hourCount;
    // Fails CLOSED — a DELIBERATE divergence from checkMemoryWriteBudget(),
    // which fails open because a dropped memory is worse than an over-cap
    // write. Here the asymmetry is inverted: a skill not written costs nothing
    // (7,463 on disk, 25 runnable, none ever load-bearing), while an extra one
    // is permanent debt. Do not "fix" this to match the memory pipeline.
    if (n === null || n >= cfg.perHourMax) {
      return { ok: false, reason: 'per_hour_cap', observed: n ?? -1, cap: cfg.perHourMax };
    }
  }

  return { ok: true };
}

// ── Novelty (T0: deterministic) ─────────────────────────────────────────────
// MEASURED LIMIT, 2026-11-11, 604,450 sampled pairs over the live 7,463-skill
// corpus (median description 13 tokens, median body 131 tokens):
//
//   body-Jaccard  >= 0.4 →     3 pairs      >= 0.5 → 0      >= 0.6 → 0
//   desc-Jaccard  >= 0.4 →     7 pairs      >= 0.5 → 1      >= 0.6 → 0
//
// The corpus is semantically redundant but lexically DIVERSE — 552 skills carry
// "verify" in the name, 449 "diagnose" — so no keyword/Jaccard threshold can
// separate duplicates from novel work. The old `desc overlap > 0.6` gate was
// not merely mis-tuned; at 0.6 it fires on 0 of 604k real pairs, and lowering
// it only trades a useless gate for a false-positive one.
//
// So this stays narrow and honest: it catches name permutations
// (`cross-reference-roster` vs `roster-cross-reference` — measured 2026-11-11:
// 8 such groups, 16 skills, over the live 7,472-skill corpus)
// and nothing more. SEMANTIC dedupe cannot be done lexically, which is what
// let the corpus reach 7,472; it now lives in classifyWith() over the
// embedding index. This check is kept as the FIRST rung because it is free —
// no embed call, no DB read beyond the skill cache.
const NAME_PERMUTATION_CHECK = true;

export function nameTokenSet(name: string): string {
  return [...new Set(name.split('-').filter(Boolean))].sort().join('|');
}

interface GeneratedSkill { name: string; description: string; body: string }

// ── Reuse ladder (T0 decision over the semantic index) ──────────────────────
//
// THE ROOT CAUSE THIS FIXES. The forge was create-only: it could decline, or
// it could mint a new directory. It had no third move. So a near-duplicate
// observation had exactly two outcomes — a new row, or the lesson thrown away.
// Neither is right, and the first one is what produced the corpus.
//
// The ladder, cheapest decision first:
//   1. name permutation          -> decline   (deterministic, no embed)
//   2. index unavailable         -> decline   (fail CLOSED, see below)
//   3. score >= duplicateMin     -> decline   (restatement; nothing to add)
//   4. score >= patchMin         -> PATCH the nearest skill
//   5. otherwise                 -> create

export type ForgeAction = 'create' | 'patch' | 'decline';

export type ClassifyReason =
  | 'name_permutation'
  | 'index_unavailable'
  | 'semantic_duplicate'
  | 'patch_disabled';

export interface Classification {
  action:  ForgeAction;
  reason?: ClassifyReason;
  target?: string;
  score?:  number;
}

/**
 * The decision, with the I/O-dependent input passed in. `nearest` is null when
 * the index could not be consulted at all — which is NOT the same as "no match
 * found" and must not be collapsed into it.
 *
 * Split out from the embedding call so the bands are testable without a
 * network or a database. Tests drive THIS function; a test that re-derives the
 * bands locally passes happily against production code that no longer uses
 * them.
 */
export function classifyWith(
  candidateName: string,
  nearest: NearestSkill | null,
  indexAvailable: boolean,
): Classification {
  const cfg = config.skillForge;

  // Cheapest check first and it needs no embedding at all.
  if (NAME_PERMUTATION_CHECK) {
    const sig = nameTokenSet(candidateName);
    if (sig && listSkills().some(s => nameTokenSet(s.name) === sig)) {
      return { action: 'decline', reason: 'name_permutation' };
    }
  }

  // Fails CLOSED. Same asymmetry as the hourly cap: a skill not written costs
  // nothing, an extra one is permanent debt. An embedding outage therefore
  // turns authoring off rather than reverting to the lexical gate that is
  // measured dead on this corpus (body-Jaccard@0.5 matched 0 of 604k pairs).
  // Logged under its own reason so "the forge went quiet" is diagnosable
  // instead of looking like a healthy decline mix.
  if (!indexAvailable) return { action: 'decline', reason: 'index_unavailable' };

  if (!nearest) return { action: 'create' };

  if (nearest.score >= cfg.duplicateMin) {
    return { action: 'decline', reason: 'semantic_duplicate', target: nearest.name, score: nearest.score };
  }

  if (nearest.score >= cfg.patchMin) {
    // Even with patching off, this band must DECLINE rather than create — the
    // dedupe win is independent of whether we can merge.
    if (!cfg.patchEnabled) {
      return { action: 'decline', reason: 'patch_disabled', target: nearest.name, score: nearest.score };
    }
    return { action: 'patch', target: nearest.name, score: nearest.score };
  }

  return { action: 'create', score: nearest.score };
}

// ── Patch validation (deterministic) ────────────────────────────────────────

export type PatchRejection = 'empty' | 'shrink' | 'oversized' | 'low_recall';

export interface PatchCheck {
  ok:      boolean;
  reason?: PatchRejection;
  recall?: number;
}

/**
 * Guard a merged body before it overwrites a real file.
 *
 * A patch is the only destructive write in this subsystem, and `.claude/` is
 * gitignored in the main repo — the only version control is a 6-hourly backup
 * timer to a private branch, so the worst-case recovery window is six hours.
 * That is why these checks are deterministic rather than trusting the merge
 * model's own claim that it preserved the original: the failure that matters
 * is not a bad addition, it is a fluent rewrite that silently drops content.
 */
export function validatePatch(originalBody: string, mergedBody: string): PatchCheck {
  const cfg = config.skillForge;
  const orig = (originalBody ?? '').trim();
  const next = (mergedBody ?? '').trim();

  if (!next) return { ok: false, reason: 'empty' };
  // A patch adds; it never trades length for brevity. Cheap first filter.
  if (next.length < orig.length) return { ok: false, reason: 'shrink' };
  if (orig.length > 0 && next.length > orig.length * cfg.patchMaxGrowth) {
    return { ok: false, reason: 'oversized' };
  }

  // Token recall of the ORIGINAL in the merged body. Length alone cannot catch
  // a same-size rewrite that replaces the content wholesale.
  const ot = tokenize(orig);
  if (ot.size === 0) return { ok: true, recall: 1 };
  const nt = tokenize(next);
  let kept = 0;
  for (const t of ot) if (nt.has(t)) kept++;
  const recall = kept / ot.size;
  if (recall < cfg.patchMinRecall) return { ok: false, reason: 'low_recall', recall };
  return { ok: true, recall };
}

const PATCH_SYSTEM =
  'You improve an EXISTING skill document using a new observation. ' +
  'Output JSON with a single key: body. ' +
  'RULES: preserve every step and caveat already present — you may reword for flow but never drop content. ' +
  'Integrate only what the observation genuinely adds. ' +
  'Keep it a general procedure: no task-specific names, values, hostnames or IDs. ' +
  'Return {"body":""} if the observation adds nothing the document does not already cover.';

/** Snapshot the pre-patch file next to it so a bad merge is revertible
 *  immediately rather than waiting on the 6-hourly backup. A single previous
 *  version, so it cannot grow. Named with a leading dot: walkSkills() only
 *  ever reads `<dir>/SKILL.md`, so this is invisible to the loader. */
function snapshotBeforePatch(skillPath: string): void {
  try {
    const dir = path.dirname(skillPath);
    fs.copyFileSync(skillPath, path.join(dir, '.SKILL.md.prepatch'));
  } catch (err) {
    logger.debug('skill-forge: prepatch snapshot failed', { reason: String(err) });
  }
}

const SKILL_SYSTEM =
  'You generate reusable skill documentation from conversation excerpts. ' +
  'Output JSON with keys: ' +
  'name (kebab-case slug ≤40 chars), ' +
  'description (one sentence ≤120 chars), ' +
  'body (step-by-step procedure ≤400 words, no task-specific names or values). ' +
  'Return {"name":"","description":"","body":""} if the content is not worth a skill.';

/**
 * One provider ladder, used by BOTH authoring and patching.
 *
 * Factored out rather than copied: the patch path needs the identical
 * antigravity -> OpenRouter/MiniMax fallback, and a second hand-rolled copy of
 * it is a second place for the lane flags to drift. Returns null on any
 * failure (already logged); callers must not distinguish "model said nothing"
 * from "model was unreachable" by guessing.
 */
async function callForgeModel(
  systemPrompt: string,
  context: string,
  sessionId: string,
  agentId?: string,
): Promise<string | null> {
  const useAntigravity   = config.skillForge.provider === 'antigravity';
  const useOpenRouter    = config.skillForge.provider === 'openrouter';
  const antigravityModel = config.skillForge.antigravityModel;
  // The OpenRouter fallback model: honor SKILL_FORGE_MODEL (default Gemini 2.5
  // Flash Lite). bgChatCompletion() tries the VoidAI bg model (haiku) first, then this.
  const fallbackModel = useOpenRouter
    ? (process.env.SKILL_FORGE_MODEL?.trim() || 'google/gemini-2.5-flash-lite')
    : (config.background.model ?? config.voidai.skillForgeModel);
  let raw: string;

  if (useAntigravity) {
    try {
      const chunks: string[] = [];
      for await (const chunk of streamAntigravityChat({
        prompt:       context,
        systemPrompt,
        model:        antigravityModel,
      })) {
        chunks.push(chunk);
      }
      raw = chunks.join('').replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, '').trim();
    } catch (agErr) {
      logHive('skill_forge_fallback', 'skill-forge: antigravity failed, falling back to OpenRouter', agentId,
        { reason: String(agErr), sessionId, fallbackModel });
      try {
        // Native MiniMax-M3 lane — off VoidAI's flaky proxy path.
        const resp = await bgChatCompletion({
          model: fallbackModel,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user',   content: context },
          ],
          temperature: 0.3,
        }, { preferMinimax: true, label: 'skill-forge' });
        raw = (resp.choices[0]?.message?.content ?? '{}')
          .replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, '').trim();
      } catch (fbErr) {
        logHive('skill_forge_failed', 'skill-forge: fallback also failed', agentId,
          { reason: String(fbErr), sessionId, errorType: 'api' });
        return null;
      }
    }
  } else {
    try {
      // Native MiniMax-M3 lane — off VoidAI's flaky proxy path.
      const resp = await bgChatCompletion({
        model: fallbackModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user',   content: context },
        ],
        temperature: 0.3,
      }, { preferMinimax: true, label: 'skill-forge' });
      raw = (resp.choices[0]?.message?.content ?? '{}')
        .replace(/^```(?:json)?\s*/m, '').replace(/\s*```$/m, '').trim();
    } catch (err) {
      logHive('skill_forge_failed', 'skill-forge: LLM API error', agentId,
        { reason: String(err), sessionId, errorType: 'api' });
      return null;
    }
  }
  return raw;
}

/**
 * Merge a new observation into an EXISTING skill, in place.
 *
 * This is the rung the forge never had. Without it a near-duplicate
 * observation has only two outcomes — a new directory, or the lesson
 * discarded — so quality cannot accumulate, only quantity.
 */
export async function patchExisting(
  targetName: string,
  candidate: GeneratedSkill,
  score: number | undefined,
  sessionId: string,
  agentId?: string,
): Promise<boolean> {
  const target = getSkill(targetName);
  if (!target) {
    // Index row without a file on disk — the index is stale for this name.
    logger.warn('skill-forge: patch target missing on disk', { targetName });
    return false;
  }
  // updateSkill() would throw on these; declining is cheaper and, more to the
  // point, falling through to create() here would mint the near-duplicate of a
  // read-only skill that this whole ladder exists to prevent.
  if (target.source !== 'project') {
    logger.info('skill-forge: declined', { reason: 'target_not_editable', target: targetName, source: target.source, score });
    return false;
  }

  const mergeContext =
    `EXISTING SKILL: ${target.name}\n` +
    `DESCRIPTION: ${target.description}\n\n` +
    `--- EXISTING BODY ---\n${target.body}\n\n` +
    `--- NEW OBSERVATION ---\n${candidate.body}`;

  const raw = await callForgeModel(PATCH_SYSTEM, mergeContext, sessionId, agentId);
  if (raw === null) return false;

  let merged: { body?: string };
  try {
    merged = JSON.parse(extractJsonObject(raw)) as { body?: string };
  } catch (err) {
    logHive('skill_forge_failed', 'skill-forge: patch JSON parse error', agentId,
      { reason: String(err), sessionId, errorType: 'parse', raw: raw.slice(0, 200) });
    return false;
  }

  // The honest "nothing to add" signal, and the one that actually fires —
  // see the duplicateMin measurement in config. A model that read both
  // documents is a better judge of redundancy than a cosine threshold.
  if (!merged.body?.trim()) {
    logger.info('skill-forge: declined', { reason: 'patch_no_addition', target: targetName, score });
    return false;
  }

  const check = validatePatch(target.body, merged.body);
  if (!check.ok) {
    // warn, not info: a rejected patch means the merge model tried to rewrite
    // away existing content. Frequent hits here mean the merge prompt is wrong,
    // which is a problem to fix rather than a healthy decline.
    logHive('skill_patch_rejected', `skill-forge: patch rejected (${check.reason}) for "${targetName}"`, agentId,
      { skill_name: targetName, reason: check.reason, recall: check.recall, score, sessionId });
    logger.warn('skill-forge: patch rejected', { target: targetName, reason: check.reason, recall: check.recall });
    return false;
  }

  snapshotBeforePatch(target.path);
  try {
    updateSkill(target.name, { body: merged.body });
  } catch (err) {
    logHive('skill_forge_failed', `skill-forge: updateSkill failed: ${String(err)}`, agentId,
      { reason: String(err), sessionId, skill_name: targetName });
    return false;
  }

  // A patch IS a write and must spend the same budget as a create. An
  // unreported write leaves the session counter reading as permanently
  // unspent, which is exactly how checkMemoryWriteBudget's caps sat dormant
  // for months.
  recordForge(sessionId);

  // Re-embed from the bytes actually on disk, not from what we think we wrote.
  // Skipping this leaves the row scoring the PRE-patch text: the same skill
  // stays eligible for the same patch forever, and the next candidate is
  // compared against content that no longer exists.
  await reindexSkill(target.name, target.path);

  logHive('skill_patched', `skill-forge: patched "${target.name}"`, agentId,
    { skill_name: target.name, score, recall: check.recall, sessionId,
      bytes_before: target.body.length, bytes_after: merged.body.trim().length });
  logger.info('skill-forge: skill patched', { name: target.name, score, recall: check.recall });
  return true;
}

/** Refresh one index row from disk. Logged loudly on failure — a stale row is
 *  silent and degrades every later decision. */
async function reindexSkill(name: string, skillPath: string): Promise<void> {
  try {
    const md = fs.readFileSync(skillPath, 'utf-8');
    const embed = buildSkillEmbedText(name, md);
    const emb = await embedSkillText(embed.text);
    if (!emb) {
      logger.warn('skill-forge: index row is now STALE (embed unavailable)', { name });
      return;
    }
    if (!upsertSkillEmbedding(name, embed, emb.vector, emb.model)) {
      logger.warn('skill-forge: index row is now STALE (upsert failed)', { name });
    }
  } catch (err) {
    logger.warn('skill-forge: index row is now STALE', { name, reason: String(err) });
  }
}

async function generate(context: string, sessionId: string, agentId?: string): Promise<boolean> {
  const raw = await callForgeModel(SKILL_SYSTEM, context, sessionId, agentId);
  if (raw === null) return false;

  let parsed: GeneratedSkill;
  try {
    parsed = JSON.parse(extractJsonObject(raw)) as GeneratedSkill;
  } catch (err) {
    logHive('skill_forge_failed', 'skill-forge: JSON parse error', agentId,
      { reason: String(err), sessionId, errorType: 'parse', raw: raw.slice(0, 200) });
    return false;
  }

  if (!parsed.name?.trim() || !parsed.body?.trim() || !parsed.description?.trim()) return false;

  // Sanitize up front. createSkill() sanitizes internally, so leaving it until
  // then means we embed and index under one name and write under another —
  // the index key would not match the file, and the next comparison misses.
  const name = sanitizeSkillName(parsed.name);
  if (!name) return false;

  // Render the candidate as the exact bytes createSkill() would write, then
  // embed it the same way the index was built. Both go through single
  // composition points on purpose: a candidate scored against a differently
  // shaped text is not a weaker comparison, it is a meaningless one, and it
  // fails silently.
  const candidateMd = renderSkillMarkdown({
    name,
    description: parsed.description,
    body:        parsed.body,
  });
  const embed = buildSkillEmbedText(name, candidateMd);
  const emb = await embedSkillText(embed.text);
  const nearest = emb ? findNearestSkill(emb.vector, emb.model) : null;

  const verdict = classifyWith(name, nearest, emb !== null);
  logger.debug('skill-forge: classified', {
    name, action: verdict.action, reason: verdict.reason,
    target: verdict.target, score: verdict.score,
  });

  if (verdict.action === 'decline') {
    logger.info('skill-forge: declined', {
      reason: verdict.reason, target: verdict.target, score: verdict.score, name, sessionId,
    });
    return false;
  }

  if (verdict.action === 'patch' && verdict.target) {
    return patchExisting(verdict.target, { ...parsed, name }, verdict.score, sessionId, agentId);
  }

  try {
    createSkill({
      name,
      description: parsed.description,
      body:        parsed.body,
      triggers:    [],
      tools:       [],
      scripts:     [],
      always_on:   false,
      authoredBy:  agentId,
    });
    recordForge(sessionId);
    // Index the row we just wrote. Without this a brand-new skill is invisible
    // to the ladder, so the very next near-duplicate creates another one.
    if (emb) upsertSkillEmbedding(name, embed, emb.vector, emb.model);
    logHive('skill_authored', `skill-forge: authored "${name}"`, agentId,
      { skill_name: name, sessionId, nearest: nearest?.name, nearest_score: nearest?.score });
    logger.info('skill-forge: skill authored', { name, nearest_score: nearest?.score });
    return true;
  } catch (err) {
    const msg = String(err);
    if (!msg.includes('already exists')) {
      logHive('skill_forge_failed', `skill-forge: createSkill failed: ${msg}`, agentId,
        { reason: msg, sessionId });
    }
    return false;
  }
}

export async function evaluate(input: SkillForgeInput): Promise<void> {
  const verdict = admit(input);
  if (!verdict.ok) {
    // info, not warn: declining is the gate working. Logged so the decline
    // mix is observable — if `below_tool_floor` dominates forever, the forge
    // is effectively off and that is a decision to make explicitly, not a
    // state to drift into.
    logger.info('skill-forge: declined', {
      reason: verdict.reason, observed: verdict.observed, cap: verdict.cap,
      sessionId: input.sessionId,
    });
    // Also to hive_mind. The log line above existed and was NOT enough: the
    // decline mix is only comparable against skill_authored/skill_patched if it
    // lives in the same queryable place, and "observable in principle, via a
    // 40 MB grep" is the same shape of gap as a health check that writes to a
    // file nobody reads. `observed` and `cap` are carried so a decline says
    // which floor bit and by how much, not merely that one did.
    logHive('skill_forge_declined', `skill-forge: declined (${verdict.reason})`, input.agentId,
      { reason: verdict.reason, observed: verdict.observed, cap: verdict.cap, sessionId: input.sessionId });
    return;
  }
  const context =
    `User: ${input.userText.slice(0, 800)}\n\nAssistant: ${input.assistantText.slice(0, 2000)}`;
  await generate(context, input.sessionId, input.agentId);
}

/**
 * Author a skill from a promoted memory. OFF by default — see
 * config.skillForge.fromMemory. Nothing calls this automatically; the
 * dream-cycle trigger was removed 2026-11-11 after measuring that it had
 * authored zero skills in the corpus' entire history.
 */
export async function generateFromMemory(memory: MemoryIndexRow): Promise<void> {
  if (!config.skillForge.fromMemory) return;
  try {
    const authored = await generate(
      `Recurring procedural memory:\nTitle: ${memory.title}\n${memory.summary ?? ''}`,
      memory.session_id ?? 'dream-cycle',
      memory.agent_id ?? undefined,
    );
    if (authored) {
      logHive('skill_promoted_from_memory',
        `skill-forge: promoted procedural memory "${memory.title}"`,
        memory.agent_id ?? undefined,
        { memory_id: memory.id });
    }
  } catch (err) {
    logger.debug('skill-forge: generateFromMemory swallowed error', { reason: String(err) });
  }
}
