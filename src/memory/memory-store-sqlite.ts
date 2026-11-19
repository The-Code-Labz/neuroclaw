// SQLite memory store — owns the prepared-statement SQL (extracted from the old
// synchronous memory-service.ts). This is the default backend and preserves
// existing behavior exactly. memory-service.ts delegates here; this module must
// NOT call back into memory-service (that would recurse).
import { randomUUID } from 'crypto';
import { getDb, logAudit, enqueueJob } from '../db';
import { unpackVector, cosine, memoryEmbedSource } from './embeddings';
import type {
  MemoryIndexRow, MemoryIndexInput, AttachGraphInput, MemoryRelationshipRow,
} from './memory-service';
import type { MemoryStore, EmbeddedMemoryRow, MemoryStats } from './memory-store';

/** FTS5 MATCH expression builder (copied from the old memory-service). */
function buildFtsQuery(raw: string): string | null {
  const tokens = raw
    .replace(/[\"\(\)\^\*\+\-\:]/g, ' ')
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2);
  if (tokens.length === 0) return null;
  return tokens.map(t => `"${t.replace(/"/g, '')}"*`).join(' OR ');
}

export const sqliteStore: MemoryStore = {
  async indexMemory(input: MemoryIndexInput): Promise<MemoryIndexRow> {
    const id = randomUUID();
    const db = getDb();
    // The three integrity columns are written in THIS insert, not a follow-up
    // update: a row that is live and retrievable but not yet stamped is, on the
    // `procedural` path, a decay-exempt unverified claim — the exact hole the
    // Type Guard exists to close. No window, by construction.
    db.prepare(`
      INSERT INTO memory_index (id, type, title, summary, tags, importance, salience,
                                agent_id, session_id, vault_note_id, vault_path,
                                verified_source, verified_at,
                                unverified_architecture_claim, related_claim_ids,
                                degraded_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.type,
      input.title,
      input.summary ?? null,
      input.tags ? JSON.stringify(input.tags) : null,
      input.importance ?? 0.5,
      input.salience   ?? 0.5,
      input.agent_id      ?? null,
      input.session_id    ?? null,
      input.vault_note_id ?? null,
      input.vault_path    ?? null,
      input.verified_source ?? null,
      // verified_at is stamped only when a source actually resolved, so a null
      // here is "never verified" rather than "verified at an unknown time".
      input.verified_source ? new Date().toISOString() : null,
      input.unverified_architecture_claim ? 1 : 0,          // no boolean in sqlite
      input.related_claim_ids?.length ? JSON.stringify(input.related_claim_ids) : null,
      input.degraded_reason ?? null,
    );
    logAudit('memory_indexed', 'memory_index', id, { type: input.type, title: input.title });

    const embedSource = memoryEmbedSource(input.title, input.summary);
    if (embedSource) {
      try { enqueueJob('embedding_generate', { memoryIndexId: id, text: embedSource }, 4); } catch { /* non-fatal */ }
    }
    return (await this.getMemoryIndexById(id))!;
  },

  async updateMemory(id, patch): Promise<void> {
    const fields: string[] = [];
    const args: unknown[] = [];
    for (const k of ['type', 'title', 'summary', 'salience', 'importance', 'verified_source'] as const) {
      if (patch[k] !== undefined) { fields.push(`${k} = ?`); args.push(patch[k]); }
    }
    // Stamp verified_at alongside verified_source — same pairing as indexMemory.
    if (patch.verified_source !== undefined) {
      fields.push('verified_at = ?');
      args.push(new Date().toISOString());
    }
    if (!fields.length) return;
    args.push(id);
    getDb().prepare(`UPDATE memory_index SET ${fields.join(', ')} WHERE id = ?`).run(...args);

    // Re-embed when the CONTENT changed. indexMemory enqueues an embedding job;
    // updateMemory never did — so any content rewrite left the vector pointing at
    // the superseded text, and vector recall matched the row by words it no longer
    // contains. Read back rather than trusting the patch: a title-only patch must
    // still embed the row's existing summary (see memoryEmbedSource: the source
    // is title+summary, so EITHER field changing invalidates the vector).
    // Salience/importance-only updates — the dream-cycle hot path — skip this.
    if (patch.summary === undefined && patch.title === undefined) return;
    const row = await this.getMemoryIndexById(id);
    const embedSource = memoryEmbedSource(row?.title, row?.summary);
    if (embedSource) {
      try { enqueueJob('embedding_generate', { memoryIndexId: id, text: embedSource }, 4); } catch { /* non-fatal */ }
    }
  },

  async deleteMemory(id): Promise<boolean> {
    // `changes` distinguishes "deleted" from "id did not exist" — the latter is
    // not an error, but it is also not a deletion and must not be counted.
    return getDb().prepare('DELETE FROM memory_index WHERE id = ?').run(id).changes > 0;
  },

  async touchMemoryAccess(id): Promise<void> {
    getDb().prepare(`UPDATE memory_index SET last_accessed = datetime('now') WHERE id = ?`).run(id);
  },

  // ── vault integrity P0 (2026-10-25) ───────────────────────────────────────

  async reinforceMemory(id): Promise<void> {
    // COALESCE, not a bare +1: `access_count` arrived by ALTER TABLE, so every
    // row that predates the migration holds NULL, and `NULL + 1` is NULL in
    // SQL. Without this the counter would stay permanently null on exactly the
    // oldest rows — the ones most likely to be reinforcement targets.
    getDb().prepare(`
      UPDATE memory_index
         SET access_count  = COALESCE(access_count, 0) + 1,
             last_accessed = datetime('now')
       WHERE id = ?
    `).run(id);
  },

  async linkSupersede(oldId, newId): Promise<boolean> {
    if (!oldId || !newId || oldId === newId) return false;
    const db = getDb();
    // Both halves in ONE transaction. A half-written link is worse than none:
    // `superseded_by_id` set without `supersedes_id` hides the old row from
    // recall with no trail back to what replaced it, and the reverse leaves the
    // stale row fully retrievable while reporting success.
    const tx = db.transaction((o: string, n: string) => {
      const a = db.prepare('UPDATE memory_index SET superseded_by_id = ? WHERE id = ?').run(n, o);
      const b = db.prepare('UPDATE memory_index SET supersedes_id    = ? WHERE id = ?').run(o, n);
      if (a.changes === 0 || b.changes === 0) throw new Error('supersede: one or both ids do not exist');
      return true;
    });
    try { return tx(oldId, newId); }
    catch { return false; }
  },

  async markDegraded(id, reason, newType): Promise<void> {
    getDb().prepare(`
      UPDATE memory_index SET type = ?, degraded_reason = ? WHERE id = ?
    `).run(newType, reason, id);
    logAudit('memory_degraded', 'memory_index', id, { newType, reason });
  },

  async linkRelatedClaims(id, relatedIds): Promise<void> {
    // JSON array in a TEXT column (no array type) — same treatment as
    // indexMemory's related_claim_ids input. Ids only, no prose.
    getDb().prepare('UPDATE memory_index SET related_claim_ids = ? WHERE id = ?')
      .run(JSON.stringify(relatedIds), id);
  },

  async detachSession(sessionId): Promise<void> {
    getDb().prepare('UPDATE memory_index SET session_id = NULL WHERE session_id = ?').run(sessionId);
  },

  async attachMemoryGraph(input: AttachGraphInput): Promise<{ entities: number; relationships: number }> {
    const db = getDb();
    let entCount = 0, relCount = 0;
    if (input.entities?.length) {
      const stmt = db.prepare('INSERT INTO memory_entities (id, memory_id, name, entity_type) VALUES (?, ?, ?, ?)');
      for (const e of input.entities) {
        if (!e?.name) continue;
        stmt.run(randomUUID(), input.memoryId, e.name, e.entity_type ?? null);
        entCount++;
      }
    }
    if (input.relationships?.length) {
      const stmt = db.prepare('INSERT INTO memory_relationships (id, memory_id, subject, verb, object, confidence) VALUES (?, ?, ?, ?, ?, ?)');
      for (const r of input.relationships) {
        if (!r?.subject || !r?.verb || !r?.object) continue;
        stmt.run(randomUUID(), input.memoryId, r.subject, r.verb, r.object, typeof r.confidence === 'number' ? r.confidence : 0.7);
        relCount++;
      }
    }
    return { entities: entCount, relationships: relCount };
  },

  async getMemoryIndexById(id): Promise<MemoryIndexRow | null> {
    return (getDb().prepare('SELECT * FROM memory_index WHERE id = ?').get(id) as MemoryIndexRow | undefined) ?? null;
  },

  async searchMemoryIndex(query, limit): Promise<MemoryIndexRow[]> {
    const ftsExpr = buildFtsQuery(query);
    if (ftsExpr) {
      try {
        const rows = getDb().prepare(`
          SELECT mi.*
          FROM   memory_index_fts fts
          JOIN   memory_index    mi ON mi.id = fts.memory_id
          WHERE  fts.memory_index_fts MATCH ?
          ORDER BY (-bm25(memory_index_fts)) * 1.0
                 + mi.salience   * 0.5
                 + mi.importance * 0.3
                 DESC
          LIMIT ?
        `).all(ftsExpr, limit) as MemoryIndexRow[];
        if (rows.length > 0) return rows;
      } catch { /* FTS5 missing — fall through */ }
    }
    return getDb().prepare(`
      SELECT * FROM memory_index
      WHERE title LIKE ? OR summary LIKE ? OR tags LIKE ?
      ORDER BY salience DESC, importance DESC, created_at DESC
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, limit) as MemoryIndexRow[];
  },

  async listEmbeddedMemoryIndex(opts): Promise<EmbeddedMemoryRow[]> {
    const rows = getDb().prepare(`
      SELECT * FROM memory_index
      WHERE embedding IS NOT NULL
      ORDER BY salience DESC, importance DESC, created_at DESC
      LIMIT ?
    `).all(opts.limit) as MemoryIndexRow[];
    return rows.flatMap((r) => {
      const vec = unpackVector(r.embedding ?? null);
      if (!vec) return [];
      const { embedding: _e, ...rest } = r;
      return [{ ...rest, embedding: Array.from(vec) }];
    });
  },

  async listMemoryIndex(opts): Promise<MemoryIndexRow[]> {
    const limit = opts.limit ?? 50;
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.type)      { where.push('type = ?');       args.push(opts.type); }
    if (opts.sessionId) { where.push('session_id = ?'); args.push(opts.sessionId); }
    args.push(limit);
    // Literal, not a bound param: SQLite cannot parameterise a sort direction.
    // The value is narrowed to one of two constants here, never interpolated
    // from caller input.
    const dir = opts.order === 'asc' ? 'ASC' : 'DESC';
    return getDb().prepare(`
      SELECT * FROM memory_index
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY created_at ${dir}
      LIMIT ?
    `).all(...args) as MemoryIndexRow[];
  },

  async matchByVector(queryVector, limit): Promise<Array<MemoryIndexRow & { similarity: number }>> {
    const q = queryVector instanceof Float32Array ? queryVector : new Float32Array(queryVector);
    const rows = getDb().prepare(`
      SELECT * FROM memory_index
      WHERE embedding IS NOT NULL
      ORDER BY salience DESC, importance DESC, created_at DESC
      LIMIT 400
    `).all() as MemoryIndexRow[];
    const scored: Array<MemoryIndexRow & { similarity: number }> = [];
    for (const r of rows) {
      const vec = unpackVector(r.embedding ?? null);
      if (!vec) continue;
      const sim = cosine(q, vec);
      if (sim >= 0.30) scored.push({ ...r, similarity: sim });
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
  },

  async listSupersededIds(limit): Promise<string[]> {
    try {
      const rows = getDb().prepare(`
        SELECT id FROM memory_index WHERE superseded_by_id IS NOT NULL LIMIT ?
      `).all(limit) as Array<{ id: string }>;
      return rows.map(r => r.id);
    } catch {
      // Column absent (migration not yet run) — fail OPEN. Un-filtered recall
      // is a degradation; an exception here would propagate into retrieve() and
      // take recall down entirely.
      return [];
    }
  },

  async listIntegrityAuditRows(limit): Promise<MemoryIndexRow[]> {
    try {
      // Oldest first: the audit filters on AGE (>= 30 days), so fetching the
      // NEWEST n rows and then asking which are old is the classic inversion —
      // it would examine exactly the rows that cannot qualify. Same trap
      // documented on listMemoryIndex's `order` option.
      return getDb().prepare(`
        SELECT * FROM memory_index
        WHERE type IN ('procedural', 'preference')
           OR unverified_architecture_claim = 1
        ORDER BY created_at ASC
        LIMIT ?
      `).all(limit) as MemoryIndexRow[];
    } catch {
      return [];   // column absent → audit no-ops rather than throwing
    }
  },

  async findDuplicateId(opts): Promise<string | null> {
    const db = getDb();
    const cutoff = `-${Math.max(1, Math.round(opts.withinHours))} hours`;
    // Agent predicate dropped — rationale on findDuplicateId in memory-store.ts.
    const row = db.prepare(`
      SELECT id FROM memory_index
      WHERE type = ? AND title = ?
        AND created_at > datetime('now', ?)
      LIMIT 1
    `).get(opts.type, opts.title, cutoff) as { id: string } | undefined;
    return row?.id ?? null;
  },

  async getStats(): Promise<MemoryStats> {
    const db = getDb();
    const c = (q: string) => (db.prepare(q).get() as { n: number }).n;
    return {
      total:    c('SELECT COUNT(*) as n FROM memory_index'),
      lastHour: c("SELECT COUNT(*) as n FROM memory_index WHERE created_at > datetime('now','-1 hour')"),
      lastDay:  c("SELECT COUNT(*) as n FROM memory_index WHERE created_at > datetime('now','-1 day')"),
    };
  },

  async countByType(): Promise<Array<{ type: string; n: number }>> {
    return getDb().prepare('SELECT type, COUNT(*) as n FROM memory_index GROUP BY type ORDER BY n DESC').all() as Array<{ type: string; n: number }>;
  },

  async findMemoriesByEntity(name, limit): Promise<MemoryIndexRow[]> {
    return getDb().prepare(`
      SELECT mi.* FROM memory_index mi
      JOIN memory_entities e ON e.memory_id = mi.id
      WHERE e.name = ? COLLATE NOCASE
      ORDER BY mi.salience DESC, mi.importance DESC, mi.created_at DESC
      LIMIT ?
    `).all(name, limit) as MemoryIndexRow[];
  },

  async findRelationshipsForEntity(name, limit): Promise<MemoryRelationshipRow[]> {
    return getDb().prepare(`
      SELECT * FROM memory_relationships
      WHERE (subject = ? OR object = ?) COLLATE NOCASE
        AND valid_to IS NULL
      ORDER BY confidence DESC, created_at DESC
      LIMIT ?
    `).all(name, name, limit) as MemoryRelationshipRow[];
  },

  async topEntities(limit): Promise<Array<{ name: string; mentions: number; last_seen: string }>> {
    return getDb().prepare(`
      SELECT name, COUNT(*) as mentions, MAX(created_at) as last_seen
      FROM memory_entities
      GROUP BY name COLLATE NOCASE
      ORDER BY mentions DESC, last_seen DESC
      LIMIT ?
    `).all(limit) as Array<{ name: string; mentions: number; last_seen: string }>;
  },
};
