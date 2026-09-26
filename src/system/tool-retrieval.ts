/**
 * Tool RAG — per-request tool-schema retrieval.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every agent ships the full `core` tool set upfront. Measured against the live
 * registry that is 39 tools / ~37,500 chars / ~9,400 tokens of JSON Schema on
 * EVERY call, before the system prompt or the user's message. Two costs:
 *
 *   1. Cloud: ~9.4k wasted prompt tokens per turn, per agent, forever.
 *   2. Local: small models degrade as the tool array grows — attention is split
 *      across 39 schemas, and past a threshold some models stop emitting
 *      structured tool_calls entirely and drift into prose/XML in `content`.
 *
 * This narrows that to the ~5 tools actually relevant to the request:
 *   embed(tool name + description) once  ->  embed(request)  ->  cosine top-N
 *   ->  rerank on Jazz  ->  top-K  ->  + pinned  ->  + meta-tools.
 *
 * The meta-tools (search_tools / get_tool_schema / call_tool) are ALWAYS
 * appended. They are the escape hatch: if retrieval guesses wrong, the model can
 * still find and invoke any of the ~360 registry tools itself. That is what makes
 * an aggressive top-K safe — a miss costs one extra turn, not a failed task.
 *
 * FAIL-SOFT IS THE CONTRACT. Embeddings down, reranker down, cache cold, flag
 * off — every failure path returns the FULL core set, i.e. exactly today's
 * behaviour. This layer can only ever make the payload smaller, never break it.
 */

import { logger } from '../utils/logger';
import { embedKbText } from '../kb/kb-embeddings';
import { rerank, rerankEnabled } from './reranker';

export interface RetrievableTool {
  name:        string;
  description: string;
}

/** Enabled per-request. Off => callers use the full core set (today's behaviour). */
export function toolRetrievalEnabled(): boolean {
  const v = process.env.TOOL_RETRIEVAL_ENABLED;
  return v === 'true' || v === '1';
}

/** Final tool count handed to the model (excludes pinned + meta). */
function topK(): number {
  return Math.max(1, parseInt(process.env.TOOL_RETRIEVAL_TOP_K ?? '5', 10));
}

/** Vector-stage candidate pool handed to the reranker. */
function candidateN(): number {
  return Math.max(topK(), parseInt(process.env.TOOL_RETRIEVAL_CANDIDATES ?? '20', 10));
}

/**
 * Tools that ALWAYS ship regardless of relevance. These are the ones whose
 * absence breaks the turn itself rather than one step of it (e.g. `respond` is
 * how an agent returns its answer — retrieval must never be able to drop it).
 */
function pinnedTools(): Set<string> {
  const raw = process.env.TOOL_RETRIEVAL_PINNED ?? 'respond';
  return new Set(raw.split(',').map(s => s.trim()).filter(Boolean));
}

/**
 * Below this many core tools, retrieval is skipped — the payload is already
 * small and the embed+rerank round-trip would cost more latency than it saves.
 */
function minToolsToBother(): number {
  return parseInt(process.env.TOOL_RETRIEVAL_MIN_TOOLS ?? '10', 10);
}

// ── Embedding cache ─────────────────────────────────────────────────────────
// Keyed on a fingerprint of (name + description) for the whole set, so adding,
// removing OR re-wording any tool invalidates automatically. No manual bust.

interface ToolVectorCache {
  fingerprint: string;
  vectors:     Map<string, Float32Array>;
}

let cache: ToolVectorCache | null = null;
let building: Promise<ToolVectorCache | null> | null = null;

function fingerprintOf(tools: RetrievableTool[]): string {
  const parts = tools
    .map(t => `${t.name}\x00${t.description ?? ''}`)
    .sort()
    .join('\x01');
  // djb2 — we only need change-detection, not crypto.
  let h = 5381;
  for (let i = 0; i < parts.length; i++) h = ((h << 5) + h + parts.charCodeAt(i)) | 0;
  return `${tools.length}:${(h >>> 0).toString(36)}`;
}

/** Embedding text for a tool. Name is repeated — it carries the strongest signal. */
function embedTextForTool(t: RetrievableTool): string {
  const name = t.name.replace(/[_-]+/g, ' ');
  return `${t.name}. ${name}. ${t.description ?? ''}`.trim();
}

