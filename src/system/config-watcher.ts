import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import dotenv from 'dotenv';
import { getDb } from '../db';
import { resetClient } from '../agent/openai-client';
import { resetAnthropicClient } from '../agent/anthropic-client';
import { resetKimiApiClient } from '../agent/kimi-api-client';
import { resetLiteLlmClient } from '../agent/litellm-client';
import { resetHeartbeatOllamaClient } from '../agent/heartbeat-ollama-client';
import { resetSubAgentClients } from '../agent/subagent-clients';
import { logger } from '../utils/logger';

// Subscribers (dashboard SSE connections) listen on this emitter
export const configEvents = new EventEmitter();
configEvents.setMaxListeners(100);

let lastMtime = 0;
let watcherTimer: NodeJS.Timeout | null = null;

function getEnvPath(): string {
  return path.resolve(process.cwd(), '.env');
}

/**
 * Keys never unset on reload even if they vanish from .env. Removing these
 * would break the process rather than reconfigure it — PATH is the sharpest
 * example, since ExecStart is node_modules/.bin/tsx and child spawns resolve
 * binaries through it.
 *
 * This unit supplies NO application environment (verified 2026-11-19: the live
 * process boots with 11 OS/systemd vars and zero app keys), so every app key in
 * process.env came from .env and is safe to revert. This set guards the OS
 * plumbing anyway, in case a future unit grows an Environment= line.
 */
const PROTECTED_ENV_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'PWD', 'TMPDIR',
  'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH',
  'INVOCATION_ID', 'JOURNAL_STREAM', 'SYSTEMD_EXEC_PID',
  'MEMORY_PRESSURE_WATCH', 'MEMORY_PRESSURE_WRITE',
]);

/**
 * Ceiling on keys unset in a single reload.
 *
 * mtime fires on the FIRST write chunk, so a poll can land on a half-written
 * .env. Under the old set-only reload that was benign — a truncated file just
 * left stale values. With deletion it becomes destructive: a file caught at
 * 10% written looks like a mass removal and would strip most of the config.
 * So a bulk removal is refused and reported rather than applied; the operator
 * restarts instead. Normal edits touch one or two keys.
 */
export const MAX_ENV_DELETIONS_PER_RELOAD = 10;

/** Keys seen in the last successful parse of .env — the deletion baseline. */
let envFileKeys = new Set<string>();

function parseEnvKeys(envPath: string): Set<string> | null {
  try {
    return new Set(Object.keys(dotenv.parse(fs.readFileSync(envPath))));
  } catch {
    return null; // unreadable/unparseable — never treat as "everything removed"
  }
}

/**
 * Propagate .env DELETIONS into process.env.
 *
 * dotenv.config() sets keys; it never unsets them. So an added or changed line
 * goes live in 2s while a DELETED line stays live until a full restart. That
 * asymmetry is a silent-config trap: removing an override to fall back to a
 * code default looks like it worked and does nothing, with no log line.
 *
 * Measured 2026-11-19: removing VISION_TRIAGE_TIMEOUT_MS=8000 to let a measured
 * 15000 default govern left the live process on 8000 for ~2.5h. The reload
 * fired, the value never moved, and nothing said so.
 *
 * Returns both lists because a refusal must be as visible as an application —
 * a silent deletion is the same defect in a new coat.
 */
export function applyEnvDeletions(
  prev: Set<string>,
  next: Set<string>,
  env: NodeJS.ProcessEnv = process.env,
): { removed: string[]; refused: string[] } {
  const candidates: string[] = [];
  for (const key of prev) {
    if (next.has(key)) continue;
    if (PROTECTED_ENV_KEYS.has(key)) continue;
    if (!(key in env)) continue;
    candidates.push(key);
  }

  if (candidates.length > MAX_ENV_DELETIONS_PER_RELOAD) {
    return { removed: [], refused: candidates };
  }

  for (const key of candidates) delete env[key];
  return { removed: candidates, refused: [] };
}

function syncConfigToDb(): void {
  try {
    const db = getDb();
    const updates: Array<{ key: string; val: string }> = [
      { key: 'VOIDAI_MODEL',    val: process.env.VOIDAI_MODEL    ?? 'gpt-5.1'    },
      { key: 'DASHBOARD_PORT',  val: process.env.DASHBOARD_PORT  ?? '3141'       },
      { key: 'VOIDAI_API_KEY',  val: process.env.VOIDAI_API_KEY  ?? ''           },
      { key: 'DASHBOARD_TOKEN', val: process.env.DASHBOARD_TOKEN ?? 'change-me'  },
    ];
    const stmt = db.prepare("UPDATE config_items SET value = ?, updated_at = datetime('now') WHERE key = ?");
    for (const { key, val } of updates) {
      stmt.run(val, key);
    }
  } catch (err) {
    logger.warn('config-watcher: failed to sync config to DB after reload', err);
  }
}

export function startConfigWatcher(): void {
  // Singleton guard — prevent duplicate timers if called multiple times
  if (watcherTimer) {
    logger.warn('config-watcher: already running — skipping duplicate start');
    return;
  }

  const envPath = getEnvPath();

  // Snapshot current mtime so the first poll doesn't fire as a change
  try {
    lastMtime = fs.statSync(envPath).mtimeMs;
  } catch {
    lastMtime = Date.now();
  }

  // Baseline for deletion detection. Without this the first reload would see an
  // empty prev set, find nothing "removed", and quietly behave like the old
  // set-only path.
  envFileKeys = parseEnvKeys(envPath) ?? new Set<string>();

  watcherTimer = setInterval(() => {
    try {
      const stat = fs.statSync(envPath);
      if (stat.mtimeMs > lastMtime) {
        lastMtime = stat.mtimeMs;

        // Deletions first, then the set-only reload. A key removed AND re-added
        // in one edit is in `next`, so it is never a deletion candidate and the
        // reload below re-applies it regardless of ordering.
        const nextKeys = parseEnvKeys(envPath);
        if (nextKeys) {
          const { removed, refused } = applyEnvDeletions(envFileKeys, nextKeys);
          envFileKeys = nextKeys;
          if (removed.length) {
            logger.info(
              `config-watcher: .env keys removed — reverted to code defaults: ${removed.join(', ')}`,
            );
          }
          if (refused.length) {
            logger.warn(
              `config-watcher: refused ${refused.length} .env deletions in one reload ` +
              `(ceiling ${MAX_ENV_DELETIONS_PER_RELOAD}) — likely a partial write. ` +
              `Those keys keep their old live values until a restart: ${refused.join(', ')}`,
            );
          }
        }

        dotenv.config({ path: envPath, override: true });
        syncConfigToDb();
        resetClient();           // force new OpenAI client with updated key
        resetAnthropicClient(); // force new Anthropic client with updated key
        resetKimiApiClient();   // force new Kimi Code API client with updated key
        resetLiteLlmClient();   // force new LiteLLM proxy client with updated key
        resetHeartbeatOllamaClient(); // force new heartbeat Ollama client with updated key
        resetSubAgentClients();  // force new native Kimi/MiniMax sub-agent clients with updated keys
        configEvents.emit('change');
        logger.info('.env changed — config reloaded and client reset');
      }
    } catch {
      // .env missing or unreadable — skip silently
    }
  }, 2000);

  logger.info('config-watcher: started (polling .env every 2 s)');
}

export function stopConfigWatcher(): void {
  if (watcherTimer) {
    clearInterval(watcherTimer);
    watcherTimer = null;
    logger.info('config-watcher: stopped');
  }
}
