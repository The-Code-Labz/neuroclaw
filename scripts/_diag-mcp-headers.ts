import 'dotenv/config';
import { getDb } from '../src/db';
import { redactSecretShapes } from '../src/utils/secret-shape-redact';

const PATTERNS: Array<[string, RegExp]> = [
  ['PRIVATE_KEY', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g],
  ['AKIA', /\bAKIA[0-9A-Z]{16}\b/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ['ghp_', /\bghp_[A-Za-z0-9]{20,}\b/g],
  ['gho_', /\bgho_[A-Za-z0-9]{20,}\b/g],
  ['github_pat_', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
  ['glpat-', /\bglpat-[A-Za-z0-9_-]{16,}\b/g],
  ['hf_', /\bhf_[A-Za-z0-9]{20,}\b/g],
  ['nsapi_', /\bnsapi_[A-Za-z0-9_]{20,}\b/g],
  ['th_', /\bth_[A-Za-z0-9]{20,}\b/g],
  ['GOCSPX-', /\bGOCSPX-[A-Za-z0-9_-]{10,}\b/g],
  ['xox', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g],
  ['AIza', /\bAIza[A-Za-z0-9_-]{20,}\b/g],
  ['sk_rk', /\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b/g],
  ['Bearer', /\b(Bearer\s+)[A-Za-z0-9._-]{16,}/gi],
  ['kv_generic', /((?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*)\S+/gi],
];

async function main(): Promise<void> {
  const db = getDb();
  const rows = db.prepare(`SELECT rowid, headers FROM mcp_servers WHERE headers IS NOT NULL`).all() as Array<{ rowid: number; headers: string }>;
  for (const row of rows) {
    const v = row.headers;
    const r1 = redactSecretShapes(v);
    const r2 = redactSecretShapes(r1);
    const stillMatches = PATTERNS.filter(([, re]) => re.test(r1)).map(([name]) => name);
    console.log(JSON.stringify({
      rowid: row.rowid,
      len_v: v.length,
      len_r1: r1.length,
      len_r2: r2.length,
      idempotent: r1 === r2,
      containsRedactedMarker: r1.includes('REDACTED'),
      stillMatchesAfterOnePass: stillMatches,
      looksLikeJson: v.trim().startsWith('{'),
    }));
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
