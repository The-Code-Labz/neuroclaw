// Agent-facing memory helpers — backing for the LLM tools registered in alfred.ts.
// All paths are wrapped so a vault outage cannot crash the chat loop.

import { config } from '../config';
import { logger } from '../utils/logger';
import { logHive } from '../system/hive-mind';
import {
  indexMemory, listMemoryIndex, type MemoryIndexRow,
} from './memory-service';
import { initialSalience, clamp01, isKnownMemoryType, decayClassFor } from './memory-scorer';
import { retrieve, toAgentFacing, type AgentFacingRetrieval } from './memory-retriever';
import { findDuplicateMemoryId } from './memory-pipeline';
import { gateInjectionCandidates } from './injection-gate';
import { rerankAvailability, type RerankAvailability } from '../system/reranker';

// ── In-memory prefetch cache for memory context blocks ───────────────────────
// Reduces time-to-first-chunk by caching retrieval results across turns.
// Key: agentId + query prefix; TTL: 45s.

interface MemoryCacheEntry {
  promise: Promise<string>;
  ts: number;
}

const _memoryCtxCache = new Map<string, MemoryCacheEntry>();
const MEMORY_CTX_TTL_MS = 45_000;

function _cacheKey(agentId: string | null | undefined, query: string): string {
  return `${agentId ?? 'none'}:${query.slice(0, 80).toLowerCase()}`;
}

function _pruneMemoryCache(): void {
  const cutoff = Date.now() - MEMORY_CTX_TTL_MS;
  for (const [k, v] of _memoryCtxCache) {
    if (v.ts < cutoff) _memoryCtxCache.delete(k);
  }
}

/* ─────────────── exempt-tier preinject cap (dilution P0, change 3) ───────── */

/**
 * Cap how many decay-exempt hits one injected block may carry.
 *
 * WHY, given the relevance floor already exists: the floor controls ADMISSION,
 * this controls COMPOSITION. Among rows that legitimately clear the floor,
 * exempt rows (procedural/preference/user_model/agent) still rank above their
 * relevance warrants forever, because `rankScore`'s decay multiplier is 1 for
 * them at every age (halfLifeDaysFor returns null — memory-scorer.ts). Measured
 * 2026-10-28: 22,267 exempt rows are already older than 60 days and the dream
 * cycle mints ~73 more per night. The block then hands the model three immortal
 * procedures under the instruction "Cite these by title when they apply", and
 * the model force-fits them — the "stuck on one thing / repetitive" symptom.
 *
 * Counted across the WHOLE block rather than per group: `user_model` and
 * `agent` are exempt but categorize() files them under `Other`, so a per-group
 * cap would miss them. Non-exempt hits are never dropped here — this cap can
 * only ever make room for time-ranked recall, never shrink it.
 *
 * Keep-set is keyed by OBJECT IDENTITY, not title: titles are not unique in the
 * vault (dream-cycle merges produce near-duplicate titles by construction), and
 * a title-keyed set would silently keep every row sharing a kept row's title —
 * i.e. the cap would under-drop exactly on the rows that most need capping.
 * Safe because every hit object appears in exactly one category array, so the
 * array handed in has no repeated references.
 *
 * `cap <= 0` (or NaN) returns the input array by reference: byte-identical.
 */
export function applyExemptCap<T extends { type: string; score?: number }>(
  hits: T[],
  cap: number,
  decayClass: (type: string) => 'exempt' | 'full' | 'slow',
): { kept: T[]; dropped: number } {
  if (!(cap > 0)) return { kept: hits, dropped: 0 };
  const exempt = hits.filter(h => decayClass(h.type) === 'exempt');
  if (exempt.length <= cap) return { kept: hits, dropped: 0 };
  // Stable by construction: sort() is stable in V8, so equal scores keep the
  // incoming (already relevance-ranked) order and the survivor is deterministic.
  const keep = new Set(
    [...exempt].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, cap),
  );
  return {
    kept: hits.filter(h => decayClass(h.type) !== 'exempt' || keep.has(h)),
    dropped: exempt.length - cap,
  };
}

