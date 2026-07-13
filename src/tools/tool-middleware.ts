// Universal tool-output compression middleware (spec 2026-07-10, Component B /
// rtk-derived). Sits at the single tool-result boundary reached through
// `invokeTool` (registry.ts), so one implementation covers all 3 adapters
// (OpenAI plane, Claude SDK plane, HTTP MCP) and therefore every provider and
// both agent + chat mode.
//
// THE CRITICAL GUARD: retrieval-class results (memory, KB, RAG, uploads, vision)
// are NEVER compressed. Blind compression of a recalled memory is the exact
// "why did it forget what I just told it" regression. Exemption is hybrid:
//   - static tool name denylist (below)
//   - ToolDef.category === 'retrieval'
//   - dynamic tool classes (agent__*, mcp__*, COMPOSIO_*) — exempt BY DEFAULT
//
// Compression is a stateless pure function (Node single-threaded; no shared
// mutable state beyond the telemetry counter), so there is no concurrency risk.

import { config } from '../config';
import { logger } from '../utils/logger';
import { logToolCall } from '../system/hive-mind';
import type { ToolContext } from './context';

// ── Exemption ──────────────────────────────────────────────────────────────

/** Static registry tools whose output is signal, not noise. Results pass
 *  through byte-identical. Superset of every retrieval / recall / upload /
 *  vision tool in the registry as of the spec date. */
export const COMPRESSION_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  // memory / vault
  'search_memory',
  'write_vault_note',
  // knowledge base
  'search_knowledge_base',
  'list_knowledge_sources',
  // uploaded documents
  'search_document',
  'get_attachment',
  'get_attachment_parsed',
  'list_attachments',
  'list_uploads',
  'get_upload',
  // vision (descriptions are signal)
  'analyze_image',
  // notebook RAG
  'notebook_ask',
  'notebook_create',
  'notebook_add_source',
  'notebook_source_list',
]);

export type ToolCategory = 'retrieval' | 'action' | 'compute' | undefined;

/**
 * Is this tool result exempt from compression? Over-protection is the safe
 * direction — when unsure, exempt.
 */
export function isCompressionExempt(name: string, category?: ToolCategory): boolean {
  if (category === 'retrieval') return true;
  if (COMPRESSION_EXEMPT_TOOLS.has(name)) return true;
  // Dynamic tool classes whose names aren't enumerable at build time. A
  // Composio Notion/Drive search, an MCP-backed RAG agent (agent__Jibril), or
  // an mcp__<server>__search are all retrieval-shaped. Exempt by default until a
  // specific pattern is explicitly vetted and opted IN.
  if (name.startsWith('COMPOSIO_')) return true;
  if (name.startsWith('agent__'))   return true;
  if (name.startsWith('mcp__'))     return true;
  return false;
}

// ── Compression telemetry (byte proxy, NOT a token claim) ────────────────────

interface CompressionStats {
  calls: number;        // non-exempt calls that actually ran compression
  bytesIn: number;
  bytesOut: number;
}
const stats: CompressionStats = { calls: 0, bytesIn: 0, bytesOut: 0 };

export function getCompressionStats(): Readonly<CompressionStats> & { ratio: number } {
  const ratio = stats.bytesIn > 0 ? stats.bytesOut / stats.bytesIn : 1;
  return { ...stats, ratio };
}

// ── Core text compression (rtk-derived rules) ────────────────────────────────

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;

const KEEP_VERBATIM_RE = new RegExp(
  [
    'error', 'warn', 'fail', 'panic', 'exception', 'fatal', 'traceback',
    'assert', 'abort', 'denied', 'refused',
    'enoent', 'eacces', 'econn',
    // stack-trace continuation shapes (no keyword of their own)
    '\\bat\\s', 'file\\s+"', 'line\\s+\\d+',
    // non-zero exit annotations / HTTP 4xx-5xx status lines
    'exit\\s*code\\s*[1-9]', 'exited\\s+with', '\\b[45]\\d{2}\\b',
  ].join('|'),
  'i',
);

function isKeepLine(line: string): boolean {
  return KEEP_VERBATIM_RE.test(line);
}

/**
 * Compress a single noisy text block. Pure function.
 * Rules: strip ANSI + CR-redraw noise → collapse consecutive duplicate lines →
 * truncate long homogeneous runs (head+tail) while protecting ±N lines around
 * diagnostic lines → final byte-cap backstop preserving the tail.
 */
