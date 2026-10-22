/**
 * broker/memoryScrub.ts — scrubber pass for NeuroVault writes (spec v3 §9 / §15).
 *
 * Defense-in-depth: VALUE-based scrubbing. We fetch every secret value from the
 * active storage adapter and pass them to `scrubOutput`, so a broker-held
 * credential pasted into text is replaced exactly, with no false positives.
 *
 * ACTUAL COVERAGE — read this before trusting it:
 *   The only live call site is `memory-service.ts` `saveMemory()`, which writes
 *   the **`memories`** table. That is all this function protects.
 *
 *   This docstring previously claimed "memories table, vault notes, memory_index
 *   summaries, dream-cycle extracts". The `memory_index` claim was FALSE, and had
 *   been for the life of the function — `memory_index` is the table every agent
 *   actually reads and writes, and nothing had ever scanned it.
 *
 *   `memory_index` is now covered by `memory/memory-defense.ts`: a synchronous
 *   PATTERN-based scanner on the store write path. The two are complementary,
 *   not redundant. This helper catches any broker-held value but costs ~70
 *   storage reads per call (async — it would ride every assistant turn, which is
 *   why it is NOT on the index path). memory-defense is free and sync but only
 *   catches shapes it has a pattern for.
 *
 *   Residual gap, stated plainly: a broker-held secret whose value matches no
 *   memory-defense pattern is still writable to `memory_index`. Closing that is
 *   Phase 1b.
 *
 * Best-effort: if loading values throws, we return the input unchanged and
 * log a warning rather than blocking the memory write.
 */
import { getStorage } from './storage';
import { scrubOutput } from './scrubber';
import { auditLog } from './audit';
import { logger } from '../utils/logger';

export async function scrubForMemory(
  content: string,
  context: { agent?: string; sessionId?: string } = {},
): Promise<string> {
  if (typeof content !== 'string' || content.length === 0) return content;

  const values: Record<string, string> = {};
  try {
    const list = await getStorage().list();
    for (const meta of list) {
      const v = await getStorage().getValue(meta.name);
      if (v && v.length > 0) values[meta.name] = v;
    }
  } catch (err) {
    logger.warn('broker/memoryScrub: failed to load values, skipping scrub', {
      err: (err as Error).message,
    });
    return content;
  }

  if (Object.keys(values).length === 0) return content;

  const result = scrubOutput(content, values);
  if (result.triggered) {
    auditLog({
      event: 'scrub_triggered',
      agent: context.agent ?? 'memory-writer',
      session_id: context.sessionId ?? 'memory',
      purpose: 'NeuroVault write',
      outcome: 'ok',
      detail: 'secret value found in memory content; replaced before persistence',
    });
  }
  return result.scrubbed;
}