/* ───────────── cognition injection-verdict filter (Change 4, §4.6) ───────── */

/**
 * The set of `memory_id`s the cognition judge has condemned for AMBIENT
 * injection — `context_only` or `never_inject` at/above the confidence floor.
 *
 * "Judge once at birth, filter forever": this is a CACHE READ, never a judge
 * call. No judge call ever sits inside a turn (§3 invariant), which is why the
 * verdict lives in a table and this function imports a store, not a client.
 *
 * FAIL-OPEN, ALWAYS — and the direction is deliberate, so review must not
 * "fix" it. Missing row, db fault, unknown verdict value, low confidence, flag
 * off, hit without a `memory_id` → the row PASSES. The degradation target here
 * is TODAY'S BEHAVIOR, never silence; that is the inverse of the usual
 * security posture because a filter that empties an agent's memory block on a
 * db hiccup is a worse outage than one that occasionally injects a noisy row.
 * Same warn-level log shape as the retrieval-outage path below it.
 *
 * `search_memory` is untouched on purpose: a `never_inject` row stays fully
 * searchable. We are curating what INTERRUPTS an agent's reasoning, not
 * censoring what it may find.
 */
async function loadCondemnedMemoryIds(
  hits: Array<{ memory_id?: string }>,
): Promise<Set<string>> {
  const empty = new Set<string>();
  const cog = config.memoryCognition;
  // Kill switch (test 25): not armed → empty set → the caller's filter is a
  // provable no-op and the emitted block is byte-identical to today's, even
  // with condemned verdicts sitting in the table.
  if (!cog.armInject) return empty;
  const ids = hits.map(h => h.memory_id).filter((id): id is string => !!id);
  if (ids.length === 0) return empty;
  try {
    const { getVerdictsFor } = await import('./cognition/store');
    const verdicts = getVerdictsFor(ids);
    const condemned = new Set<string>();
    for (const [id, v] of verdicts) {
      if (v.inject_value !== 'context_only' && v.inject_value !== 'never_inject') continue;
      if (!(v.confidence >= cog.injectMinConfidence)) continue;
      condemned.add(id);
    }
    return condemned;
  } catch (err) {
    logger.warn('memory: preinject verdict lookup failed — injecting every survivor', {
      error: (err as Error)?.message ?? String(err),
    });
    return empty;
  }
}

