import { config } from '../config';
import { logger } from '../utils/logger';
import { logHive } from '../system/hive-mind';
import { getDb, enqueueJob } from '../db';
import {
  indexMemory, attachVaultNote, type MemoryIndexInput, type MemoryIndexRow,
} from './memory-service';
import { extract, type ExtractInput, type ExtractedMemory } from './memory-extractor';
import { initialSalience } from './memory-scorer';
import {
  vaultCreateNote, formatVaultNoteContent, type VaultNoteSpec,
} from './vault-client';

// Orchestrates: extractor → dedupe → SQLite index → vault mirror.
// Wrapped in try/catch — never throws into the chat path.

// ── Caps (per session, per rolling hour) ─────────────────────────────────────

function vaultMirrorAllowed(sessionId: string | null): { ok: true } | { ok: false; reason: 'session' | 'hour'; current: number; limit: number } {
  const db = getDb();
  if (sessionId) {
    const sessionCount = (db.prepare(`
      SELECT COUNT(*) as n FROM memory_index
      WHERE session_id = ? AND vault_note_id IS NOT NULL
    `).get(sessionId) as { n: number }).n;
    if (sessionCount >= config.memory.perSessionMax) {
      return { ok: false, reason: 'session', current: sessionCount, limit: config.memory.perSessionMax };
    }
  }
  const hourCount = (db.prepare(`
    SELECT COUNT(*) as n FROM memory_index
    WHERE vault_note_id IS NOT NULL
      AND created_at > datetime('now', '-1 hour')
  `).get() as { n: number }).n;
  if (hourCount >= config.memory.perHourMax) {
    return { ok: false, reason: 'hour', current: hourCount, limit: config.memory.perHourMax };
  }
  return { ok: true };
}

export interface VaultMirrorResult {
  mirrored:  boolean;
  vaultPath?: string;
  capped?:   { reason: 'session' | 'hour'; current: number; limit: number };
  error?:    string;
}

/**
 * Mirror one extracted memory to NeuroVault. Shared by the during-chat pipeline
 * (caps enforced) and the session archiver (`bypassCaps: true`).
 * The caller is responsible for any hive logging — this only does the write.
 */
export async function mirrorMemoryToVault(
  params: {
    memory:      ExtractedMemory;
    rowId:       string;
    agentName?:  string | null;
    sessionId?:  string | null;
    sourceLabel: string;
  },
  opts: { bypassCaps?: boolean } = {},
): Promise<VaultMirrorResult> {
  if (!opts.bypassCaps) {
    const allowed = vaultMirrorAllowed(params.sessionId ?? null);
    if (!allowed.ok) {
      return { mirrored: false, capped: { reason: allowed.reason, current: allowed.current, limit: allowed.limit } };
    }
  }
  if (!(config.mcp.enabled && config.mcp.neurovaultUrl)) {
    return { mirrored: false };
  }
  try {
    const noteSpec: VaultNoteSpec = {
      title:      params.memory.title,
      type:       params.memory.type,
      agent:      params.agentName ?? undefined,
      importance: params.memory.importance,
      tags:       params.memory.tags,
      summary:    params.memory.summary,
      details:    params.memory.content,
      source:     params.sourceLabel,
    };
    const ref = await vaultCreateNote({
      title:     params.memory.title,
      type:      params.memory.type,
      content:   formatVaultNoteContent(noteSpec),
      agent:     params.agentName ?? undefined,
      sessionId: params.sessionId ?? undefined,
    });
    attachVaultNote(params.rowId, ref.note_id, ref.note_id);
    return { mirrored: true, vaultPath: ref.note_id };
  } catch (err) {
    return { mirrored: false, error: (err as Error).message };
  }
}

// ── Dedupe (same title + type + agent within last 7 days) ────────────────────

export function isDuplicateMemory(memory: ExtractedMemory, agentId: string | null | undefined): boolean {
  const row = getDb().prepare(`
    SELECT id FROM memory_index
    WHERE LOWER(title) = LOWER(?)
      AND type = ?
      AND COALESCE(agent_id,'') = COALESCE(?, '')
      AND created_at > datetime('now', '-7 day')
    LIMIT 1
  `).get(memory.title, memory.type, agentId ?? null);
  return !!row;
}

// ── Public entry: ingest a chat exchange ─────────────────────────────────────

export interface IngestExchange {
  source:      'chat' | 'task' | 'agent_result';
  agent_id?:   string | null;
  agent_name?: string | null;
  session_id?: string | null;
  user_text?:  string;
  assistant_text: string;
  context_hint?: string;
}

export interface IngestResult {
  ok:        boolean;
  memory_id?: string;
  vault_path?: string;
  reason?:   string;
  capped?:   { reason: 'session' | 'hour'; current: number; limit: number };
}

/**
 * Synchronous-style entry point. Most callers should NOT await this — the
 * `ingestExchangeAsync()` wrapper kicks it off as fire-and-forget.
 */
