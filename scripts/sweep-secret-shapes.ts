/**
 * Full-schema residue sweep: for every TEXT-affinity column in every user
 * table, test each non-null value against the shared redactor
 * (redactSecretShapes, src/utils/secret-shape-redact.ts) and count rows where
 * it would change the value (i.e. still-plaintext secret shapes). One full
 * table scan per table (all its text columns read together), not one scan
 * per column — keeps this tractable on a 1GB+ live db.
 *
 * Prints COUNTS ONLY per table.column — never secret values.
 *
 * Usage: npx tsx scripts/sweep-secret-shapes.ts
 */
import 'dotenv/config';
import { getDb } from '../src/db';
import { redactSecretShapes } from '../src/utils/secret-shape-redact';

function isTextType(decl: string): boolean {
  const d = decl.toUpperCase();
  return d === '' || d.includes('CHAR') || d.includes('TEXT') || d.includes('CLOB');
}

async function main(): Promise<void> {
  const db = getDb();

  const tables = (db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE '%WITHOUT ROWID%' AND name NOT LIKE '%fts%'
       AND name != 'mcp_servers'`) // mcp_servers.headers is LIVE operational credential
       // storage (e.g. the Canva OAuth bearer header), read back verbatim to
       // authenticate real outbound requests — redacting it does not clean up a
       // log, it actively breaks the integration until the next OAuth refresh
       // overwrites it again. Confirmed empirically 2026-12-06: two redaction
       // passes against this live db were both silently undone within seconds by
       // canva-oauth.ts's own refresh-and-store cycle. Excluded from this script
       // by design — out of scope for shape-redaction; a separate decision (e.g.
       // at-rest encryption for mcp_servers.headers) belongs with whoever owns MCP
       // server config, not this backfill.
    .all() as Array<{ name: string }>).map(r => r.name);

  let totalTextColumns = 0;
  let totalResidueColumns = 0;
  let totalResidueRows = 0;
  const hits: Record<string, number> = {};
  const tablesScanned: string[] = [];

  for (const table of tables) {
    const cols = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; type: string }>)
      .filter(c => isTextType(c.type))
      .map(c => c.name);
    if (cols.length === 0) continue;
    totalTextColumns += cols.length;

    const counts: Record<string, number> = {};
    for (const c of cols) counts[c] = 0;

    const selectList = cols.map(c => `"${c}"`).join(', ');
    const stmt = db.prepare(`SELECT ${selectList} FROM "${table}"`);
    for (const row of stmt.iterate() as IterableIterator<Record<string, unknown>>) {
      for (const c of cols) {
        const v = row[c];
        if (typeof v === 'string' && v.length > 0 && redactSecretShapes(v) !== v) {
          counts[c]++;
        }
      }
    }
    tablesScanned.push(table);
    for (const c of cols) {
      if (counts[c] > 0) {
        hits[`${table}.${c}`] = counts[c];
        totalResidueColumns++;
        totalResidueRows += counts[c];
      }
    }
  }

  console.log(JSON.stringify({
    tablesScanned: tablesScanned.length,
    totalTextColumns,
    totalResidueColumns,
    totalResidueRows,
    hits,
  }, null, 2));
}

main().catch(err => {
  console.error('sweep-secret-shapes: failed', err);
  process.exitCode = 1;
});