function _buildMemoryContextBlockInner(opts: {
  query:    string;
  agentId?: string | null;
  limit?:   number;
}): Promise<string> {
  const cfg = config.memory;
  if (!cfg.preinjectEnabled) return Promise.resolve('');
  const limit = opts.limit ?? cfg.preinjectMax;
  if (limit <= 0 || !opts.query.trim()) return Promise.resolve('');
  // Relevance floor. cfg.preinjectMinScore was declared but had ZERO consumers
  // (grep-verified 2026-09-27) — every retrieved row was injected regardless of
  // score. It was wired that day and described here as a dormant SAFETY NET, on
  // a measurement showing real retrievals at 0.568–0.957 and off-topic queries
  // returning nothing. That description is now WRONG, and the correction is the
  // point: a harness probe on 2026-10-08 (12 nonsense queries vs the live
  // corpus) found gibberish scoring up to 0.557 with 32.4% of junk hits at or
  // above the old 0.45 default, and confirmed end-to-end that this function
  // injected unrelated memories for queries like "zqxwv kryptonite flangle".
  // The scorer moved under the comment. This filter is LOAD-BEARING, not
  // decorative — treat a change to it as a behaviour change.
  //
  // Cause: the composite is 0.6*relevance + 0.4*baseline, so a popular row's
  // salience/importance/recency can carry an irrelevant match over the floor on
  // its own. Default raised to 0.58; see src/config.ts for the full numbers and
  // the structural fix. Set MEMORY_PREINJECT_MIN_SCORE=0 to disable.
  //
  // CONDITIONAL ON THE CROSS-ENCODER (2026-11-26). Two floors, not one: the
  // measurement in config.ts shows 0.65 cuts junk 34 lines -> 1 at ZERO recall
  // cost while the reranker is live, and empties 7 of 27 blocks when it is
  // down. A single flat value therefore cannot be set correctly — the right
  // number depends on whether a second opinion existed for this turn.
  //
  // POSITION IS LOAD-BEARING: rerankAvailability() must be sampled INSIDE the
  // resolve callback, not here. The health cache is written by the rerank stage
  // that runs inside retrieve(); reading it before the retrieval is issued
  // samples the PREVIOUS turn, which on the first turn after a restart is
  // `unknown` and after an outage is a stale `live`.
  //
  // FAIL-SAFE: anything other than 'live' (down / disabled / unknown / stale)
  // falls back to the looser floor. The tighter value is only reachable on
  // positive evidence, never on an absence of bad news.
  const floorFor = (avail: RerankAvailability): number => {
    const flat = Number.isFinite(cfg.preinjectMinScore) ? cfg.preinjectMinScore : 0;
    if (avail !== 'live') return flat;
    const up = cfg.preinjectMinScoreRerankUp;
    // A rerank-up floor BELOW the fallback would be a loosening on the one path
    // we have evidence is safe to tighten — almost certainly a typo'd env.
    // Clamp rather than honour it, and never below the flat floor.
    return Number.isFinite(up) ? Math.max(up, flat) : flat;
  };
  return retrieve({ query: opts.query, agentId: opts.agentId ?? null, limit })
    .then(async (result) => {
      if (result.total === 0) return '';
      // Sampled here, post-retrieval: the rerank stage inside retrieve() has
      // now run and written the health verdict this turn depends on.
      const rerankAvail = rerankAvailability();
      const minScore = floorFor(rerankAvail);
      const lines: string[] = ['', '---', '## Relevant long-term memory'];
      const groupBy: { label: string; key: keyof typeof result }[] = [
        { label: 'Procedures',  key: 'procedures' },
        { label: 'Insights',    key: 'insights' },
        { label: 'Preferences', key: 'preferences' },
        { label: 'Other',       key: 'memory' },
      ];
      // Dilution P0 change 3 — the exempt cap counts across the WHOLE block, so
      // the minScore survivors have to be collected before anything is
      // rendered. Two phases, not one loop: `user_model`/`agent` rows are
      // decay-exempt but categorize() files them under `Other`, so a cap
      // applied per group would miss them and report a block as compliant
      // while it carried three immortal rows.
      // `memory_id` is widened in deliberately (cognition Change 4, §4.6). The
      // underlying objects are structurally `RetrievalHit`s and already carry
      // it (memory-retriever.ts:19), but this local alias NARROWED IT AWAY, so
      // the verdict filter below could not read `h.memory_id` through it at
      // all. Optional, because a hit lacking an id is verdict-unknown and must
      // pass — see the filter's fail-open contract.
      // `reranked` is widened in for the same reason (reranker wiring): the
      // composite-floor bypass filter reads it at line ~199.
      type Hit = { type: string; title: string; summary: string; score?: number; memory_id?: string; reranked?: boolean };
      let dropped = 0;
      const groups = groupBy.map((g) => {
        const all = (result[g.key] as Hit[] | undefined) ?? [];
        // Reranked hits bypass the composite floor: the rerank stage already
        // gated them at LOGIT scale (RAG_RERANK_MEMORY_MINSCORE, default -8)
        // and their score is a min-max normalised logit, not a composite.
        // Re-applying 0.58 here would double-gate and reintroduce the
        // domain-offset starvation the logit floor exists to prevent
        // (/shared/rerank-ab/RESULTS.md Finding 1: a 0-equivalent floor drops
        // the narrative and 3D rigging queries, both blind-labelled relevant).
        const arr = minScore > 0 ? all.filter(h => h.reranked === true || (h.score ?? 0) >= minScore) : all;
        dropped += all.length - arr.length;
        return { label: g.label, arr };
      });

      // Flattened in GROUP ORDER, which is also the cap's tie-break order:
      // exempt rows carry stock salience/importance pairs, so equal composite
      // scores are common and the survivor of a tie is decided by this
      // sequence. Changing the group order silently changes which memory the
      // agent is shown.
      const flat = groups.flatMap(g => g.arr);

      // ── Cognition injection-verdict filter (Change 4, §4.6) ──────────────
      //
      // A SECOND ASYNC LINK, not an await folded into this callback. The ids
      // are only knowable after `retrieve()` resolves, so a chained link is
      // the honest shape — and it keeps the read provably off the synchronous
      // path of the turn. The lookup is LOCAL (sqlite/supabase row read); it
      // must never make a network call, and a fetch spy pins that.
      //
      // POSITION IS LOAD-BEARING: this runs BEFORE applyExemptCap so a
      // condemned exempt row does not burn a scarce cap slot that a legitimate
      // exempt row needs. Moving it after the cap keeps every unit test green
      // and silently reintroduces the defect.
      //
      // Filtering `flat` alone is sufficient and deliberate: the render loop
      // below already intersects each group against `survivors`, which derives
      // from `flat`, so a hit removed here cannot reach the output through any
      // other path.
      // `async` (merge 2026-11-22): origin added this condemned-verdict wrapper
      // and local main added the awaited injection gate inside the region it
      // now encloses. Both sides merged cleanly and produced an `await` in a
      // sync callback — the callback has to be async for the gate to compile.
      // `.then` flattens the returned promise, so the outer contract is
      // unchanged and a non-running gate still emits a byte-identical block.
      return loadCondemnedMemoryIds(flat).then(async (condemned) => {
      const admitted = condemned.size === 0
        ? flat                                    // provable no-op: same reference
        : flat.filter(h => !(h.memory_id && condemned.has(h.memory_id)));
      const verdictDropped = flat.length - admitted.length;

      const cap  = applyExemptCap(admitted, cfg.preinjectExemptMax, decayClassFor);
      // Identity set, not titles — see applyExemptCap. When the cap is off this
      // set contains every hit, so the filter below is a provable no-op and the
      // emitted block is byte-identical.
      let survivors = new Set(cap.kept);

      // Local-model relevance gate — the LAST stage, and opt-in. Runs on the
      // cap's survivors because every cheap filter should precede the expensive
      // one: score floor and exempt cap are arithmetic, this is an LLM call.
      //
      // Ranked by SCORE here rather than reusing `flat`'s group order. The gate
      // protects rank 1 from being dropped (injection-gate.ts safety property
      // 2), and that guarantee is only meaningful against true retrieval rank —
      // `flat` leads with the first *procedure*, which on a given query may be
      // the weakest survivor in the block. Rendering still walks the original
      // group order, so a non-running gate leaves the emitted block
      // byte-identical.
      let gateDropped = 0;
      try {
        const ranked = [...cap.kept].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        const verdict = await gateInjectionCandidates(opts.query, ranked);
        if (verdict.ran) {
          gateDropped = ranked.length - verdict.kept.length;
          survivors   = new Set(verdict.kept);
        }
      } catch (err) {
        // Defence in depth: gateInjectionCandidates is written never to throw,
        // so this is unreachable by design. It exists because the cost of being
        // wrong about that is an exception during prompt build, which costs the
        // whole turn — far more than the memory lines the gate was trimming.
        logger.warn('memory: injection gate threw — injecting unfiltered', {
          error: (err as Error)?.message ?? String(err),
        });
      }

      let kept = 0;
      for (const g of groups) {
        const arr = g.arr.filter(h => survivors.has(h));
        if (arr.length === 0) continue;
        kept += arr.length;
        lines.push('');
        lines.push(`### ${g.label}`);
        for (const h of arr) {
          lines.push(`- **${h.title}** — ${(h.summary || '').slice(0, 160)}`);
        }
      }
      // Everything scored below the floor — emit nothing rather than a header
      // advertising memories that aren't there.
      if (kept === 0) return '';
      if (dropped > 0) {
        // `rerankAvail`/`floorMode` are the only way to tell from outside the
        // process WHICH of the two floors ran. Without them a reranker outage
        // silently loosens the floor and looks identical to a healthy turn —
        // the same invisibility that let the rerank stage run dead for 7 days.
        logger.debug('memory: preinject dropped low-scoring hits', {
          kept, dropped, minScore, rerankAvail,
          floorMode: rerankAvail === 'live' ? 'rerank-up' : 'fallback',
        });
      }
      if (verdictDropped > 0) {
        logger.debug('memory: preinject dropped condemned hits', {
          kept, verdictDropped, minConfidence: config.memoryCognition.injectMinConfidence,
        });
      }
      if (cap.dropped > 0) {
        logger.debug('memory: preinject exempt cap dropped lines', {
          kept, exemptDropped: cap.dropped, cap: cfg.preinjectExemptMax,
        });
      }
      if (gateDropped > 0) {
        // info, not debug, unlike its two siblings above. Those report
        // arithmetic filters whose thresholds are inspectable in config; this
        // one reports an LLM's judgement, which is the only stage here that can
        // be wrong in a way no threshold review would reveal. The count is the
        // single number that says whether the gate is trimming or shredding.
        logger.info('memory: injection gate dropped lines', { kept, gateDropped });
      }
      lines.push('');
      lines.push('Cite these by title when they apply. Prefer reusing existing procedures over re-deriving them. ' +
        'Call `search_memory` / `write_vault_note` for things this preview missed.');
      return lines.join('\n');
      });
    })
    .catch((err) => {
      // Was a bare `.catch(() => '')`. A retrieval OUTAGE and "no relevant
      // memories" both produced an empty block, so a broken memory backend
      // looked exactly like a working one with nothing to say. Degrade the
      // same way (never break the chat turn) but say so.
      logger.warn('memory: preinject retrieval failed — injecting no memory block', {
        agentId: opts.agentId ?? null, error: (err as Error)?.message ?? String(err),
      });
      return '';
    });
}