async function buildCache(tools: RetrievableTool[], fingerprint: string): Promise<ToolVectorCache | null> {
  const started = Date.now();
  const vectors = new Map<string, Float32Array>();

  // Sequential on purpose: this runs once per process (or once per registry
  // change) and hammering the embedding provider with 360 parallel requests is
  // a good way to get rate-limited on the very first turn after a deploy.
  for (const t of tools) {
    try {
      const vec = await embedKbText(embedTextForTool(t), 0);
      if (vec) vectors.set(t.name, Float32Array.from(vec));
    } catch (err) {
      logger.debug('tool-retrieval: embed failed for tool', { tool: t.name, error: (err as Error).message });
    }
  }

  if (vectors.size === 0) {
    logger.warn('tool-retrieval: embedded 0 tools — retrieval disabled, using full core set');
    return null;
  }

  logger.info('tool-retrieval: tool vector cache built', {
    tools: tools.length,
    embedded: vectors.size,
    ms: Date.now() - started,
    fingerprint,
  });
  return { fingerprint, vectors };
}

async function getCache(tools: RetrievableTool[]): Promise<ToolVectorCache | null> {
  const fingerprint = fingerprintOf(tools);
  if (cache && cache.fingerprint === fingerprint) return cache;

  // Single-flight: concurrent first turns share one build instead of each
  // firing its own 360-embedding storm.
  if (building) return building;
  building = buildCache(tools, fingerprint)
    .then(c => { cache = c; return c; })
    .finally(() => { building = null; });
  return building;
}

/** Warm the cache at boot so the first real turn doesn't pay the build cost. */
export async function warmToolRetrievalCache(tools: RetrievableTool[]): Promise<void> {
  if (!toolRetrievalEnabled()) return;
  await getCache(tools);
}

export function resetToolRetrievalCache(): void {
  cache = null;
}

// ── Similarity ──────────────────────────────────────────────────────────────

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export interface ToolRetrievalOutcome {
  /** Tool names to ship upfront (pinned included; meta-tools added by the caller). */
  names:    Set<string>;
  /** false => caller MUST fall back to the full core set. */
  retrieved: boolean;
  reason:   string;
}

/**
 * Select the tools relevant to `query`.
 *
 * Returns `retrieved:false` on EVERY failure path — the caller then ships the
 * full core set, which is exactly current behaviour. Nothing here can reduce
 * capability; it can only fail to reduce payload.
 */
export async function retrieveTools(
  tools: RetrievableTool[],
  query: string,
): Promise<ToolRetrievalOutcome> {
  const all = (): ToolRetrievalOutcome => ({
    names: new Set(tools.map(t => t.name)),
    retrieved: false,
    reason: 'passthrough',
  });

  try {
    if (!toolRetrievalEnabled())        return { ...all(), reason: 'disabled' };
    const q = (query ?? '').trim();
    if (!q)                             return { ...all(), reason: 'empty_query' };
    if (tools.length <= minToolsToBother()) return { ...all(), reason: 'below_min_tools' };

    const c = await getCache(tools);
    if (!c)                             return { ...all(), reason: 'no_cache' };

    const qvecRaw = await embedKbText(q, 0);
    if (!qvecRaw)                       return { ...all(), reason: 'query_embed_failed' };
    const qvec = Float32Array.from(qvecRaw);

    const pinned = pinnedTools();
    const scored: Array<{ name: string; score: number }> = [];
    for (const t of tools) {
      // Pinned tools bypass scoring entirely — they ship either way, so spending
      // a candidate slot on them would just crowd out a real retrieval result.
      if (pinned.has(t.name)) continue;
      const v = c.vectors.get(t.name);
      if (!v) continue;
      scored.push({ name: t.name, score: cosine(qvec, v) });
    }
    if (scored.length === 0)            return { ...all(), reason: 'no_vectors_for_visible_tools' };

    scored.sort((a, b) => b.score - a.score);
    const candidates = scored.slice(0, candidateN());

    // Rerank stage. Cross-encoder scoring of (query, tool description) is much
    // better at "does this tool DO the thing being asked" than cosine, which
    // only measures topical overlap. Fail-soft: unavailable => keep vector order.
    let ordered = candidates.map(c2 => c2.name);
    let reranked = false;
    if (rerankEnabled()) {
      const byName = new Map(tools.map(t => [t.name, t]));
      const outcome = await rerank(
        q,
        candidates.map(c2 => ({
          id:   c2.name,
          text: embedTextForTool(byName.get(c2.name) ?? { name: c2.name, description: '' }),
        })),
        topK(),
      );
      if (outcome.reranked) {
        ordered  = outcome.items.map(i => i.id);
        reranked = true;
      }
    }

    const picked = new Set<string>(ordered.slice(0, topK()));
    for (const p of pinned) if (tools.some(t => t.name === p)) picked.add(p);

    logger.debug('tool-retrieval: selected', {
      from: tools.length, to: picked.size, reranked,
      picked: [...picked].join(','),
    });

    return { names: picked, retrieved: true, reason: reranked ? 'vector+rerank' : 'vector' };
  } catch (err) {
    logger.warn('tool-retrieval: failed, using full core set', { error: (err as Error).message });
    return all();
  }
}
