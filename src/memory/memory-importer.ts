import { EventEmitter }  from 'events';
import { randomUUID }    from 'crypto';
import { logger }        from '../utils/logger';
import { ingestExchange } from './memory-pipeline';
import { parse }         from './importers';
import type { ImportSource, ImportedConversation } from './importers';
import {
  createImportSession,
  getImportSession,
  updateImportProgress,
  finishImportSession,
  type ImportSession,
} from '../db';

export { type ImportSession };

// One emitter shared across all import runs. Each run emits on its own
// importId channel so SSE subscribers can filter by ID.
export const importEvents = new EventEmitter();
importEvents.setMaxListeners(100);

// Only one import may run at a time to avoid saturating the LLM endpoint.
let _activeImportId: string | null = null;
export function getActiveImportId(): string | null { return _activeImportId; }

export type StartImportResult = {
  ok:        true;
  importId:  string;
} | {
  ok:        false;
  reason:    string;
  httpStatus: number;
}

const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

export async function startImport(
  buffer:   Buffer,
  source:   ImportSource,
  filename: string,
): Promise<StartImportResult> {
  if (buffer.length > MAX_FILE_BYTES) {
    return { ok: false, reason: 'File exceeds 50 MB. Split the export into smaller files.', httpStatus: 413 };
  }
  if (_activeImportId) {
    return { ok: false, reason: 'Another import is already running.', httpStatus: 409 };
  }

  let conversations: ImportedConversation[];
  try {
    conversations = parse(buffer, source);
  } catch (err) {
    return { ok: false, reason: `Parse error: ${err instanceof Error ? err.message : String(err)}`, httpStatus: 400 };
  }

  const total = conversations.reduce((n, c) => n + c.exchanges.length, 0);
  const importId = randomUUID();
  createImportSession(importId, source, filename, total);
  _activeImportId = importId;

  _runImport(importId, conversations, total).catch((err) => {
    logger.error('Import runner crashed', { importId, error: String(err) });
    finishImportSession(importId, 'failed', String(err));
    importEvents.emit(`${importId}:done`, { error: String(err) });
    _activeImportId = null;
  });

  return { ok: true, importId };
}

export function cancelImport(importId: string): boolean {
  const session = getImportSession(importId);
  if (!session || session.status !== 'running') return false;
  finishImportSession(importId, 'cancelled');
  _activeImportId = null;
  importEvents.emit(`${importId}:done`, { cancelled: true });
  return true;
}

async function _runImport(
  importId:      string,
  conversations: ImportedConversation[],
  total:         number,
): Promise<void> {
  let processed = 0, created = 0, skipped = 0;

  try {
    for (const conv of conversations) {
      for (const exchange of conv.exchanges) {
        // Honour cancellation between exchanges.
        const session = getImportSession(importId);
        if (session?.status === 'cancelled') {
          _activeImportId = null;
          return;
        }

        try {
          const result = await ingestExchange({
            source:         'chat',
            user_text:      exchange.user,
            assistant_text: exchange.assistant,
          });
          if (result.ok && result.memory_id) created++; else skipped++;
        } catch {
          skipped++;
        }

        processed++;
        updateImportProgress(importId, processed, created, skipped);
        importEvents.emit(importId, { processed, total, created, skipped, status: 'running' });
      }
    }

    finishImportSession(importId, 'done');
    importEvents.emit(`${importId}:done`, { created, skipped, total: processed });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    finishImportSession(importId, 'failed', error);
    importEvents.emit(`${importId}:done`, { error });
  } finally {
    _activeImportId = null;
  }
}