/**
 * Prefetch memory context in the background so retrieval overlaps with
 * routing / setup work. Call this as early as possible (e.g. when the user
 * message arrives). The promise is cached for 45s so follow-up turns reuse it.
 */
export function prefetchMemoryContext(opts: {
  query:    string;
  agentId?: string | null;
  limit?:   number;
}): void {
  _pruneMemoryCache();
  const key = _cacheKey(opts.agentId, opts.query);
  if (_memoryCtxCache.has(key)) return;
  const promise = _buildMemoryContextBlockInner(opts);
  _memoryCtxCache.set(key, { promise, ts: Date.now() });
}

export async function buildMemoryContextBlock(opts: {
  query:    string;
  agentId?: string | null;
  limit?:   number;
}): Promise<string> {
  _pruneMemoryCache();
  const key = _cacheKey(opts.agentId, opts.query);
  const entry = _memoryCtxCache.get(key);
  if (entry) {
    return entry.promise;
  }
  const promise = _buildMemoryContextBlockInner(opts);
  _memoryCtxCache.set(key, { promise, ts: Date.now() });
  return promise;
}

// ── search_memory ────────────────────────────────────────────────────────────

export async function searchMemoryTool(opts: {
  query:    string;
  limit?:   number;
  agentId?: string | null;
}): Promise<AgentFacingRetrieval> {
  // toAgentFacing drops the duplicated `raw` ranked list. search_memory is
  // COMPRESSION_EXEMPT — this payload reaches the model byte-identical, so the
  // duplicate was pure token cost with no added information.
  return toAgentFacing(await retrieve({ query: opts.query, limit: opts.limit, agentId: opts.agentId }));
}

