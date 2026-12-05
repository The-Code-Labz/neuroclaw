/**
 * FK-coverage guard for session deletion.
 *
 * WHY THIS EXISTS
 * ---------------
 * `sessions` is referenced by several child tables, and NONE of those FKs carry
 * ON DELETE CASCADE or ON DELETE SET NULL. That makes `deleteSessionWithRelated`
 * the ONLY thing standing between a child row and a failed `DELETE FROM sessions`.
 *
 * On 2026-09-28 `dream_session_analysis` was added with
 * `session_id TEXT PRIMARY KEY REFERENCES sessions(id)` and the delete function
 * was never taught about it. Every session that had been through a dream cycle
 * became permanently undeletable: the hourly sweeper picked the same ids, hit
 * `FOREIGN KEY constraint failed`, rolled back, and tried again an hour later.
 * It logged 1,663 failures over the same 62 session ids and session retention
 * was silently dead for ~10 weeks.
 *
 * These tests are STATIC (they read source text) on purpose:
 *   - importing `db.ts` would run `initializeDatabase()` and create a real
 *     SQLite file as a side effect of running the suite,
 *   - and the bug was never a runtime bug. The schema and the cleanup function
 *     simply disagreed about which tables exist. That disagreement is exactly
 *     what source text can prove.
 *
 * If you add a table that references sessions(id), this suite fails until you
 * either DELETE its rows or NULL its session_id in deleteSessionWithRelated().
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..');
const dbSource = readFileSync(join(SRC, 'db.ts'), 'utf8');
const cleanupSource = readFileSync(join(SRC, 'system', 'session-cleanup.ts'), 'utf8');

/** Boundary between SQL objects. Table bodies contain ')' (e.g. `DEFAULT
 *  (datetime('now'))`), so we split on the next CREATE rather than on ');'. */
const NEXT_OBJECT = /CREATE\s+(?:TABLE|INDEX|TRIGGER|VIEW|UNIQUE\s+INDEX)/gi;
const CREATE_TABLE = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/gi;

/**
 * Every table in the schema whose body declares an FK to sessions(id).
 *
 * Migration staging tables (`tasks_v2`, `runs_v2`, `tasks_v3`) are the
 * table-rebuild pattern SQLite forces on you — they are created, backfilled,
 * then RENAMEd onto the base name. They are not separate tables at runtime, so
 * they normalize to their base name rather than being asserted separately.
 */
function tablesReferencingSessions(schema: string): string[] {
  const found = new Set<string>();
  for (const match of schema.matchAll(CREATE_TABLE)) {
    const name = match[1];
    const bodyStart = match.index + match[0].length;

    NEXT_OBJECT.lastIndex = bodyStart;
    const next = NEXT_OBJECT.exec(schema);
    const body = schema.slice(bodyStart, next ? next.index : schema.length);

    if (/REFERENCES\s+sessions\s*\(\s*id\s*\)/i.test(body)) {
      found.add(name.replace(/_v\d+$/, ''));
    }
  }
  return [...found].sort();
}

/** True when the cleanup function either deletes the table's rows or detaches them. */
function isHandled(table: string, cleanup: string): boolean {
  const deletes = new RegExp(`DELETE\\s+FROM\\s+${table}\\s+WHERE\\s+session_id`, 'i');
  const detaches = new RegExp(`UPDATE\\s+${table}\\s+SET\\s+session_id\\s*=\\s*NULL`, 'i');
  return deletes.test(cleanup) || detaches.test(cleanup);
}

/** Only statements inside deleteSessionWithRelated count — a mention in a
 *  comment or in a different function would be a false pass. */
function deleteFunctionBody(cleanup: string): string {
  const start = cleanup.indexOf('export async function deleteSessionWithRelated');
  assert.notStrictEqual(start, -1, 'deleteSessionWithRelated() not found — did it get renamed?');
  const next = cleanup.indexOf('\nexport ', start + 1);
  return cleanup.slice(start, next === -1 ? cleanup.length : next);
}

