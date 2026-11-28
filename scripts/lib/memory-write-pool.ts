/**
 * The ONE writable connection to `memory_index` for the Phase 2 backfills.
 *
 * WHY THIS MODULE EXISTS
 * -------------------------------------------------------------------------
 * Phase 2 step 1 (2.3 taxonomy merge) failed on first apply because the
 * backfills wrote through `getSupabase()` — the Supabase service-role REST
 * client. PostgREST executes every request as the `authenticator` role, and
 * on this instance `authenticator` carries `statement_timeout=8s` /
 * `lock_timeout=8s`. So selection was validated against `memory_ro`'s
 * 600-second budget while the mutation ran on eight seconds. There is no way
 * to widen that: `service_role` has `rolcanlogin=f` and is only reachable via
 * `SET ROLE` from `authenticator`, so the 8s ceiling is inherited by every
 * PostgREST write regardless of the key used.
 *
 * The fix is a dedicated least-privilege Postgres role, `memory_rw`, reached
 * as a SECOND, separate connection — selection stays on
 * MEMORY_PG_READONLY_URL (`memory_ro`, `default_transaction_read_only=on`),
 * unchanged and still structurally incapable of writing.
 *
 * THE ROLE (provisioned 2026-11-23, nexus-1 / supabase-db, as supabase_admin)
 * -------------------------------------------------------------------------
 *   NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
 *   CONNECTION LIMIT 5
 *   statement_timeout=600s  lock_timeout=30s
 *   idle_in_transaction_session_timeout=120s
 *   session_preload_libraries=safeupdate
 *   GRANT SELECT, INSERT, UPDATE, DELETE ON neuroclaw_kb.memory_index  -- only
 *   GRANT USAGE ON SCHEMA neuroclaw_kb, extensions                     -- only
 *
 * Verified empirically, not assumed: `select` on `neuroclaw_kb.doc_chunks`
 * returns "permission denied", and `safeupdate` rejects a WHERE-less
 * UPDATE/DELETE with "UPDATE requires a WHERE clause" — so an accidental
 * whole-table mutation is refused by the server, not merely avoided by
 * careful SQL at the call site.
 *
 * SELECT is granted alongside the DML because Postgres requires SELECT
 * privilege on columns referenced in an UPDATE/DELETE `WHERE` clause and in
 * `RETURNING`, and `RETURNING` is how `withTx()` below verifies affected
 * row counts. It adds no reach beyond what `memory_ro` already has.
 *
 * PREFLIGHT, NOT DOCUMENTATION
 * -------------------------------------------------------------------------
 * "Not service-role, not authenticator" is a requirement, so it is CHECKED at
 * runtime rather than written in a comment: `getWritePool()` refuses to hand
 * back a pool whose `current_user` is a shared/privileged identity, and
 * refuses a DSN identical to the read-only one. Pointing this env var at a
 * superuser connection string fails closed instead of silently working.
 */
import { Pool, type PoolClient, type QueryResult } from 'pg';

/**
 * Identities this connection must never be. These are either shared
 * (`authenticator` serves all of PostgREST, and brings an 8s statement
 * timeout) or privileged far beyond one table (`postgres`, `supabase_admin`),
 * which would silently discard the least-privilege property this module is
 * the enforcement point for.
 */
const FORBIDDEN_IDENTITIES = new Set([
  'postgres', 'supabase_admin', 'authenticator', 'service_role', 'supabase_auth_admin',
]);

/** Jibril's pinned ceiling: checkpointing, not necessity. */
export const TX_BATCH_MAX = 250;

let pool: Pool | null = null;

function writeDsn(): string {
  const dsn = process.env.MEMORY_PG_WRITE_URL;
  if (!dsn) {
    throw new Error(
      'MEMORY_PG_WRITE_URL is not set. Point it at the dedicated least-privilege ' +
      'write role (memory_rw) — NOT the Supabase service-role URL, and NOT ' +
      'MEMORY_PG_READONLY_URL. See this file\'s header.',
    );
  }
  if (dsn === process.env.MEMORY_PG_READONLY_URL) {
    throw new Error(
      'MEMORY_PG_WRITE_URL is identical to MEMORY_PG_READONLY_URL. The write path ' +
      'is deliberately a separate second connection; the read role is ' +
      'default_transaction_read_only=on and cannot write.',
    );
  }
  return dsn;
}

/**
 * Writable pool, preflighted on first use. Small `max` on purpose: these are
 * one-time batch jobs, and the role carries CONNECTION LIMIT 5 — leaving
 * headroom means a stuck backfill can't lock out a second operator.
 */
export async function getWritePool(): Promise<Pool> {
  if (pool) return pool;

  const candidate = new Pool({
    connectionString: writeDsn(),
    options: '-c application_name=phase2-backfill',
    max: 2,
  });

  try {
    const { rows } = await candidate.query<{ who: string; ro: string; st: string }>(
      `select current_user as who,
              current_setting('transaction_read_only') as ro,
              current_setting('statement_timeout')     as st`,
    );
    const { who, ro, st } = rows[0];

    if (FORBIDDEN_IDENTITIES.has(who)) {
      throw new Error(
        `MEMORY_PG_WRITE_URL connects as '${who}', which is forbidden. Use the ` +
        'dedicated least-privilege role (memory_rw). Shared/privileged identities ' +
        'either carry the 8s PostgREST statement timeout or reach far beyond memory_index.',
      );
    }
    if (ro !== 'off') {
      throw new Error(
        `MEMORY_PG_WRITE_URL connects read-only (transaction_read_only=${ro}). ` +
        'That is the selection role, not the write role.',
      );
    }

    console.log(`write path: ${who} (statement_timeout=${st}, read_only=${ro})`);
    pool = candidate;
    return pool;
  } catch (err) {
    await candidate.end().catch(() => {});
    throw err;
  }
}

/**
 * Run `fn` inside a single explicit transaction. Rolls back on any throw —
 * which is what makes the per-batch row-count assertions in the callers
 * meaningful: a mismatch throws, and the whole batch is discarded rather
 * than half-applied.
 */
export async function withTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const p = await getWritePool();
  const client = await p.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function closeWritePool(): Promise<void> {
  if (!pool) return;
  const p = pool;
  pool = null;
  await p.end();
}

/**
 * pgvector literal. node-pg serialises a JS `number[]` as a Postgres ARRAY,
 * which does not cast to `vector` — so the vector must be handed over as its
 * text literal `[a,b,c]` and cast explicitly at the call site (`$n::vector`).
 * Everything else in this codebase writes embeddings through PostgREST, which
 * does this conversion server-side; this is the raw-connection equivalent.
 */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(',')}]`;
}

/** Narrow helper so callers can assert affected rows without `any`. */
export function affected(res: QueryResult): number {
  return res.rowCount ?? 0;
}