// ── write_vault_note ─────────────────────────────────────────────────────────

export interface WriteVaultNoteInput {
  title:       string;
  type:        string;            // procedural | insight | episodic | preference | semantic | project | …
  summary:     string;             // 1-2 sentences
  content?:    string;             // optional richer body
  tags?:       string[];
  importance?: number;             // 0–1, defaults to 0.7
  agent_id?:   string | null;
  agent_name?: string | null;
  session_id?: string | null;
  source?:     string;
  vault?:      string;
}

export async function writeVaultNoteTool(input: WriteVaultNoteInput): Promise<{ ok: boolean; memory_id?: string; vault_path?: string; error?: string; deduped?: boolean }> {
  if (!input.title || !input.type || !input.summary) {
    return { ok: false, error: 'title, type, summary are required' };
  }
  const importance = clamp01(input.importance ?? 0.7);

  // Normalise unrecognised types. This is the guard for callers that reach this
  // function WITHOUT passing through writeVaultNoteSchema at all:
  //   dream-cycle.ts:892/915/969/991  and  self-heal/failure-memory.ts:189
  // invoke writeVaultNoteTool() as a plain TypeScript function, so zod never runs
  // and `type: string` is the only constraint. Today they all pass valid literals,
  // which makes this defence-in-depth rather than a live filter — an honest
  // description of what it is, not a claim that it currently catches anything.
  //
  // It is NOT the guard for the agent-facing tool path. An earlier version of this
  // comment claimed the claude-sdk adapter skips zod because adapters/claude-sdk.ts:102
  // calls `t.handler(args as never, ctx)`. That is false: tool() feeds
  // createSdkMcpServer -> McpServer.registerTool, whose CallToolRequest handler
  // calls validateToolInput() and parses the shape, so z.enum(...).catch('insight')
  // DOES fire there — verified against the installed sdk.mjs. Every tool plane
  // (claude-sdk, openai, http-mcp, meta-tools) therefore coerces before arriving
  // here.
  //
  // Coercion target is 'insight': every unmapped type observed in the live corpus
  // is conclusion-shaped, and 'insight' is decay class 'full', so normalising can
  // never promote a row into the permanent tier. Unknown types were already
  // treated as 'full' by decayClassFor's fallback, so decay behaviour is unchanged
  // — what changes is that the stored value is a modelled category and the
  // coercion is observable instead of silent.
  const type = isKnownMemoryType(input.type) ? input.type : 'insight';
  if (type !== input.type) {
    try {
      // Expected to be silent in normal operation: every schema-validated plane
      // coerces upstream, and the direct callers pass valid literals. An entry here
      // means a direct caller started emitting an unmapped type — which is exactly
      // the signal worth having, so it is logged rather than swallowed.
      logHive('memory_type_coerced',
        `unmapped memory type '${input.type}' coerced to 'insight': ${input.title}`,
        input.agent_id ?? undefined,
        { requested_type: input.type, stored_type: type, source: 'direct_caller' });
    } catch { /* best-effort — never fail a write over telemetry */ }
  }

  // This writer had NO dedupe check of any kind, while being the one the system
  // prompt tells every agent to use ("call write_vault_note with the distilled
  // lesson"). So the automated extractor deduped and the busiest MANUAL path did
  // not — agents re-deriving the same lesson stored it again every time, in types
  // like `procedural` that never decay.
  //
  // Reporting success with the existing id is deliberate. An `ok: false` here
  // reads as "the write was lost" and invites an immediate retry, when the memory
  // demonstrably already exists — idempotent, not an error.
  try {
    const dup = await findDuplicateMemoryId({ type, title: input.title });
    if (dup) {
      try { logHive('memory_skipped', `agent vault note deduped: ${input.title}`, input.agent_id ?? undefined, { memory_id: dup, reason: 'duplicate', source: 'agent_tool' }); } catch { /* best-effort */ }
      return { ok: true, memory_id: dup, deduped: true };
    }
  } catch (err) {
    // Dedupe unreachable (store outage). Fall through and write: a duplicate row
    // is strictly better than silently dropping a memory an agent asked to keep.
    logger.debug('write_vault_note: dedupe check unavailable, writing anyway', { error: String(err) });
  }

  // Local index
  let row: MemoryIndexRow;
  try {
    row = await indexMemory({
      type,
      title:      input.title,
      summary:    input.summary,
      tags:       input.tags ?? [],
      importance,
      salience:   initialSalience(importance),
      agent_id:   input.agent_id ?? null,
      session_id: input.session_id ?? null,
    });
  } catch (err) {
    return { ok: false, error: `index_error: ${(err as Error).message}` };
  }

  try { logHive('memory_extracted', `agent wrote ${type}: ${input.title}`, input.agent_id ?? undefined, { memory_id: row.id, source: 'agent_tool' }); } catch { /* best-effort */ }
  return { ok: true, memory_id: row.id };
}