export async function ingestExchange(input: IngestExchange): Promise<IngestResult> {
  let extracted: ExtractedMemory | null = null;
  try {
    extracted = await extract(input);
  } catch (err) {
    logger.warn('memory-pipeline: extract threw', { error: (err as Error).message });
    return { ok: false, reason: 'extractor_error' };
  }
  if (!extracted) {
    try { logHive('memory_skipped', `memory-pipeline: extractor skipped (${input.source})`, input.agent_id ?? undefined, { source: input.source }); } catch { /* best-effort */ }
    return { ok: false, reason: 'not_memorable' };
  }
  if (isDuplicateMemory(extracted, input.agent_id)) {
    try { logHive('memory_skipped', `memory-pipeline: duplicate within 7d: ${extracted.title}`, input.agent_id ?? undefined, { reason: 'duplicate', title: extracted.title }); } catch { /* best-effort */ }
    return { ok: false, reason: 'duplicate' };
  }

  // Insert into local index first (always — we don't lose data when capped).
  const indexInput: MemoryIndexInput = {
    type:       extracted.type,
    title:      extracted.title,
    summary:    extracted.summary,
    tags:       extracted.tags,
    importance: extracted.importance,
    salience:   initialSalience(extracted.importance),
    agent_id:   input.agent_id ?? null,
    session_id: input.session_id ?? null,
  };
  let row: MemoryIndexRow;
  try {
    row = indexMemory(indexInput);
  } catch (err) {
    logger.warn('memory-pipeline: SQLite write failed', { error: (err as Error).message });
    return { ok: false, reason: 'index_error' };
  }

  // Graph-lite: persist entities + relationships extracted alongside the memory.
  // Gated on MEMORY_GRAPH_EXTRACT_ENABLED so users can disable without touching
  // the extractor prompt. Best-effort; never blocks the write path.
  if (config.memoryGraph.enabled && (extracted.entities?.length || extracted.relationships?.length)) {
    try {
      const { attachMemoryGraph } = await import('./memory-service');
      const counts = attachMemoryGraph({
        memoryId:      row.id,
        entities:      extracted.entities,
        relationships: extracted.relationships,
      });
      if (counts.entities > 0 || counts.relationships > 0) {
        try { logHive('memory_graph_attached', `memory-pipeline: ${counts.entities} entities, ${counts.relationships} rels`, input.agent_id ?? undefined, { memory_id: row.id, entities: counts.entities, relationships: counts.relationships }); } catch { /* best-effort */ }
      }
    } catch (err) {
      logger.warn('memory-pipeline: graph attach failed', { memory_id: row.id, error: (err as Error).message });
    }
  }

  // Mirror to NeuroVault (caps enforced for the during-chat path).
  const mirror = await mirrorMemoryToVault({
    memory:      extracted,
    rowId:       row.id,
    agentName:   input.agent_name,
    sessionId:   input.session_id,
    sourceLabel: `${input.source}${input.session_id ? ` (session ${input.session_id})` : ''}`,
  });

  if (mirror.capped) {
    try { logHive('memory_capped', `memory-pipeline: vault mirror skipped: ${mirror.capped.reason} cap (${mirror.capped.current}/${mirror.capped.limit})`, input.agent_id ?? undefined, { reason: mirror.capped.reason, current: mirror.capped.current, limit: mirror.capped.limit, memory_id: row.id }); } catch { /* best-effort */ }
    return { ok: true, memory_id: row.id, capped: mirror.capped };
  }
  if (mirror.mirrored) {
    try { logHive('memory_extracted', `memory-pipeline: ${extracted.type}: ${extracted.title}`, input.agent_id ?? undefined, { memory_id: row.id, vault_path: mirror.vaultPath, importance: extracted.importance }); } catch { /* best-effort */ }
    return { ok: true, memory_id: row.id, vault_path: mirror.vaultPath };
  }
  if (mirror.error) {
    logger.warn('memory-pipeline: vault mirror failed', { error: mirror.error });
    try { logHive('memory_extracted', `memory-pipeline: ${extracted.type}: ${extracted.title} (vault mirror failed)`, input.agent_id ?? undefined, { memory_id: row.id, importance: extracted.importance, vault_error: mirror.error }); } catch { /* best-effort */ }
    return { ok: true, memory_id: row.id, reason: 'vault_mirror_failed' };
  }
  // MCP disabled — local-only.
  try { logHive('memory_extracted', `memory-pipeline: ${extracted.type}: ${extracted.title} (local-only, MCP disabled)`, input.agent_id ?? undefined, { memory_id: row.id, importance: extracted.importance }); } catch { /* best-effort */ }
  return { ok: true, memory_id: row.id };
}

/**
 * Queue-based fire-and-forget wrapper — call from chat completion. Never blocks,
 * never throws upstream. Memory extraction runs in the job queue worker so it
 * does not compete with active chat threads for LLM quota / event loop time.
 */
export function ingestExchangeAsync(input: IngestExchange): void {
  enqueueJob('memory_extract', {
    source: input.source,
    agent_id: input.agent_id,
    agent_name: input.agent_name,
    session_id: input.session_id,
    user_text: input.user_text,
    assistant_text: input.assistant_text,
    context_hint: input.context_hint,
  }, 4); // slightly lower priority than TTS so voice stays snappy
}

// Re-export for convenience.
export type { ExtractInput };
