/**
 * broker/audit.ts — append-only audit log for broker access (spec v3 §11/§15).
 *
 * Writes NDJSON rows to `logs/broker-audit.ndjson`. Each row records WHO
 * (agent + session), WHAT (event + secret names), WHY (purpose), and the
 * OUTCOME. Values are NEVER written.
 *
 * Rows are also kept in an in-memory ring buffer so the dashboard audit panel
 * can render instantly without re-reading the file.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { logger } from '../utils/logger';
import { listArchives, noteBytesWritten } from '../utils/log-rotation';
import { tailLinesBackward } from '../utils/tail-lines';
import type { BrokerAuditRow } from './types';

const AUDIT_DIR = path.resolve(process.cwd(), 'logs');
const AUDIT_PATH = path.join(AUDIT_DIR, 'broker-audit.ndjson');

const RING_CAP = 500;
const ring: BrokerAuditRow[] = [];

function ensureDir(): void {
  try {
    if (!fs.existsSync(AUDIT_DIR)) fs.mkdirSync(AUDIT_DIR, { recursive: true });
  } catch (err) {
    logger.warn('broker-audit: failed to ensure log dir', { err: (err as Error).message });
  }
}

export function auditLog(row: Omit<BrokerAuditRow, 'ts'>): void {
  const full: BrokerAuditRow = { ts: new Date().toISOString(), ...row };

  ring.push(full);
  if (ring.length > RING_CAP) ring.shift();

  try {
    ensureDir();
    const line = JSON.stringify(full) + '\n';
    fs.appendFileSync(AUDIT_PATH, line);
    noteBytesWritten(AUDIT_PATH, Buffer.byteLength(line));
  } catch (err) {
    logger.error('broker-audit: write failed', { err: (err as Error).message, event: full.event });
  }
}

export function getRecentAudit(limit = 100): BrokerAuditRow[] {
  const n = Math.max(1, Math.min(limit, RING_CAP));
  return ring.slice(-n).reverse();
}

export function queryAudit(opts: {
  limit?: number;
  agent?: string;
  event?: BrokerAuditRow['event'];
  since?: string;
} = {}): BrokerAuditRow[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 2000));

  const out: BrokerAuditRow[] = [];
  try {
    for (const line of auditLinesNewestFirst()) {
      if (out.length >= limit) break;
      let row: BrokerAuditRow;
      try { row = JSON.parse(line) as BrokerAuditRow; } catch { continue; }
      if (opts.agent && row.agent !== opts.agent) continue;
      if (opts.event && row.event !== opts.event) continue;
      if (opts.since && row.ts < opts.since) continue;
      out.push(row);
    }
  } catch (err) {
    logger.warn('broker-audit: read failed', { err: (err as Error).message });
    return out;
  }
  return out;
}

/**
 * Every audit line, newest first, spanning the active file AND rotated archives.
 *
 * WHY IT MUST SPAN ARCHIVES: this log is governance data, and rotating it
 * without teaching the reader about archives would silently shrink the
 * queryable window to whatever happened since the last rotation — a clean
 * HTTP 200 with quietly incomplete history, which is the worst possible
 * failure mode for an audit trail.
 *
 * Archives are only touched once the active file has been exhausted without
 * satisfying the caller's limit, so the common query costs one bounded
 * backward read. Archive membership comes from log-rotation.listArchives() so
 * the reader and the pruner cannot disagree about what an archive is.
 */
function* auditLinesNewestFirst(): Generator<string> {
  yield* tailLinesBackward(AUDIT_PATH);

  for (const archive of listArchives(AUDIT_PATH)) {
    let text: string;
    try {
      text = archive.endsWith('.gz')
        ? zlib.gunzipSync(fs.readFileSync(archive)).toString('utf8')
        : fs.readFileSync(archive, 'utf8');
    } catch {
      continue; // a torn or unreadable archive must not fail the whole query
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i]) yield lines[i];
    }
  }
}

export function getAuditPath(): string { return AUDIT_PATH; }
export function _resetAuditRingForTests(): void { ring.length = 0; }