// ── save_session_summary ─────────────────────────────────────────────────────

export async function saveSessionSummaryTool(input: {
  summary:     string;
  title?:      string;
  tags?:       string[];
  importance?: number;
  agent_id?:   string | null;
  agent_name?: string | null;
  session_id?: string | null;
}): Promise<{ ok: boolean; memory_id?: string; vault_path?: string; error?: string }> {
  const title = input.title?.trim() || `Session summary — ${new Date().toISOString().slice(0, 10)}`;
  return writeVaultNoteTool({
    title,
    type:       'session_summary',
    summary:    input.summary,
    tags:       input.tags ?? ['session', 'summary'],
    importance: input.importance ?? 0.65,
    agent_id:   input.agent_id,
    agent_name: input.agent_name,
    session_id: input.session_id,
    source:     `session_summary${input.session_id ? ` (session ${input.session_id})` : ''}`,
  });
}

// ── compact_context (P2c will add auto-trigger; this is the manual entry) ────

export async function compactContextTool(input: {
  conversation: string;        // serialized recent turns the agent wants to compact
  agent_id?:    string | null;
  agent_name?:  string | null;
  session_id?:  string | null;
}): Promise<{ ok: boolean; summary?: string; memory_id?: string; vault_path?: string; error?: string }> {
  // For P2b we do a structural compact: caller provides the summary; P2c will
  // run the LLM-based summarizer + auto-trigger when context exceeds threshold.
  if (!input.conversation || input.conversation.trim().length < 100) {
    return { ok: false, error: 'conversation too short to compact' };
  }
  const summary = input.conversation.length > 1500
    ? input.conversation.slice(0, 1500) + '…'
    : input.conversation;
  const wrote = await saveSessionSummaryTool({
    summary,
    agent_id:   input.agent_id,
    agent_name: input.agent_name,
    session_id: input.session_id,
  });
  return { ...wrote, summary };
}

// ── retrieve_relevant_memory (alias of search_memory; explicit name) ─────────

export async function retrieveRelevantMemoryTool(opts: {
  query:    string;
  limit?:   number;
  agentId?: string | null;
}): Promise<AgentFacingRetrieval> {
  return searchMemoryTool(opts);
}

// ── list (used by dashboard panel + agent prompt context) ────────────────────

export function listRecentMemoriesTool(opts: { limit?: number; type?: string; sessionId?: string } = {}): Promise<MemoryIndexRow[]> {
  return listMemoryIndex(opts);
}