export function compressText(input: string): string {
  const minBytes = config.tokenOpt.compressionMinBytes;
  if (Buffer.byteLength(input) <= minBytes) return input;

  // 1. strip ANSI escapes
  let text = input.replace(ANSI_RE, '');
  // 2. collapse carriage-return redraws — keep only the final segment per line
  text = text
    .split('\n')
    .map(l => (l.includes('\r') ? l.slice(l.lastIndexOf('\r') + 1) : l))
    .join('\n');

  const lines = text.split('\n');
  const ctxN = config.tokenOpt.keepVerbatimContext;

  // Mark lines that must survive (diagnostics ± context window)
  const protectedIdx = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (isKeepLine(lines[i])) {
      for (let j = Math.max(0, i - ctxN); j <= Math.min(lines.length - 1, i + ctxN); j++) {
        protectedIdx.add(j);
      }
    }
  }

  // 3. collapse consecutive duplicate lines
  const deduped: string[] = [];
  const dedupProtected: boolean[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const prev = deduped.length - 1;
    if (prev >= 0 && stripCount(deduped[prev]) === line) {
      deduped[prev] = `${line}  (×${dupCount(deduped[prev]) + 1})`;
      dedupProtected[prev] = dedupProtected[prev] || protectedIdx.has(i);
    } else {
      deduped.push(line);
      dedupProtected.push(protectedIdx.has(i));
    }
  }

  // 4. truncate long homogeneous UNPROTECTED runs to head + tail
  const HOMOGENEOUS_THRESHOLD = 40; // a run longer than this gets elided
  const HEAD = 8;
  const TAIL = 8;
  const out: string[] = [];
  let i = 0;
  while (i < deduped.length) {
    if (dedupProtected[i]) { out.push(deduped[i]); i++; continue; }
    // gather a maximal unprotected run
    let j = i;
    while (j < deduped.length && !dedupProtected[j]) j++;
    const run = deduped.slice(i, j);
    if (run.length > HOMOGENEOUS_THRESHOLD) {
      out.push(...run.slice(0, HEAD));
      out.push(`… <${run.length - HEAD - TAIL} lines omitted> …`);
      out.push(...run.slice(run.length - TAIL));
    } else {
      out.push(...run);
    }
    i = j;
  }

  let result = out.join('\n');

  // 5. final byte-cap backstop — overrides keep-verbatim if a protected block
  //    alone still blows the cap. Preserve the TAIL (errors surface last).
  const maxBytes = config.tokenOpt.compressionMaxBytes;
  if (Buffer.byteLength(result) > maxBytes) {
    const head = result.slice(0, Math.floor(maxBytes * 0.25));
    const tail = result.slice(result.length - Math.floor(maxBytes * 0.7));
    result = `${head}\n… <output truncated to byte cap> …\n${tail}`;
  }

  return result;
}

function dupCount(line: string): number {
  const m = line.match(/ {2}\(×(\d+)\)$/);
  return m ? parseInt(m[1], 10) : 1;
}
function stripCount(line: string): string {
  return line.replace(/ {2}\(×\d+\)$/, '');
}

// ── Result-tree compression (JSON-structure-safe) ────────────────────────────

const COMPRESS_STRING_MIN = 400; // only walk into strings worth compressing

/**
 * Walk a tool result and compress long string leaf values in place (structure
 * preserved — we never truncate the JSON envelope). Handles the common noisy
 * shapes: a bare string, or an object with stdout/stderr/html/text/content
 * fields. Returns a NEW value; input is not mutated.
 */
function compressResultTree(value: unknown, depth = 0): unknown {
  if (depth > 6) return value; // bound recursion on pathological shapes
  if (typeof value === 'string') {
    return value.length >= COMPRESS_STRING_MIN ? compressText(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map(v => compressResultTree(v, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = compressResultTree(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Apply compression to a tool result unless the tool is exempt or the layer is
 * disabled. Records byte telemetry. Safe on any result shape.
 */
export function maybeCompressToolResult(
  name: string,
  category: ToolCategory,
  result: unknown,
): unknown {
  if (!config.tokenOpt.toolCompression) return result;
  if (isCompressionExempt(name, category)) return result;
  // Never touch error envelopes — they're already small and diagnostic.
  if (result && typeof result === 'object' && (result as { ok?: unknown }).ok === false) {
    return result;
  }

  let bytesIn = 0;
  try { bytesIn = Buffer.byteLength(JSON.stringify(result) ?? ''); } catch { return result; }
  if (bytesIn <= config.tokenOpt.compressionMinBytes) return result;

  const compressed = compressResultTree(result);
  let bytesOut = bytesIn;
  try { bytesOut = Buffer.byteLength(JSON.stringify(compressed) ?? ''); } catch { return result; }

  if (bytesOut < bytesIn) {
    stats.calls++;
    stats.bytesIn += bytesIn;
    stats.bytesOut += bytesOut;
    if (bytesIn - bytesOut > 4000) {
      logger.debug('tool-compression: shrank result', { tool: name, bytesIn, bytesOut });
    }
  }
  return compressed;
}

// ── Unified tool-call wrapper (Step 0 — single choke point) ──────────────────

/**
 * The one place every tool result flows through. All 4 adapter call sites
 * (claude-sdk, openai, http-mcp, meta-tools/call_tool) route here so that:
 *   1. the tool_call trace is emitted uniformly (closes the historical
 *      logToolCall-missing-at-http-mcp gap), and
 *   2. output compression + the retrieval exemption are applied EXACTLY once,
 *      universally, for every provider and both agent + chat mode.
 *
 * `run` is the already-gated, already-validated handler invocation — this
 * wrapper deliberately does NOT re-gate or re-validate; each site owns its
 * own (differing) pre-flight. Keeping the wrapper narrow keeps blast radius low.
 */
export async function invokeTool(params: {
  name: string;
  args: unknown;
  ctx: ToolContext;
  category?: ToolCategory;
  /** Emit the tool_call trace. Default true. Set false when the caller already
   *  logged (e.g. handleCallTool logs once before fanning out to 4 paths). */
  trace?: boolean;
  run: () => Promise<unknown>;
}): Promise<unknown> {
  if (params.trace !== false) {
    logToolCall(params.name, params.args, params.ctx);
  }
  const result = await params.run();
  return maybeCompressToolResult(params.name, params.category, result);
}