test('schema parse finds the known session-referencing tables', () => {
  const tables = tablesReferencingSessions(dbSource);

  // Sanity floor: if the parser silently stops matching, every other assertion
  // in this file passes vacuously. Pin the tables we know are in the schema.
  for (const expected of ['messages', 'tasks', 'memories', 'runs', 'memory_index', 'dream_session_analysis']) {
    assert.ok(tables.includes(expected), `parser lost '${expected}' — regex is broken, not the schema`);
  }
  assert.ok(tables.length >= 6, `expected >= 6 session-referencing tables, got ${tables.length}`);
});

test('every table referencing sessions(id) is handled by deleteSessionWithRelated', () => {
  const body = deleteFunctionBody(cleanupSource);
  const unhandled = tablesReferencingSessions(dbSource).filter((t) => !isHandled(t, body));

  assert.deepStrictEqual(
    unhandled,
    [],
    `These tables REFERENCE sessions(id) but deleteSessionWithRelated() never touches them, ` +
      `so DELETE FROM sessions will fail the FK check and wedge the session forever: ` +
      `${unhandled.join(', ')}. Add a DELETE (transient data) or an ` +
      `UPDATE ... SET session_id = NULL (data worth preserving) for each.`,
  );
});

test('dream_session_analysis is deleted, not detached (regression: 2026-09-28)', () => {
  const body = deleteFunctionBody(cleanupSource);

  // session_id is its PRIMARY KEY, so it cannot be nulled — only deleting works.
  assert.match(
    body,
    /DELETE\s+FROM\s+dream_session_analysis\s+WHERE\s+session_id/i,
    'dream_session_analysis.session_id is a PRIMARY KEY, so detaching is impossible — it must be DELETEd',
  );
  assert.doesNotMatch(
    body,
    /UPDATE\s+dream_session_analysis\s+SET\s+session_id\s*=\s*NULL/i,
    'cannot NULL a PRIMARY KEY — this would throw at runtime',
  );
});

test('local memory_index is detached in-transaction, not only via the memory store', () => {
  const body = deleteFunctionBody(cleanupSource);

  // detachSession() routes to the ACTIVE backend. With MEMORY_BACKEND=supabase
  // it never touches the local table, so stale local rows would wedge the
  // session exactly like the dream watermark did.
  assert.match(
    body,
    /UPDATE\s+memory_index\s+SET\s+session_id\s*=\s*NULL/i,
    'local memory_index must be detached inside the transaction — detachSession() alone only covers the active backend',
  );
});

test('preserved tables are detached rather than deleted', () => {
  const body = deleteFunctionBody(cleanupSource);

  // These carry data that must outlive the session. If someone "simplifies"
  // this to a DELETE — or adds ON DELETE CASCADE to the FK — history is lost.
  for (const table of ['runs', 'tasks', 'memories', 'memory_index']) {
    assert.match(
      body,
      new RegExp(`UPDATE\\s+${table}\\s+SET\\s+session_id\\s*=\\s*NULL`, 'i'),
      `${table} must be DETACHED (session_id = NULL), never deleted with the session`,
    );
    assert.doesNotMatch(
      body,
      new RegExp(`DELETE\\s+FROM\\s+${table}\\s+WHERE\\s+session_id`, 'i'),
      `${table} holds data that must outlive the session — detach it, do not delete it`,
    );
  }
});

test('no session-referencing FK silently gained ON DELETE CASCADE', () => {
  // CASCADE on the preserve-set (runs/tasks/memories/memory_index) would delete
  // history the cleanup function deliberately keeps. Adding cascades is a
  // deliberate schema decision, not something to inherit by accident.
  for (const match of dbSource.matchAll(CREATE_TABLE)) {
    const name = match[1];
    const bodyStart = match.index + match[0].length;
    NEXT_OBJECT.lastIndex = bodyStart;
    const next = NEXT_OBJECT.exec(dbSource);
    const body = dbSource.slice(bodyStart, next ? next.index : dbSource.length);

    const fk = /REFERENCES\s+sessions\s*\(\s*id\s*\)\s*ON\s+DELETE\s+CASCADE/i;
    if (['runs', 'tasks', 'memories', 'memory_index'].includes(name.replace(/_v\d+$/, ''))) {
      assert.doesNotMatch(
        body,
        fk,
        `${name} must NOT cascade from sessions — deleting a session would destroy preserved history`,
      );
    }
  }
});
