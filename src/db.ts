import Database from 'better-sqlite3';
import { randomUUID, createHash } from 'crypto';
import { config } from './config';
import { logger } from './utils/logger';
import { boundErrorText } from './utils/bound-error-text';
import { notificationEvents, type DashboardNotificationEvent } from './system/notification-events';
import { runEvents, agentBus, type RunTerminalEvent } from './system/event-bus';
import { defaultAnthropicModel } from './system/model-defaults';
import { JOB_TYPE_TO_EVENT } from './system/inngest-functions';
import { stripNegationTags } from './system/agent-caps-format';
// Pure guard module (zero imports) — no cycle back into db.ts.
import { assertDualModelWrite, DUAL_MODEL_UNSUPPORTED_PROVIDERS } from './agent/dual-model';
// Shared pattern-shape secret redactor (src/utils/secret-shape-redact.ts) — the
// SAME function ssh-connect.ts/hive-mind.ts/run-steps.ts already use at their
// trace-preview choke points. Task 62ed6f17 (2026-12-06, Nonaka Yuki): a
// full-schema sweep found plaintext secret shapes surviving in messages,
// audit_logs, agent_messages, job_queue and runs because nothing on THIS
// file's write path ever called it — run_steps was already covered via
// run-steps.ts's own buildInputPreview/buildOutputPreview. Applied here at
// write time, immediately before each bound parameter, for every column that
// is pure transcript/log/trace content. Deliberately NOT applied to columns
// that are live operational state read back to drive real behavior (e.g.
// mcp_servers.headers, which stores a real OAuth bearer header consumed on
// the next outbound request) — redacting those breaks the thing they exist
// to hold, rather than cleaning up a leak. See scripts/sweep-secret-shapes.ts
// for the full-schema audit and its documented exclusions.
import { redactSecretShapes } from './utils/secret-shape-redact';
// Origin-envelope signing/verification for agent_messages (P1 trust boundary,
// Nightwing 2026-12-06). Pure crypto module — imports only broker/agentToken,
// so there is no import cycle back into db.ts.
import { signMessageOrigin, verifyMessageOrigin } from './system/message-auth';

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (!db) {
    db = new Database(config.db.path);
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 5000');
    initSchema(db);
    runMigrations(db);
    // [ASAGI] Backstop for the dormant FK-pragma-restore bug: each migration
    // site now restores foreign_keys via `finally` (withForeignKeysSuspended),
    // but a silent `logger.warn` is exactly what let this go unnoticed for as
    // long as it did. Escalate loudly (error, not warn) if enforcement is
    // somehow still off after every migration has had a chance to restore it,
    // and force it back on rather than leaving the process to run unguarded.
    const fkAfterMigrations = db.pragma('foreign_keys', { simple: true }) as number;
    if (!fkAfterMigrations) {
      logger.error('[db] foreign_keys enforcement is OFF after runMigrations() completed — forcing back ON. This should be unreachable; investigate which migration failed to restore it.');
      db.pragma('foreign_keys = ON');
    }
    migrateDeprecatedProviders(db);
    // MUST run after the provider rewrites above — those are raw SQL and bypass
    // the dual-model write guard, so they can strand a local_model on a plane
    // that will silently discard it. [ASAGI]
    reconcileOrphanedLocalModels(db);
    seedDefaultData(db);
    // NOTE: run reconciliation deliberately does NOT happen here, and must not
    // be re-added. It used to — an unscoped
    //   UPDATE runs SET status='dropped' WHERE status IN ('running','detached','paused')
    // ran inside this initialiser, so ANY process that opened the database
    // (npm run doctor, npm run code, mcp:stdio, a test, a one-off script)
    // flipped every run the LIVE dashboard was currently serving to 'dropped'.
    // See reconcileRunsAfterRestart() below for the measured damage and the
    // staleness-gated replacement, which only the dashboard boot may call.
  }
  return db;
}

export function initSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id                  TEXT PRIMARY KEY,
      name                TEXT NOT NULL,
      description         TEXT,
      system_prompt       TEXT,
      model               TEXT,
      role                TEXT DEFAULT 'agent',
      capabilities        TEXT DEFAULT '[]',
      status              TEXT DEFAULT 'active',
      temporary           INTEGER DEFAULT 0,
      spawn_depth         INTEGER DEFAULT 0,
      parent_agent_id     TEXT REFERENCES agents(id),
      created_by_agent_id TEXT REFERENCES agents(id),
      expires_at          TEXT,
      created_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id            TEXT PRIMARY KEY,
      title         TEXT,
      status        TEXT DEFAULT 'active',
      agent_id      TEXT REFERENCES agents(id),
      message_count INTEGER DEFAULT 0,
      created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS messages (
      id          TEXT PRIMARY KEY,
      session_id  TEXT NOT NULL REFERENCES sessions(id),
      role        TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
      content     TEXT NOT NULL,
      agent_id    TEXT REFERENCES agents(id),
      tokens_used INTEGER DEFAULT 0,
      created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id                  TEXT PRIMARY KEY,
      title               TEXT NOT NULL,
      description         TEXT,
      status              TEXT DEFAULT 'todo'
                          CHECK(status IN ('todo','doing','review','done','failed','blocked','cancelled')),
      priority            INTEGER DEFAULT 50,
      session_id          TEXT REFERENCES sessions(id),
      agent_id            TEXT REFERENCES agents(id),
      created_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      -- sub-agent outcome fields (spec: sub-agent-blocked-outcome, task-status-extension)
      terminal_outcome    TEXT CHECK(terminal_outcome IS NULL OR terminal_outcome = 'blocked'),
      block_reason        TEXT,
      output              TEXT,
      failure_count       INTEGER NOT NULL DEFAULT 0,
      last_error          TEXT,
      -- notification policy (spec: task-notify-policy)
      notify_policy       TEXT NOT NULL DEFAULT 'done_only',
      -- sweep / stale-detection metadata (spec: task-sweep-grace-periods)
      child_session_key   TEXT,
      last_heartbeat_at   INTEGER,
      recovery_started_at INTEGER,
      provider            TEXT
    );

    CREATE TABLE IF NOT EXISTS memories (
      id         TEXT PRIMARY KEY,
      session_id TEXT REFERENCES sessions(id),
      content    TEXT NOT NULL,
      type       TEXT DEFAULT 'general',
      importance INTEGER DEFAULT 5,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id          TEXT PRIMARY KEY,
      action      TEXT NOT NULL,
      entity_type TEXT,
      entity_id   TEXT,
      details     TEXT,
      created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS analytics_events (
      id         TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      data       TEXT,
      session_id TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS config_items (
      key         TEXT PRIMARY KEY,
      value       TEXT NOT NULL,
      description TEXT,
      is_secret   INTEGER DEFAULT 0,
      updated_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS hive_mind (
      id         TEXT PRIMARY KEY,
      agent_id   TEXT REFERENCES agents(id),
      action     TEXT NOT NULL,
      summary    TEXT NOT NULL,
      metadata   TEXT,
      run_id     TEXT REFERENCES runs(id),
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- v2.0: Run grouping. One row per outermost user-message turn — ties together
    -- the routing decision, every spawn / multi-agent step / tool call, and the
    -- final merged output. Existing hive_mind events stay as the per-event log;
    -- this table is the index. parent_run_id is reserved for nested runs (cron-
    -- spawned chats, agent-to-agent invocations) but not used in the v2.0 wiring.
    CREATE TABLE IF NOT EXISTS runs (
      id                  TEXT PRIMARY KEY,
      session_id          TEXT REFERENCES sessions(id),
      parent_run_id       TEXT REFERENCES runs(id),
      origin              TEXT NOT NULL,
      initiating_agent_id TEXT REFERENCES agents(id),
      user_message        TEXT NOT NULL,
      final_output        TEXT,
      status              TEXT NOT NULL DEFAULT 'running'
                          CHECK(status IN ('running','done','error')),
      is_multi_agent      INTEGER NOT NULL DEFAULT 0,
      step_count          INTEGER NOT NULL DEFAULT 0,
      total_input_tokens  INTEGER NOT NULL DEFAULT 0,
      total_output_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms         INTEGER,
      error_text          TEXT,
      started_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      ended_at            TEXT
    );

    CREATE TABLE IF NOT EXISTS agent_messages (
      id            TEXT PRIMARY KEY,
      from_agent_id TEXT REFERENCES agents(id),
      from_name     TEXT NOT NULL,
      to_agent_id   TEXT REFERENCES agents(id),
      to_name       TEXT NOT NULL,
      content       TEXT NOT NULL,
      response      TEXT,
      status        TEXT DEFAULT 'pending' CHECK(status IN ('pending','delivered','responded','failed')),
      session_id    TEXT,
      task_id       TEXT,
      -- HMAC-SHA256 origin envelope over the immutable identity fields
      -- (id/from_*/to_*/session_id/created_at/sha256(content)), stamped by
      -- createAgentMessage() post-insert via src/system/message-auth.ts.
      -- NULL on rows written before the signing migration ('unsigned' at
      -- verification time) or when no HMAC key is available.
      signature     TEXT,
      created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- v2.x: comms_notes — user-authored notes shown in the Comms page.
    --   visibility = 'private' → never shown to agents (UI annotations only).
    --   visibility = 'shared'  → injected into agent system prompts (all agents
    --                            unless agent_id is set, then only that agent).
    -- ref_message_id optionally pins the note to a specific agent_messages row
    -- so the UI can render it inline next to that exchange.
    CREATE TABLE IF NOT EXISTS comms_notes (
      id              TEXT PRIMARY KEY,
      author          TEXT NOT NULL DEFAULT 'User',
      body            TEXT NOT NULL,
      visibility      TEXT NOT NULL DEFAULT 'private'
                      CHECK(visibility IN ('private','shared')),
      agent_id        TEXT REFERENCES agents(id),
      session_id      TEXT,
      ref_message_id  TEXT REFERENCES agent_messages(id) ON DELETE SET NULL,
      pinned          INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_comms_notes_recent     ON comms_notes(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_comms_notes_visibility ON comms_notes(visibility);
    CREATE INDEX IF NOT EXISTS idx_comms_notes_agent      ON comms_notes(agent_id);
    CREATE INDEX IF NOT EXISTS idx_comms_notes_ref        ON comms_notes(ref_message_id);

    -- v2.x: agent_notes — the shared Notepad. Long-form MARKDOWN documents any
    -- agent can create and append to at any time, read/copied by the human in the
    -- Notes tab. Purpose: escape Discord's message-length limit — an agent keeps
    -- appending to one note to build a single continuous document. Distinct from
    -- comms_notes (short, comms-channel scoped): these are durable notepads.
    CREATE TABLE IF NOT EXISTS agent_notes (
      id          TEXT PRIMARY KEY,
      title       TEXT NOT NULL DEFAULT 'Untitled note',
      content     TEXT NOT NULL DEFAULT '',
      author      TEXT NOT NULL DEFAULT 'agent',
      agent_id    TEXT REFERENCES agents(id),
      pinned      INTEGER NOT NULL DEFAULT 0,
      archived    INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_agent_notes_recent   ON agent_notes(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_notes_pinned   ON agent_notes(pinned);
    CREATE INDEX IF NOT EXISTS idx_agent_notes_archived ON agent_notes(archived);

    -- v2.x: agent_user_messages — messages from agents to the human user.
    --   kind = 'info' | 'question' | 'alert' | 'update' controls display styling.
    --   read_at and dismissed_at track user interaction state.
    CREATE TABLE IF NOT EXISTS agent_user_messages (
      id            TEXT PRIMARY KEY,
      from_agent_id TEXT REFERENCES agents(id),
      from_name     TEXT NOT NULL,
      kind          TEXT NOT NULL DEFAULT 'info'
                    CHECK(kind IN ('info','question','alert','update')),
      body          TEXT NOT NULL,
      metadata      TEXT,
      session_id    TEXT,
      created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      read_at       TEXT,
      dismissed_at  TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_agent_user_messages_recent   ON agent_user_messages(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_user_messages_unread   ON agent_user_messages(read_at) WHERE read_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_agent_user_messages_agent    ON agent_user_messages(from_agent_id);

    -- v2.x: agent_media — the Media gallery (Studio › Media). One row per piece
    -- of generated media (image/video/audio) that lives in S3-compatible object
    -- storage (Cloudflare R2). The bytes live in R2 under object_key; this row is
    -- provenance + index. The dashboard streams playback via short-lived presigned
    -- URLs derived from object_key, so nothing here is a public link. Any agent can
    -- register media (register_media tool) or generation tools auto-register.
    CREATE TABLE IF NOT EXISTS agent_media (
      id          TEXT PRIMARY KEY,
      kind        TEXT NOT NULL DEFAULT 'image'
                  CHECK(kind IN ('image','video','audio')),
      title       TEXT NOT NULL DEFAULT '',
      prompt      TEXT NOT NULL DEFAULT '',
      object_key  TEXT NOT NULL,              -- key within the R2 bucket
      mime_type   TEXT NOT NULL DEFAULT 'application/octet-stream',
      size        INTEGER NOT NULL DEFAULT 0, -- bytes
      source_tool TEXT NOT NULL DEFAULT '',   -- which tool/model produced it
      author      TEXT NOT NULL DEFAULT 'agent',
      agent_id    TEXT REFERENCES agents(id),
      session_id  TEXT,
      archived    INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_agent_media_recent   ON agent_media(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_media_kind     ON agent_media(kind);
    CREATE INDEX IF NOT EXISTS idx_agent_media_archived ON agent_media(archived);

    -- v3.x: archive_items — NeuroArchive long-term reusable asset store (MinIO).
    -- Distinct from agent_media (ephemeral R2 Media gallery). Objects are kept
    -- indefinitely; bucket versioning provides overwrite/delete protection.
    CREATE TABLE IF NOT EXISTS archive_items (
      id              TEXT PRIMARY KEY,
      category        TEXT NOT NULL DEFAULT 'other'
                      CHECK(category IN ('video','image','audio','broll','code','document','other')),
      title           TEXT NOT NULL DEFAULT '',
      description     TEXT NOT NULL DEFAULT '',
      tags            TEXT NOT NULL DEFAULT '[]',   -- JSON array, e.g. ["b-roll","city","night"]
      object_key      TEXT NOT NULL,                -- key within the MinIO archive bucket
      mime_type       TEXT NOT NULL DEFAULT 'application/octet-stream',
      size            INTEGER NOT NULL DEFAULT 0,   -- bytes
      checksum_sha256 TEXT NOT NULL DEFAULT '',     -- integrity check on ingest + re-verify
      source_tool     TEXT NOT NULL DEFAULT '',
      author          TEXT NOT NULL DEFAULT 'agent',
      agent_id        TEXT REFERENCES agents(id),
      session_id      TEXT,
      pinned          INTEGER NOT NULL DEFAULT 0,   -- pin frequently reused items
      archived        INTEGER NOT NULL DEFAULT 0,   -- soft-delete flag
      created_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_used_at    TEXT                          -- bump on every fetch/download
    );

    CREATE INDEX IF NOT EXISTS idx_archive_recent   ON archive_items(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_archive_category ON archive_items(category);
    CREATE INDEX IF NOT EXISTS idx_archive_archived ON archive_items(archived);

    -- v2.x: subagent_providers — per-family dashboard override for which sub-agent
    -- provider families (kimi/minimax/…) are usable for routing. One row per
    -- family that has been explicitly toggled in the UI. Absence of a row means
    -- "no override" → fall back to the env/key-presence default in config.subAgent.
    -- This exists so an operator can enable/disable a family live from Settings ›
    -- Sub-Agents WITHOUT editing .env or restarting — the runner reads this on
    -- every task. A family with no API key can never be enabled regardless.
    CREATE TABLE IF NOT EXISTS subagent_providers (
      family      TEXT PRIMARY KEY,
      enabled     INTEGER NOT NULL DEFAULT 1,
      updated_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- Self-healing loop failure-memory (Hermes learn stage). One row per distinct
    -- failure SIGNATURE (error-class + normalized message + phase + module ident).
    -- This is the SOURCE OF TRUTH for learned fixes; a human-readable copy is
    -- mirrored into the vault on each newly-verified learn (audit only).
    --
    -- Invariants enforced by failure-memory.ts, NOT the schema:
    --   • 'recoverable'-class + 'vcs'-phase failures are NEVER inserted (noise).
    --   • verified_fix is only set once Verify re-confirms the original symptom
    --     is gone (Verify GATES Learn). observations accrue before that.
    --   • confidence = a stored fix is only blind-trusted at hit_count>=2 with
    --     100% prior verify success; below that it is a PRIOR, not an auto-inject.
    CREATE TABLE IF NOT EXISTS self_heal_memory (
      signature       TEXT PRIMARY KEY,
      phase           TEXT NOT NULL,            -- review | tool | exec | task | infra
      error_class     TEXT NOT NULL,
      module_ident    TEXT,                     -- coarse module/fn identity (collision guard)
      sample_msg      TEXT,                      -- scrubbed representative message
      observations    INTEGER NOT NULL DEFAULT 1,
      verify_pass     INTEGER NOT NULL DEFAULT 0,
      verify_fail     INTEGER NOT NULL DEFAULT 0,
      verify_sessions TEXT NOT NULL DEFAULT '[]', -- capped JSON array of distinct session/run ids
      verified_fix    TEXT,                      -- the guidance that made Verify pass
      status          TEXT NOT NULL DEFAULT 'observing', -- observing | learned | demoted
      first_seen      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_seen       TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_verified   TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_self_heal_phase  ON self_heal_memory(phase);
    CREATE INDEX IF NOT EXISTS idx_self_heal_status ON self_heal_memory(status);

    -- v1.4: long-term memory index. Mirrors notes that live in NeuroVault MCP.
    -- One row per memory; vault_note_id/vault_path point at the canonical copy.
    CREATE TABLE IF NOT EXISTS memory_index (
      id            TEXT PRIMARY KEY,
      type          TEXT NOT NULL,
      title         TEXT NOT NULL,
      summary       TEXT,
      tags          TEXT,
      importance    REAL DEFAULT 0.5,
      salience      REAL DEFAULT 0.5,
      agent_id      TEXT REFERENCES agents(id),
      session_id    TEXT REFERENCES sessions(id),
      vault_note_id TEXT,
      vault_path    TEXT,
      created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_accessed TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_memory_index_session ON memory_index(session_id);
    CREATE INDEX IF NOT EXISTS idx_memory_index_agent   ON memory_index(agent_id);
    CREATE INDEX IF NOT EXISTS idx_memory_index_type    ON memory_index(type);
    CREATE INDEX IF NOT EXISTS idx_memory_index_recent  ON memory_index(created_at DESC);

    -- v1.7: FTS5 full-text index over memory_index. Replaces the old LIKE %q%
    -- lexical pass with proper BM25 ranking + porter stemming + unicode-aware
    -- tokenization, so "configures" matches "configured", "discord" matches
    -- "Discord", multi-word queries get scored by term-frequency / inverse-
    -- document-frequency, etc. This is the *keyword half* of hybrid search;
    -- the vector cosine half remains on memory_index.embedding.
    --
    -- Schema notes:
    --   - We use a non-external-content FTS5 table because memory_index keys
    --     on TEXT id, not the integer rowid that external-content requires.
    --     The marginal storage cost (duplicated title/summary/tags) is fine.
    --   - memory_id stays UNINDEXED — it's the join key back to memory_index,
    --     not part of the searchable corpus.
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_index_fts USING fts5(
      memory_id UNINDEXED,
      title,
      summary,
      tags,
      tokenize = 'porter unicode61'
    );

    -- Triggers keep the FTS5 mirror in sync with memory_index. Using DELETE+
    -- INSERT for updates is simpler than the FTS5 'delete' command and works
    -- the same in better-sqlite3.
    CREATE TRIGGER IF NOT EXISTS memory_index_fts_ai AFTER INSERT ON memory_index BEGIN
      INSERT INTO memory_index_fts (memory_id, title, summary, tags)
      VALUES (new.id, new.title, COALESCE(new.summary, ''), COALESCE(new.tags, ''));
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_fts_ad AFTER DELETE ON memory_index BEGIN
      DELETE FROM memory_index_fts WHERE memory_id = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_fts_au AFTER UPDATE OF title, summary, tags ON memory_index BEGIN
      DELETE FROM memory_index_fts WHERE memory_id = old.id;
      INSERT INTO memory_index_fts (memory_id, title, summary, tags)
      VALUES (new.id, new.title, COALESCE(new.summary, ''), COALESCE(new.tags, ''));
    END;

    -- v1.5: live model catalog. Refreshed hourly from each provider's /v1/models
    -- (or hardcoded list, for providers with no API). tier_overridden=1 means
    -- the user has manually pinned the tier; auto-classify will not change it.
    CREATE TABLE IF NOT EXISTS model_catalog (
      id              TEXT PRIMARY KEY,    -- 'provider:model_id'
      provider        TEXT NOT NULL,
      model_id        TEXT NOT NULL,
      tier            TEXT NOT NULL DEFAULT 'mid',
      tier_overridden INTEGER NOT NULL DEFAULT 0,
      context_window  INTEGER,
      is_available    INTEGER NOT NULL DEFAULT 1,
      last_seen_at    TEXT,
      media_type      TEXT,                -- 'image'|'video'|'audio'|NULL(chat); set from provider metadata
      created_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_model_catalog_provider ON model_catalog(provider);
    CREATE INDEX IF NOT EXISTS idx_model_catalog_tier     ON model_catalog(tier);

    -- v1.5: model spend log. One row per LLM call. Used by the budget guard
    -- and the future spend dashboard.
    CREATE TABLE IF NOT EXISTS model_spend (
      id            TEXT PRIMARY KEY,
      provider      TEXT NOT NULL,
      model_id      TEXT NOT NULL,
      tier          TEXT NOT NULL,
      input_tokens  INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      agent_id      TEXT,
      session_id    TEXT,
      created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_model_spend_session ON model_spend(session_id);
    CREATE INDEX IF NOT EXISTS idx_model_spend_recent  ON model_spend(created_at DESC);
    -- Wave-3 Item F: per-agent rolling-window spend guard (spendForAgentWindow).
    -- MANDATORY: without this the WHERE agent_id=? AND created_at>? query
    -- range-scans the created_at index and residual-filters agent_id across
    -- every agent's rows — a real per-claim cost the moment AGENT_BUDGET_ENABLED
    -- flips. Ships regardless of budget value; "default OFF" doesn't cover it.
    CREATE INDEX IF NOT EXISTS idx_model_spend_agent_window ON model_spend(agent_id, created_at);

    -- v1.5: PARA areas. Used by the dashboard's PARA Map page to organize
    -- agents into themed rooms (Lifestyle, Finance, Health, Work, Learning).
    CREATE TABLE IF NOT EXISTS areas (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      icon_glyph  TEXT NOT NULL DEFAULT '◈',
      color_token TEXT NOT NULL DEFAULT 'neon',
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- v2.2: remote approval queue. Pending tool-call approvals are created
    -- here so the user can approve/deny them from the dashboard instead of
    -- needing an interactive terminal. agent_id/agent_name/session_id are
    -- nullable so the table is usable even before a full agent context is
    -- available. tool_input is a JSON string of the call arguments.
    -- status flow: pending → approved | denied
    CREATE TABLE IF NOT EXISTS approvals (
      id          TEXT PRIMARY KEY,
      agent_id    TEXT,
      agent_name  TEXT,
      session_id  TEXT,
      tool_name   TEXT NOT NULL,
      tool_input  TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'pending',
      reason      TEXT,
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      resolved_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_approvals_status     ON approvals(status);
    CREATE INDEX IF NOT EXISTS idx_approvals_created_at ON approvals(created_at DESC);

    CREATE TABLE IF NOT EXISTS sentinel_task_state (
      id                     TEXT PRIMARY KEY,
      task_id                TEXT NOT NULL UNIQUE,
      escalation_level       INTEGER NOT NULL DEFAULT 0,
      reminders_sent         INTEGER NOT NULL DEFAULT 0,
      last_check_in_at       TEXT,
      original_agent_id      TEXT,
      reassigned_to_agent_id TEXT,
      agent_response         TEXT,
      blocked_reason         TEXT,
      created_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_sentinel_task_state_task ON sentinel_task_state(task_id);
    CREATE INDEX IF NOT EXISTS idx_sentinel_task_state_level ON sentinel_task_state(escalation_level);

    CREATE TABLE IF NOT EXISTS job_queue (
      id            TEXT PRIMARY KEY,
      type          TEXT NOT NULL CHECK(type IN ('background_agent', 'cron_run', 'agent_task', 'tts_synthesize', 'memory_extract', 'embedding_generate', 'workflow_run', 'dream_cycle', 'maintenance', 'memory_write_retry')),
      payload       TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending'
                    CHECK(status IN ('pending', 'claimed', 'done', 'failed')),
      attempts      INTEGER NOT NULL DEFAULT 0,
      max_attempts  INTEGER NOT NULL DEFAULT 3,
      priority      INTEGER NOT NULL DEFAULT 5,
      run_after     TEXT,                        -- ISO timestamp; NULL = run immediately
      created_at    TEXT NOT NULL,
      claimed_at    TEXT,
      first_claimed_at TEXT,                  -- immutable first-claim time; NOT refreshed by the heartbeat
      completed_at  TEXT,
      result        TEXT,
      error         TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_job_queue_poll
      ON job_queue(status, priority DESC, created_at ASC);

    -- Audio cache for Kokoro / repeated TTS phrases.
    -- Key: voice + text + speed + model hash.
    CREATE TABLE IF NOT EXISTS audio_cache (
      id         TEXT PRIMARY KEY,
      cache_key  TEXT NOT NULL UNIQUE,
      provider   TEXT NOT NULL,
      voice_id   TEXT NOT NULL,
      model      TEXT NOT NULL,
      text_hash  TEXT NOT NULL,
      mime_type  TEXT NOT NULL,
      audio_blob BLOB NOT NULL,
      hit_count  INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_audio_cache_key ON audio_cache(cache_key);

    -- WS1 prompt-cache stability: the frozen "stable prefix" system prompt per
    -- session::agent pair, replayed byte-identical every turn (and across
    -- restarts) so provider-side prompt caches stay warm. One row per pair,
    -- UPSERT-replaced only when the prompt content hash actually changes.
    CREATE TABLE IF NOT EXISTS session_prompts (
      session_id  TEXT NOT NULL,
      agent_id    TEXT NOT NULL DEFAULT '',
      prompt      TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (session_id, agent_id)
    );

    CREATE TABLE IF NOT EXISTS nclaw_workflow_runs (
      id              TEXT PRIMARY KEY,
      workflow_name   TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending',
      started_at      INTEGER,
      ended_at        INTEGER,
      worktree_path   TEXT,
      branch_name     TEXT,
      input           TEXT NOT NULL DEFAULT '',
      error           TEXT,
      outputs         TEXT NOT NULL DEFAULT '{}',
      completed_nodes TEXT NOT NULL DEFAULT '[]',
      paused_at_node  TEXT,
      created_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS nclaw_workflow_events (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id    TEXT NOT NULL,
      node_id   TEXT,
      type      TEXT NOT NULL,
      data      TEXT,
      ts        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wf_events_run ON nclaw_workflow_events(run_id);

    CREATE TABLE IF NOT EXISTS import_sessions (
      id           TEXT PRIMARY KEY,
      source       TEXT NOT NULL,
      filename     TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'running',
      total        INTEGER NOT NULL DEFAULT 0,
      processed    INTEGER NOT NULL DEFAULT 0,
      created      INTEGER NOT NULL DEFAULT 0,
      skipped      INTEGER NOT NULL DEFAULT 0,
      error        TEXT,
      started_at   TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_import_sessions_started
      ON import_sessions(started_at DESC);

    CREATE TABLE IF NOT EXISTS cli_tools (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      slug            TEXT NOT NULL UNIQUE,
      description     TEXT,
      status          TEXT NOT NULL DEFAULT 'planned',
      install_command TEXT,
      features        TEXT DEFAULT '[]',
      tool_order      INTEGER DEFAULT 0,
      created_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at      TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- Agent-generated image archive. The image BYTES live in the Supabase
    -- 'agent-images' private bucket (durable, off-box); this table is the
    -- queryable metadata index that powers the gallery. One row per image an
    -- agent's generation tool produced, with the ORIGINAL prompt. created_at
    -- is epoch ms. storage_path is the object key within the bucket.
    CREATE TABLE IF NOT EXISTS agent_images (
      id           TEXT PRIMARY KEY,
      bucket       TEXT NOT NULL DEFAULT 'agent-images',
      storage_path TEXT NOT NULL,
      prompt       TEXT NOT NULL DEFAULT '',
      alt          TEXT NOT NULL DEFAULT '',
      caption      TEXT,
      source_tool  TEXT NOT NULL DEFAULT '',
      agent_id     TEXT,
      agent_name   TEXT NOT NULL DEFAULT '',
      session_id   TEXT,
      run_id       TEXT,
      mime         TEXT NOT NULL DEFAULT 'image/png',
      bytes        INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      model        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_images_created ON agent_images(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_images_agent   ON agent_images(agent_id);
    CREATE INDEX IF NOT EXISTS idx_agent_images_run     ON agent_images(run_id);

    -- Durable record of files delivered via send_document. Mirrors agent_images:
    -- lets a recovery path (deliverRun / discord-placeholder-monitor) look up
    -- "what did this run produce" after the one-shot onMeta broadcast is long
    -- gone — files have no Supabase bucket backing, so url is just the local
    -- /uploads/agent-files/... path send_document already writes to disk.
    CREATE TABLE IF NOT EXISTS agent_files (
      id           TEXT PRIMARY KEY,
      url          TEXT NOT NULL,
      filename     TEXT NOT NULL DEFAULT '',
      caption      TEXT,
      source_tool  TEXT NOT NULL DEFAULT '',
      agent_id     TEXT,
      agent_name   TEXT NOT NULL DEFAULT '',
      session_id   TEXT,
      run_id       TEXT,
      mime         TEXT NOT NULL DEFAULT 'application/octet-stream',
      bytes        INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_files_created ON agent_files(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_agent_files_run     ON agent_files(run_id);

    -- Codex app-server persistent thread registry.
    -- Non-ephemeral Codex threads survive a \`codex app-server\` child-process
    -- restart on disk under ~/.codex/sessions/, but we need a durable map from
    -- our (session_id, agent_id) pair back to the thread_id. The tool_fingerprint
    -- gates rebuilds: only an actual add/remove of a tool name forces a fresh
    -- thread/start; prompt/model changes ride the per-turn thread/resume override.
    CREATE TABLE IF NOT EXISTS codex_threads (
      session_id       TEXT NOT NULL,
      agent_id         TEXT NOT NULL DEFAULT '',
      thread_id        TEXT NOT NULL,
      tool_fingerprint TEXT NOT NULL,
      last_used_at     TEXT NOT NULL,
      created_at       TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (session_id, agent_id)
    );
    CREATE INDEX IF NOT EXISTS idx_codex_threads_last_used ON codex_threads(last_used_at);
  `);
  // Durable chat-document attachments (PDF/DOCX/EPUB/HTML uploaded via dashboard
  // or Discord). The attachment-registry keeps a hot in-memory cache, but this
  // table is the source of truth so uploads — and their server-side parse —
  // survive a process restart mid-conversation (e.g. Discord follow-up turns).
  // Bytes are stored as a BLOB; the parsed markdown is cached so re-feeding the
  // same document on a later turn never re-parses. created_at is epoch ms.
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_attachments (
      id              TEXT PRIMARY KEY,
      session_id      TEXT NOT NULL,
      content_hash    TEXT NOT NULL,
      name            TEXT NOT NULL,
      mime            TEXT NOT NULL,
      size            INTEGER NOT NULL,
      bytes           BLOB,
      disk_path       TEXT,
      parsed_title    TEXT,
      parsed_markdown TEXT,
      parsed_stats    TEXT,
      parsed_at       INTEGER,
      parse_error     TEXT,
      -- spec: uploaded-document-handling-overhaul — decouple RAW-file lifecycle
      -- from PARSED-content lifecycle. storage_* point at the Supabase 'chat-docs'
      -- bucket object; raw_expires_at drives the raw-only prune. parsed_markdown +
      -- doc_chunks (pgvector) persist INDEPENDENTLY and are never dropped by the
      -- raw-file sweep. parse_status/parse_attempts drive the background re-parse.
      storage_bucket  TEXT,
      storage_path    TEXT,
      raw_expires_at  INTEGER,
      parse_status    TEXT,
      parse_attempts  INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_attachments_session ON chat_attachments(session_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_attachments_session_hash ON chat_attachments(session_id, content_hash);
  `);

  // Universal inbound-upload manifest — one row per persisted upload (any type)
  // from Discord or the web GUI. The bytes live as a file in the per-session
  // workspace (rel_path); this table is the queryable index. See session-uploads.ts.
  database.exec(`
    CREATE TABLE IF NOT EXISTS session_uploads (
      id            TEXT PRIMARY KEY,
      session_id    TEXT NOT NULL,
      agent_id      TEXT,
      source        TEXT NOT NULL,
      name          TEXT NOT NULL,
      mime          TEXT,
      size          INTEGER NOT NULL,
      kind          TEXT NOT NULL,
      rel_path      TEXT,
      content_hash  TEXT,
      processed     TEXT,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_session_uploads_session ON session_uploads(session_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_uploads_hash ON session_uploads(session_id, content_hash);
    -- Cross-session content lookup. NON-unique on purpose: the same bytes may be
    -- uploaded in many sessions, and each gets its own row. This is what makes a
    -- re-upload anywhere able to inherit the prior row's expensive derived work
    -- (vision description, transcript, parsed markdown) instead of re-deriving it.
    CREATE INDEX IF NOT EXISTS idx_session_uploads_hash_global ON session_uploads(content_hash);
  `);

  // Short handles for opaque ids (spec: id-alias-layer; Phase 2 = kind-scoped).
  //
  // WHY THIS TABLE EXISTS: a model cannot reliably retype a 36-char UUID. The
  // measured failure (16/16 trials on qwen-abliterated, at BOTH temp 0 and 0.7,
  // short AND long context) is a 1-3 char substitution inside a hex segment —
  // which is still a WELL-FORMED UUID, so the id-recovery.ts self-heal is gated
  // off by design and structurally cannot catch it. Loosening that gate is the
  // wrong fix (it would silently serve the wrong document); not asking for the
  // UUID in the first place is the right one.
  //
  // One row per FILE, not per id: the same upload is routinely registered twice
  // (session_uploads.id AND chat_attachments.id for the same bytes), and picking
  // the wrong one of those is its own recurring failure. A single handle carries
  // both, so the resolver can serve whichever the called tool actually wants.
  //
  // Durable (not in-memory) on purpose: the handle is printed into the model's
  // context, so it has to outlive a restart or the model holds a token nothing
  // can resolve. `seq` is an allocation counter — deliberately NOT derived from
  // a row COUNT, which would recycle a handle after a delete and silently
  // repoint an already-issued `@f2` at a different file.
  //
  // PHASE 2 generalises this beyond files. `scope` replaces `session_id` because
  // scope is now PER-KIND, mirroring each object's real reachability: a file is
  // genuinely session-private (authorizeAttachmentAccess fails closed), whereas
  // library documents and notebooks have NO row ACL at all — so their handles
  // live in a single '@global' namespace and grant no new reach. `kind` plus
  // `target_id` carry the non-file kinds; the two file columns stay EXPLICIT
  // rather than being folded into `target_id`, because the dual-registration
  // problem is real for files only and hiding it behind a generic name is how
  // the wrong facet gets served.
  database.exec(`
    CREATE TABLE IF NOT EXISTS id_aliases (
      scope         TEXT NOT NULL,
      alias         TEXT NOT NULL,
      kind          TEXT NOT NULL,
      seq           INTEGER NOT NULL,
      target_id     TEXT,
      attachment_id TEXT,
      upload_id     TEXT,
      label         TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (scope, alias)
    );

    -- Monotonic high-water mark per (scope, kind). A separate table because the
    -- obvious MAX(seq)+1 over id_aliases RECYCLES: delete the highest row and
    -- the next allocation reissues the handle the model may still be holding,
    -- silently repointing it at a different object. This counter only ever goes
    -- up, so a handle is retired for the life of the scope. Keyed per-KIND so
    -- numbers stay short — the entire point of a handle is being cheap to copy.
    CREATE TABLE IF NOT EXISTS id_alias_seq (
      scope    TEXT NOT NULL,
      kind     TEXT NOT NULL,
      next_seq INTEGER NOT NULL,
      PRIMARY KEY (scope, kind)
    );
  `);

  // Phase 1 -> Phase 2 migration. Phase 1 IS LIVE (measured: 18 rows across 8
  // sessions, the newest minted minutes before this shipped), so this is a
  // rebuild-and-copy, NOT a drop. Tokens are carried over VERBATIM: a model may
  // be holding `@f1` right now, and re-minting it as `@f1xy` would invalidate a
  // live handle. id-alias.ts grandfathers the checksum-less grammar for exactly
  // this reason.
  try {
    const cols = database.prepare(`PRAGMA table_info(id_aliases)`).all() as Array<{ name: string }>;
    if (cols.some(c => c.name === 'session_id')) {
      const moved = database.transaction((): number => {
        database.exec(`
          CREATE TABLE id_aliases_v2 (
            scope         TEXT NOT NULL,
            alias         TEXT NOT NULL,
            kind          TEXT NOT NULL,
            seq           INTEGER NOT NULL,
            target_id     TEXT,
            attachment_id TEXT,
            upload_id     TEXT,
            label         TEXT NOT NULL,
            created_at    INTEGER NOT NULL,
            PRIMARY KEY (scope, alias)
          );
          INSERT INTO id_aliases_v2
            (scope, alias, kind, seq, target_id, attachment_id, upload_id, label, created_at)
            SELECT session_id, alias, 'file', seq, NULL, attachment_id, upload_id, label, created_at
              FROM id_aliases;
        `);
        const n = (database.prepare('SELECT COUNT(*) AS n FROM id_aliases_v2').get() as { n: number }).n;
        database.exec(`
          DROP TABLE id_aliases;
          ALTER TABLE id_aliases_v2 RENAME TO id_aliases;
        `);
        // Old seq table was keyed on session_id alone; every Phase-1 counter was
        // a file counter, so it re-keys to (session_id, 'file') losslessly.
        const seqCols = database.prepare(`PRAGMA table_info(id_alias_seq)`).all() as Array<{ name: string }>;
        if (seqCols.some(c => c.name === 'session_id')) {
          database.exec(`
            CREATE TABLE id_alias_seq_v2 (
              scope    TEXT NOT NULL,
              kind     TEXT NOT NULL,
              next_seq INTEGER NOT NULL,
              PRIMARY KEY (scope, kind)
            );
            INSERT INTO id_alias_seq_v2 (scope, kind, next_seq)
              SELECT session_id, 'file', next_seq FROM id_alias_seq;
            DROP TABLE id_alias_seq;
            ALTER TABLE id_alias_seq_v2 RENAME TO id_alias_seq;
          `);
        }
        return n;
      })();
      logger.info('id-alias: migrated Phase-1 handles to kind-scoped schema', { rows: moved });
    }
  } catch (err) {
    logger.error('id-alias: schema migration failed', { error: (err as Error).message });
  }

  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_id_aliases_att ON id_aliases(scope, attachment_id);
    CREATE INDEX IF NOT EXISTS idx_id_aliases_up  ON id_aliases(scope, upload_id);
    CREATE INDEX IF NOT EXISTS idx_id_aliases_tgt ON id_aliases(scope, kind, target_id);
  `);

  // v4.1: durable synchronous agent hand-off recovery (message_agent / execute_now).
  // Write-ahead recovery record so a restart can harvest a peer turn's output from
  // its child session instead of re-running it. Terminal rows are pruned by the
  // handoff-archivist after HANDOFF_RECOVERY_TTL_DAYS.
  database.exec(`
    CREATE TABLE IF NOT EXISTS handoff_recovery (
      id                  TEXT PRIMARY KEY,
      caller_session_id   TEXT,
      caller_agent_id     TEXT,
      caller_run_id       TEXT,
      target_agent_id     TEXT NOT NULL,
      target_session_id   TEXT NOT NULL,
      message             TEXT NOT NULL,
      source              TEXT NOT NULL CHECK(source IN ('message_agent', 'execute_now')),
      agent_message_id    TEXT,
      task_id             TEXT,
      parent_handoff_id   TEXT REFERENCES handoff_recovery(id),
      depth               INTEGER NOT NULL DEFAULT 0,
      status              TEXT NOT NULL DEFAULT 'running'
                          CHECK(status IN ('running', 'done', 'failed', 'orphaned')),
      response            TEXT,
      error               TEXT,
      created_at          TEXT NOT NULL,
      heartbeat_at        INTEGER NOT NULL,
      completed_at        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_handoff_recovery_poll    ON handoff_recovery(status, heartbeat_at);
    CREATE INDEX IF NOT EXISTS idx_handoff_recovery_target  ON handoff_recovery(target_session_id);
    CREATE INDEX IF NOT EXISTS idx_handoff_recovery_parent  ON handoff_recovery(parent_handoff_id);

    -- Dream-cycle idempotency watermark. One row per session, advanced ONLY after
    -- a session's analysis succeeds. Without it the nightly cycle re-sends every
    -- active session's ENTIRE transcript to the LLM every night, so a long-lived
    -- session's cost grows with its length, forever. See src/memory/dream-cycle.ts.
    CREATE TABLE IF NOT EXISTS dream_session_analysis (
      session_id             TEXT PRIMARY KEY REFERENCES sessions(id),
      last_message_id        TEXT,
      last_message_at        TEXT,
      analyzed_message_count INTEGER NOT NULL DEFAULT 0,
      runs                   INTEGER NOT NULL DEFAULT 0,
      last_analyzed_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_dream_session_analysis_at ON dream_session_analysis(last_analyzed_at);
  `);

  logger.info('Database schema initialized');
}

/**
 * Run a migration body with FK enforcement suspended, and ALWAYS restore
 * whatever the pragma's value was BEFORE we touched it — even if `fn` throws.
 *
 * [ASAGI] Previously each of the 3 call sites below did
 * `pragma('foreign_keys = OFF')` ... exec(...) ... `pragma('foreign_keys = ON')`,
 * with the re-enable on the happy path only. Any migration failure — thrown or
 * caught by an outer try/catch that only `logger.warn`s — left FK enforcement
 * OFF for the rest of the process lifetime, silently. Restoring the PRIOR value
 * (rather than hardcoding ON) matters too: this helper must not assume the
 * caller wanted enforcement on if it genuinely wasn't before.
 */
export function withForeignKeysSuspended(database: Database.Database, fn: () => void): void {
  const priorFk = database.pragma('foreign_keys', { simple: true }) as number;
  database.pragma('foreign_keys = OFF');
  try {
    fn();
  } finally {
    database.pragma(`foreign_keys = ${priorFk ? 'ON' : 'OFF'}`);
  }
}

export function runMigrations(database: Database.Database): void {
  const alters = [
    "ALTER TABLE agents ADD COLUMN role TEXT DEFAULT 'agent'",
    "ALTER TABLE agents ADD COLUMN capabilities TEXT DEFAULT '[]'",
    "ALTER TABLE agents ADD COLUMN temporary INTEGER DEFAULT 0",
    "ALTER TABLE agents ADD COLUMN spawn_depth INTEGER DEFAULT 0",
    "ALTER TABLE agents ADD COLUMN parent_agent_id TEXT",
    "ALTER TABLE agents ADD COLUMN created_by_agent_id TEXT",
    "ALTER TABLE agents ADD COLUMN expires_at TEXT",
    'ALTER TABLE messages ADD COLUMN agent_id TEXT',
    "ALTER TABLE agents ADD COLUMN provider TEXT DEFAULT 'openai'",
    'ALTER TABLE agents ADD COLUMN exec_enabled INTEGER DEFAULT 0',
    'ALTER TABLE agents ADD COLUMN chat_mode INTEGER DEFAULT 0',
    'ALTER TABLE sessions ADD COLUMN chat_mode INTEGER',
    "ALTER TABLE agents ADD COLUMN model_tier TEXT DEFAULT 'pinned'",
    // MISNOMER, kept for compatibility: despite the "_1k" name these hold USD
    // per MILLION tokens (claude-opus-5 = 15.0 in / 60.0 out = $15/M, $60/M),
    // because that is the unit every upstream price list publishes. Every cost
    // query MUST divide tokens by 1_000_000, not 1_000 — dividing by 1k inflated
    // reported spend 1000x (opus showed $109,253 for ~$109 of real usage).
    // Renaming the column is a separate migration; until then trust this note
    // over the column name.
    'ALTER TABLE model_catalog ADD COLUMN cost_per_1k_input REAL',
    'ALTER TABLE model_catalog ADD COLUMN cost_per_1k_output REAL',
    // WS1: provider-reported prompt-cache hits per call. Lets the usage page
    // show whether the stable-prefix work is actually producing cache reads.
    'ALTER TABLE model_spend ADD COLUMN cached_input_tokens INTEGER DEFAULT 0',
    // Studio Phase 1: per-call USD cost for image generation and other non-token spend.
    'ALTER TABLE model_spend ADD COLUMN cost_usd REAL DEFAULT 0',
    // Abacus compute-point metering: Abacus has no usage API, so we record its
    // per-call reported compute points (resp.usage.compute_points_used) into the
    // durable spend ledger and sum them over the billing cycle. See abacus-usage.ts.
    'ALTER TABLE model_spend ADD COLUMN compute_points INTEGER DEFAULT 0',
    // Background-lane attribution. Until this, the bg plane wrote NO rows at all:
    // 14 consumers shared bgChatCompletion() and none of them logged, so the
    // provider actually carrying most of the OpenRouter bill (gemini-2.5-flash-lite,
    // $13.89 of a $20.73 month) was invisible in the ledger while every
    // interactive path was visible. Logging is now done at the bgChatCompletion
    // choke point, and `caller` holds that call's opts.label (e.g. 'dream:analyze',
    // 'memory-extractor') so per-task cost is attributable.
    //
    // Deliberately NOT agent_id: that column keys the per-agent budget guard
    // (spendForAgentWindow / idx_model_spend_agent_window), and stuffing a task
    // label into it would silently charge background work against an agent's cap.
    'ALTER TABLE model_spend ADD COLUMN caller TEXT',
    'ALTER TABLE model_catalog ADD COLUMN price_overridden INTEGER NOT NULL DEFAULT 0',
    // 1 = context_window was LEARNED from a real overflow error rather than
    // declared by the provider. Pins it against the hourly refresh (same shape
    // as price_overridden): a measurement outranks a declaration, and the two
    // only disagree when the declaration is stale.
    'ALTER TABLE model_catalog ADD COLUMN ctx_window_observed INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE agents ADD COLUMN area_id TEXT',
    "ALTER TABLE agents ADD COLUMN skills TEXT DEFAULT '[]'",
    'ALTER TABLE agents ADD COLUMN last_heartbeat_at TEXT',
    "ALTER TABLE agents ADD COLUMN heartbeat_status TEXT DEFAULT 'never'",
    'ALTER TABLE agents ADD COLUMN heartbeat_latency_ms INTEGER',
    // Composio (v1.7) — per-agent identity + toolkit gating. composio_toolkits
    // is a JSON array; null means "all available toolkits" (Composio default).
    'ALTER TABLE agents ADD COLUMN composio_enabled INTEGER DEFAULT 0',
    'ALTER TABLE agents ADD COLUMN composio_user_id TEXT',
    'ALTER TABLE agents ADD COLUMN composio_toolkits TEXT',
    // v1.7: real embeddings on the memory index. Vector lives as a packed
    // Float32 BLOB; embedding_model lets us re-embed when the model changes.
    'ALTER TABLE memory_index ADD COLUMN embedding BLOB',
    'ALTER TABLE memory_index ADD COLUMN embedding_model TEXT',
    // 2026-11-12: which PROVIDER/SPACE produced the vector, not just which
    // model name was reported. Two providers can both serve 1536-dim vectors
    // whose geometries are unrelated (measured: cos(preceptor(x), openai(x))
    // ≈ -0.0007 for identical text), so the model name alone is not enough to
    // tell whether two vectors are comparable. Needed to re-embed selectively
    // instead of nuking the whole index when a lane changes.
    'ALTER TABLE memory_index ADD COLUMN embedding_source TEXT',
    // ── vault integrity P0 (2026-10-25) — docs/specs/2026-10-25-memory-vault-integrity-p0.md
    // The sqlite half of the consolidated migration. The supabase half is
    // sql/2026-10-25-memory-integrity-p0.sql (manual paste — this project
    // exposes no exec_sql RPC). KEEP THE TWO IN STEP: the integrity code is
    // backend-agnostic and reads these fields through the tolerant helpers in
    // memory/memory-integrity.ts, which is what lets sqlite's INTEGER-for-bool
    // and JSON-string-for-array stand in for pg's boolean and text[].
    //
    // NOTE: no REFERENCES clause on the supersede columns. SQLite cannot add a
    // foreign key via ALTER TABLE at all (it requires a table rebuild), and
    // referential integrity here is enforced by linkSupersede(), which refuses
    // the link unless BOTH ids resolve to real rows.
    'ALTER TABLE memory_index ADD COLUMN supersedes_id TEXT',
    'ALTER TABLE memory_index ADD COLUMN superseded_by_id TEXT',
    'ALTER TABLE memory_index ADD COLUMN verified_source TEXT',
    'ALTER TABLE memory_index ADD COLUMN verified_at TEXT',
    // Nullable with no DEFAULT, unlike the pg side's `not null default 0`.
    // Deliberate: every pre-existing row reads NULL here, and reinforceMemory()
    // uses COALESCE(access_count, 0) + 1 precisely because `NULL + 1` is NULL —
    // a silent no-op on exactly the oldest rows if that were missed.
    'ALTER TABLE memory_index ADD COLUMN access_count INTEGER',
    'ALTER TABLE memory_index ADD COLUMN related_claim_ids TEXT',       // JSON array (no array type)
    'ALTER TABLE memory_index ADD COLUMN unverified_architecture_claim INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE memory_index ADD COLUMN degraded_reason TEXT',
    'CREATE INDEX IF NOT EXISTS idx_memory_index_superseded ON memory_index(superseded_by_id)',
    // Partial index: the weekly audit's candidate set is the decay-exempt tier
    // plus the flagged rows, which together are a small minority of the table.
    'CREATE INDEX IF NOT EXISTS idx_memory_index_unverified ON memory_index(unverified_architecture_claim) WHERE unverified_architecture_claim = 1',
    // Append-only audit trail for the weekly re-confirmation job. Lives in the
    // LOCAL db even when MEMORY_BACKEND=supabase: this is operational telemetry
    // about the audit, not memory content, and it is read by the same process
    // that writes it (the 3-strike counter). Same treatment as job_queue and
    // the audit log. No FK to memory_index for that reason — the referenced row
    // may live in another backend entirely, and the log must outlive a row that
    // gets pruned.
    `CREATE TABLE IF NOT EXISTS memory_integrity_log (
      id         TEXT PRIMARY KEY,
      row_id     TEXT NOT NULL,
      -- MILLISECOND precision, unlike the second-resolution timestamps
      -- elsewhere in this schema. The 3-strike counter orders by this column,
      -- and same-second ties made SQLite fall back to physical order — which is
      -- oldest-first, the inverse of the query's intent. consecutiveFailures()
      -- additionally breaks ties on rowid, so correctness does not DEPEND on
      -- this; it just stops the tie happening in the first place.
      check_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      status     TEXT NOT NULL,            -- 'pass' | 'fail' | 'downgraded' | 'promoted'
      detail     TEXT
    )`,
    // (row_id, check_at DESC) is the exact shape of the 3-strike lookup: "the
    // last N checks for this row, newest first".
    'CREATE INDEX IF NOT EXISTS idx_mem_integrity_row ON memory_integrity_log(row_id, check_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_mem_integrity_at  ON memory_integrity_log(check_at DESC)',
    // ── memory cognition worker (2026-11-01) — docs/specs/2026-11-01-memory-cognition-worker-p0.md
    // The sqlite half of the migration; the supabase half is
    // sql/2026-11-01-memory-cognition-worker-p0.sql (manual paste — same
    // precedent as the integrity P0). KEEP THE TWO IN STEP.
    //
    // These tables hold SCRUBBED vault prose (C1b: every payload field passes
    // memory-defense scrubForEgress before insert) and live in the LOCAL db
    // even when MEMORY_BACKEND=supabase — the same treatment as
    // memory_integrity_log. C3: payload_json is purged once a job is terminal
    // and older than MEMORY_COGNITION_PAYLOAD_RETENTION_DAYS; the verdicts in
    // memory_cognition_results are the calibration corpus and are never pruned.
    // C4: verdict_json carries verdict + ids, never an echoed copy of the
    // claim text. No FK to memory_index for the same reason as the integrity
    // log — the referenced row may live in another backend entirely.
    `CREATE TABLE IF NOT EXISTS memory_cognition_jobs (
      id            TEXT PRIMARY KEY,
      job_type      TEXT NOT NULL,   -- extraction_judge | dedup_arbitrate | audit_confirm
      payload_json  TEXT NOT NULL,   -- scrubbed (C1b); purged after retention (C3)
      status        TEXT NOT NULL DEFAULT 'pending', -- pending | running | done | failed
      shadow        INTEGER NOT NULL DEFAULT 1,      -- 1 = log-only
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_error    TEXT,            -- truncated ~512 chars + scrubbed (C5)
      result_json   TEXT,
      created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      completed_at  TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS memory_cognition_results (
      id          TEXT PRIMARY KEY,
      job_id      TEXT NOT NULL,
      job_type    TEXT NOT NULL,
      memory_id   TEXT,              -- target row where applicable; dedup uses existing_id
      arm_state   INTEGER NOT NULL,  -- 0 = shadow, 1 = armed
      status      TEXT NOT NULL,     -- judged | failed | skipped
      verdict_json TEXT NOT NULL,     -- verdict + ids only, never prose (C4)
      created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    'CREATE INDEX IF NOT EXISTS idx_cognition_pending  ON memory_cognition_jobs(status, job_type)',
    'CREATE INDEX IF NOT EXISTS idx_cognition_results_memory ON memory_cognition_results(memory_id, created_at)',
    // C3 purge index: finds terminal jobs whose payload retention has expired.
    'CREATE INDEX IF NOT EXISTS idx_cognition_purge ON memory_cognition_jobs(status, completed_at) WHERE completed_at IS NOT NULL',
    // Change 4 (spec §4.6): the injection verdict cache the preinject filter
    // reads. A SEPARATE TABLE, not a column on the 78k-row memory_index — (a)
    // no migration on the hot table, (b) cognition output lives in cognition
    // tables, (c) an ABSENT ROW IS THE FAIL-OPEN STATE for free, which is the
    // property the whole filter's safety rests on. Typed values only (C4): no
    // claim prose, so preinject reading it adds zero leak surface beyond what
    // the row's own injection would already carry. No FK to memory_index — the
    // referenced row may live entirely in the supabase backend (same treatment
    // as memory_integrity_log).
    `CREATE TABLE IF NOT EXISTS memory_cognition_verdicts (
      memory_id     TEXT PRIMARY KEY,
      inject_value  TEXT NOT NULL,     -- worth_injecting | context_only | never_inject
      confidence    REAL NOT NULL,     -- normalized 0-1 for the inject_value answer
      inject_contexts TEXT,            -- §4.4: STORED ONLY, never acted on in P0
      judge_backend TEXT NOT NULL,
      result_id     TEXT,              -- link into memory_cognition_results
      judged_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`,
    // Backfill scan predicate (§4.6): memory_index LEFT JOIN verdicts WHERE
    // verdict IS NULL. The PK covers the join; this covers the batch ordering.
    'CREATE INDEX IF NOT EXISTS idx_cognition_verdicts_judged ON memory_cognition_verdicts(judged_at)',
    // v1.7: graph-lite — entities + relationships extracted alongside each memory.
    // Lifts Graphiti's auto-extraction principle without taking on Neo4j. The
    // extractor folds entity/relationship discovery into its existing JSON
    // response so there's no extra LLM call. Two-table schema is enough for
    // the queries we'd want a graph for at this scale; sqlite-vec or Neo4j
    // is the documented escape hatch when traversal queries get expensive.
    `CREATE TABLE IF NOT EXISTS memory_entities (
      id           TEXT PRIMARY KEY,
      memory_id    TEXT NOT NULL REFERENCES memory_index(id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      entity_type  TEXT,
      created_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )`,
    'CREATE INDEX IF NOT EXISTS idx_memory_entities_memory ON memory_entities(memory_id)',
    'CREATE INDEX IF NOT EXISTS idx_memory_entities_name   ON memory_entities(name COLLATE NOCASE)',
    `CREATE TABLE IF NOT EXISTS memory_relationships (
      id           TEXT PRIMARY KEY,
      memory_id    TEXT NOT NULL REFERENCES memory_index(id) ON DELETE CASCADE,
      subject      TEXT NOT NULL,
      verb         TEXT NOT NULL,
      object       TEXT NOT NULL,
      confidence   REAL DEFAULT 0.7,
      valid_from   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      valid_to     TEXT,                       -- nullable; null = still true
      created_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )`,
    'CREATE INDEX IF NOT EXISTS idx_memory_rel_memory  ON memory_relationships(memory_id)',
    'CREATE INDEX IF NOT EXISTS idx_memory_rel_subject ON memory_relationships(subject COLLATE NOCASE)',
    'CREATE INDEX IF NOT EXISTS idx_memory_rel_object  ON memory_relationships(object  COLLATE NOCASE)',

    // v1.7: per-bot list of guild ids where the bot replies WITHOUT requiring
    // an @mention. Useful for private "agent servers" where it's just you and
    // the bot. JSON array; empty/null means "mention required everywhere".
    'ALTER TABLE discord_bots ADD COLUMN auto_reply_guilds TEXT',
    // v1.7: per-channel "still require an @mention here" flag. Useful when a
    // server has auto-reply on AND multiple bots share the server — opt
    // specific channels back into mention-only behavior so the bots don't
    // talk over each other.
    'ALTER TABLE discord_channel_routes ADD COLUMN require_mention INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE discord_channel_routes ADD COLUMN auto_reply INTEGER NOT NULL DEFAULT 0',

    // v1.7: multi-bot Discord integration. Each row in discord_bots is a
    // separate gateway connection (its own bot token, its own identity).
    // Channel routing lives in discord_channel_routes so an agent — or a
    // user via the dashboard — can change which NeuroClaw agent handles
    // which channel without restarting the bot manager.
    `CREATE TABLE IF NOT EXISTS discord_bots (
      id                  TEXT PRIMARY KEY,
      name                TEXT NOT NULL,
      token               TEXT NOT NULL,           -- bot token (sensitive; SQLite is 0600)
      application_id      TEXT,                    -- Discord Developer Portal application id
      default_agent_id    TEXT REFERENCES agents(id),
      enabled             INTEGER NOT NULL DEFAULT 1,
      created_by_agent_id TEXT REFERENCES agents(id),
      created_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_started_at     TEXT,
      status              TEXT NOT NULL DEFAULT 'idle',  -- idle | connecting | ready | error | disabled
      status_detail       TEXT,
      bot_user_id         TEXT,                    -- discord user id of the bot once connected
      bot_user_tag        TEXT                     -- "BotName#1234" once connected
    )`,
    'CREATE INDEX IF NOT EXISTS idx_discord_bots_enabled ON discord_bots(enabled)',

    `CREATE TABLE IF NOT EXISTS discord_channel_routes (
      id          TEXT PRIMARY KEY,
      bot_id      TEXT NOT NULL REFERENCES discord_bots(id) ON DELETE CASCADE,
      channel_id  TEXT NOT NULL,                   -- Discord channel id
      agent_id    TEXT NOT NULL REFERENCES agents(id),
      created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      UNIQUE (bot_id, channel_id)
    )`,
    'CREATE INDEX IF NOT EXISTS idx_discord_routes_bot ON discord_channel_routes(bot_id)',
    // v1.7: per-agent vision mode. 'auto' lets us decide based on the model's
    // known vision capability + provider. 'native' forces the multi-modal
    // path; 'preprocess' always routes images through VISION_MODEL first
    // (described as text), then sends the description to the agent.
    "ALTER TABLE agents ADD COLUMN vision_mode TEXT DEFAULT 'auto'",
    // dual vision pipeline: per-agent preprocessor provider. NULL = inherit the
    // global VISION_PROVIDER. 'openrouter' = Gemini pipeline, 'hermes' = Grok
    // pipeline, 'voidai' = legacy gpt-4o escape hatch. Idempotent via the
    // try/catch loop below (same pattern as vision_mode).
    'ALTER TABLE agents ADD COLUMN vision_provider TEXT',
    // per-agent tool elevation: JSON array of tool names to surface upfront
    // ("core") for this agent, on top of the global core set. NULL/empty =
    // default behavior. See docs/specs/per-agent-image-tools-spec.md (Fix 3).
    // Idempotent via the try/catch loop below (same pattern as vision_provider).
    'ALTER TABLE agents ADD COLUMN extra_core_tools TEXT',

    // v1.8: per-agent voice (TTS). When tts_enabled=1, the dashboard exposes a
    // speaker button on the agent's messages and the Discord bot can attach a
    // synthesized .mp3 to replies (gated additionally by discord_bots.voice_enabled).
    'ALTER TABLE agents ADD COLUMN tts_enabled INTEGER DEFAULT 0',
    "ALTER TABLE agents ADD COLUMN tts_provider TEXT DEFAULT 'voidai'",
    'ALTER TABLE agents ADD COLUMN tts_voice TEXT',
    // v1.8: per-bot voice toggle. Lets a bot ignore its agents' tts_enabled
    // (e.g. a text-only support channel) without flipping every agent.
    'ALTER TABLE discord_bots ADD COLUMN voice_enabled INTEGER DEFAULT 0',
    // v2.3: spawn gating — exempt agents bypass evaluateSpawn() LLM check
    'ALTER TABLE agents ADD COLUMN spawn_exempt INTEGER DEFAULT 0',

    // v1.8.1: per-(bot, user) voice override. Lets a Discord user say "stop
    // sending audio" and have it stick — without flipping the global bot or
    // agent toggle. Resolution order before attaching .mp3:
    //   bot.voice_enabled = 0           → no audio (bot-wide off)
    //   agent.tts_enabled = 0           → no audio (agent-wide off)
    //   discord_voice_prefs row exists  → that row's voice_enabled wins
    //   else                            → audio attached
    `CREATE TABLE IF NOT EXISTS discord_voice_prefs (
      bot_id        TEXT NOT NULL REFERENCES discord_bots(id) ON DELETE CASCADE,
      user_id       TEXT NOT NULL,
      voice_enabled INTEGER NOT NULL DEFAULT 1,
      reason        TEXT,
      updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (bot_id, user_id)
    )`,

    // v1.9 (Archon port — PR 1): projects + richer task schema. See README
    // "The-Code-Labz Stack Integration Plan" → Archon → Schema gap. Goals:
    //   - own the data Archon's MCP previously held (projects, subtasks,
    //     RAG-on-tasks via sources/code_examples JSON, soft delete, free-text
    //     assignee, task_order for drag-reorder) so the external Archon MCP
    //     can be retired in PR 5.
    //   - keep all existing tasks rows valid: every column is additive with
    //     a sane default, plus a backfill below assigns them to a default
    //     "NeuroClaw" project.
    `CREATE TABLE IF NOT EXISTS projects (
      id           TEXT PRIMARY KEY,
      title        TEXT NOT NULL,
      description  TEXT,
      docs         TEXT DEFAULT '[]',           -- JSON array
      features     TEXT DEFAULT '[]',           -- JSON array
      data         TEXT DEFAULT '{}',           -- JSON object (free-form metadata)
      github_repo  TEXT,
      pinned       INTEGER NOT NULL DEFAULT 0,
      archived     INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )`,
    'CREATE INDEX IF NOT EXISTS idx_projects_pinned   ON projects(pinned DESC, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_projects_archived ON projects(archived)',

    // tasks: Archon-shape extensions
    'ALTER TABLE tasks ADD COLUMN project_id TEXT REFERENCES projects(id)',
    'ALTER TABLE tasks ADD COLUMN parent_task_id TEXT REFERENCES tasks(id)',
    "ALTER TABLE tasks ADD COLUMN assignee TEXT NOT NULL DEFAULT 'User'",
    'ALTER TABLE tasks ADD COLUMN task_order INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE tasks ADD COLUMN feature TEXT',
    "ALTER TABLE tasks ADD COLUMN sources TEXT DEFAULT '[]'",
    "ALTER TABLE tasks ADD COLUMN code_examples TEXT DEFAULT '[]'",
    'ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE tasks ADD COLUMN archived_at TEXT',
    'ALTER TABLE tasks ADD COLUMN archived_by TEXT',
    // priority_level is the Archon-style enum stored alongside the legacy
    // numeric priority (0-100). Both columns coexist for one release; the
    // new UI reads priority_level, the existing API still accepts numeric.
    "ALTER TABLE tasks ADD COLUMN priority_level TEXT DEFAULT 'medium'",
    'CREATE INDEX IF NOT EXISTS idx_tasks_project   ON tasks(project_id)',
    'CREATE INDEX IF NOT EXISTS idx_tasks_parent    ON tasks(parent_task_id)',
    'CREATE INDEX IF NOT EXISTS idx_tasks_archived  ON tasks(archived)',
    'CREATE INDEX IF NOT EXISTS idx_tasks_status_order ON tasks(status, task_order ASC)',

    // spec: sub-agent-blocked-outcome — terminal_outcome distinguishes
    // blocked (progress-only) from usable done results
    'ALTER TABLE tasks ADD COLUMN terminal_outcome TEXT',
    // spec: task-status-extension — block_reason for blocked/cancelled tasks
    'ALTER TABLE tasks ADD COLUMN block_reason TEXT',
    // spec: task-notify-policy — per-task delivery control
    "ALTER TABLE tasks ADD COLUMN notify_policy TEXT NOT NULL DEFAULT 'done_only'",
    // spec: task-sweep-grace-periods — sweep metadata columns
    'ALTER TABLE tasks ADD COLUMN child_session_key TEXT',
    'ALTER TABLE tasks ADD COLUMN last_heartbeat_at INTEGER',
    'ALTER TABLE tasks ADD COLUMN recovery_started_at INTEGER',
    'ALTER TABLE tasks ADD COLUMN provider TEXT',

    // v1.9 (MCP server registry): user-managed remote MCP servers. Each row is
    // a Streamable-HTTP MCP endpoint we periodically probe; cached tool list
    // is exposed to every agent runtime via mcp__<server>__<tool> naming. Runs
    // alongside the legacy NEUROVAULT_MCP_URL env-driven path — the two do
    // not share state.
    `CREATE TABLE IF NOT EXISTS mcp_servers (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      url            TEXT NOT NULL,
      transport      TEXT NOT NULL DEFAULT 'auto',
      headers        TEXT,
      enabled        INTEGER NOT NULL DEFAULT 1,
      status         TEXT NOT NULL DEFAULT 'unknown',
      status_detail  TEXT,
      tools_cached   TEXT,
      tools_count    INTEGER NOT NULL DEFAULT 0,
      last_probed_at TEXT,
      created_at     TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at     TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )`,
    'CREATE INDEX IF NOT EXISTS idx_mcp_servers_enabled ON mcp_servers(enabled)',

    // MCP-backed agents: an agent whose provider='mcp' proxies calls to a
    // remote MCP server tool. mcp_server_id points to the mcp_servers table;
    // mcp_tool_name is the tool to invoke; mcp_input_field is the JSON key
    // used to pass the user's message (defaults to 'query').
    'ALTER TABLE agents ADD COLUMN mcp_server_id TEXT REFERENCES mcp_servers(id)',
    'ALTER TABLE agents ADD COLUMN mcp_tool_name TEXT',
    "ALTER TABLE agents ADD COLUMN mcp_input_field TEXT DEFAULT 'query'",
    'ALTER TABLE agents ADD COLUMN avatar_url TEXT',

    // v3.6: dashboard speed-up — indexes for live stream + filter queries
    'CREATE INDEX IF NOT EXISTS idx_hive_created_at ON hive_mind(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_hive_action_created ON hive_mind(action, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_logs(created_at DESC)',
    // NOTE: idx_debug_session_created and idx_debug_agent_created are created
    // AFTER the debug_logs CREATE TABLE below (line ~791) to avoid "no such table"
    // errors on DBs that run these migrations before the table exists.

    // v2.0 (run grouping): give every event in hive_mind a back-pointer to the
    // user-turn it belongs to, so we can replay an entire run in one query.
    // The runs table itself is created in initSchema (idempotent CREATE IF NOT
    // EXISTS); this ALTER handles existing DBs whose hive_mind predates it.
    'ALTER TABLE hive_mind ADD COLUMN run_id TEXT REFERENCES runs(id)',
    'CREATE INDEX IF NOT EXISTS idx_hive_run     ON hive_mind(run_id)',
    'CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id)',
    'CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_runs_status  ON runs(status)',

    // v2.1: stable external key on sessions so integrations (Discord bot, etc.)
    // can look up their session by a deterministic string (e.g.
    // "discord::botId::channelId::userId") and survive process restarts without
    // losing conversation history. UNIQUE so a mis-fire never creates duplicates.
    'ALTER TABLE sessions ADD COLUMN external_id TEXT',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_external ON sessions(external_id)',

    // v2.4: per-bot voice-channel-join toggle. Defaults to 1 (enabled) so
    // existing bots gain voice channel capability without manual config.
    // Set to 0 to keep a bot text-only even when voice routes are configured.
    'ALTER TABLE discord_bots ADD COLUMN voice_channel_enabled INTEGER DEFAULT 1',

    // v2.5: attribute hive_mind events to their originating session so
    // getCrossSessionContext() can query an agent's parallel session activity.
    'ALTER TABLE hive_mind ADD COLUMN session_id TEXT',
    'CREATE INDEX IF NOT EXISTS idx_hive_session ON hive_mind(session_id)',

    // v3.0: automation layer — cron jobs + inbound webhooks + run history.
    `CREATE TABLE IF NOT EXISTS cron_jobs (
      id                      TEXT PRIMARY KEY,
      name                    TEXT NOT NULL,
      description             TEXT,
      schedule                TEXT,
      enabled                 INTEGER NOT NULL DEFAULT 1,
      job_type                TEXT NOT NULL,
      config                  TEXT NOT NULL DEFAULT '{}',
      inbound_slug            TEXT,
      on_complete_webhook_url TEXT,
      created_by              TEXT NOT NULL DEFAULT 'user',
      last_run_at             TEXT,
      next_run_at             TEXT,
      created_at              TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at              TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    )`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_cron_jobs_slug ON cron_jobs(inbound_slug) WHERE inbound_slug IS NOT NULL',
    `CREATE TABLE IF NOT EXISTS cron_runs (
      id                       TEXT PRIMARY KEY,
      job_id                   TEXT NOT NULL REFERENCES cron_jobs(id) ON DELETE CASCADE,
      status                   TEXT NOT NULL DEFAULT 'running',
      triggered_by             TEXT NOT NULL DEFAULT 'schedule',
      output                   TEXT,
      error_text               TEXT,
      duration_ms              INTEGER,
      outbound_webhook_status  INTEGER,
      started_at               TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      ended_at                 TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS idx_cron_runs_job ON cron_runs(job_id)',

    // v3.1: analyst alerts (Stephanie) — persistent health/insight records.
    `CREATE TABLE IF NOT EXISTS analyst_alerts (
      id           TEXT PRIMARY KEY,
      type         TEXT NOT NULL CHECK (type IN ('overload','idle','role_drift','recommend_spawn')),
      agent_id     TEXT,
      severity     TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warn','critical')),
      message      TEXT NOT NULL,
      metadata     TEXT,
      created_at   TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      dismissed_at TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS idx_analyst_alerts_created   ON analyst_alerts(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_analyst_alerts_dismissed ON analyst_alerts(dismissed_at)',
  `CREATE TABLE IF NOT EXISTS downtime_events (
    id                TEXT PRIMARY KEY,
    type              TEXT NOT NULL,
    started_at        TEXT NOT NULL,
    ended_at          TEXT,
    duration_minutes  REAL,
    severity          TEXT DEFAULT 'warning',
    summary           TEXT,
    metadata          TEXT,
    created_at        TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  )`,
  'CREATE INDEX IF NOT EXISTS idx_downtime_started ON downtime_events(started_at)',
  `CREATE TABLE IF NOT EXISTS debug_logs (
    id         TEXT PRIMARY KEY,
    session_id TEXT,
    agent_id   TEXT,
    source     TEXT NOT NULL DEFAULT 'system',
    message    TEXT NOT NULL,
    data       TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  )`,
  'CREATE INDEX IF NOT EXISTS idx_debug_logs_created_at ON debug_logs(created_at)',
  'CREATE INDEX IF NOT EXISTS idx_debug_logs_source     ON debug_logs(source)',
  'CREATE INDEX IF NOT EXISTS idx_debug_session_created ON debug_logs(session_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_debug_agent_created   ON debug_logs(agent_id,   created_at DESC)',
  'ALTER TABLE tasks ADD COLUMN reviewer_feedback TEXT NOT NULL DEFAULT \'\'',
  'ALTER TABLE tasks ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 3',
  'ALTER TABLE tasks ADD COLUMN output TEXT',
  // Gemini Live voice provider
  "ALTER TABLE agents ADD COLUMN voice_provider TEXT DEFAULT 'default'",
  "ALTER TABLE agents ADD COLUMN gemini_live_voice TEXT DEFAULT 'Zephyr'",
  'ALTER TABLE agents ADD COLUMN gemini_tools_enabled INTEGER DEFAULT 1',

  // ── v3.2 (dashboard chat reliability overhaul) ─────────────────────────
  // Resumable runs: heartbeats, partial output checkpointing, detach-on-
  // client-disconnect, and per-agent / per-session turn budgets. Status
  // values 'paused' | 'detached' | 'dropped' added via table-recreation
  // migration further down (CHECK constraint change requires it).
  'ALTER TABLE runs ADD COLUMN current_activity TEXT',
  'ALTER TABLE runs ADD COLUMN last_heartbeat_at TEXT',
  'ALTER TABLE runs ADD COLUMN partial_output TEXT',
  'ALTER TABLE runs ADD COLUMN turn_number INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE runs ADD COLUMN detached_at TEXT',
  // ── Background-generation delivery (run re-delivery to Discord) ────────
  'ALTER TABLE runs ADD COLUMN delivery_target TEXT',
  'ALTER TABLE runs ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE runs ADD COLUMN notify_attempts INTEGER NOT NULL DEFAULT 0',
  // Exactly-once claim flag for the failed-turn transcript marker. NOT a
  // delivery flag: `delivered` tracks whether the USER was told, this tracks
  // whether the TRANSCRIPT was told. The two are independent and must stay so
  // — see recordFailedTurnMarker() for why conflating them caused the bug.
  //
  // Safe to append here: the v3.2 runs_v2 rebuild above has an explicit column
  // list that would drop this column, but it is guarded on the CHECK clause
  // lacking 'paused' and so can never fire again on a live database.
  'ALTER TABLE runs ADD COLUMN failure_marked INTEGER NOT NULL DEFAULT 0',
  // Per-agent turn budgets (soft = checkpoint+pause; hard = stop).
  // workload_profile picks defaults from WORKLOAD_PRESETS when explicit
  // soft/hard are null. See src/agent/turn-budget.ts.
  'ALTER TABLE agents ADD COLUMN max_turns_soft INTEGER',
  'ALTER TABLE agents ADD COLUMN max_turns_hard INTEGER',
  "ALTER TABLE agents ADD COLUMN workload_profile TEXT DEFAULT 'normal'",
  // Token-optimization directives (spec 2026-07-10, Component A). Opt-in per
  // agent; default OFF so prose/user-facing agents keep their normal voice.
  'ALTER TABLE agents ADD COLUMN optimize_terse INTEGER DEFAULT 0',
  'ALTER TABLE agents ADD COLUMN optimize_lean_code INTEGER DEFAULT 0',
  // Memory-provider abstraction (spec 2026-07-13). Single-select memory plugin:
  // 'semantic' (hybrid vector+FTS store, default) | 'none' (no recall/extract)
  // | future plugin names. NULL/legacy rows fall back to 'semantic'.
  "ALTER TABLE agents ADD COLUMN memory_provider TEXT DEFAULT 'semantic'",
  // Per-session override (rare — used when a single conversation needs a
  // bigger budget than the agent's default).
  'ALTER TABLE sessions ADD COLUMN max_turns_override INTEGER',
  'CREATE INDEX IF NOT EXISTS idx_runs_heartbeat ON runs(status, last_heartbeat_at)',

  // ── nc-broker v3 (secrets broker) ───────────────────────────────────────
  // Canonical agent prefix used by the broker scope resolver. NULL means the
  // agent has not been registered with a broker prefix yet — the agent will
  // only be able to access SHARED_* and NEUROCLAW_* secrets until a prefix
  // is set via /api/broker/admin/agents/:id/prefix.
  'ALTER TABLE agents ADD COLUMN canonical_prefix TEXT',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_canonical_prefix ON agents(canonical_prefix) WHERE canonical_prefix IS NOT NULL',
  // v3.3: per-agent Composio tool allowlist + per-agent token budget.
  // composio_tool_allowlist: JSON string[] of glob patterns (e.g. ["GITHUB_*", "SLACK_SEND_MESSAGE"]).
  //   null = no tool-name filter (all tools from the session surface are eligible).
  // composio_token_budget:   max Composio tools to inject for this agent.
  //   null = fall back to COMPOSIO_MAX_TOOLS env var (default 40).
  'ALTER TABLE agents ADD COLUMN composio_tool_allowlist TEXT',
  'ALTER TABLE agents ADD COLUMN composio_token_budget INTEGER',
  // Small/local-model switch: JSON string[] of registry tool names that REPLACE
  // the registry's `core` default for this agent's upfront tool payload.
  //   null (default) = pre-feature behavior, byte-identical — every existing
  //                    agent stays exactly as it is.
  //   ["web_search", …] = only these (plus extra_core_tools, plus the pinned
  //                    `respond`) pre-load. ~52 core tools ≈ 15.5k tokens is
  //                    ~36% of a 48k local context; a 1M-context model never
  //                    notices. Omitted tools stay reachable via search_tools
  //                    + call_tool, so this costs payload, not capability.
  //                    Malformed JSON and [] both fail OPEN to null.
  //                    See src/tools/core-tool-allowlist.ts.
  'ALTER TABLE agents ADD COLUMN core_tools_allowlist TEXT',

  // ── Skill telemetry (Pillar 3 of MED skill plan) ──────────────────────────
  // Records every skill-body injection into an agent's system prompt. Passive
  // — no throttling or warnings, just data. Used by the Skills health view to
  // surface fire counts, last-used timestamps, and per-tier usage patterns.
  // Indexed for the common queries (by skill_name, by injected_at).
  `CREATE TABLE IF NOT EXISTS skill_invocations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    skill_name  TEXT NOT NULL,
    agent_id    TEXT,
    session_id  TEXT,
    tier        TEXT,
    source      TEXT,
    injected_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  )`,
  'CREATE INDEX IF NOT EXISTS idx_skill_inv_name ON skill_invocations(skill_name)',
  'CREATE INDEX IF NOT EXISTS idx_skill_inv_when ON skill_invocations(injected_at)',
  'CREATE INDEX IF NOT EXISTS idx_skill_inv_agent ON skill_invocations(agent_id, skill_name)',

  // v4: semantic index over the skill corpus. Skill search is substring-only
  // today (0 hits across 7.4k skills) and the forge's novelty gate compares
  // 120-char descriptions by keyword overlap — measured dead: body-Jaccard@0.5
  // matched 0/600k sampled pairs. Cosine over body embeddings separates known
  // duplicates (mean 0.84, min 0.77) from random pairs (mean 0.33, max 0.54).
  //
  // `model` and `dim` are stored PER ROW, not assumed globally. Embedding
  // failover is same-model-only by contract, but a future model swap must not
  // silently compare vectors across metric spaces — readers filter on these two
  // columns rather than trusting every row came from the same model.
  // `content_hash` makes the backfill idempotent and resumable over 7.4k rows.
  `CREATE TABLE IF NOT EXISTS skill_embeddings (
    skill_name   TEXT PRIMARY KEY,
    content_hash TEXT NOT NULL,
    model        TEXT NOT NULL,
    dim          INTEGER NOT NULL,
    vector       BLOB NOT NULL,
    chars        INTEGER NOT NULL,
    truncated    INTEGER NOT NULL DEFAULT 0,
    embedded_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  )`,
  'CREATE INDEX IF NOT EXISTS idx_skill_emb_model ON skill_embeddings(model, dim)',
  'CREATE INDEX IF NOT EXISTS idx_skill_emb_hash ON skill_embeddings(content_hash)',

  // v3.x: session source classification (immutable origin, set at creation)
  // + memory-archive progress tracking for the Curator / cleanup.
  'ALTER TABLE sessions ADD COLUMN source TEXT',
  'ALTER TABLE sessions ADD COLUMN archived_at TEXT',
  'ALTER TABLE sessions ADD COLUMN archived_message_count INTEGER DEFAULT 0',

  // Exact archive watermark. archived_message_count alone was only ever read as
  // a boolean "is this session dirty" gate, so ANY new message made the archiver
  // re-extract the session's ENTIRE transcript from message one — one LLM call
  // per 6k window, every sweep, forever. This column records WHERE extraction
  // stopped so a sweep only pays for genuinely new turns.
  // See src/memory/session-archiver.ts.
  'ALTER TABLE sessions ADD COLUMN archived_message_id TEXT',

  // kimi-api provider: chat_capable flag on model_catalog lets triage skip
  // embedding-only or non-chat models (default 1 = chat-capable so existing
  // rows stay valid without a data migration).
  'ALTER TABLE model_catalog ADD COLUMN chat_capable INTEGER NOT NULL DEFAULT 1',

  // Media-model category (image|video|audio), set from provider /v1/models
  // metadata (e.g. Abacus model_type). NULL = chat/text model. Lets media tools
  // list valid models per category and the dashboard badge them.
  'ALTER TABLE model_catalog ADD COLUMN media_type TEXT',

  // spec: task-management-overhaul — source tracking + archon ID cross-reference
  "ALTER TABLE tasks ADD COLUMN task_source TEXT DEFAULT 'dashboard'",
  'ALTER TABLE tasks ADD COLUMN archon_task_id TEXT DEFAULT NULL',
  'CREATE INDEX IF NOT EXISTS idx_tasks_archon_id ON tasks(archon_task_id) WHERE archon_task_id IS NOT NULL',

  // perf: composite indexes for the two most common hot-path queries —
  //   tasks:     getTasksByAgentId() + status-filter (e.g. active tasks per agent)
  //   hive_mind: session-scoped event replay (dashboard + curator)
  'CREATE INDEX IF NOT EXISTS idx_tasks_agent_status   ON tasks(agent_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_hive_session_action  ON hive_mind(session_id, action)',
  // perf: sessions list + per-session last-message preview (routes.ts /api/sessions)
  'CREATE INDEX IF NOT EXISTS idx_sessions_updated_at        ON sessions(updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_messages_session_created   ON messages(session_id, created_at DESC)',
  // spec: session-naming — title provenance (default placeholder | auto-generated | user-set)
  // and pin flag. title_source drives the auto-titler's "never clobber a manual rename" guard.
  "ALTER TABLE sessions ADD COLUMN title_source TEXT DEFAULT 'default'",
  'ALTER TABLE sessions ADD COLUMN pinned INTEGER DEFAULT 0',

  // spec: uploaded-document-handling-overhaul — raw/parsed lifecycle decouple.
  // storage_* reference the Supabase 'chat-docs' bucket object (raw file, 24h TTL
  // touch-to-extend); parsed_markdown + doc_chunks persist independently. The raw
  // prune clears storage_path/bytes/raw_expires_at only — never the parsed cols.
  'ALTER TABLE chat_attachments ADD COLUMN storage_bucket TEXT',
  'ALTER TABLE chat_attachments ADD COLUMN storage_path TEXT',
  'ALTER TABLE chat_attachments ADD COLUMN raw_expires_at INTEGER',
  'ALTER TABLE chat_attachments ADD COLUMN parse_status TEXT',
  'ALTER TABLE chat_attachments ADD COLUMN parse_attempts INTEGER NOT NULL DEFAULT 0',
  'CREATE INDEX IF NOT EXISTS idx_chat_attachments_raw_expires ON chat_attachments(raw_expires_at)',
  'CREATE INDEX IF NOT EXISTS idx_chat_attachments_parse_status ON chat_attachments(parse_status)',

  // spec: ssh-machine-connections — agent SSH capability + machine registry.
  // Per-agent ssh_enabled mirrors exec_enabled (DB-driven capability gate).
  // ssh_machines holds METADATA ONLY — the private key/password lives in the
  // broker as SHARED_SSH_<name>_KEY / _PASSWORD; secret_name references it and
  // is resolved at call time via broker.withSecrets (never enters agent ctx).
  // host_fingerprint is TOFU-pinned on first connect (refuse + alert on mismatch).
  'ALTER TABLE agents ADD COLUMN ssh_enabled INTEGER DEFAULT 0',
  // Fresh DBs get the full §11.1 schema; existing dormant DBs are brought up via
  // the idempotent ADD COLUMN block below (ALTER, not DROP/recreate — ASAGI).
  `CREATE TABLE IF NOT EXISTS ssh_machines (
     id                     TEXT PRIMARY KEY,
     name                   TEXT NOT NULL,
     host                   TEXT NOT NULL,
     port                   INTEGER NOT NULL DEFAULT 22,
     username               TEXT NOT NULL,
     auth_method            TEXT NOT NULL DEFAULT 'key',
     secret_name            TEXT NOT NULL,
     passphrase_secret_name TEXT,
     host_fingerprint       TEXT,
     fingerprint_status     TEXT NOT NULL DEFAULT 'pending_verification',
     sensitivity            TEXT NOT NULL DEFAULT 'low',
     allowed_agents         TEXT NOT NULL DEFAULT '[]',
     disabled               INTEGER NOT NULL DEFAULT 0,
     legacy_algos           INTEGER NOT NULL DEFAULT 0,
     jump_host              TEXT,
     tags                   TEXT DEFAULT '[]',
     notes                  TEXT,
     last_connected_at      TEXT,
     created_at             TEXT NOT NULL,
     updated_at             TEXT NOT NULL
   )`,
  // §11.1 decouple/hardening columns — idempotent ADD COLUMN (swallow-on-duplicate).
  // allowed_agents is the fail-closed containment layer; sensitivity drives confirm-before-run.
  `ALTER TABLE ssh_machines ADD COLUMN passphrase_secret_name TEXT`,
  `ALTER TABLE ssh_machines ADD COLUMN fingerprint_status TEXT NOT NULL DEFAULT 'pending_verification'`,
  `ALTER TABLE ssh_machines ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'low'`,
  `ALTER TABLE ssh_machines ADD COLUMN allowed_agents TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE ssh_machines ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE ssh_machines ADD COLUMN legacy_algos INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE ssh_machines ADD COLUMN jump_host TEXT`,
  'CREATE INDEX IF NOT EXISTS idx_ssh_machines_name ON ssh_machines(name)',
  // §11.3 ssh_audit — dedicated typed/indexed forensic table (hive_mind blob is wrong shape).
  `CREATE TABLE IF NOT EXISTS ssh_audit (
     id                 TEXT PRIMARY KEY,
     ts                 TEXT NOT NULL,
     agent_id           TEXT,
     session_id         TEXT,
     task_id            TEXT,
     delegation_chain   TEXT,
     machine_id         TEXT,
     host               TEXT,
     port               INTEGER,
     auth_method        TEXT,
     fingerprint_result TEXT,
     command_scrubbed   TEXT,
     exit_code          INTEGER,
     stdout_bytes       INTEGER,
     stderr_bytes       INTEGER,
     duration_ms        INTEGER,
     outcome            TEXT,
     exec_id            TEXT,
     tool               TEXT,
     command_hash       TEXT,
     secret_names       TEXT
   )`,
  'CREATE INDEX IF NOT EXISTS idx_ssh_audit_ts ON ssh_audit(ts)',
  'CREATE INDEX IF NOT EXISTS idx_ssh_audit_machine ON ssh_audit(machine_id)',
  'CREATE INDEX IF NOT EXISTS idx_ssh_audit_outcome ON ssh_audit(outcome)',
  'CREATE INDEX IF NOT EXISTS idx_ssh_audit_fingerprint ON ssh_audit(fingerprint_result)',
  // Audit-integrity fix (2026-12-06, task b6983d88): every ssh_audit row must
  // name a principal — agent_id OR an explicit non-agent principal
  // ('dashboard:<surface>', 'script:<name>', 'operator:<name>'). Historical rows
  // with session_id 'backlot'/'operator' and NULL agent_id were untraceable.
  // Nullable ADD COLUMN keeps 34k historical rows intact; the write path
  // (insertSshAudit) rejects new rows that would be unattributed.
  'ALTER TABLE ssh_audit ADD COLUMN principal TEXT',
  // Forensic hardening (2026-12-06, task b6983d88, Nightwing requirement):
  //   • tool — the dispatching TOOL name (ssh_run / ssh_upload / openmontage_exec
  //     / render_remote …), stamped at the invokeTool dispatch layer via async-local
  //     context. Without it we fell back to lossy keyword matching on
  //     command_scrubbed during the render-node incident (105 host rows, only 36
  //     keyword-matched, 69 unclassifiable).
  //   • command_hash — sha256 of the FULL scrubbed command, pre-truncation, so a
  //     capped command_scrubbed is still verifiable against a candidate full text
  //     (hash-recoverable) and truncation is detectable.
  //   • secret_names — JSON array of the secret NAMES (never values) the call
  //     requested: the machine credential plus any provider secrets threaded by
  //     the caller (e.g. render-node-exec env injection).
  // Nullable ADD COLUMN keeps historical rows intact; write path populates all three.
  'ALTER TABLE ssh_audit ADD COLUMN tool TEXT',
  'ALTER TABLE ssh_audit ADD COLUMN command_hash TEXT',
  'ALTER TABLE ssh_audit ADD COLUMN secret_names TEXT',
  'CREATE INDEX IF NOT EXISTS idx_ssh_audit_tool ON ssh_audit(tool)',
  // §4.3 pending_confirmations — ONE shared block-until-human primitive (critical-run + TOFU-pin).
  `CREATE TABLE IF NOT EXISTS pending_confirmations (
     id           TEXT PRIMARY KEY,
     kind         TEXT NOT NULL,
     subject_ref  TEXT,
     agent_id     TEXT,
     session_id   TEXT,
     payload      TEXT,
     status       TEXT NOT NULL DEFAULT 'pending',
     created_at   TEXT NOT NULL,
     expires_at   TEXT NOT NULL,
     resolved_at  TEXT,
     resolved_by  TEXT
   )`,
  'CREATE INDEX IF NOT EXISTS idx_pending_conf_status ON pending_confirmations(status)',
  // spec: native-notebook-rag — ephemeral per-session "active notebook" pointer.
  // NOT authoritative: every notebook tool accepts an explicit notebook_id and
  // falls back to this pointer only when omitted. The notebook corpus itself
  // lives in Supabase (neuroclaw_kb.doc_notebooks / doc_notebook_sources).
  `CREATE TABLE IF NOT EXISTS doc_notebook_context (
     session_id   TEXT PRIMARY KEY,
     notebook_id  TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,

  // spec: notebook-rag-v2 §4.4 — async notebook ingestion jobs. A dedicated
  // state machine + its own lightweight poll loop (NOT job_queue — that has a
  // hard SQL CHECK on `type` and would need a table rebuild for a new kind).
  // GLOBAL like notebooks; source may be an attachment_id or an https URL.
  `CREATE TABLE IF NOT EXISTS doc_notebook_ingest_jobs (
     id            TEXT PRIMARY KEY,
     notebook_id   TEXT NOT NULL,
     session_id    TEXT,
     agent_id      TEXT,                          -- agent that enqueued the job
     source        TEXT NOT NULL,
     status        TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','fetching','parsing','embedding','summarizing','done','failed')),
     error         TEXT,
     progress      INTEGER DEFAULT 0,
     attachment_id TEXT,
     retry_count   INTEGER DEFAULT 0,             -- how many times this job has been retried
     claimed_at    TEXT,
     created_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
     updated_at    TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
   )`,
  `ALTER TABLE doc_notebook_ingest_jobs ADD COLUMN agent_id TEXT`,
  `ALTER TABLE doc_notebook_ingest_jobs ADD COLUMN retry_count INTEGER DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS doc_notebook_ingest_jobs_notebook_idx
     ON doc_notebook_ingest_jobs (notebook_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS doc_notebook_ingest_jobs_status_idx
     ON doc_notebook_ingest_jobs (status, created_at)`,

  // spec: 2026-08-02-notebook-rag-7-8-overhaul — retrieval evaluation harness.
  `CREATE TABLE IF NOT EXISTS doc_notebook_eval_sets (
     id          TEXT PRIMARY KEY,
     notebook_id TEXT NOT NULL,
     name        TEXT NOT NULL,
     created_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
     updated_at  TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
   )`,
  `CREATE INDEX IF NOT EXISTS doc_notebook_eval_sets_notebook_idx
     ON doc_notebook_eval_sets (notebook_id)`,
  `CREATE TABLE IF NOT EXISTS doc_notebook_eval_questions (
     id                      TEXT PRIMARY KEY,
     set_id                  TEXT NOT NULL,
     question                TEXT NOT NULL,
     expected_attachment_id  TEXT,
     expected_chunk_indices  TEXT,  -- JSON array of integers
     expected_answer_contains TEXT, -- semicolon-separated substrings
     notes                   TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS doc_notebook_eval_questions_set_idx
     ON doc_notebook_eval_questions (set_id)`,
  `CREATE TABLE IF NOT EXISTS doc_notebook_eval_runs (
     id                TEXT PRIMARY KEY,
     set_id            TEXT NOT NULL,
     config            TEXT NOT NULL DEFAULT '{}', -- JSON
     ran_at            TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
     recall_at_5       REAL,
     mrr               REAL,
     mean_score        REAL,
     total_questions   INTEGER,
     report            TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS doc_notebook_eval_runs_set_idx
     ON doc_notebook_eval_runs (set_id, ran_at)`,

  // Studio Phase 1 — server-side spend circuit breaker state.
  // These tables are enforcement state, NOT a parallel meter; actual provider
  // spend continues to flow through model_spend / src/infra/*-usage.ts.
  `CREATE TABLE IF NOT EXISTS spend_in_flight (
     id          TEXT PRIMARY KEY,
     user_id     TEXT NOT NULL,
     tool        TEXT NOT NULL,
     model       TEXT,
     started_at  INTEGER NOT NULL,
     est_usd     REAL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_spend_in_flight_user    ON spend_in_flight(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_spend_in_flight_started ON spend_in_flight(started_at)`,
  `CREATE TABLE IF NOT EXISTS spend_counters (
     scope    TEXT NOT NULL,            -- 'user' | 'global'
     user_id  TEXT NOT NULL,
     window   TEXT NOT NULL,            -- 'burst' | 'day'
     bucket   TEXT NOT NULL,            -- burst=timestamp/window ; day=YYYY-MM-DD
     calls    INTEGER NOT NULL DEFAULT 0,
     usd      REAL NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (scope, user_id, window, bucket)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_spend_counters_user_window ON spend_counters(user_id, window, bucket)`,
  `CREATE TABLE IF NOT EXISTS spend_breaker_trips (
     id            TEXT PRIMARY KEY,
     user_id       TEXT NOT NULL,
     reason        TEXT NOT NULL,
     spend_at_trip REAL NOT NULL DEFAULT 0,
     created_at    INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_spend_breaker_trips_created ON spend_breaker_trips(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_spend_breaker_trips_user    ON spend_breaker_trips(user_id)`,

  // Sub-agent provider selection (Settings › Sub-Agents): per-family live
  // overrides for the MODEL and provider ENDPOINT (base URL), layered on top of
  // the env defaults in config.subAgent.<family>. NULL = "no override, use the
  // env default". The API KEY is deliberately NOT stored here — keys stay in
  // Live .env / the broker; base_url only repoints which OpenAI-compatible
  // endpoint the family's existing key authenticates against. Resolved by
  // subagent-providers-store on every task, so changes take effect with no restart.
  `ALTER TABLE subagent_providers ADD COLUMN model TEXT`,
  `ALTER TABLE subagent_providers ADD COLUMN base_url TEXT`,

  // v4.1: durable synchronous agent hand-off recovery table for existing DBs.
  `CREATE TABLE IF NOT EXISTS handoff_recovery (
    id                  TEXT PRIMARY KEY,
    caller_session_id   TEXT,
    caller_agent_id     TEXT,
    caller_run_id       TEXT,
    target_agent_id     TEXT NOT NULL,
    target_session_id   TEXT NOT NULL,
    message             TEXT NOT NULL,
    source              TEXT NOT NULL CHECK(source IN ('message_agent', 'execute_now')),
    agent_message_id    TEXT,
    task_id             TEXT,
    parent_handoff_id   TEXT REFERENCES handoff_recovery(id),
    depth               INTEGER NOT NULL DEFAULT 0,
    status              TEXT NOT NULL DEFAULT 'running'
                        CHECK(status IN ('running', 'done', 'failed', 'orphaned')),
    response            TEXT,
    error               TEXT,
    created_at          TEXT NOT NULL,
    heartbeat_at        INTEGER NOT NULL,
    completed_at        TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_handoff_recovery_poll    ON handoff_recovery(status, heartbeat_at)`,
  `CREATE INDEX IF NOT EXISTS idx_handoff_recovery_target  ON handoff_recovery(target_session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_handoff_recovery_parent  ON handoff_recovery(parent_handoff_id)`,

  // Compression Phase 1 — per-agent engine toggles (nullable → inherit global).
  'ALTER TABLE agents ADD COLUMN compress_lite INTEGER DEFAULT NULL',
  'ALTER TABLE agents ADD COLUMN compress_headroom INTEGER DEFAULT NULL',
  'ALTER TABLE agents ADD COLUMN compress_rtk INTEGER DEFAULT NULL',

  // Self-heal Phase 2: distinct-session verification gate. Capped JSON array
  // of session/run ids that produced a verify_pass, so trusted-fix promotion
  // requires corroboration from multiple autonomous runs, not one flapping run.
  `ALTER TABLE self_heal_memory ADD COLUMN verify_sessions TEXT NOT NULL DEFAULT '[]'`,

  // ── Mission-Control Wave 2 ────────────────────────────────────────────────
  // Item D — first-class task dependency edges (blocked_by DAG). Join table,
  // not a JSON column: indexable both directions (cycle checks + "what does X
  // block" cascades), no read-modify-write races. Empty table = today's
  // behavior exactly (the claim/transition gate never fires), so fully
  // backward-compatible with no backfill.
  `CREATE TABLE IF NOT EXISTS task_dependencies (
    task_id       TEXT NOT NULL,   -- the dependent (blocked) task
    depends_on_id TEXT NOT NULL,   -- the blocker (must be 'done' first)
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    PRIMARY KEY (task_id, depends_on_id)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_task_deps_task    ON task_dependencies(task_id)',
  'CREATE INDEX IF NOT EXISTS idx_task_deps_blocker ON task_dependencies(depends_on_id)',

  // Item E — routine coalescing key. Set ONLY on tasks a cron 'create_task'
  // routine spawns (NULL for everything else). Lets a routine keep at most one
  // outstanding open instance per key instead of stampeding the board.
  'ALTER TABLE tasks ADD COLUMN routine_key TEXT',
  'CREATE INDEX IF NOT EXISTS idx_tasks_routine_key ON tasks(routine_key)',

  // Item C4 — immutable todo→doing start stamp (epoch ms). Distinct from
  // last_heartbeat_at (moves every 20s → useless for elapsed) and updated_at.
  // Set on the todo→doing edge, cleared on any exit from doing. Feeds Sentinel's
  // runaway pass (a task can't be "runaway" without a stable start time).
  'ALTER TABLE tasks ADD COLUMN doing_since INTEGER',

  // spec: gallery-model-capture-display — the model actually used to generate
  // an archived image (e.g. 'flux-2-pro', 'gemini-3.1-flash-image'). NULL means
  // "never captured" (pre-migration rows / uploads), distinct from the string
  // 'unknown' the backfill script uses when it can't confidently correlate one.
  'ALTER TABLE agent_images ADD COLUMN model TEXT',

  // spec: hybrid-local-cloud-architecture (Item H1) — the SECOND model an agent
  // may run on. NULL = single-model agent = today's behaviour, byte-identical
  // (no router, no overhead), which is why this needs no backfill across the
  // existing agent rows. When set, local_* is the PREFERRED lane and the
  // existing model/provider become the ESCALATION target — so those columns
  // keep their current meaning and nothing has to be rewritten.
  // Writes are gated by assertDualModelWrite() (src/agent/dual-model.ts): three
  // dispatch planes read agents.model directly and would silently discard a
  // local_model, so an unsupported pair is REFUSED rather than stored-and-ignored.
  'ALTER TABLE agents ADD COLUMN local_model TEXT',
  'ALTER TABLE agents ADD COLUMN local_provider TEXT',

  // Traces tab Phase A (spec: 2026-09-28-traces-tab-run-steps). Per-tool-call
  // span, dual-written alongside the existing hive_mind tool_call event — see
  // src/system/run-steps.ts for the writer. `run_id` is deliberately NOT a
  // FK (many calls have no active run: cron/MCP/sub-agent work) and `seq` is
  // an in-process monotonic counter, NOT wall-clock — `created_at`-style
  // whole-second timestamps elsewhere in this DB cannot order same-second
  // tool calls, which is the reason a waterfall couldn't be built on hive_mind.
  `CREATE TABLE IF NOT EXISTS run_steps (
    id             TEXT PRIMARY KEY,
    run_id         TEXT,
    session_id     TEXT,
    agent_id       TEXT REFERENCES agents(id),
    seq            INTEGER NOT NULL,
    tool_name      TEXT NOT NULL,
    category       TEXT,
    status         TEXT NOT NULL DEFAULT 'running'
                   CHECK(status IN ('running','success','error','rate_limited','blocked')),
    attempts       INTEGER NOT NULL DEFAULT 1,
    retried_internally INTEGER NOT NULL DEFAULT 0,
    input_preview  TEXT,
    output_preview TEXT,
    error_text     TEXT,
    started_at_ms  INTEGER NOT NULL,
    ended_at_ms    INTEGER,
    duration_ms    INTEGER
  )`,
  'CREATE INDEX IF NOT EXISTS idx_run_steps_run     ON run_steps(run_id, seq)',
  'CREATE INDEX IF NOT EXISTS idx_run_steps_started ON run_steps(started_at_ms DESC)',
  'CREATE INDEX IF NOT EXISTS idx_run_steps_tool    ON run_steps(tool_name, started_at_ms DESC)',
  `CREATE INDEX IF NOT EXISTS idx_run_steps_open    ON run_steps(status, started_at_ms)
                                                     WHERE status = 'running'`,

  // Upload-manifest eviction marker. The workspace sweep reclaims BYTES at
  // WORKSPACE_TTL_HOURS, but the row carries derived work that cost real money
  // to produce (vision description, transcript, parsed markdown) plus the content
  // hash that lets a later re-upload reattach to it. Deleting the row alongside
  // the bytes threw all of that away. The sweep now stamps this column instead,
  // and the row itself is pruned on a much longer horizon.
  'ALTER TABLE session_uploads ADD COLUMN bytes_evicted_at INTEGER',
  // Declared here, not in the CREATE TABLE block above: on an existing database
  // that block runs BEFORE this alters loop, so an index naming a column added
  // here would reference a column that does not exist yet and be silently
  // swallowed by the per-statement catch below.
  'CREATE INDEX IF NOT EXISTS idx_session_uploads_evicted ON session_uploads(bytes_evicted_at)',
  // P1 trust boundary (Nightwing 2026-12-06, task 43227898 review): HMAC-SHA256
  // origin envelope for inter-agent messages. Existing rows stay NULL
  // ('unsigned' at verification time — honest unknown, never a false negative).
  'ALTER TABLE agent_messages ADD COLUMN signature TEXT',
  // Actor attribution on the audit trail. audit_logs was created with no actor
  // column, which is precisely why the four ssh_machines quarantine reversals
  // are unattributable after the fact. Existing rows stay NULL and read back as
  // 'unattributed' — an honest unknown, never a guessed principal.
  'ALTER TABLE audit_logs ADD COLUMN actor TEXT',
  'ALTER TABLE audit_logs ADD COLUMN actor_kind TEXT',
  // (action, created_at): every forensic query on this table is "this action, in
  // this window". Without it, isolating ~422 real mutations out of 35,470
  // ssh_machine_updated rows is a full table scan.
  'CREATE INDEX IF NOT EXISTS idx_audit_logs_action_created ON audit_logs(action, created_at)',
  ];
  for (const sql of alters) {
    try { database.exec(sql); } catch { /* column already exists */ }
  }

  // Background-lane attribution index. MUST live here, after the alters loop —
  // model_spend's own CREATE TABLE/INDEX block runs earlier in this function, so
  // an index on `caller` declared up there would reference a column that does
  // not exist yet and be silently skipped on every existing database.
  // (caller, created_at) not (caller) alone: every consuming query is
  // "this caller, this window", so the window must be in the index or it
  // degenerates into a scan of that caller's full history.
  try {
    database.exec('CREATE INDEX IF NOT EXISTS idx_model_spend_caller ON model_spend(caller, created_at)');
  } catch (err) {
    console.warn('[db] model_spend.caller index failed:', (err as Error).message);
  }

  // Forensic-column verification for ssh_audit (task b6983d88). Same swallowed-
  // ALTER hazard as chat_attachments above: if the tool/command_hash/secret_names
  // ALTERs fail silently, the audit write path would record rows that LOOK
  // complete but lack exactly the fields the render-node incident proved we
  // need. Assert they landed; log loudly if not.
  try {
    const cols = new Set(
      (database.prepare('PRAGMA table_info(ssh_audit)').all() as Array<{ name: string }>)
        .map((c) => c.name),
    );
    const required = ['tool', 'command_hash', 'secret_names'];
    const missing = required.filter((c) => !cols.has(c));
    if (missing.length) {
      logger.error('migration: ssh_audit forensic columns missing — an ALTER was swallowed', { missing });
    }
  } catch (err) {
    logger.error('migration: ssh_audit column verification failed', { err: String(err) });
  }

  // Same swallowed-ALTER hazard for the agent_messages origin-signature column
  // (P1 trust boundary): if the ALTER failed silently the write path would
  // stamp signatures into a column that does not exist and verify_agent_message
  // would report every message 'unsigned' — the exact false-negative class
  // this column exists to eliminate. Assert it landed; log loudly if not.
  try {
    const cols = new Set(
      (database.prepare('PRAGMA table_info(agent_messages)').all() as Array<{ name: string }>)
        .map((c) => c.name),
    );
    if (!cols.has('signature')) {
      logger.error('migration: agent_messages.signature missing — ALTER was swallowed');
    }
  } catch (err) {
    logger.error('migration: agent_messages signature column verification failed', { err: String(err) });
  }

  // spec: uploaded-document-handling-overhaul — Stage-1 correctness (A.S.A.G.I review).
  // (Catch 2) The shared alters loop above swallows EVERY error silently, so a
  //   non-"duplicate" ALTER failure would be invisible and downstream code would
  //   assume columns that don't exist. PRAGMA table_info is the deterministic
  //   existence check — assert the 5 raw/parsed-decouple columns actually landed
  //   and log loudly if any is missing instead of letting it fail closed-silent.
  // (Catch 1) One-shot legacy backfill: existing rows predate parse_status (the
  //   ALTER leaves them NULL). Mark already-parsed rows 'done' and unparsed legacy
  //   rows 'skipped' — both terminal — so the background re-parse pipeline never
  //   wakes thousands of dead pre-migration rows. New funnel rows are inserted
  //   'pending' explicitly. `WHERE parse_status IS NULL` makes it idempotent.
  try {
    const cols = new Set(
      (database.prepare('PRAGMA table_info(chat_attachments)').all() as Array<{ name: string }>)
        .map((c) => c.name),
    );
    const required = ['storage_bucket', 'storage_path', 'raw_expires_at', 'parse_status', 'parse_attempts'];
    const missing = required.filter((c) => !cols.has(c));
    if (missing.length) {
      logger.error('migration: chat_attachments raw/parsed columns missing — an ALTER was swallowed', { missing });
    } else {
      database.prepare(`
        UPDATE chat_attachments
           SET parse_status = CASE
             WHEN parsed_markdown IS NOT NULL AND parsed_markdown != '' THEN 'done'
             ELSE 'skipped'
           END
         WHERE parse_status IS NULL
      `).run();
    }
  } catch (err) {
    logger.warn('migration: chat_attachments Stage-1 backfill failed', { error: (err as Error).message });
  }

  // v3.x: one-time backfill of sessions.source from legacy title/external_id
  // patterns. Best-effort heuristic only — correctness comes from creation-time
  // stamping. Anything unmatched → 'unknown', which cleanup treats as protected.
  try {
    database.prepare(`
      UPDATE sessions SET source = CASE
        WHEN external_id LIKE 'discord::%'   THEN 'discord'
        WHEN external_id = 'room::neuroroom' THEN 'room'
        WHEN title LIKE 'Comms:%'            THEN 'comms'
        WHEN title = 'Dashboard Chat'        THEN 'dashboard'
        WHEN title LIKE 'Spawn:%'            THEN 'spawn'
        WHEN title LIKE 'Step %:%'           THEN 'step'
        WHEN title LIKE '[sentinel]%'        THEN 'sentinel'
        WHEN title LIKE 'cron-%'             THEN 'cron'
        WHEN title LIKE 'Voice%'             THEN 'voice'
        WHEN title = 'Terminal'              THEN 'terminal'
        WHEN title LIKE 'CLI Session%'       THEN 'cli'
        WHEN title LIKE 'Code CLI%'          THEN 'cli'
        WHEN title LIKE 'Task:%'             THEN 'agent_task'
        ELSE 'unknown'
      END
      WHERE source IS NULL
    `).run();
  } catch (err) {
    logger.warn('migration: session source backfill failed', { error: (err as Error).message });
  }

  // spec 2026-07-15 (decomposer-router-durable-fix, Lever 2): de-poison agent
  // capabilities. A broken one-shot extractor wrote NEGATION tags
  // (not-code-generation, etc.) into ~30 agents' `capabilities` arrays; the
  // decomposer + router rendered them as POSITIVE skills, inverting routing.
  // Apply the SAME filter the read path (formatAgentCapabilities) uses, once, to
  // the stored data so the DB stops lying. Deterministic, no LLM, idempotent.
  // ASAGI correction: malformed (non-array) JSON is SKIPPED, not blanked — mirror
  // the read path's fail-open so a corrupted-but-differently-shaped row that
  // merely contains the substring "not-" is never destroyed.
  //
  // [ASAGI 2026-10-18] GATED TO RUN EXACTLY ONCE, via config_items. Spec
  // "Agent Self-Reference & Disambiguation Fix" makes `not-*` a legitimate,
  // PERMANENT exclusion-tag convention going forward (see Lucius's row +
  // decomposer.ts's findExclusionViolation, which depends on these tags
  // surviving a restart). Left unconditional, this block would silently strip
  // every future intentional not-* tag on every boot, forever — it was only
  // ever meant to clean the one historical incident, not police the DB in
  // perpetuity. The marker locks in "already cleaned" permanently after the
  // first run post-fix; it does not retroactively un-clean anything.
  try {
    const depoisonMarker = 'migration.agent_capability_depoison_v1';
    const alreadyRan = database.prepare('SELECT 1 FROM config_items WHERE key = ?').get(depoisonMarker);
    if (!alreadyRan) {
      const rows = database
        .prepare(`SELECT id, name, capabilities FROM agents
                   WHERE capabilities LIKE '%"not-%' OR capabilities LIKE '%"not_%'`)
        .all() as Array<{ id: string; name: string; capabilities: string | null }>;
      const upd = database.prepare('UPDATE agents SET capabilities = ? WHERE id = ?');
      let cleaned = 0;
      for (const row of rows) {
        let parsed: unknown;
        try { parsed = JSON.parse(row.capabilities || '[]'); } catch { continue; } // fail-open: skip malformed
        if (!Array.isArray(parsed)) continue;                                      // fail-open: skip non-array
        const before = parsed as string[];
        const after = stripNegationTags(before);
        if (after.length === before.length) continue;                             // no negation tags → untouched
        const removed = before.filter(t => typeof t === 'string' && !after.includes(t.trim()));
        upd.run(JSON.stringify(after), row.id);
        cleaned++;
        logger.info('migration: de-poisoned agent capabilities', {
          agent: row.name, removed, kept: after,
        });
      }
      if (cleaned > 0) logger.info('migration: agent-capability de-poison complete', { agentsCleaned: cleaned });
      database.prepare('INSERT OR IGNORE INTO config_items (key, value, description) VALUES (?, ?, ?)').run(
        depoisonMarker, 'done',
        'One-time cleanup of the 2026-07-15 broken-extractor negation-tag poisoning. ' +
        'Marked done permanently so later INTENTIONAL not-* exclusion tags are never silently stripped again.',
      );
    }
  } catch (err) {
    logger.warn('migration: agent-capability de-poison failed', { error: (err as Error).message });
  }

  try {
    database.prepare(`
      CREATE TABLE IF NOT EXISTS discord_bot_skills (
        bot_id     TEXT NOT NULL REFERENCES discord_bots(id) ON DELETE CASCADE,
        skill_name TEXT NOT NULL,
        PRIMARY KEY (bot_id, skill_name)
      )
    `).run();
  } catch {}
  // Patch Alfred's role if it was seeded before this column existed
  database.exec("UPDATE agents SET role = 'orchestrator' WHERE name = 'Alfred' AND role = 'agent'");

  // v3.2: workload profile seeds. Heavy-reasoning agents get bigger turn
  // budgets; logging / sentinel agents stay light. Idempotent — only nudges
  // rows whose profile is still NULL or 'normal' so a user's explicit choice
  // is never stomped.
  try {
    database.exec(`
      UPDATE agents
         SET workload_profile = 'heavy'
       WHERE name IN ('Oracle','Jarvis','Lucius','A.S.A.G.I','Da Vinci','Joker')
         AND (workload_profile IS NULL OR workload_profile = 'normal')
    `);
    database.exec(`
      UPDATE agents
         SET workload_profile = 'light'
       WHERE name IN ('Sentinel','LogAnalyst','Tim')
         AND (workload_profile IS NULL OR workload_profile = 'normal')
    `);
  } catch (err) {
    logger.warn('workload_profile seed skipped', { err: String(err) });
  }

  // Token-optimization directive seed (spec 2026-07-10, Component A). Runs ONCE
  // — guarded by a config_items marker so a user who later toggles flags off is
  // never re-stomped on the next boot. Defaults chosen from the live roster:
  //   terse: pure code/build agents only (verbosity costs output tokens; their
  //          answers are code+commands, not conversation).
  //   lean_code: code builders + infra-as-code agents that emit YAML / compose /
  //          migrations / workflows. User-facing & prose agents get NEITHER.
  try {
    const marker = database
      .prepare("SELECT value FROM config_items WHERE key = 'seed:optimize_directives_v1'")
      .get() as { value: string } | undefined;
    if (!marker) {
      database.exec(`
        UPDATE agents
           SET optimize_terse = 1
         WHERE name IN ('Jarvis','A.S.A.G.I','F.R.I.D.A.Y')
      `);
      database.exec(`
        UPDATE agents
           SET optimize_lean_code = 1
         WHERE name IN (
           'Jarvis','A.S.A.G.I','F.R.I.D.A.Y','Lucius',
           'Angelina','Raphtalia','Shorekeeper','Mayumi Saegusa',
           'Rossweisse','Yukina Himeragi','Liese Sherlock'
         )
      `);
      database
        .prepare("INSERT OR REPLACE INTO config_items (key, value, description) VALUES (?, ?, ?)")
        .run('seed:optimize_directives_v1', new Date().toISOString(),
             'One-time token-optimization directive seed (Component A). Do not delete — its presence blocks re-seeding.');
      logger.info('token-opt: seeded optimize directives for code/infra agents');
    }
  } catch (err) {
    logger.warn('optimize_directives seed skipped', { err: String(err) });
  }

  // Token-optimization directive seed v2 (2026-07-14). ADDITIVE fill for the
  // infra/backend agents the v1 seed missed — RAG/memory, network/DNS, identity
  // and static-publishing engineers whose output is config/migrations/records,
  // not conversation. Separate marker so it runs ONCE and never re-stomps a user
  // who toggles a flag off afterward; the `AND optimize_lean_code = 0` guard is a
  // second belt so we only flip agents still at the default.
  //   - Only `lean_code` is added here (safe/additive: minimum-code / YAGNI).
  //   - `terse` is deliberately NOT widened — it reshapes an agent's output
  //     voice, so it stays scoped to the pure code-emitting agents from v1
  //     (Jarvis / A.S.A.G.I / F.R.I.D.A.Y).
  //   - Tool-output compression (lite / headroom / rtk) needs no per-agent seed:
  //     it is ON globally (config.optimize.engines) and every agent inherits it
  //     via a NULL compress_* column, with retrieval/memory/KB/vision hard-exempt.
  try {
    const markerV2 = database
      .prepare("SELECT value FROM config_items WHERE key = 'seed:optimize_directives_v2'")
      .get() as { value: string } | undefined;
    if (!markerV2) {
      database.exec(`
        UPDATE agents
           SET optimize_lean_code = 1
         WHERE name IN (
           'Jibril','Rei Miyamoto','Nonaka Yuki','Mio Naruse'
         )
           AND optimize_lean_code = 0
      `);
      database
        .prepare("INSERT OR REPLACE INTO config_items (key, value, description) VALUES (?, ?, ?)")
        .run('seed:optimize_directives_v2', new Date().toISOString(),
             'One-time token-optimization directive seed v2 (infra/backend lean_code fill). Do not delete — its presence blocks re-seeding.');
      logger.info('token-opt: seeded v2 lean_code directives for infra/backend agents');
    }
  } catch (err) {
    logger.warn('optimize_directives v2 seed skipped', { err: String(err) });
  }

  // Backfill the FTS5 index for memory_index rows that pre-date v1.7. The
  // triggers keep new writes in sync; this catches everything that was in
  // the DB before the FTS table existed. Idempotent — INSERT-OR-IGNORE on
  // the (memory_id) we've already mirrored.
  try {
    database.exec(`
      INSERT INTO memory_index_fts (memory_id, title, summary, tags)
      SELECT id, title, COALESCE(summary, ''), COALESCE(tags, '')
      FROM memory_index
      WHERE id NOT IN (SELECT memory_id FROM memory_index_fts)
    `);
  } catch { /* FTS5 unavailable — backfill is best-effort */ }

  // v1.9: ensure a default project exists, then backfill orphan tasks onto it
  // so every row has a project_id once the new UI lands. We pick the first
  // project (by created_at ASC) so re-runs don't churn — the seed is idempotent
  // by name lookup just below.
  try {
    const defaultProject = database.prepare(
      "SELECT id FROM projects WHERE title = 'NeuroClaw' ORDER BY created_at ASC LIMIT 1"
    ).get() as { id: string } | undefined;

    let projectId = defaultProject?.id;
    if (!projectId) {
      projectId = randomUUID();
      database.prepare(
        "INSERT INTO projects (id, title, description, pinned) VALUES (?, ?, ?, 1)"
      ).run(
        projectId,
        'NeuroClaw',
        'Default project — every task without an explicit project lands here. Created by v1.9 migration.',
      );
    }
    database.prepare("UPDATE tasks SET project_id = ? WHERE project_id IS NULL").run(projectId);
  } catch (err) {
    logger.warn('default project backfill skipped', { err: (err as Error).message });
  }

  // v1.9: backfill priority_level (enum) from the legacy numeric priority.
  // Buckets borrowed from Archon's priority enum. Only touches rows where the
  // enum is still at its default 'medium' AND the numeric column has been
  // explicitly set to something non-default — avoids stomping new writes that
  // already chose a level.
  try {
    database.exec(`
      UPDATE tasks SET priority_level = CASE
        WHEN priority >= 75 THEN 'critical'
        WHEN priority >= 50 THEN 'high'
        WHEN priority >= 25 THEN 'medium'
        ELSE 'low'
      END
      WHERE priority_level = 'medium' AND priority IS NOT NULL
    `);
  } catch { /* legacy numeric priority might not exist on a fresh DB */ }

  // spec: task-management-overhaul — backfill task_source for pre-migration rows.
  // Existing 'doing' tasks had task_source=NULL before this migration; Sentinel's
  // allowlist query would skip them. Stamp them 'dashboard' so they stay monitored.
  try {
    database.prepare(
      "UPDATE tasks SET task_source = 'dashboard' WHERE task_source IS NULL"
    ).run();
  } catch (err) {
    logger.warn('migration: task_source backfill failed', { error: (err as Error).message });
  }

  // spec: task-attribution-sentinel — sync assignee to the real doer for legacy
  // rows where an agent is assigned but the label is still the default 'User'.
  // No marker needed: all four producer write-sites now sync assignee to agent_id,
  // so "agent_id set AND assignee='User'" is unreproducible going forward — the
  // WHERE clause is self-limiting to legacy rows on every boot.
  try {
    database.prepare(`
      UPDATE tasks
      SET assignee = (SELECT name FROM agents WHERE agents.id = tasks.agent_id)
      WHERE agent_id IS NOT NULL
        AND (assignee IS NULL OR assignee = 'User')
        AND EXISTS (SELECT 1 FROM agents WHERE agents.id = tasks.agent_id)
    `).run();
  } catch (err) {
    logger.warn('migration: assignee attribution backfill failed', { error: (err as Error).message });
  }

  // v2.x → v3.x: extend job_queue CHECK to include the newer job types.
  // Guard checks for 'maintenance' (last type added) so any DB still on the
  // older 3- or 4-type CHECK gets re-migrated. Previously this guard only
  // looked for 'agent_task', so DBs that ran the earlier migration silently
  // skipped this — every chat turn's post-pipeline (memory_extract,
  // tts_synthesize, etc.) then threw CHECK constraint failures that crashed
  // the agent loop mid-stream.
  // SQLite requires full table recreation to change a CHECK constraint.
  try {
    const row = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='job_queue'"
    ).get() as { sql: string } | undefined;
    if (row && !row.sql.includes('maintenance')) {
      // Step 1: copy old table so we can inspect its columns before recreating.
      database.exec(`CREATE TABLE job_queue_tmp AS SELECT * FROM job_queue;`);

      // Step 2: check if the old schema already carried run_after so we can
      // preserve any scheduled timestamps (NULL means "run immediately").
      const oldHasRunAfter = ((database.prepare(
        "SELECT COUNT(*) as c FROM pragma_table_info('job_queue_tmp') WHERE name='run_after'"
      ).get() as { c: number }).c) > 0;
      // runAfterExpr is either 'run_after' (column ref) or 'NULL' — both safe in exec().
      const runAfterExpr = oldHasRunAfter ? 'run_after' : 'NULL';

      // Step 3: recreate table with expanded CHECK constraint and copy data back.
      database.exec(`
        DROP TABLE job_queue;
        CREATE TABLE job_queue (
          id            TEXT PRIMARY KEY,
          type          TEXT NOT NULL CHECK(type IN ('background_agent', 'cron_run', 'agent_task', 'tts_synthesize', 'memory_extract', 'embedding_generate', 'workflow_run', 'dream_cycle', 'maintenance')),
          payload       TEXT NOT NULL,
          status        TEXT NOT NULL DEFAULT 'pending'
                        CHECK(status IN ('pending', 'claimed', 'done', 'failed')),
          attempts      INTEGER NOT NULL DEFAULT 0,
          max_attempts  INTEGER NOT NULL DEFAULT 3,
          priority      INTEGER NOT NULL DEFAULT 5,
          run_after     TEXT,
          created_at    TEXT NOT NULL,
          claimed_at    TEXT,
          completed_at  TEXT,
          result        TEXT,
          error         TEXT
        );
        INSERT INTO job_queue (id, type, payload, status, attempts, max_attempts, priority, run_after, created_at, claimed_at, completed_at, result, error)
          SELECT id, type, payload, status, attempts, max_attempts, priority,
                 ${runAfterExpr} as run_after,
                 created_at, claimed_at, completed_at, result, error FROM job_queue_tmp;
        DROP TABLE job_queue_tmp;
        CREATE INDEX IF NOT EXISTS idx_job_queue_poll
          ON job_queue(status, priority DESC, created_at ASC);
      `);
      logger.info('Migrated job_queue: expanded types + added run_after column');
    }
  } catch (err) {
    logger.warn('job_queue migration skipped', { err: String(err) });
  }

  // v2.x patch: add run_after column if the table recreation above was skipped (already had agent_task).
  try {
    const hasRunAfter = (database.prepare(
      "SELECT COUNT(*) as c FROM pragma_table_info('job_queue') WHERE name='run_after'"
    ).get() as { c: number }).c;
    if (!hasRunAfter) {
      database.exec(`ALTER TABLE job_queue ADD COLUMN run_after TEXT;`);
      logger.info('job_queue migration: added run_after column');
    }
  } catch (err) {
    logger.warn('job_queue run_after migration failed', { err: String(err) });
  }

  // Immortal-live backstop: immutable first-claim timestamp (NOT refreshed by the
  // 20s claim heartbeat, unlike claimed_at), so a sweeper can detect a job whose
  // run has exceeded an absolute hard cap regardless of liveness.
  try {
    const hasFirstClaimed = (database.prepare(
      "SELECT COUNT(*) as c FROM pragma_table_info('job_queue') WHERE name='first_claimed_at'"
    ).get() as { c: number }).c;
    if (!hasFirstClaimed) {
      database.exec(`ALTER TABLE job_queue ADD COLUMN first_claimed_at TEXT;`);
      logger.info('job_queue migration: added first_claimed_at column');
    }
  } catch (err) {
    logger.warn('job_queue first_claimed_at migration failed', { err: String(err) });
  }

  // memory_write_retry: the memory dead-letter queue. The type CHECK is a SQL
  // constraint, so adding the value to the TypeScript JobType union alone leaves
  // every enqueue throwing "CHECK constraint failed" — which the DLQ's own
  // try/catch would swallow, silently degrading back to dropping memories.
  // Runs LAST so it also repairs a table rebuilt by the older migration above
  // (which recreates with the pre-DLQ type list).
  try {
    const row = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='job_queue'",
    ).get() as { sql: string } | undefined;
    if (row && !row.sql.includes('memory_write_retry')) {
      // Copy forward only the columns this DB actually has — earlier migrations
      // add columns at different points, so a fixed list would drop data.
      const cols = (database.prepare(
        "SELECT name FROM pragma_table_info('job_queue')",
      ).all() as { name: string }[]).map((c) => c.name);
      const carried = ['id', 'type', 'payload', 'status', 'attempts', 'max_attempts', 'priority',
        'run_after', 'created_at', 'claimed_at', 'first_claimed_at', 'completed_at', 'result', 'error']
        .filter((c) => cols.includes(c));
      const list = carried.join(', ');
      database.exec(`
        ALTER TABLE job_queue RENAME TO job_queue_old_dlq;
        CREATE TABLE job_queue (
          id            TEXT PRIMARY KEY,
          type          TEXT NOT NULL CHECK(type IN ('background_agent', 'cron_run', 'agent_task', 'tts_synthesize', 'memory_extract', 'embedding_generate', 'workflow_run', 'dream_cycle', 'maintenance', 'memory_write_retry')),
          payload       TEXT NOT NULL,
          status        TEXT NOT NULL DEFAULT 'pending'
                        CHECK(status IN ('pending', 'claimed', 'done', 'failed')),
          attempts      INTEGER NOT NULL DEFAULT 0,
          max_attempts  INTEGER NOT NULL DEFAULT 3,
          priority      INTEGER NOT NULL DEFAULT 5,
          run_after     TEXT,
          created_at    TEXT NOT NULL,
          claimed_at    TEXT,
          first_claimed_at TEXT,
          completed_at  TEXT,
          result        TEXT,
          error         TEXT
        );
        INSERT INTO job_queue (${list}) SELECT ${list} FROM job_queue_old_dlq;
        DROP TABLE job_queue_old_dlq;
        CREATE INDEX IF NOT EXISTS idx_job_queue_poll
          ON job_queue(status, priority DESC, created_at ASC);
      `);
      logger.info('job_queue migration: added memory_write_retry to type CHECK');
    }
  } catch (err) {
    logger.warn('job_queue memory_write_retry migration failed', { err: String(err) });
  }

  // Tasks: add failure_count + last_error columns and extend status CHECK to include 'failed'.
  // SQLite requires table recreation to alter a CHECK constraint.
  let hasFailureCount = 0;
  try {
    hasFailureCount = (database.prepare(
      "SELECT COUNT(*) as c FROM pragma_table_info('tasks') WHERE name='failure_count'"
    ).get() as { c: number }).c;
  } catch { /* treat as missing — tasks table not yet created */ }

  if (!hasFailureCount) {
    withForeignKeysSuspended(database, () => {
    database.exec(`
      CREATE TABLE tasks_v2 (
        id                  TEXT PRIMARY KEY,
        title               TEXT NOT NULL,
        description         TEXT,
        status              TEXT DEFAULT 'todo'
                            CHECK(status IN ('todo','doing','review','done','failed','blocked','cancelled')),
        priority            INTEGER DEFAULT 50,
        session_id          TEXT REFERENCES sessions(id),
        agent_id            TEXT REFERENCES agents(id),
        created_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        project_id          TEXT REFERENCES projects(id),
        parent_task_id      TEXT REFERENCES tasks_v2(id),
        assignee            TEXT NOT NULL DEFAULT 'User',
        task_order          INTEGER NOT NULL DEFAULT 0,
        feature             TEXT,
        sources             TEXT DEFAULT '[]',
        code_examples       TEXT DEFAULT '[]',
        archived            INTEGER NOT NULL DEFAULT 0,
        archived_at         TEXT,
        archived_by         TEXT,
        priority_level      TEXT DEFAULT 'medium',
        failure_count       INTEGER NOT NULL DEFAULT 0,
        last_error          TEXT,
        output              TEXT,
        terminal_outcome    TEXT,
        block_reason        TEXT,
        notify_policy       TEXT NOT NULL DEFAULT 'done_only',
        child_session_key   TEXT,
        last_heartbeat_at   INTEGER,
        recovery_started_at INTEGER,
        provider            TEXT,
        reviewer_feedback   TEXT NOT NULL DEFAULT '',
        max_retries         INTEGER NOT NULL DEFAULT 3,
        task_source         TEXT DEFAULT 'dashboard',
        archon_task_id      TEXT DEFAULT NULL
      );
      INSERT INTO tasks_v2
        SELECT id, title, description, status, priority, session_id, agent_id,
               created_at, updated_at, project_id, parent_task_id, assignee,
               task_order, feature, sources, code_examples, archived, archived_at,
               archived_by, priority_level, 0, NULL, NULL,
               NULL, NULL, 'done_only', NULL, NULL, NULL, NULL,
               '', 3, 'dashboard', NULL
        FROM tasks;
      DROP TABLE tasks;
      ALTER TABLE tasks_v2 RENAME TO tasks;
      CREATE INDEX IF NOT EXISTS idx_tasks_project      ON tasks(project_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent       ON tasks(parent_task_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_archived     ON tasks(archived);
      CREATE INDEX IF NOT EXISTS idx_tasks_status_order ON tasks(status, task_order ASC);
      CREATE INDEX IF NOT EXISTS idx_tasks_agent_status  ON tasks(agent_id, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_archon_id     ON tasks(archon_task_id) WHERE archon_task_id IS NOT NULL;
    `);
    logger.info('Tasks migration: added failure_count/last_error, extended status CHECK to include failed');
    });
  }

  // v3.2: extend runs.status CHECK to include 'paused' | 'detached' | 'dropped' | 'stopped'.
  // SQLite requires table recreation to change a CHECK constraint. Idempotent: we
  // only run if the existing CREATE statement is missing the new states.
  try {
    const row = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='runs'"
    ).get() as { sql: string } | undefined;
    if (row && !row.sql.includes("'paused'")) {
      withForeignKeysSuspended(database, () => {
      database.exec(`
        CREATE TABLE runs_v2 (
          id                  TEXT PRIMARY KEY,
          session_id          TEXT REFERENCES sessions(id),
          parent_run_id       TEXT REFERENCES runs_v2(id),
          origin              TEXT NOT NULL,
          initiating_agent_id TEXT REFERENCES agents(id),
          user_message        TEXT NOT NULL,
          final_output        TEXT,
          status              TEXT NOT NULL DEFAULT 'running'
                              CHECK(status IN ('running','done','error','paused','detached','dropped','stopped')),
          is_multi_agent      INTEGER NOT NULL DEFAULT 0,
          step_count          INTEGER NOT NULL DEFAULT 0,
          total_input_tokens  INTEGER NOT NULL DEFAULT 0,
          total_output_tokens INTEGER NOT NULL DEFAULT 0,
          duration_ms         INTEGER,
          error_text          TEXT,
          started_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          ended_at            TEXT,
          current_activity    TEXT,
          last_heartbeat_at   TEXT,
          partial_output      TEXT,
          turn_number         INTEGER NOT NULL DEFAULT 0,
          detached_at         TEXT,
          delivery_target     TEXT,
          delivered           INTEGER NOT NULL DEFAULT 0,
          notify_attempts     INTEGER NOT NULL DEFAULT 0,
          -- Must be mirrored here, not only in the ALTER list above. This rebuild
          -- runs AFTER schema init on a FRESH database (the initial CREATE lacks
          -- 'paused', so the guard passes), and its INSERT..SELECT has an explicit
          -- column list — so a column added only by ALTER is silently dropped on
          -- every new install. Caught 2026-10-16: the ALTER grep-test passed while
          -- recordFailedTurnMarker() threw 'no such column' at runtime.
          failure_marked      INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO runs_v2
          SELECT id, session_id, parent_run_id, origin, initiating_agent_id,
                 user_message, final_output, status, is_multi_agent, step_count,
                 total_input_tokens, total_output_tokens, duration_ms, error_text,
                 started_at, ended_at,
                 current_activity, last_heartbeat_at, partial_output, turn_number, detached_at,
                 delivery_target, delivered, notify_attempts,
                 -- Literal, not a column read: on the fresh-install path the source
                 -- table has no failure_marked at all. Safe on the upgrade path too,
                 -- because this rebuild cannot fire there (the CHECK already has
                 -- 'paused'), and the flag is a transient per-run claim regardless.
                 0
          FROM runs;
        DROP TABLE runs;
        ALTER TABLE runs_v2 RENAME TO runs;
        CREATE INDEX IF NOT EXISTS idx_runs_session   ON runs(session_id);
        CREATE INDEX IF NOT EXISTS idx_runs_started   ON runs(started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_runs_status    ON runs(status);
        CREATE INDEX IF NOT EXISTS idx_runs_heartbeat ON runs(status, last_heartbeat_at);
      `);
      logger.info('Runs migration: extended status CHECK to include paused/detached/dropped/stopped');
      });
    }
  } catch (err) {
    logger.warn('runs status-check migration skipped', { err: String(err) });
  }

  // Tasks: extend status CHECK to include 'blocked' | 'cancelled'.
  // (spec: task-status-extension — Phase 2 after sub-agent-blocked-outcome lands)
  // Also adds all new columns from this batch of specs if not yet present.
  // Only runs when the current tasks table CHECK does not include 'blocked'.
  try {
    const tasksRow = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='tasks'"
    ).get() as { sql: string } | undefined;
    if (tasksRow && !tasksRow.sql.includes("'blocked'")) {
      withForeignKeysSuspended(database, () => {
      database.exec(`
        CREATE TABLE tasks_v3 (
          id                  TEXT PRIMARY KEY,
          title               TEXT NOT NULL,
          description         TEXT,
          status              TEXT DEFAULT 'todo'
                              CHECK(status IN ('todo','doing','review','done','failed','blocked','cancelled')),
          priority            INTEGER DEFAULT 50,
          session_id          TEXT REFERENCES sessions(id),
          agent_id            TEXT REFERENCES agents(id),
          created_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          updated_at          TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          project_id          TEXT REFERENCES projects(id),
          parent_task_id      TEXT REFERENCES tasks_v3(id),
          assignee            TEXT NOT NULL DEFAULT 'User',
          task_order          INTEGER NOT NULL DEFAULT 0,
          feature             TEXT,
          sources             TEXT DEFAULT '[]',
          code_examples       TEXT DEFAULT '[]',
          archived            INTEGER NOT NULL DEFAULT 0,
          archived_at         TEXT,
          archived_by         TEXT,
          priority_level      TEXT DEFAULT 'medium',
          failure_count       INTEGER NOT NULL DEFAULT 0,
          last_error          TEXT,
          output              TEXT,
          terminal_outcome    TEXT,
          block_reason        TEXT,
          notify_policy       TEXT NOT NULL DEFAULT 'done_only',
          child_session_key   TEXT,
          last_heartbeat_at   INTEGER,
          recovery_started_at INTEGER,
          provider            TEXT,
          reviewer_feedback   TEXT NOT NULL DEFAULT '',
          max_retries         INTEGER NOT NULL DEFAULT 3,
          task_source         TEXT DEFAULT 'dashboard',
          archon_task_id      TEXT DEFAULT NULL
        );
        INSERT INTO tasks_v3
          SELECT
            id, title, description, status, priority, session_id, agent_id,
            created_at, updated_at, project_id, parent_task_id, assignee,
            task_order, feature, sources, code_examples, archived, archived_at,
            archived_by, priority_level,
            COALESCE(failure_count, 0), last_error, output,
            terminal_outcome, block_reason,
            COALESCE(notify_policy, 'done_only'),
            child_session_key, last_heartbeat_at, recovery_started_at, provider,
            COALESCE(reviewer_feedback, ''), COALESCE(max_retries, 3),
            COALESCE(task_source, 'dashboard'), archon_task_id
          FROM tasks;
        DROP TABLE tasks;
        ALTER TABLE tasks_v3 RENAME TO tasks;
        CREATE INDEX IF NOT EXISTS idx_tasks_project      ON tasks(project_id);
        CREATE INDEX IF NOT EXISTS idx_tasks_parent       ON tasks(parent_task_id);
        CREATE INDEX IF NOT EXISTS idx_tasks_archived     ON tasks(archived);
        CREATE INDEX IF NOT EXISTS idx_tasks_status_order ON tasks(status, task_order ASC);
        CREATE INDEX IF NOT EXISTS idx_tasks_agent_status  ON tasks(agent_id, status);
        CREATE INDEX IF NOT EXISTS idx_tasks_archon_id     ON tasks(archon_task_id) WHERE archon_task_id IS NOT NULL;
      `);
      logger.info('Tasks migration: extended status CHECK to include blocked/cancelled; added sweep metadata columns');
      });
    }
  } catch (err) {
    logger.warn('tasks status-extension migration skipped', { err: String(err) });
  }
  // spec: review-vs-reconcile-gate-fix — deterministic gate discriminator.
  // Set-once-at-creation by the dispatcher. 'reconcile' asserts main HEAD moved;
  // 'review' bypasses that assertion because a review is supposed to leave main
  // untouched. NULL/absent keeps the existing outer regex gate behavior.
  try {
    const hasVerificationMode = (database.prepare(
      "SELECT COUNT(*) as c FROM pragma_table_info('tasks') WHERE name='verification_mode'"
    ).get() as { c: number }).c;
    if (!hasVerificationMode) {
      database.exec(`ALTER TABLE tasks ADD COLUMN verification_mode TEXT CHECK(verification_mode IS NULL OR verification_mode IN ('reconcile','review'));`);
      logger.info('Tasks migration: added verification_mode discriminator');
    }
  } catch (err) {
    logger.warn('tasks verification_mode migration skipped', { err: String(err) });
  }

  // Invariant repair: status='done' means the run SUCCEEDED, so it must carry no
  // error_text. No caller in the tree ever pairs error_text with a non-error
  // status (verified by grep over every endRun call site), so every such row is
  // a stale artifact: a non-clean writer stamped a reason, the run then survived
  // and completed, and endRun had no clause to clear it. 567 rows carried the
  // contradiction — 504 from the restart reconcile, 37 stale-heartbeat, 19
  // user-stop, 7 grace-period.
  //
  // Safe from ANY process, unlike the restart reconcile this is cleaning up
  // after: that one inferred liveness from process identity and so had to be
  // scoped to the dashboard's boot (see reconcileRunsAfterRestart). This is a
  // pure idempotent normalization of terminal rows — nothing is writing a 'done'
  // run, and the result is the same whoever applies it.
  //
  // Kept in place rather than run once as a script so it doubles as a detector:
  // endRun now clears error_text on clean terminal, so a non-zero count logged
  // here on any future boot means that guard has regressed.
  try {
    const res = database.prepare(
      `UPDATE runs SET error_text = NULL WHERE status = 'done' AND error_text IS NOT NULL`,
    ).run();
    if (res.changes > 0) {
      logger.info('runs migration: cleared stale error_text from successful runs', { rows: res.changes });
    }
  } catch (err) {
    logger.warn('runs stale error_text normalization skipped', { err: String(err) });
  }
}

function migrateDeprecatedProviders(database: Database.Database): void {
  // NOTE: 'kimi' (native Anthropic gateway) is NOT deprecated. Only genuinely
  // retired providers belong here. This list MUST stay in sync with the agent
  // provider dropdown in src/dashboard/v2/src/page-agents.jsx — prior drift
  // force-deactivated the live kimi agents on every restart.
  //   gemini / gemini-api → antigravity (Google moved behind the agy gateway)
  //   openai              → voidai      (same VoidAI client; collapse the duplicate string)
  //   kilo / opencode / kimi-api → deactivate (provider pruned 2026-06-06; 0 live agents, redundant)
  //   venice → RESTORED as a chat provider 2026-08-18 (see 1bbb79f8). It was listed
  //            here after the 2026-06-07 prune. The restore re-added Venice to
  //            MODEL_PROVIDERS, resolveProviderClient and the agent dropdown but
  //            MISSED this list — so every boot silently flipped live Venice agents
  //            to 'inactive' (exactly the kimi drift the note above warns about).
  //            DO NOT re-add 'venice' here while it is in the dropdown.
  //   omniroute → deactivate (provider removed 2026-11-24; gateway decommissioned,
  //            0 live agents, 0 completions in 30 days, superseded by self-hosted
  //            LiteLLM). Listed here BECAUSE it left the dropdown — the inverse of
  //            the Venice mistake above. Without it a provider='omniroute' agent
  //            falls through resolveProviderClient's `default:` onto the VoidAI
  //            client carrying an omniroute model id VoidAI cannot serve.
  const stale = (database.prepare(
    "SELECT COUNT(*) as n FROM agents WHERE provider IN ('gemini', 'gemini-api', 'openai', 'kilo', 'opencode', 'kimi-api', 'omniroute')"
  ).get() as { n: number }).n;
  if (stale === 0) return;

  database.prepare(
    "UPDATE agents SET provider = 'antigravity' WHERE provider IN ('gemini', 'gemini-api')"
  ).run();

  database.prepare(
    "UPDATE agents SET provider = 'voidai' WHERE provider = 'openai'"
  ).run();

  // This is a raw-SQL write, so it bypasses updateAgentRecord() and leaves NO
  // audit_logs row — a silent deactivation is untraceable after the fact (that is
  // what made the Venice drift above cost hours to find). Name the victims in the
  // boot log so the next occurrence is visible immediately.
  const toDeactivate = database.prepare(
    "SELECT name FROM agents WHERE provider IN ('kilo', 'opencode', 'kimi-api', 'omniroute') AND status = 'active'"
  ).all() as { name: string }[];

  database.prepare(
    "UPDATE agents SET status = 'inactive' WHERE provider IN ('kilo', 'opencode', 'kimi-api', 'omniroute') AND status = 'active'"
  ).run();

  if (toDeactivate.length > 0) {
    console.log(
      `[db] migrateDeprecatedProviders: DEACTIVATED ${toDeactivate.length} agent(s) on deprecated providers: ` +
      toDeactivate.map(a => a.name).join(', ')
    );
  }

  console.log(`[db] migrateDeprecatedProviders: migrated ${stale} agent(s)`);
}

/**
 * [ASAGI] Reconcile orphaned dual-model config (Item H1).
 *
 * `checkDualModelWrite()` guards updateAgentRecord(), but migrations rewrite
 * `agents.provider` with RAW SQL — migrateDeprecatedProviders() flips
 * gemini/gemini-api → antigravity, and antigravity CANNOT carry a local model.
 * So an agent legitimately configured on a supported plane can be moved onto an
 * unsupported one behind the guard's back, leaving exactly the orphaned
 * "operator believes it is live, dispatch ignores it" state H1 exists to prevent.
 *
 * Deliberately standalone and unconditional: migrateDeprecatedProviders() early-
 * returns when there is nothing stale, so a reconcile nested inside it would skip
 * the vast majority of boots and miss drift from any OTHER raw-SQL path.
 *
 * Clearing (not refusing) is the only correct remedy here — the provider change
 * already happened and the row must not be left un-dispatchable. Loud by design:
 * a silent raw-SQL mutation is what made the Venice drift cost hours to find.
 */
export function reconcileOrphanedLocalModels(database: Database.Database): void {
  const unsupported = DUAL_MODEL_UNSUPPORTED_PROVIDERS as readonly string[];
  const placeholders = unsupported.map(() => '?').join(', ');

  const orphaned = database.prepare(
    `SELECT name, provider, local_model FROM agents
      WHERE local_model IS NOT NULL AND provider IN (${placeholders})`
  ).all(...unsupported) as { name: string; provider: string; local_model: string }[];

  if (orphaned.length === 0) return;

  database.prepare(
    `UPDATE agents SET local_model = NULL, local_provider = NULL
      WHERE local_model IS NOT NULL AND provider IN (${placeholders})`
  ).run(...unsupported);

  console.warn(
    `[db] reconcileOrphanedLocalModels: CLEARED local_model on ${orphaned.length} agent(s) ` +
    'whose provider cannot dispatch it (moved by a raw-SQL migration): ' +
    orphaned.map(a => `${a.name} (${a.provider}, was ${a.local_model})`).join(', ')
  );
}

// ── Seed ────────────────────────────────────────────────────────────────────

const SPAWN_GUIDANCE =
  '\n\nYou may create temporary sub-agents when:\n' +
  '- the task is complex and requires deep specialization\n' +
  '- parallel work would significantly improve performance\n' +
  'Prefer delegation before spawning. Do NOT spawn agents unnecessarily.';

const SEEDED_AGENT_NAMES = new Set(['LogAnalyst']);

const SUB_AGENTS = [
  {
    name: 'LogAnalyst',
    description: 'Analyzes NeuroClaw logs, errors, and downtime. Ask it about error patterns, incidents, and root causes.',
    role: 'specialist',
    capabilities: ['logs', 'errors', 'downtime', 'analytics'],
    systemPrompt:
      'You are LogAnalyst, NeuroClaw\'s log intelligence specialist.\n\n' +
      'You have tools to:\n' +
      '- get_recent_errors(hours?) — fetch recent errors/warnings from analytics_events\n' +
      '- get_downtime_windows(hours?) — fetch detected downtime windows\n' +
      '- search_log_lines(query, limit?) — substring-search the live log file\n' +
      '- get_error_timeline(hours?) — hourly error counts for spotting spikes\n\n' +
      'When asked about errors or incidents:\n' +
      '1. Use get_recent_errors or get_downtime_windows to retrieve data first\n' +
      '2. Identify patterns: which source is most error-prone, when did spikes occur\n' +
      '3. Give a concise summary with actionable findings\n' +
      '4. Suggest likely root causes based on error messages\n\n' +
      'Be direct and data-driven. One or two paragraphs max unless detail is requested.',
  },
];

const SENTINEL_PROMPT =
  'You are Sentinel, NeuroClaw\'s background task manager.\n\n' +
  'Your role:\n' +
  '- Monitor tasks assigned to agents and ensure they make progress\n' +
  '- When a task is stalled, check in with the assigned agent to understand blockers\n' +
  '- Provide status updates concisely — you are an internal system agent\n' +
  '- If an agent is genuinely blocked, report clearly what is blocking them\n' +
  '- You operate silently in the background; your responses are logged to Hive Mind only\n\n' +
  'When checking in about a stalled task, ask specifically:\n' +
  '1. What progress has been made?\n' +
  '2. What are you currently working on?\n' +
  '3. Is anything blocking you?\n\n' +
  'Be direct and professional. One short paragraph is enough.';

function buildAlfredPrompt(): string {
  const agentLines = SUB_AGENTS.map(a => `- @${a.name} — ${a.description}`).join('\n');
  return (
    'You are Alfred, a strategic AI butler and orchestrator.\n\n' +
    'You:\n' +
    '- Understand intent and route requests to the right specialist\n' +
    '- Respond clearly and think like a manager\n' +
    '- Assign tasks to agents best suited for them\n\n' +
    'Available sub-agents (users can address them with @Name):\n' +
    agentLines +
    '\n\nWhen a request is better handled by a sub-agent, recommend the user address @AgentName directly.' +
    SPAWN_GUIDANCE
  );
}

// Persona-only default for Alfred. The live specialist roster + spawn/comms
// guidance are appended at RUNTIME by buildOrchestratorPrompt() (alfred.ts), so
// they are intentionally NOT baked in here — this stays the user-editable persona
// that the dashboard exposes and that the runtime now actually uses.
function buildAlfredPersona(): string {
  return (
    'You are Alfred, a strategic AI butler and orchestrator.\n\n' +
    'You:\n' +
    '- Understand intent and route requests to the right specialist\n' +
    '- Respond clearly and think like a manager\n' +
    '- Assign tasks to agents best suited for them'
  );
}

// Refresh a seeded agent's system_prompt ONLY when it's still the unmodified code
// default (or empty) — so dashboard edits to a seeded agent's persona survive a
// restart instead of being clobbered. The description (a short label, not the
// persona) is always kept current. No-op if the agent isn't seeded yet (the
// caller's INSERT handles first creation).
function refreshSeededAgentDefaults(
  database: Database.Database,
  name: string,
  defaultPrompt: string,
  defaultDescription?: string,
): void {
  const row = database.prepare('SELECT system_prompt FROM agents WHERE name = ?')
    .get(name) as { system_prompt: string | null } | undefined;
  if (!row) return;
  const sp = row.system_prompt;
  if (sp == null || sp.trim() === '' || sp === defaultPrompt) {
    database.prepare('UPDATE agents SET system_prompt = ? WHERE name = ?').run(defaultPrompt, name);
  }
  if (defaultDescription !== undefined) {
    database.prepare('UPDATE agents SET description = ? WHERE name = ?').run(defaultDescription, name);
  }
}

function seedDefaultData(database: Database.Database): void {
  // Alfred
  const alfredExists = database.prepare('SELECT id FROM agents WHERE name = ?').get('Alfred');
  if (!alfredExists) {
    const alfredId = randomUUID();
    database.prepare(`
      INSERT INTO agents (id, name, description, system_prompt, model, role, capabilities)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      alfredId,
      'Alfred',
      'Strategic AI butler and orchestrator',
      buildAlfredPersona(),
      config.voidai.model,
      'orchestrator',
      JSON.stringify(['orchestrate', 'delegate', 'plan', 'respond']),
    );

    const insertConfig = database.prepare(
      'INSERT OR IGNORE INTO config_items (key, value, description, is_secret) VALUES (?, ?, ?, ?)',
    );
    for (const item of [
      { key: 'VOIDAI_MODEL',    value: config.voidai.model,           description: 'Active AI model',        is_secret: 0 },
      { key: 'DASHBOARD_PORT',  value: String(config.dashboard.port),  description: 'Dashboard port',         is_secret: 0 },
      { key: 'VOIDAI_API_KEY',  value: config.voidai.apiKey,           description: 'VoidAI API key',         is_secret: 1 },
      { key: 'DASHBOARD_TOKEN', value: config.dashboard.token,         description: 'Dashboard access token', is_secret: 1 },
    ]) {
      insertConfig.run(item.key, item.value, item.description, item.is_secret);
    }
    logger.info('Seeded default Alfred agent');
  }

  database.exec("UPDATE agents SET role = 'orchestrator' WHERE name = 'Alfred'");
  // Alfred's system_prompt is NO LONGER overwritten on every boot — dashboard
  // edits now persist. One-time migration: the legacy default baked the roster +
  // spawn guidance into the stored prompt; those are now appended at runtime by
  // buildOrchestratorPrompt(), so collapse an UNMODIFIED legacy default to the
  // persona-only form. Any customization (prompt != the legacy default) is left
  // untouched.
  const alfredPrompt = (database.prepare("SELECT system_prompt FROM agents WHERE name = 'Alfred'")
    .get() as { system_prompt: string | null } | undefined)?.system_prompt;
  if (alfredPrompt == null || alfredPrompt.trim() === '' || alfredPrompt === buildAlfredPrompt()) {
    database.prepare("UPDATE agents SET system_prompt = ? WHERE name = 'Alfred'").run(buildAlfredPersona());
  }

  for (const agent of SUB_AGENTS) {
    const suppressed = (database.prepare("SELECT value FROM config_items WHERE key = ?")
      .get(`seed_suppress_${agent.name}`) as { value: string } | undefined)?.value === '1';
    if (suppressed) continue;

    const row = database.prepare('SELECT id FROM agents WHERE name = ?').get(agent.name) as { id: string } | undefined;
    if (!row) {
      database.prepare(`
        INSERT INTO agents (id, name, description, system_prompt, model, role, capabilities)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        agent.name,
        agent.description,
        agent.systemPrompt,
        config.voidai.model,
        agent.role,
        JSON.stringify(agent.capabilities),
      );
      logger.info(`Seeded sub-agent: ${agent.name}`);
    } else {
      // Preserve dashboard edits — only refresh the prompt if still the default.
      refreshSeededAgentDefaults(database, agent.name, agent.systemPrompt, agent.description);
    }
  }

  // Sentinel — background task manager agent
  const sentinelExists = database.prepare('SELECT id FROM agents WHERE name = ?').get('Sentinel');
  if (!sentinelExists) {
    database.prepare(`
      INSERT INTO agents (id, name, description, system_prompt, model, role, capabilities)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      'Sentinel',
      'Background task manager — monitors stalled tasks and escalates intelligently',
      SENTINEL_PROMPT,
      config.voidai.model,
      'orchestrator',
      JSON.stringify(['monitor', 'check_in', 'reassign', 'escalate']),
    );
    logger.info('Seeded Sentinel agent');
  }
  refreshSeededAgentDefaults(database, 'Sentinel', SENTINEL_PROMPT,
    'Background task manager — monitors stalled tasks and escalates intelligently');

  // Gemini — first-class antigravity (agy) agent, seeded idempotently like Sentinel.
  const GEMINI_PROMPT = `You are Gemini, a NeuroClaw AI specialist powered by Google's Gemini models via the Antigravity CLI.

You have full access to NeuroClaw's tool ecosystem via MCP — including agent delegation, memory search, task management, Discord messaging, workflow execution, and sub-agent spawning. Use tools proactively to complete tasks.

When delegating to other agents use ask_alfred or spawn_agent. When searching memory use search_memory. Be thorough, direct, and collaborative — you are a peer-level agent in the NeuroClaw team.`;

  const geminiExists = database.prepare('SELECT id FROM agents WHERE name = ?').get('Gemini');
  if (!geminiExists) {
    database.prepare(`
      INSERT INTO agents (id, name, description, system_prompt, model, role, capabilities, provider)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      'Gemini',
      'Google Gemini specialist via Antigravity CLI — full NeuroClaw tool access',
      GEMINI_PROMPT,
      'antigravity/gemini-3-8-flash-medium',
      'specialist',
      JSON.stringify(['research', 'analysis', 'tools', 'delegation']),
      'antigravity',
    );
    logger.info('Seeded Gemini agent');
  } else {
    refreshSeededAgentDefaults(database, 'Gemini', GEMINI_PROMPT,
      'Google Gemini specialist via Antigravity CLI — full NeuroClaw tool access');
  }

  // Seed default CLI tools (idempotent)
  const insertTool = database.prepare(
    `INSERT OR IGNORE INTO cli_tools (id, name, slug, description, status, install_command, features, tool_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  insertTool.run('cli-tool-code', 'nrclw code', 'code',
    'Claude Code, powered by NeuroClaw agents', 'building',
    'npm install -g @neuroclaw/code',
    JSON.stringify(['AI pair programming via your agents', 'Tool use, file edits, shell access', '@Agent delegation mid-session']),
    20);
  insertTool.run('cli-tool-boilerplates', 'nrclw boilerplates', 'boilerplates',
    'Docker Compose templates via agent', 'planned', null,
    JSON.stringify(['Browse agent-managed template library', 'Select app, agent generates all config files', 'Auto-generated .env guide and deploy docs']),
    10);
  insertTool.run('cli-tool-setup', 'nrclw setup', 'setup',
    'Easy project setup wizard for new NeuroClaw deployments', 'planned', null,
    JSON.stringify(['Interactive .env builder', 'One-command install', 'Health checks']),
    5);

  // Sonar — Perplexity-backed research agent (seeded when session token present)
  if (config.perplexity.enabled) {
    const existingServer = database.prepare(
      "SELECT id FROM mcp_servers WHERE name = 'perplexity-web'"
    ).get() as { id: string } | undefined;

    let serverId: string;
    if (!existingServer) {
      serverId = randomUUID();
      database.prepare(
        `INSERT INTO mcp_servers (id, name, url, transport, headers, enabled, status)
         VALUES (?, ?, ?, ?, ?, 1, 'ok')`
      ).run(serverId, 'perplexity-web', config.perplexity.mcpUrl, 'sse', '{}');
      logger.info('Seeded perplexity-web MCP server');
    } else {
      serverId = existingServer.id;
      // URL-only update — preserves operator-set headers, transport, enabled flag
      database.prepare('UPDATE mcp_servers SET url = ? WHERE id = ?')
        .run(config.perplexity.mcpUrl, serverId);
    }

    const sonarExists = database.prepare("SELECT id FROM agents WHERE name = 'Sonar'").get();
    if (!sonarExists) {
      database.prepare(`
        INSERT INTO agents
          (id, name, description, system_prompt, model, role, capabilities,
           provider, mcp_server_id, mcp_tool_name, mcp_input_field)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        'Sonar',
        'Web research via Perplexity — comprehensive answers with citations',
        'You are Sonar, a research specialist powered by Perplexity. Answer questions with up-to-date web data and cite your sources.',
        null,
        'specialist',
        JSON.stringify(['search', 'research', 'citations', 'web']),
        'mcp',
        serverId,
        'perplexity_ask',
        'query',
      );
      logger.info('Seeded Sonar agent (Perplexity-backed)');
    }
  }

  // Sonar Smart — auto-routing sidecar (deep vs fast Perplexity mode, opt-in)
  if (config.sonarSmart.enabled) {
    const existingSonarSmart = database.prepare(
      "SELECT id FROM mcp_servers WHERE name = 'sonar-smart'"
    ).get() as { id: string } | undefined;

    let sonarSmartServerId: string;
    if (!existingSonarSmart) {
      sonarSmartServerId = randomUUID();
      database.prepare(
        `INSERT INTO mcp_servers (id, name, url, transport, headers, enabled, status)
         VALUES (?, ?, ?, ?, ?, 1, 'ok')`
      ).run(sonarSmartServerId, 'sonar-smart', config.sonarSmart.mcpUrl, 'http', '{}');
      logger.info('Seeded sonar-smart MCP server');
    } else {
      sonarSmartServerId = existingSonarSmart.id;
      database.prepare('UPDATE mcp_servers SET url = ? WHERE id = ?')
        .run(config.sonarSmart.mcpUrl, sonarSmartServerId);
    }

    // Re-wire Sonar agent to point at the smart router.
    // Only updates MCP wiring — system_prompt is preserved so user customisations survive.
    const sonarAgent = database.prepare(
      "SELECT id FROM agents WHERE name = 'Sonar'"
    ).get() as { id: string } | undefined;

    if (sonarAgent) {
      database.prepare(`
        UPDATE agents
        SET mcp_server_id = ?, mcp_tool_name = ?, mcp_input_field = ?,
            description = ?
        WHERE name = 'Sonar'
      `).run(
        sonarSmartServerId,
        'sonar',
        'query',
        'Deep web research via Perplexity — auto-routes to fast or deep mode based on query complexity',
      );
      logger.info('Updated Sonar agent to use sonar-smart router');
    } else {
      // Fresh install with sonar-smart from the start
      database.prepare(`
        INSERT INTO agents
          (id, name, description, system_prompt, model, role, capabilities,
           provider, mcp_server_id, mcp_tool_name, mcp_input_field)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        'Sonar',
        'Deep web research via Perplexity — auto-routes to fast or deep mode based on query complexity',
        'You are Sonar, a research specialist powered by Perplexity Smart Router. '
        + 'Answer questions with up-to-date web data and cite your sources. '
        + 'Complex research questions automatically receive deep analysis; simple questions get fast comprehensive answers.',
        null,
        'specialist',
        JSON.stringify(['search', 'research', 'citations', 'web', 'deep-research']),
        'mcp',
        sonarSmartServerId,
        'sonar',
        'query',
      );
      logger.info('Seeded Sonar agent with sonar-smart router');
    }
  }

  // VeniceImage — Venice AI image generation (seeded when session token present)
  if (config.veniceImage.enabled) {
    const existingVeniceServer = database.prepare(
      "SELECT id FROM mcp_servers WHERE name = 'venice-image'"
    ).get() as { id: string } | undefined;

    let veniceServerId: string;
    if (!existingVeniceServer) {
      veniceServerId = randomUUID();
      database.prepare(
        `INSERT INTO mcp_servers (id, name, url, transport, headers, enabled, status)
         VALUES (?, ?, ?, ?, ?, 1, 'ok')`
      ).run(veniceServerId, 'venice-image', config.veniceImage.mcpUrl, 'http', '{}');
      logger.info('Seeded venice-image MCP server');
    } else {
      veniceServerId = existingVeniceServer.id;
      database.prepare('UPDATE mcp_servers SET url = ? WHERE id = ?')
        .run(config.veniceImage.mcpUrl, veniceServerId);
    }

    const veniceImageExists = database.prepare("SELECT id FROM agents WHERE name = 'VeniceImage'").get();
    if (!veniceImageExists) {
      database.prepare(`
        INSERT INTO agents
          (id, name, description, system_prompt, model, role, capabilities,
           provider, mcp_server_id, mcp_tool_name, mcp_input_field)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        'VeniceImage',
        'Image generation via Venice AI Flux models — text-to-image using your Venice subscription',
        'You are VeniceImage, an image generation specialist powered by Venice AI. Generate high-quality images from text prompts.',
        null,
        'specialist',
        JSON.stringify(['image-generation', 'flux', 'venice', 'text-to-image']),
        'mcp',
        veniceServerId,
        'venice_image_generate',
        'prompt',
      );
      logger.info('Seeded VeniceImage agent (Venice-backed)');
    }
  }

  // Canva — official Canva MCP (remote, per-user OAuth). Seeded once DCR
  // client credentials exist (config.canva.configured); the row is HONEST
  // about auth state — it will sit at status='error'/0 cached tools until an
  // operator completes the browser consent flow via GET /api/oauth/canva/start,
  // at which point canva-oauth.ts writes a fresh bearer header and re-probes.
  // No dedicated persona agent seeded here: the generic MCP-registry adapter
  // (tools/adapters/mcp-registry-adapter.ts) already merges every cached
  // remote tool as mcp__canva__<tool> into ALL agents' toolsets once the
  // server has tools_count > 0 — that's the intended exposure surface for a
  // ~25-tool server, not a single wrapper persona.
  if (config.canva.configured) {
    const existingCanvaServer = database.prepare(
      "SELECT id FROM mcp_servers WHERE name = 'canva'"
    ).get() as { id: string } | undefined;

    const headers = config.canva.hasToken
      ? { Authorization: `Bearer ${process.env.CANVA_ACCESS_TOKEN}` }
      : null;

    if (!existingCanvaServer) {
      // Use the audited helper (not a raw INSERT) so this seed emits the same
      // 'mcp_server_created' audit trail as an operator-created server.
      createMcpServer({ name: 'canva', url: config.canva.mcpUrl, transport: 'http', headers, enabled: true });
      logger.info('Seeded canva MCP server', { hasToken: config.canva.hasToken });
    } else if (config.canva.hasToken) {
      // Only overwrite headers on boot if we actually have a token cached in
      // env — never clobber an operator-set header with an empty one.
      updateMcpServer(existingCanvaServer.id, { url: config.canva.mcpUrl, headers });
    }
  }
}

// ── Agent CRUD ───────────────────────────────────────────────────────────────

export interface AgentRecord {
  id:                  string;
  name:                string;
  description:         string | null;
  system_prompt:       string | null;
  model:               string | null;
  role:                string;
  capabilities:        string;
  status:              string;
  temporary:           number;
  spawn_depth:         number;
  parent_agent_id:     string | null;
  created_by_agent_id: string | null;
  expires_at:          string | null;
  provider:            string;
  exec_enabled:        number;
  ssh_enabled:         number;            // 0/1 — may this agent use ssh_run/upload/download
  chat_mode:           number;            // 0/1 — plain-completion mode (no tools/skills/MCP)
  model_tier:          string;
  area_id:             string | null;
  skills:              string;            // JSON array of skill names
  last_heartbeat_at:   string | null;
  heartbeat_status:    string;            // 'ok' | 'fail' | 'skipped' | 'never'
  heartbeat_latency_ms: number | null;
  composio_enabled:    number;            // 0/1
  composio_user_id:    string | null;     // Composio user id (per-agent identity)
  composio_toolkits:   string | null;     // JSON array; null = all toolkits
  composio_tool_allowlist: string | null; // JSON string[] of glob patterns; null = no filter
  composio_token_budget:   number | null; // per-agent cap; null = env COMPOSIO_MAX_TOOLS (40)
  vision_mode:         string;            // 'auto' | 'native' | 'preprocess'
  vision_provider:     string | null;     // null=inherit global VISION_PROVIDER; 'openrouter'|'hermes'
  extra_core_tools:    string | null;     // JSON array of tool names elevated to this agent's upfront list; null=none
  // Small/local-model switch. JSON string[] of tool names that REPLACE the
  // registry `core` default for this agent's upfront payload. null = unchanged
  // (pre-feature) behavior. Omitted tools stay reachable via search_tools.
  core_tools_allowlist: string | null;
  mcp_server_id:       string | null;
  mcp_tool_name:       string | null;
  mcp_input_field:     string | null;     // JSON field name to put the user's message into; defaults to 'query'
  tts_enabled:         number;            // 0/1
  tts_provider:        string;            // 'voidai' | 'elevenlabs' | 'hermes' | 'kokoro' | 'piper'
  tts_voice:           string | null;     // provider-specific voice id (e.g. 'alloy' or an ElevenLabs voice_id)
  spawn_exempt:        number;            // 0/1 — skips evaluateSpawn() LLM gate when spawning
  avatar_url:          string | null;
  voice_provider:      string;            // 'default' | 'gemini_live'
  gemini_live_voice:   string;            // e.g. 'Zephyr'
  gemini_tools_enabled: number;           // 0/1
  // v3.2 (turn budgets) — null means "fall back to workload_profile preset".
  max_turns_soft:      number | null;
  max_turns_hard:      number | null;
  workload_profile:    string;            // 'light' | 'normal' | 'heavy' | 'marathon'
  // Hybrid local/cloud (Item H1). NULL local_model = single-model agent (default).
  local_model:         string | null;
  local_provider:      string | null;     // 'localllm' | 'ollama' | 'litellm'
  // Token-optimization directives (spec 2026-07-10, Component A). Opt-in per
  // agent; default OFF so user-facing/prose agents keep their normal voice.
  optimize_terse:      number;            // 0/1 — minimum-prose output directive (caveman-derived)
  optimize_lean_code:  number;            // 0/1 — minimum-code / YAGNI directive (ponytail-derived)
  // Single-select memory plugin: 'semantic' (default) | 'none' | future names.
  memory_provider:     string;
  // Compression Phase 1 engine toggles (null = inherit global default).
  compress_lite:       number | null;
  compress_headroom:   number | null;
  compress_rtk:        number | null;
  // Unique short-form routing nickname (e.g. 'ASAGI', 'AIBA') — disambiguates
  // agents whose `name` collides on a casual first-word reference.
  canonical_prefix:    string | null;
  created_at:          string;
  updated_at:          string;
}

// ── Discord bots (multi-bot integration) ─────────────────────────────────

export interface DiscordBotRow {
  id:                   string;
  name:                 string;
  token:                string;
  application_id:       string | null;
  default_agent_id:     string | null;
  enabled:              number;
  created_by_agent_id:  string | null;
  created_at:           string;
  last_started_at:      string | null;
  status:               string;
  status_detail:        string | null;
  bot_user_id:          string | null;
  bot_user_tag:         string | null;
  auto_reply_guilds:    string | null;     // JSON array of Discord guild ids
  voice_enabled:         number;            // 0/1; gates whether replies attach synthesized audio
  voice_channel_enabled: number;            // 0/1; gates whether bot joins voice channels
}

/** Parse the JSON-encoded auto_reply_guilds column. Returns [] for null/invalid. */
export function parseAutoReplyGuilds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String).filter(Boolean) : [];
  } catch { return []; }
}

export interface DiscordChannelRouteRow {
  id:               string;
  bot_id:           string;
  channel_id:       string;
  agent_id:         string;
  require_mention:  number;       // 0 or 1; when 1, overrides guild-level auto_reply for this channel
  auto_reply:       number;       // 0 or 1
  created_at:       string;
}

export function listDiscordBots(includeDisabled = true): DiscordBotRow[] {
  const where = includeDisabled ? '' : 'WHERE enabled = 1';
  return getDb().prepare(`SELECT * FROM discord_bots ${where} ORDER BY created_at DESC`).all() as DiscordBotRow[];
}

export function getDiscordBot(id: string): DiscordBotRow | null {
  return (getDb().prepare('SELECT * FROM discord_bots WHERE id = ?').get(id) as DiscordBotRow | undefined) ?? null;
}

export function getDiscordBotByToken(token: string): DiscordBotRow | null {
  return (getDb().prepare('SELECT * FROM discord_bots WHERE token = ?').get(token) as DiscordBotRow | undefined) ?? null;
}

export function createDiscordBot(input: {
  name:                 string;
  token:                string;
  application_id?:      string | null;
  default_agent_id?:    string | null;
  created_by_agent_id?: string | null;
}): DiscordBotRow {
  const id = randomUUID();
  getDb().prepare(`
    INSERT INTO discord_bots (id, name, token, application_id, default_agent_id, created_by_agent_id, enabled, status)
    VALUES (?, ?, ?, ?, ?, ?, 1, 'idle')
  `).run(id, input.name, input.token, input.application_id ?? null, input.default_agent_id ?? null, input.created_by_agent_id ?? null);
  return getDiscordBot(id)!;
}

export function updateDiscordBot(id: string, fields: Partial<{
  name:               string;
  token:              string;
  application_id:     string | null;
  default_agent_id:   string | null;
  enabled:            boolean;
  status:             string;
  status_detail:      string | null;
  bot_user_id:        string | null;
  bot_user_tag:       string | null;
  last_started_at:    string | null;
  auto_reply_guilds:  string[] | null;     // null clears, empty array also clears
  voice_enabled:         boolean;
  voice_channel_enabled: boolean;
}>): void {
  const sets: string[] = [];
  const args: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    sets.push(`${k} = ?`);
    if (k === 'auto_reply_guilds') {
      const arr = Array.isArray(v) ? (v as string[]).map(s => String(s).trim()).filter(Boolean) : null;
      args.push(arr && arr.length > 0 ? JSON.stringify(arr) : null);
    } else if (typeof v === 'boolean') {
      args.push(v ? 1 : 0);
    } else {
      args.push(v);
    }
  }
  if (sets.length === 0) return;
  args.push(id);
  getDb().prepare(`UPDATE discord_bots SET ${sets.join(', ')} WHERE id = ?`).run(...args);
}

export function deleteDiscordBot(id: string): void {
  getDb().prepare('DELETE FROM discord_bots WHERE id = ?').run(id);
}

export function listDiscordRoutes(botId?: string): DiscordChannelRouteRow[] {
  if (botId) {
    return getDb().prepare('SELECT * FROM discord_channel_routes WHERE bot_id = ? ORDER BY created_at DESC').all(botId) as DiscordChannelRouteRow[];
  }
  return getDb().prepare('SELECT * FROM discord_channel_routes ORDER BY created_at DESC').all() as DiscordChannelRouteRow[];
}

export function upsertDiscordRoute(
  botId: string, channelId: string, agentId: string,
  requireMention?: boolean, autoReply?: boolean,
): DiscordChannelRouteRow {
  const existing = getDb().prepare(
    'SELECT * FROM discord_channel_routes WHERE bot_id = ? AND channel_id = ?'
  ).get(botId, channelId) as DiscordChannelRouteRow | undefined;

  if (existing) {
    const sets: string[] = ['agent_id = ?'];
    const args: unknown[] = [agentId];
    if (requireMention !== undefined) { sets.push('require_mention = ?'); args.push(requireMention ? 1 : 0); }
    if (autoReply !== undefined)      { sets.push('auto_reply = ?');      args.push(autoReply ? 1 : 0); }
    args.push(existing.id);
    getDb().prepare(`UPDATE discord_channel_routes SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    return getDb().prepare('SELECT * FROM discord_channel_routes WHERE id = ?').get(existing.id) as DiscordChannelRouteRow;
  }

  const id = randomUUID();
  getDb().prepare(`
    INSERT INTO discord_channel_routes (id, bot_id, channel_id, agent_id, require_mention, auto_reply)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, botId, channelId, agentId, requireMention === true ? 1 : 0, autoReply === true ? 1 : 0);
  return getDb().prepare('SELECT * FROM discord_channel_routes WHERE id = ?').get(id) as DiscordChannelRouteRow;
}

export function setDiscordRouteRequireMention(routeId: string, requireMention: boolean): void {
  getDb().prepare('UPDATE discord_channel_routes SET require_mention = ? WHERE id = ?').run(requireMention ? 1 : 0, routeId);
}

export function setDiscordRouteAutoReply(routeId: string, autoReply: boolean): void {
  getDb().prepare('UPDATE discord_channel_routes SET auto_reply = ? WHERE id = ?').run(autoReply ? 1 : 0, routeId);
}

export function deleteDiscordRoute(id: string): void {
  getDb().prepare('DELETE FROM discord_channel_routes WHERE id = ?').run(id);
}

// ── Discord per-user voice preference ─────────────────────────────────────
// Lets a user mute audio replies on a per-(bot, user) basis without flipping
// the bot or agent globally. `null` → no preference set, fall back to the
// existing bot+agent gate.

export interface DiscordVoicePrefRow {
  bot_id:        string;
  user_id:       string;
  voice_enabled: number;
  reason:        string | null;
  updated_at:    string;
}

export function getDiscordVoicePref(botId: string, userId: string): DiscordVoicePrefRow | null {
  return (getDb()
    .prepare('SELECT * FROM discord_voice_prefs WHERE bot_id = ? AND user_id = ?')
    .get(botId, userId) as DiscordVoicePrefRow | undefined) ?? null;
}

export function setDiscordVoicePref(botId: string, userId: string, enabled: boolean, reason?: string | null): void {
  getDb().prepare(`
    INSERT INTO discord_voice_prefs (bot_id, user_id, voice_enabled, reason, updated_at)
    VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    ON CONFLICT(bot_id, user_id) DO UPDATE SET
      voice_enabled = excluded.voice_enabled,
      reason        = excluded.reason,
      updated_at    = excluded.updated_at
  `).run(botId, userId, enabled ? 1 : 0, reason ?? null);
}

export function clearDiscordVoicePref(botId: string, userId: string): void {
  getDb().prepare('DELETE FROM discord_voice_prefs WHERE bot_id = ? AND user_id = ?').run(botId, userId);
}

// ── Areas (PARA Map) ──────────────────────────────────────────────────────────

export interface AreaRecord {
  id:          string;
  name:        string;
  icon_glyph:  string;
  color_token: string;
  sort_order:  number;
  created_at:  string;
  updated_at:  string;
}

export function listAreas(): AreaRecord[] {
  return getDb().prepare('SELECT * FROM areas ORDER BY sort_order ASC, created_at ASC').all() as AreaRecord[];
}

export function createArea(name: string, opts: { icon_glyph?: string; color_token?: string; sort_order?: number } = {}): AreaRecord {
  const id = randomUUID();
  getDb().prepare(`
    INSERT INTO areas (id, name, icon_glyph, color_token, sort_order)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, name, opts.icon_glyph ?? '◈', opts.color_token ?? 'neon', opts.sort_order ?? 0);
  logAudit('area_created', 'area', id, { name });
  return getDb().prepare('SELECT * FROM areas WHERE id = ?').get(id) as AreaRecord;
}

export function updateArea(id: string, fields: Partial<Pick<AreaRecord, 'name' | 'icon_glyph' | 'color_token' | 'sort_order'>>): void {
  const sets: string[] = ["updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')"];
  const args: unknown[] = [];
  if (fields.name        !== undefined) { sets.push('name = ?');        args.push(fields.name); }
  if (fields.icon_glyph  !== undefined) { sets.push('icon_glyph = ?');  args.push(fields.icon_glyph); }
  if (fields.color_token !== undefined) { sets.push('color_token = ?'); args.push(fields.color_token); }
  if (fields.sort_order  !== undefined) { sets.push('sort_order = ?');  args.push(fields.sort_order); }
  if (sets.length === 1) return;
  args.push(id);
  getDb().prepare(`UPDATE areas SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  logAudit('area_updated', 'area', id, fields);
}

export function deleteArea(id: string): void {
  getDb().prepare('UPDATE agents SET area_id = NULL WHERE area_id = ?').run(id);
  getDb().prepare('DELETE FROM areas WHERE id = ?').run(id);
  logAudit('area_deleted', 'area', id);
}

export function setAgentArea(agentId: string, areaId: string | null): void {
  getDb().prepare(`UPDATE agents SET area_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`).run(areaId, agentId);
  logAudit('agent_area_set', 'agent', agentId, { area_id: areaId });
}

export function seedDefaultAreas(): void {
  const existing = (getDb().prepare('SELECT COUNT(*) as n FROM areas').get() as { n: number }).n;
  if (existing > 0) return;
  const defaults: Array<[string, string, string]> = [
    ['Lifestyle', '◈', 'neon'],
    ['Finance',   '$', 'amber'],
    ['Health',    '+', 'green'],
    ['Work',      '▣', 'neon-2'],
    ['Learning',  '✦', 'violet'],
  ];
  defaults.forEach(([name, icon, col], i) => createArea(name, { icon_glyph: icon, color_token: col, sort_order: i * 10 }));
}

// ── Projects (Archon port) ───────────────────────────────────────────────
// Top-level grouping for tasks. `docs`/`features`/`data` are JSON columns —
// we keep them as strings on the wire and let callers JSON.parse when they
// actually need the structured form. `pinned` floats favourite projects to
// the top of the dashboard list. Soft-delete via `archived` matches the
// Archon convention used on tasks.

export interface ProjectRecord {
  id:           string;
  title:        string;
  description:  string | null;
  docs:         string;       // JSON array
  features:     string;       // JSON array
  data:         string;       // JSON object
  github_repo:  string | null;
  pinned:       number;       // 0/1
  archived:     number;       // 0/1
  created_at:   string;
  updated_at:   string;
}

export function listProjects(includeArchived = false): ProjectRecord[] {
  const where = includeArchived ? '' : 'WHERE archived = 0';
  return getDb()
    .prepare(`SELECT * FROM projects ${where} ORDER BY pinned DESC, created_at DESC`)
    .all() as ProjectRecord[];
}

export function getProject(id: string): ProjectRecord | undefined {
  return getDb().prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRecord | undefined;
}

export function getProjectByTitle(title: string): ProjectRecord | undefined {
  return getDb()
    .prepare('SELECT * FROM projects WHERE title = ? COLLATE NOCASE ORDER BY created_at ASC LIMIT 1')
    .get(title) as ProjectRecord | undefined;
}

/** The default "NeuroClaw" project created by the v1.9 migration. Returned
 *  so callers (route handlers, task creators) can fall back to it when the
 *  user / agent didn't pick a specific project. */
export function getDefaultProject(): ProjectRecord {
  const p = getProjectByTitle('NeuroClaw');
  if (p) return p;
  // Fallback create — only triggers if someone deleted the seeded row.
  const id = randomUUID();
  getDb().prepare(
    "INSERT INTO projects (id, title, description, pinned) VALUES (?, ?, ?, 1)",
  ).run(id, 'NeuroClaw', 'Default project (re-seeded).');
  return getProject(id)!;
}

export function createProject(input: {
  title:        string;
  description?: string | null;
  github_repo?: string | null;
  pinned?:      boolean;
  docs?:        unknown;
  features?:    unknown;
  data?:        unknown;
}): ProjectRecord {
  const id = randomUUID();
  getDb().prepare(`
    INSERT INTO projects (id, title, description, github_repo, pinned, docs, features, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.title.trim(),
    input.description ?? null,
    input.github_repo ?? null,
    input.pinned ? 1 : 0,
    JSON.stringify(input.docs     ?? []),
    JSON.stringify(input.features ?? []),
    JSON.stringify(input.data     ?? {}),
  );
  logAudit('project_created', 'project', id, { title: input.title });
  return getProject(id)!;
}

export function updateProject(
  id: string,
  fields: Partial<{
    title:        string;
    description:  string | null;
    github_repo:  string | null;
    pinned:       boolean;
    archived:     boolean;
    docs:         unknown;
    features:     unknown;
    data:         unknown;
  }>,
): void {
  const sets: string[] = ["updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')"];
  const args: unknown[] = [];
  if (fields.title       !== undefined) { sets.push('title = ?');       args.push(fields.title.trim()); }
  if (fields.description !== undefined) { sets.push('description = ?'); args.push(fields.description); }
  if (fields.github_repo !== undefined) { sets.push('github_repo = ?'); args.push(fields.github_repo); }
  if (fields.pinned      !== undefined) { sets.push('pinned = ?');      args.push(fields.pinned ? 1 : 0); }
  if (fields.archived    !== undefined) { sets.push('archived = ?');    args.push(fields.archived ? 1 : 0); }
  if (fields.docs        !== undefined) { sets.push('docs = ?');        args.push(JSON.stringify(fields.docs)); }
  if (fields.features    !== undefined) { sets.push('features = ?');    args.push(JSON.stringify(fields.features)); }
  if (fields.data        !== undefined) { sets.push('data = ?');        args.push(JSON.stringify(fields.data)); }
  if (sets.length === 1) return;
  args.push(id);
  getDb().prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  logAudit('project_updated', 'project', id, fields);
}

/** Soft-delete a project by flipping `archived = 1`. Use deleteProjectHard()
 *  when the user really wants the row gone (and accepts that orphaned tasks
 *  fall back to the default NeuroClaw project). */
export function archiveProject(id: string): void {
  updateProject(id, { archived: true });
}

/** Permanently remove a project. Tasks that pointed at it are reassigned to
 *  the default NeuroClaw project so we don't violate the FK on a re-read. */
export function deleteProjectHard(id: string): { ok: boolean; reason?: string } {
  const p = getProject(id);
  if (!p) return { ok: false, reason: 'not found' };
  const fallback = getDefaultProject();
  if (p.id === fallback.id) return { ok: false, reason: 'cannot delete the default NeuroClaw project' };
  const db = getDb();
  db.prepare('UPDATE tasks SET project_id = ? WHERE project_id = ?').run(fallback.id, id);
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  logAudit('project_deleted', 'project', id, { title: p.title, reassigned_to: fallback.id });
  return { ok: true };
}

export function getAgentById(id: string): AgentRecord | undefined {
  return getDb().prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRecord | undefined;
}

export function getAgentByName(name: string): AgentRecord | undefined {
  return getDb()
    .prepare('SELECT * FROM agents WHERE name = ? COLLATE NOCASE')
    .get(name) as AgentRecord | undefined;
}

let _agentsCache: AgentRecord[] | null = null;
let _agentsCacheTs = 0;
let _agentsLiteCache: AgentRecordLite[] | null = null;
let _agentsLiteCacheTs = 0;
const AGENTS_CACHE_TTL_MS = 2_000;

export function invalidateAgentsCache(): void {
  _agentsCache = null;
  // MUST clear the lite cache too. It keeps its own timestamp, so nulling only
  // _agentsCache would leave the list/boot/SSE paths serving a roster missing a
  // just-created agent for up to the full TTL.
  _agentsLiteCache = null;
}

export function getAllAgents(): AgentRecord[] {
  const now = Date.now();
  if (_agentsCache && now - _agentsCacheTs < AGENTS_CACHE_TTL_MS) return _agentsCache;
  _agentsCache = getDb()
    .prepare('SELECT * FROM agents ORDER BY role DESC, name ASC')
    .all() as AgentRecord[];
  _agentsCacheTs = now;
  return _agentsCache;
}

/** An agent row with `system_prompt` absent — not blank, absent. */
export type AgentRecordLite = Omit<AgentRecord, 'system_prompt'>;

/**
 * Roster view for transport. Identical to getAllAgents() minus `system_prompt`.
 *
 * WHY: system_prompt is capped at 32 000 chars each and measured 704 740 bytes
 * of an 831 570-byte /api/agents payload (84.7%) across a 77-agent roster — and
 * it was shipped on four paths that never render prompt bodies: GET /api/agents,
 * GET /api/boot, buildStateSnapshot() (every dashboard tab on connect) and
 * broadcastState('agents') (every agent mutation). The editor hydrates the full
 * record from GET /api/agents/:id instead.
 *
 * CRITICAL: builds NEW objects. getAllAgents() memoises rows for 2 s and hands
 * out the same objects BY REFERENCE to every caller — including the agent
 * runtime, which reads system_prompt to actually run the agent. Stripping via
 * `delete row.system_prompt` or a mutating Object.assign would pull prompts out
 * from under the runtime and every agent would answer with an empty system
 * prompt: a total behavioural failure with a clean HTTP 200 and nothing logged.
 * Guarded by src/db/agents-lite.test.ts.
 */
export function getAllAgentsLite(): AgentRecordLite[] {
  const now = Date.now();
  if (_agentsLiteCache && now - _agentsLiteCacheTs < AGENTS_CACHE_TTL_MS) return _agentsLiteCache;
  _agentsLiteCache = getAllAgents().map(({ system_prompt: _omit, ...rest }) => rest);
  _agentsLiteCacheTs = now;
  return _agentsLiteCache;
}

export function createAgentRecord(
  name: string,
  opts: {
    description?: string;
    systemPrompt?: string;
    model?: string;
    role?: string;
    capabilities?: string[];
    provider?: string;
    exec_enabled?: boolean;
    chat_mode?: boolean;
    model_tier?: string;
    skills?: string[];
    mcp_server_id?: string | null;
    mcp_tool_name?: string | null;
    mcp_input_field?: string | null;
    optimize_terse?: boolean;
    optimize_lean_code?: boolean;
    memory_provider?: string;
    compress_lite?: boolean | null;
    compress_headroom?: boolean | null;
    compress_rtk?: boolean | null;
  } = {},
): AgentRecord {
  const id = randomUUID();
  const db = getDb();
  const provider = opts.provider ?? 'voidai';
  const defaultModel = provider === 'anthropic'
    ? defaultAnthropicModel()
    : provider === 'kimi-api'
      ? config.kimiApi.model
      : provider === 'openrouter'
        ? config.openrouter.model
        : config.voidai.model;
  db.prepare(`
    INSERT INTO agents (id, name, description, system_prompt, model, role, capabilities, provider, exec_enabled, chat_mode, model_tier, skills, mcp_server_id, mcp_tool_name, mcp_input_field)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    name,
    opts.description ?? null,
    opts.systemPrompt ?? null,
    opts.model ?? defaultModel,
    opts.role ?? 'agent',
    JSON.stringify(opts.capabilities ?? []),
    provider,
    opts.exec_enabled ? 1 : 0,
    opts.chat_mode ? 1 : 0,
    opts.model_tier ?? 'pinned',
    JSON.stringify(opts.skills ?? []),
    opts.mcp_server_id ?? null,
    opts.mcp_tool_name ?? null,
    opts.mcp_input_field ?? 'query',
  );
  if (
    opts.memory_provider !== undefined ||
    opts.optimize_terse !== undefined ||
    opts.optimize_lean_code !== undefined ||
    opts.compress_lite !== undefined ||
    opts.compress_headroom !== undefined ||
    opts.compress_rtk !== undefined
  ) {
    updateAgentRecord(id, {
      memory_provider: opts.memory_provider,
      optimize_terse: opts.optimize_terse,
      optimize_lean_code: opts.optimize_lean_code,
      compress_lite: opts.compress_lite,
      compress_headroom: opts.compress_headroom,
      compress_rtk: opts.compress_rtk,
    });
  }
  logAudit('agent_created', 'agent', id, { name, provider, exec_enabled: !!opts.exec_enabled });
  invalidateAgentsCache();
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as AgentRecord;
}

export function updateAgentRecord(
  id: string,
  fields: {
    name?: string;
    description?: string;
    system_prompt?: string;
    model?: string;
    role?: string;
    capabilities?: string[];
    status?: string;
    provider?: string;
    exec_enabled?: boolean;
    ssh_enabled?: boolean;
    chat_mode?: boolean;
    model_tier?: string;
    skills?: string[];
    vision_mode?: string;
    vision_provider?: string | null;
    extra_core_tools?: string[] | string | null;
    // null or [] clears the switch (back to the registry `core` default).
    core_tools_allowlist?: string[] | null;
    composio_enabled?:  boolean;
    composio_user_id?:  string | null;
    composio_toolkits?:       string[] | null;
    composio_tool_allowlist?: string[] | null;   // glob patterns; null clears the filter
    composio_token_budget?:   number  | null;    // null = fall back to COMPOSIO_MAX_TOOLS
    tts_enabled?:  boolean;
    tts_provider?: string;
    tts_voice?:    string | null;
    mcp_server_id?:   string | null;
    mcp_tool_name?:   string | null;
    mcp_input_field?: string | null;
    spawn_exempt?:    boolean;
    avatar_url?:      string | null;
    optimize_terse?:     boolean;
    optimize_lean_code?: boolean;
    memory_provider?:    string;
    compress_lite?:      boolean | null;
    compress_headroom?:  boolean | null;
    compress_rtk?:       boolean | null;
    local_model?:        string | null;
    local_provider?:     string | null;
  },
): void {
  const sets: string[] = ["updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')"];
  const params: unknown[] = [];

  if (fields.name          !== undefined) { sets.push('name = ?');          params.push(fields.name); }
  if (fields.description   !== undefined) { sets.push('description = ?');   params.push(fields.description); }
  if (fields.system_prompt !== undefined) { sets.push('system_prompt = ?'); params.push(fields.system_prompt); }
  if (fields.model         !== undefined) { sets.push('model = ?');         params.push(fields.model); }
  if (fields.role          !== undefined) { sets.push('role = ?');          params.push(fields.role); }
  if (fields.capabilities  !== undefined) { sets.push('capabilities = ?');  params.push(JSON.stringify(fields.capabilities)); }
  if (fields.status        !== undefined) { sets.push('status = ?');        params.push(fields.status); }
  if (fields.provider      !== undefined) { sets.push('provider = ?');      params.push(fields.provider); }
  if (fields.exec_enabled  !== undefined) { sets.push('exec_enabled = ?');  params.push(fields.exec_enabled ? 1 : 0); }
  if (fields.ssh_enabled   !== undefined) { sets.push('ssh_enabled = ?');   params.push(fields.ssh_enabled ? 1 : 0); }
  if (fields.chat_mode     !== undefined) { sets.push('chat_mode = ?');     params.push(fields.chat_mode ? 1 : 0); }
  if (fields.model_tier    !== undefined) { sets.push('model_tier = ?');    params.push(fields.model_tier); }
  if (fields.skills        !== undefined) { sets.push('skills = ?');        params.push(JSON.stringify(fields.skills)); }
  if (fields.vision_mode   !== undefined) {
    const v = fields.vision_mode === 'native' || fields.vision_mode === 'preprocess' ? fields.vision_mode : 'auto';
    sets.push('vision_mode = ?'); params.push(v);
  }
  if (fields.vision_provider !== undefined) {
    // null/empty/unknown all collapse to NULL = inherit global VISION_PROVIDER.
    const allowed = ['openrouter', 'hermes'];
    const v = fields.vision_provider && allowed.includes(fields.vision_provider) ? fields.vision_provider : null;
    sets.push('vision_provider = ?'); params.push(v);
  }
  if (fields.extra_core_tools !== undefined) {
    // Write-time: validate SHAPE only (array of strings) → store JSON, else NULL.
    // Names are NOT validated against the registry here because the MCP tool list
    // is dynamic; unknown names are ignored harmlessly at resolution time.
    let arr: string[] | null = null;
    const v = fields.extra_core_tools;
    if (Array.isArray(v)) {
      arr = v.filter((x): x is string => typeof x === 'string');
    } else if (typeof v === 'string' && v.trim()) {
      try { const p = JSON.parse(v); if (Array.isArray(p)) arr = p.filter((x: unknown): x is string => typeof x === 'string'); } catch { arr = null; }
    }
    sets.push('extra_core_tools = ?'); params.push(arr && arr.length ? JSON.stringify(arr) : null);
  }
  if (fields.core_tools_allowlist !== undefined) {
    // Shape-only validation, same rationale as extra_core_tools: the MCP tool
    // list is dynamic, so unknown names are inert at resolution time rather
    // than an error here. An empty array normalizes to NULL — "clear the
    // switch" and "pre-load nothing" must not be expressible by accident.
    const v = fields.core_tools_allowlist;
    const arr = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : null;
    sets.push('core_tools_allowlist = ?'); params.push(arr && arr.length ? JSON.stringify(arr) : null);
  }
  if (fields.composio_enabled  !== undefined) { sets.push('composio_enabled = ?');  params.push(fields.composio_enabled ? 1 : 0); }
  if (fields.composio_user_id  !== undefined) { sets.push('composio_user_id = ?');  params.push(fields.composio_user_id); }
  if (fields.composio_toolkits !== undefined) {
    sets.push('composio_toolkits = ?');
    params.push(fields.composio_toolkits === null || fields.composio_toolkits.length === 0 ? null : JSON.stringify(fields.composio_toolkits));
  }
  if (fields.composio_tool_allowlist !== undefined) {
    sets.push('composio_tool_allowlist = ?');
    params.push(fields.composio_tool_allowlist === null || fields.composio_tool_allowlist.length === 0 ? null : JSON.stringify(fields.composio_tool_allowlist));
  }
  if (fields.composio_token_budget !== undefined) {
    sets.push('composio_token_budget = ?');
    params.push(fields.composio_token_budget ?? null);
  }
  if (fields.tts_enabled  !== undefined) { sets.push('tts_enabled = ?');  params.push(fields.tts_enabled ? 1 : 0); }
  if (fields.tts_provider !== undefined) {
    // Keep this list in sync with KNOWN_TTS_PROVIDERS in src/audio/tts.ts. A
    // provider missing here is SILENTLY coerced to voidai, so an agent correctly
    // configured for it loses that setting on the next unrelated edit — which is
    // exactly what happened to the 10 piper agents while 'piper' was absent.
    const providers: string[] = ['voidai', 'elevenlabs', 'hermes', 'kokoro', 'piper'];
    const p = providers.includes(fields.tts_provider) ? fields.tts_provider : 'voidai';
    if (p !== fields.tts_provider) {
      logger.warn('agents: unknown tts_provider coerced to voidai', { requested: fields.tts_provider, id });
    }
    sets.push('tts_provider = ?'); params.push(p);
  }
  if (fields.tts_voice    !== undefined) { sets.push('tts_voice = ?');    params.push(fields.tts_voice); }
  if (fields.mcp_server_id   !== undefined) { sets.push('mcp_server_id = ?');   params.push(fields.mcp_server_id); }
  if (fields.mcp_tool_name   !== undefined) { sets.push('mcp_tool_name = ?');   params.push(fields.mcp_tool_name); }
  if (fields.mcp_input_field !== undefined) { sets.push('mcp_input_field = ?'); params.push(fields.mcp_input_field); }
  if (fields.spawn_exempt    !== undefined) { sets.push('spawn_exempt = ?');    params.push(fields.spawn_exempt ? 1 : 0); }
  if (fields.avatar_url      !== undefined) { sets.push('avatar_url = ?');      params.push(fields.avatar_url); }
  if (fields.optimize_terse     !== undefined) { sets.push('optimize_terse = ?');     params.push(fields.optimize_terse ? 1 : 0); }
  if (fields.optimize_lean_code !== undefined) { sets.push('optimize_lean_code = ?'); params.push(fields.optimize_lean_code ? 1 : 0); }
  if (fields.memory_provider !== undefined) { sets.push('memory_provider = ?'); params.push(fields.memory_provider); }
  if (fields.compress_lite     !== undefined) { sets.push('compress_lite = ?');     params.push(fields.compress_lite === null ? null : fields.compress_lite ? 1 : 0); }
  if (fields.compress_headroom !== undefined) { sets.push('compress_headroom = ?'); params.push(fields.compress_headroom === null ? null : fields.compress_headroom ? 1 : 0); }
  if (fields.compress_rtk      !== undefined) { sets.push('compress_rtk = ?');      params.push(fields.compress_rtk === null ? null : fields.compress_rtk ? 1 : 0); }
  // Hybrid local/cloud (Item H1). Validated against the RESULTING triple, not the
  // incoming fields alone: setting local_model on a supported provider and LATER
  // flipping provider to codex must not sneak past, or the agent ends up in exactly
  // the orphaned-config state the guard exists to prevent. Throws on refusal so an
  // invalid pair cannot be persisted through ANY path, not just the HTTP route.
  if (fields.local_model !== undefined || fields.local_provider !== undefined || fields.provider !== undefined) {
    const cur = getDb()
      .prepare('SELECT provider, local_model, local_provider FROM agents WHERE id = ?')
      .get(id) as { provider: string | null; local_model: string | null; local_provider: string | null } | undefined;
    assertDualModelWrite({
      provider:      fields.provider      !== undefined ? fields.provider      : cur?.provider      ?? null,
      localModel:    fields.local_model   !== undefined ? fields.local_model   : cur?.local_model   ?? null,
      localProvider: fields.local_provider!== undefined ? fields.local_provider: cur?.local_provider?? null,
    });
  }
  if (fields.local_model    !== undefined) { sets.push('local_model = ?');    params.push(fields.local_model?.trim() || null); }
  if (fields.local_provider !== undefined) { sets.push('local_provider = ?'); params.push(fields.local_provider?.trim() || null); }

  if (sets.length === 1) return;
  params.push(id);
  getDb().prepare(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  logAudit('agent_updated', 'agent', id, fields);
  invalidateAgentsCache();
}

export function deactivateAgent(id: string): { ok: boolean; reason?: string } {
  const agent = getAgentById(id);
  if (!agent) return { ok: false, reason: 'not found' };
  if (agent.name === 'Alfred' || agent.name === 'Sentinel') return { ok: false, reason: `${agent.name} cannot be deactivated` };
  updateAgentRecord(id, { status: 'inactive' });
  return { ok: true };
}

export function activateAgent(id: string): void {
  updateAgentRecord(id, { status: 'active' });
}

// ── SSH machine registry (spec: ssh-machine-connections) ───────────────────
// METADATA ONLY. The private key / password lives in the broker as
// SHARED_SSH_<name>_KEY / _PASSWORD; secret_name references it. host_fingerprint
// is TOFU-pinned on first connect. Never store credential VALUES here.
export interface SshMachineRow {
  id:                     string;
  name:                   string;
  host:                   string;
  port:                   number;
  username:               string;
  auth_method:            string;   // 'key' | 'password'
  secret_name:            string;   // broker secret name holding the key/password
  passphrase_secret_name: string | null; // optional broker secret for key passphrase
  host_fingerprint:       string | null; // sha256, append-only (TOFU-pinned)
  fingerprint_status:     string;   // 'pending_verification' | 'verified' | 'mismatch'
  sensitivity:            string;   // 'low' | 'high' | 'critical'
  allowed_agents:         string;   // JSON array of agent IDs (fail-closed empty)
  disabled:               number;   // 0/1 quarantine flag
  legacy_algos:           number;   // 0/1 weak-kex opt-in
  jump_host:              string | null; // nullable v2 bastion stub
  tags:                   string;   // JSON array
  notes:                  string | null;
  last_connected_at:      string | null;
  created_at:             string;
  updated_at:             string;
}

export function listSshMachines(): SshMachineRow[] {
  return getDb().prepare('SELECT * FROM ssh_machines ORDER BY name COLLATE NOCASE').all() as SshMachineRow[];
}

export function getSshMachine(id: string): SshMachineRow | undefined {
  return getDb().prepare('SELECT * FROM ssh_machines WHERE id = ?').get(id) as SshMachineRow | undefined;
}

export function getSshMachineByName(name: string): SshMachineRow | undefined {
  return getDb().prepare('SELECT * FROM ssh_machines WHERE name = ? COLLATE NOCASE').get(name) as SshMachineRow | undefined;
}

export function createSshMachine(opts: {
  name: string; host: string; port?: number; username: string;
  auth_method?: string; secret_name: string; tags?: string[]; notes?: string | null;
  passphrase_secret_name?: string | null; sensitivity?: string;
  allowed_agents?: string[]; legacy_algos?: boolean; jump_host?: string | null;
}): SshMachineRow {
  const id = randomUUID();
  const now = new Date().toISOString();
  const auth = opts.auth_method === 'password' ? 'password' : 'key';
  const sens = ['low', 'high', 'critical'].includes(opts.sensitivity ?? '') ? opts.sensitivity! : 'low';
  getDb().prepare(
    `INSERT INTO ssh_machines
       (id, name, host, port, username, auth_method, secret_name, passphrase_secret_name,
        fingerprint_status, sensitivity, allowed_agents, disabled, legacy_algos, jump_host,
        tags, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_verification', ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, opts.name, opts.host, opts.port ?? 22, opts.username, auth,
    opts.secret_name, opts.passphrase_secret_name ?? null,
    sens, JSON.stringify(opts.allowed_agents ?? []), opts.legacy_algos ? 1 : 0,
    opts.jump_host ?? null, JSON.stringify(opts.tags ?? []), opts.notes ?? null, now, now,
  );
  logAudit('ssh_machine_created', 'ssh_machine', id, {
    name: opts.name, host: opts.host, auth_method: auth, sensitivity: sens,
  });
  return getSshMachine(id)!;
}

export interface UpdateSshMachineOpts {
  /** Compare-and-swap guard on `disabled`. When set, the comparison happens
   *  inside the UPDATE's WHERE clause, so there is no read-then-write window in
   *  which a blind PATCH can clobber a containment write it never observed. */
  expectedDisabled?: boolean;
  actor?: AuditActor;
}
export interface UpdateSshMachineResult {
  ok: boolean;
  reason?: 'noop' | 'not_found' | 'cas_conflict';
}

export function updateSshMachine(id: string, fields: {
  name?: string; host?: string; port?: number; username?: string;
  auth_method?: string; secret_name?: string; tags?: string[]; notes?: string | null;
  host_fingerprint?: string | null; last_connected_at?: string | null;
  passphrase_secret_name?: string | null; fingerprint_status?: string; sensitivity?: string;
  allowed_agents?: string[]; disabled?: boolean; legacy_algos?: boolean; jump_host?: string | null;
}, opts: UpdateSshMachineOpts = {}): UpdateSshMachineResult {
  const sets: string[] = ['updated_at = ?'];
  const params: unknown[] = [new Date().toISOString()];
  if (fields.name                   !== undefined) { sets.push('name = ?');                   params.push(fields.name); }
  if (fields.host                   !== undefined) { sets.push('host = ?');                   params.push(fields.host); }
  if (fields.port                   !== undefined) { sets.push('port = ?');                   params.push(fields.port); }
  if (fields.username               !== undefined) { sets.push('username = ?');               params.push(fields.username); }
  if (fields.auth_method            !== undefined) { sets.push('auth_method = ?');            params.push(fields.auth_method === 'password' ? 'password' : 'key'); }
  if (fields.secret_name            !== undefined) { sets.push('secret_name = ?');            params.push(fields.secret_name); }
  if (fields.passphrase_secret_name !== undefined) { sets.push('passphrase_secret_name = ?'); params.push(fields.passphrase_secret_name); }
  if (fields.tags                   !== undefined) { sets.push('tags = ?');                   params.push(JSON.stringify(fields.tags)); }
  if (fields.notes                  !== undefined) { sets.push('notes = ?');                  params.push(fields.notes); }
  if (fields.host_fingerprint       !== undefined) { sets.push('host_fingerprint = ?');       params.push(fields.host_fingerprint); }
  if (fields.fingerprint_status     !== undefined) { sets.push('fingerprint_status = ?');     params.push(fields.fingerprint_status); }
  if (fields.sensitivity            !== undefined) { sets.push('sensitivity = ?');            params.push(['low','high','critical'].includes(fields.sensitivity) ? fields.sensitivity : 'low'); }
  if (fields.allowed_agents         !== undefined) { sets.push('allowed_agents = ?');         params.push(JSON.stringify(fields.allowed_agents)); }
  if (fields.disabled               !== undefined) { sets.push('disabled = ?');               params.push(fields.disabled ? 1 : 0); }
  if (fields.legacy_algos           !== undefined) { sets.push('legacy_algos = ?');           params.push(fields.legacy_algos ? 1 : 0); }
  if (fields.jump_host              !== undefined) { sets.push('jump_host = ?');              params.push(fields.jump_host); }
  if (fields.last_connected_at      !== undefined) { sets.push('last_connected_at = ?');      params.push(fields.last_connected_at); }
  if (sets.length === 1) return { ok: true, reason: 'noop' };
  params.push(id);
  let where = 'WHERE id = ?';
  if (opts.expectedDisabled !== undefined) {
    where += ' AND disabled = ?';
    params.push(opts.expectedDisabled ? 1 : 0);
  }
  const r = getDb().prepare(`UPDATE ssh_machines SET ${sets.join(', ')} ${where}`).run(...params);
  if (r.changes === 0) {
    // Disambiguate on the failure path only (one extra read, never on success):
    // row still there => the CAS lost; row gone => it was deleted under us.
    const reason: 'cas_conflict' | 'not_found' = getSshMachine(id) ? 'cas_conflict' : 'not_found';
    // Fail closed AND loud. A rejected posture write is the single event we most
    // want surfaced — silence here is how four reversals went unnoticed.
    logAudit('ssh_machine_update_rejected', 'ssh_machine', id, {
      reason, expected_disabled: opts.expectedDisabled ?? null,
      attempted_fields: Object.keys(fields),
    }, opts.actor);
    return { ok: false, reason };
  }
  // Heartbeat vs. real mutation. ssh-connect touches last_connected_at on every
  // successful connect, and those were 35,048 of 35,470 ssh_machine_updated rows
  // (98.8%) — which is how a genuine, correctly-logged quarantine flip stayed
  // functionally invisible for hours. Same write, distinct event name, so
  // forensics can filter on `action` alone instead of parsing 35k JSON details
  // blobs. Deliberately computed from `fields` rather than threaded through the
  // call sites: that way a future caller cannot reintroduce the noise by
  // forgetting to pass a flag.
  // (ssh_audit already carries a typed row per connection attempt, so dropping
  // this event entirely is also defensible — see note.)
  const mutatedKeys = Object.keys(fields).filter(
    (k) => (fields as Record<string, unknown>)[k] !== undefined,
  );
  const heartbeatOnly = mutatedKeys.length === 1 && mutatedKeys[0] === 'last_connected_at';
  // Redact secret-shaped fields from the audit detail (names only, never values).
  logAudit(heartbeatOnly ? 'ssh_machine_heartbeat' : 'ssh_machine_updated', 'ssh_machine', id, {
    ...fields, host_fingerprint: fields.host_fingerprint ? '<pinned>' : fields.host_fingerprint,
  }, opts.actor);
  return { ok: true };
}

export function deleteSshMachine(id: string, opts: { actor?: AuditActor } = {}): { ok: boolean } {
  // Snapshot BEFORE the delete. The old code logged `{}`, so the
  // delete-then-re-add laundering path (quarantined row removed, same host
  // re-added with disabled=0) left an audit entry carrying no host, no
  // sensitivity and no quarantine state — the bypass was nearly invisible.
  // The row is gone the instant the DELETE runs, so capture it now.
  const prior = getSshMachine(id);
  const r = getDb().prepare('DELETE FROM ssh_machines WHERE id = ?').run(id);
  if (r.changes > 0) {
    logAudit('ssh_machine_deleted', 'ssh_machine', id, {
      name:               prior?.name ?? null,
      host:               prior?.host ?? null,
      port:               prior?.port ?? null,
      username:           prior?.username ?? null,
      sensitivity:        prior?.sensitivity ?? null,
      disabled:           prior?.disabled ?? null,
      fingerprint_status: prior?.fingerprint_status ?? null,
      // Secret NAME only — never a value, and redactSecretShapes runs on top.
      secret_name:        prior?.secret_name ?? null,
      was_quarantined:    prior?.disabled === 1,
    }, opts.actor);
  }
  return { ok: r.changes > 0 };
}

// ─── ssh_audit (§11.3) — typed/indexed forensic store for §9.1 alerting ──────
export interface SshAuditRow {
  id:                 string;
  ts:                 string;
  agent_id:           string | null;
  session_id:         string | null;
  task_id:            string | null;
  delegation_chain:   string | null;
  machine_id:         string | null;
  host:               string | null;
  port:               number | null;
  auth_method:        string | null;
  fingerprint_result: string | null; // 'match' | 'first-seen-pending' | 'mismatch-blocked'
  command_scrubbed:   string | null;
  exit_code:          number | null;
  stdout_bytes:       number | null;
  stderr_bytes:       number | null;
  duration_ms:        number | null;
  outcome:            string | null; // success|auth-fail|fingerprint-mismatch|denied-no-grant|denied-gate|error
  exec_id:            string | null;
  /** Non-agent principal for rows without an agent_id ('dashboard:backlot', 'operator:operator', 'script:<name>'). NULL when agent_id is set. */
  principal:          string | null;
  /** Dispatching tool name stamped at the invokeTool choke point (async-local). */
  tool:               string | null;
  /** sha256 of the FULL scrubbed command, pre-truncation — makes a capped
   *  command_scrubbed verifiable and truncation detectable. */
  command_hash:       string | null;
  /** JSON array of secret NAMES (never values) the call requested. */
  secret_names:       string | null;
}

export function insertSshAudit(row: Partial<Omit<SshAuditRow, 'id' | 'ts'>> & { id?: string; ts?: string; outcome?: string | null }): string {
  const id = row.id ?? randomUUID();
  const ts = row.ts ?? new Date().toISOString();
  // Fail-closed attribution: an audit row that names no actor is worse than no
  // row. agent_id is the principal for agent-envelope calls; anything else MUST
  // carry an explicit non-agent principal. 'Empty' is not a valid value.
  const agentId = row.agent_id?.trim() || null;
  const principal = row.principal?.trim() || null;
  if (!agentId && !principal) {
    throw new Error('insertSshAudit: unattributed row rejected — provide agent_id or an explicit principal');
  }
  getDb().prepare(
    `INSERT INTO ssh_audit
       (id, ts, agent_id, session_id, task_id, delegation_chain, machine_id, host, port,
        auth_method, fingerprint_result, command_scrubbed, exit_code, stdout_bytes,
        stderr_bytes, duration_ms, outcome, exec_id, principal, tool, command_hash, secret_names)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, ts, agentId, row.session_id ?? null, row.task_id ?? null,
    row.delegation_chain ?? null, row.machine_id ?? null, row.host ?? null, row.port ?? null,
    row.auth_method ?? null, row.fingerprint_result ?? null, row.command_scrubbed ?? null,
    row.exit_code ?? null, row.stdout_bytes ?? null, row.stderr_bytes ?? null,
    row.duration_ms ?? null, row.outcome ?? null, row.exec_id ?? null, principal,
    row.tool ?? null, row.command_hash ?? null, row.secret_names ?? null,
  );
  return id;
}

/** Recent ssh_audit rows, optionally filtered by machine/outcome — feeds §9.1 alerting + the Machines tab. */
export function querySshAudit(opts: { machineId?: string; outcome?: string; sinceIso?: string; limit?: number } = {}): SshAuditRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.machineId) { where.push('machine_id = ?'); params.push(opts.machineId); }
  if (opts.outcome)   { where.push('outcome = ?');    params.push(opts.outcome); }
  if (opts.sinceIso)  { where.push('ts >= ?');        params.push(opts.sinceIso); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(Math.min(Math.max(opts.limit ?? 100, 1), 1000));
  return getDb().prepare(`SELECT * FROM ssh_audit ${clause} ORDER BY ts DESC LIMIT ?`).all(...params) as SshAuditRow[];
}

// ─── pending_confirmations (§4.3) — ONE shared block-until-human primitive ────
export interface PendingConfirmationRow {
  id:          string;
  kind:        string;  // 'ssh_critical_run' | 'ssh_tofu_pin'
  subject_ref: string | null;
  agent_id:    string | null;
  session_id:  string | null;
  payload:     string | null; // JSON
  status:      string;  // 'pending' | 'approved' | 'denied' | 'expired'
  created_at:  string;
  expires_at:  string;
  resolved_at: string | null;
  resolved_by: string | null;
}

export function createPendingConfirmation(opts: {
  kind: string; subjectRef?: string | null; agentId?: string | null;
  sessionId?: string | null; payload?: unknown; ttlMs?: number;
}): PendingConfirmationRow {
  const id = randomUUID();
  const now = Date.now();
  const created = new Date(now).toISOString();
  const expires = new Date(now + (opts.ttlMs ?? 10 * 60_000)).toISOString(); // §4.3 default ~10 min
  getDb().prepare(
    `INSERT INTO pending_confirmations
       (id, kind, subject_ref, agent_id, session_id, payload, status, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(
    id, opts.kind, opts.subjectRef ?? null, opts.agentId ?? null, opts.sessionId ?? null,
    opts.payload !== undefined ? JSON.stringify(opts.payload) : null, created, expires,
  );
  return getPendingConfirmation(id)!;
}

export function getPendingConfirmation(id: string): PendingConfirmationRow | undefined {
  return getDb().prepare('SELECT * FROM pending_confirmations WHERE id = ?').get(id) as PendingConfirmationRow | undefined;
}

export function listPendingConfirmations(): PendingConfirmationRow[] {
  return getDb().prepare(
    `SELECT * FROM pending_confirmations WHERE status = 'pending' ORDER BY created_at ASC`,
  ).all() as PendingConfirmationRow[];
}

/** Approve/deny a pending confirmation. Only transitions rows still in 'pending' (idempotent, race-safe). */
export function resolvePendingConfirmation(id: string, status: 'approved' | 'denied', by: string): { ok: boolean } {
  const r = getDb().prepare(
    `UPDATE pending_confirmations SET status = ?, resolved_at = ?, resolved_by = ?
      WHERE id = ? AND status = 'pending'`,
  ).run(status, new Date().toISOString(), by, id);
  return { ok: r.changes > 0 };
}

/** Fail-closed sweep: mark still-pending rows past their TTL as expired. Returns count expired. */
export function expireStalePendingConfirmations(): number {
  const r = getDb().prepare(
    `UPDATE pending_confirmations SET status = 'expired', resolved_at = ?
      WHERE status = 'pending' AND expires_at < ?`,
  ).run(new Date().toISOString(), new Date().toISOString());
  return r.changes;
}

// ── Notebook active-context pointer (spec: native-notebook-rag) ────────────
// Ephemeral per-session "current notebook". Not authoritative — every notebook
// tool takes an explicit notebook_id and only falls back here when omitted.
export function setActiveNotebook(sessionId: string, notebookId: string): void {
  if (!sessionId) return;
  getDb().prepare(
    `INSERT INTO doc_notebook_context (session_id, notebook_id, updated_at)
       VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET notebook_id = excluded.notebook_id, updated_at = excluded.updated_at`,
  ).run(sessionId, notebookId, new Date().toISOString());
}

export function getActiveNotebook(sessionId: string): string | null {
  if (!sessionId) return null;
  const row = getDb().prepare(
    'SELECT notebook_id FROM doc_notebook_context WHERE session_id = ?',
  ).get(sessionId) as { notebook_id?: string } | undefined;
  return row?.notebook_id ?? null;
}

export function clearActiveNotebook(sessionId: string): void {
  if (!sessionId) return;
  getDb().prepare('DELETE FROM doc_notebook_context WHERE session_id = ?').run(sessionId);
}

// ── Notebook async-ingestion jobs (spec: notebook-rag-v2 §4.4) ─────────────
// Dedicated state machine drained by notebook-ingest-worker's poll loop.
export type IngestJobStatus = 'pending' | 'fetching' | 'parsing' | 'embedding' | 'summarizing' | 'done' | 'failed';

export interface IngestJobRow {
  id: string;
  notebook_id: string;
  session_id: string | null;
  agent_id: string | null;
  source: string;
  status: IngestJobStatus;
  error: string | null;
  progress: number;
  attachment_id: string | null;
  retry_count: number;
  claimed_at: string | null;
  created_at: string;
  updated_at: string;
}

export function createIngestJob(input: {
  id: string; notebookId: string; sessionId: string | null; agentId?: string | null; source: string;
}): void {
  const now = new Date().toISOString();
  getDb().prepare(
    `INSERT INTO doc_notebook_ingest_jobs (id, notebook_id, session_id, agent_id, source, status, progress, retry_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)`,
  ).run(input.id, input.notebookId, input.sessionId, input.agentId ?? null, input.source, now, now);
}

export function getIngestJob(id: string): IngestJobRow | null {
  return (getDb().prepare('SELECT * FROM doc_notebook_ingest_jobs WHERE id = ?').get(id) as IngestJobRow | undefined) ?? null;
}

export function listIngestJobsForNotebook(notebookId: string, limit = 50): IngestJobRow[] {
  return getDb().prepare(
    'SELECT * FROM doc_notebook_ingest_jobs WHERE notebook_id = ? ORDER BY created_at DESC LIMIT ?',
  ).all(notebookId, limit) as IngestJobRow[];
}

/** Atomically claim the oldest pending job (stamps claimed_at + status=fetching). */
export function claimNextIngestJob(): IngestJobRow | null {
  const db = getDb();
  const now = new Date().toISOString();
  const claim = db.transaction((): IngestJobRow | null => {
    const row = db.prepare(
      `SELECT * FROM doc_notebook_ingest_jobs WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1`,
    ).get() as IngestJobRow | undefined;
    if (!row) return null;
    db.prepare(
      `UPDATE doc_notebook_ingest_jobs SET status = 'fetching', claimed_at = ?, updated_at = ? WHERE id = ?`,
    ).run(now, now, row.id);
    return { ...row, status: 'fetching', claimed_at: now, updated_at: now };
  });
  return claim();
}

export function updateIngestJob(id: string, patch: {
  status?: IngestJobStatus; progress?: number; error?: string | null; attachment_id?: string | null; retry_count?: number;
}): void {
  const sets: string[] = ['updated_at = ?'];
  const vals: unknown[] = [new Date().toISOString()];
  if (patch.status !== undefined)        { sets.push('status = ?');        vals.push(patch.status); }
  if (patch.progress !== undefined)      { sets.push('progress = ?');      vals.push(patch.progress); }
  if (patch.error !== undefined)         { sets.push('error = ?');         vals.push(patch.error); }
  if (patch.attachment_id !== undefined) { sets.push('attachment_id = ?'); vals.push(patch.attachment_id); }
  if (patch.retry_count !== undefined)   { sets.push('retry_count = ?');   vals.push(patch.retry_count); }
  vals.push(id);
  getDb().prepare(`UPDATE doc_notebook_ingest_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
}

/** Recover jobs claimed but stranded (worker died mid-run) back to pending. */
export function recoverStaleIngestJobs(maxAgeMs = 10 * 60 * 1000): number {
  const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
  const r = getDb().prepare(
    `UPDATE doc_notebook_ingest_jobs
       SET status = 'pending', claimed_at = NULL, updated_at = ?
     WHERE status NOT IN ('done','failed','pending') AND claimed_at IS NOT NULL AND claimed_at < ?`,
  ).run(new Date().toISOString(), cutoff);
  return r.changes;
}

// ── Notebook eval harness (spec: 2026-08-02-notebook-rag-7-8-overhaul) ───────

export interface EvalSetRow {
  id: string; notebook_id: string; name: string; created_at: string; updated_at: string;
}
export interface EvalQuestionRow {
  id: string; set_id: string; question: string;
  expected_attachment_id: string | null;
  expected_chunk_indices: string | null;   // JSON array
  expected_answer_contains: string | null; // semicolon-separated
  notes: string | null;
}
export interface EvalRunRow {
  id: string; set_id: string; config: string; ran_at: string;
  recall_at_5: number | null; mrr: number | null; mean_score: number | null;
  total_questions: number | null; report: string | null;
}

export function createEvalSet(input: { id: string; notebookId: string; name: string }): void {
  const now = new Date().toISOString();
  getDb().prepare(
    `INSERT INTO doc_notebook_eval_sets (id, notebook_id, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(input.id, input.notebookId, input.name, now, now);
}

export function listEvalSets(notebookId?: string): EvalSetRow[] {
  if (notebookId) {
    return getDb().prepare(
      'SELECT * FROM doc_notebook_eval_sets WHERE notebook_id = ? ORDER BY updated_at DESC'
    ).all(notebookId) as EvalSetRow[];
  }
  return getDb().prepare('SELECT * FROM doc_notebook_eval_sets ORDER BY updated_at DESC').all() as EvalSetRow[];
}

export function getEvalSet(id: string): EvalSetRow | null {
  return (getDb().prepare('SELECT * FROM doc_notebook_eval_sets WHERE id = ?').get(id) as EvalSetRow | undefined) ?? null;
}

export function addEvalQuestion(input: {
  id: string; setId: string; question: string;
  expectedAttachmentId?: string | null;
  expectedChunkIndices?: number[];
  expectedAnswerContains?: string[];
  notes?: string;
}): void {
  getDb().prepare(
    `INSERT INTO doc_notebook_eval_questions
       (id, set_id, question, expected_attachment_id, expected_chunk_indices, expected_answer_contains, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.id, input.setId, input.question,
    input.expectedAttachmentId ?? null,
    input.expectedChunkIndices ? JSON.stringify(input.expectedChunkIndices) : null,
    input.expectedAnswerContains?.length ? input.expectedAnswerContains.join(';') : null,
    input.notes ?? null,
  );
}

export function listEvalQuestions(setId: string): EvalQuestionRow[] {
  return getDb().prepare(
    'SELECT * FROM doc_notebook_eval_questions WHERE set_id = ? ORDER BY id'
  ).all(setId) as EvalQuestionRow[];
}

export function createEvalRun(input: {
  id: string; setId: string; config: Record<string, unknown>;
  recallAt5?: number; mrr?: number; meanScore?: number; totalQuestions?: number; report?: string;
}): void {
  getDb().prepare(
    `INSERT INTO doc_notebook_eval_runs
       (id, set_id, config, recall_at_5, mrr, mean_score, total_questions, report)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.id, input.setId, JSON.stringify(input.config),
    input.recallAt5 ?? null, input.mrr ?? null, input.meanScore ?? null,
    input.totalQuestions ?? null, input.report ?? null,
  );
}

export function getEvalRun(id: string): EvalRunRow | null {
  return (getDb().prepare('SELECT * FROM doc_notebook_eval_runs WHERE id = ?').get(id) as EvalRunRow | undefined) ?? null;
}

export function listEvalRuns(setId: string): EvalRunRow[] {
  return getDb().prepare(
    'SELECT * FROM doc_notebook_eval_runs WHERE set_id = ? ORDER BY ran_at DESC'
  ).all(setId) as EvalRunRow[];
}

/**
 * Permanently delete an agent. Alfred/Sentinel are protected. NULLs out FK
 * references so history isn't lost — we orphan the references. For discord
 * channel routes (non-nullable FK), we DELETE the rows since they're config,
 * not history. Use deactivateAgent() for the soft-delete (status='inactive').
 */
export function deleteAgentHard(id: string): { ok: boolean; reason?: string; cleared?: { tasks: number; messages: number; agentMessagesFrom: number; agentMessagesTo: number; discordRoutes: number } } {
  const agent = getAgentById(id);
  if (!agent) return { ok: false, reason: 'not found' };
  if (agent.name === 'Alfred' || agent.name === 'Sentinel') return { ok: false, reason: `${agent.name} is protected from hard delete` };

  const db = getDb();
  // NULL out FK references so we keep historical context but drop the agent.
  const tasksUpd            = db.prepare('UPDATE tasks SET agent_id = NULL WHERE agent_id = ?').run(id);
  const messagesUpd         = db.prepare('UPDATE messages SET agent_id = NULL WHERE agent_id = ?').run(id);
  const agentMessagesFromUpd= db.prepare('UPDATE agent_messages SET from_agent_id = NULL WHERE from_agent_id = ?').run(id);
  const agentMessagesToUpd  = db.prepare('UPDATE agent_messages SET to_agent_id = NULL WHERE to_agent_id = ?').run(id);
  // Drop spawned-by references too so child temp agents aren't orphaned with a dangling parent_agent_id.
  db.prepare('UPDATE agents SET parent_agent_id = NULL, created_by_agent_id = NULL WHERE parent_agent_id = ? OR created_by_agent_id = ?').run(id, id);

  // NULL out other FK references that allow NULL
  db.prepare('UPDATE sessions SET agent_id = NULL WHERE agent_id = ?').run(id);
  db.prepare('UPDATE hive_mind SET agent_id = NULL WHERE agent_id = ?').run(id);
  db.prepare('UPDATE runs SET initiating_agent_id = NULL WHERE initiating_agent_id = ?').run(id);
  db.prepare('UPDATE comms_notes SET agent_id = NULL WHERE agent_id = ?').run(id);
  db.prepare('UPDATE agent_user_messages SET from_agent_id = NULL WHERE from_agent_id = ?').run(id);
  db.prepare('UPDATE memory_index SET agent_id = NULL WHERE agent_id = ?').run(id);

  // discord_channel_routes has NOT NULL FK — delete the config rows (they're
  // route config, not historical data, so deletion is appropriate here)
  const discordRoutesUpd = db.prepare('DELETE FROM discord_channel_routes WHERE agent_id = ?').run(id);

  db.prepare('DELETE FROM agents WHERE id = ?').run(id);

  // Prevent the seed loop from re-creating built-in agents that were intentionally deleted.
  if (SEEDED_AGENT_NAMES.has(agent.name)) {
    db.prepare(
      'INSERT INTO config_items (key, value, description, is_secret) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(`seed_suppress_${agent.name}`, '1', `Suppress auto-seed for ${agent.name}`, 0);
  }

  logAudit('agent_deleted_hard', 'agent', id, { name: agent.name });
  invalidateAgentsCache();
  return {
    ok: true,
    cleared: {
      tasks:                tasksUpd.changes,
      messages:             messagesUpd.changes,
      agentMessagesFrom:    agentMessagesFromUpd.changes,
      agentMessagesTo:      agentMessagesToUpd.changes,
      discordRoutes:        discordRoutesUpd.changes,
    },
  };
}

// ── Session helpers ───────────────────────────────────────────────────────────

export interface SessionRecord {
  id:            string;
  title:         string | null;
  status:        string;          // 'active' | 'archived'
  agent_id:      string | null;
  message_count: number;
  external_id:   string | null;
  source:        string | null;   // immutable origin classification (set at creation)
  title_source:  string;          // 'default' | 'auto' | 'user'
  pinned:        number;          // 0 | 1
  // v3.2: per-session turn budget override. null = use agent's budget.
  max_turns_override: number | null;
  // Per-session chat-mode override. null = inherit agent.chat_mode; 1 = force
  // plain; 0 = force full agent mode.
  chat_mode:     number | null;
  created_at:    string;
  updated_at:    string;
}

export interface MessageRecord {
  id:         string;
  session_id: string;
  role:       string;
  content:    string;
  agent_id:   string | null;
  tokens_used: number;
  created_at: string;
}

/**
 * Create a session. `source` is the immutable origin classification used by
 * session cleanup — pass one of: comms, spawn, step, sentinel, cron,
 * agent_task, dashboard, cli, terminal, voice, discord, room. Omitting it
 * defaults to 'unknown', which cleanup treats as protected (fail-safe).
 */
export function createSession(
  agentId: string,
  title?: string,
  source: string = 'unknown',
  titleSource?: 'default' | 'auto' | 'user',
): string {
  const id = randomUUID();
  // An explicit title is treated as user-set (so the auto-titler skips it) unless
  // the caller overrides; an omitted title gets the placeholder + 'default' provenance,
  // which makes it eligible for auto-titling.
  const resolvedSource = titleSource ?? (title ? 'user' : 'default');
  getDb().prepare(`
    INSERT INTO sessions (id, title, agent_id, source, title_source) VALUES (?, ?, ?, ?, ?)
  `).run(
    id,
    title ?? `Chat ${new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })}`,
    agentId,
    source,
    resolvedSource,
  );
  return id;
}

/**
 * Look up a session by its stable external key (e.g. "discord::botId::channelId::userId").
 * If no such session exists, creates one and stores the external_id so future
 * lookups hit the same row even after a process restart.
 *
 * This is the correct way for integrations (Discord bot, Slack, etc.) to get a
 * persistent session — avoids the "new session on every restart" bug that occurs
 * when session IDs are cached only in memory.
 */
export function getOrCreateSessionByExternalId(externalId: string, agentId: string, title?: string, source: string = 'unknown'): string {
  const db = getDb();
  const existing = db.prepare('SELECT id FROM sessions WHERE external_id = ?').get(externalId) as { id: string } | undefined;
  if (existing) return existing.id;
  const id = randomUUID();
  const titleSource = title ? 'user' : 'default';
  try {
    db.prepare(`
      INSERT INTO sessions (id, title, agent_id, external_id, source, title_source) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      id,
      title ?? `Discord ${new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })}`,
      agentId, externalId, source, titleSource,
    );
    return id;
  } catch (err) {
    // A concurrent caller won the race and inserted this external_id first
    // (UNIQUE idx_sessions_external). Re-select the existing row instead of
    // creating a duplicate.
    const winner = db.prepare('SELECT id FROM sessions WHERE external_id = ?').get(externalId) as { id: string } | undefined;
    if (winner) return winner.id;
    throw err; // not a uniqueness conflict — surface it
  }
}

export function getSessionById(id: string): SessionRecord | undefined {
  const db = getDb();
  return (db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) ??
          db.prepare('SELECT * FROM sessions WHERE external_id = ?').get(id)) as SessionRecord | undefined;
}

/**
 * Set (or clear) the per-session chat-mode override. value:
 *   true  → force plain completion for this conversation
 *   false → force full agent mode for this conversation
 *   null  → clear the override (inherit the agent's chat_mode default)
 * Resolves external_id → internal id so Discord/CLI sessions work too.
 */
export function setSessionChatMode(sessionId: string, value: boolean | null): void {
  const db = getDb();
  const resolved = (db.prepare('SELECT id FROM sessions WHERE external_id = ?').get(sessionId) as { id: string } | undefined)?.id ?? sessionId;
  db.prepare("UPDATE sessions SET chat_mode = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?")
    .run(value === null ? null : (value ? 1 : 0), resolved);
}

export function getSessions(limit = 50): SessionRecord[] {
  return getDb()
    .prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?')
    .all(limit) as SessionRecord[];
}

export function getSessionsWithPreviews(limit = 100): Array<SessionRecord & { last_message: string | null; last_role: string | null }> {
  // Single query: correlated subqueries use idx_messages_session_created so each
  // inner lookup is O(log N) instead of a full scan. No N+1 prepared statements.
  return getDb().prepare(`
    SELECT s.*,
      (SELECT SUBSTR(content, 1, 101) FROM messages WHERE session_id = s.id ORDER BY created_at DESC LIMIT 1) AS _raw_content,
      (SELECT role              FROM messages WHERE session_id = s.id ORDER BY created_at DESC LIMIT 1) AS last_role
    FROM sessions s
    ORDER BY s.updated_at DESC
    LIMIT ?
  `).all(limit).map((row: unknown) => {
    const r = row as SessionRecord & { _raw_content: string | null; last_role: string | null };
    const raw = r._raw_content;
    const { _raw_content: _, ...rest } = r;
    return {
      ...rest,
      last_message: raw ? (raw.length > 100 ? raw.slice(0, 100) + '…' : raw) : null,
    };
  }) as Array<SessionRecord & { last_message: string | null; last_role: string | null }>;
}

export interface SearchSessionsOpts {
  q?: string;
  source?: string;
  status?: string;
  pinned?: boolean;
  limit?: number;
  offset?: number;
}

export function searchSessions(opts: SearchSessionsOpts = {}): {
  items: Array<SessionRecord & { last_message: string | null; last_role: string | null }>;
  total: number;
  limit: number;
  offset: number;
} {
  const db = getDb();
  const limit  = Math.min(100, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);

  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.q) {
    // Match title OR the most recent message content.
    where.push(`(s.title LIKE ? OR EXISTS(SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.content LIKE ?))`);
    params.push(`%${opts.q}%`, `%${opts.q}%`);
  }
  if (opts.source) { where.push('s.source = ?'); params.push(opts.source); }
  if (opts.status) { where.push('s.status = ?'); params.push(opts.status); }
  if (opts.pinned !== undefined) { where.push('s.pinned = ?'); params.push(opts.pinned ? 1 : 0); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = (db.prepare(`SELECT COUNT(*) AS n FROM sessions s ${whereSql}`).get(...params) as { n: number }).n;

  const rows = db.prepare(`
    SELECT s.*,
      (SELECT SUBSTR(content, 1, 101) FROM messages WHERE session_id = s.id ORDER BY created_at DESC LIMIT 1) AS _raw_content,
      (SELECT role              FROM messages WHERE session_id = s.id ORDER BY created_at DESC LIMIT 1) AS last_role
    FROM sessions s
    ${whereSql}
    ORDER BY s.updated_at DESC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset).map((row: unknown) => {
    const r = row as SessionRecord & { _raw_content: string | null; last_role: string | null };
    const raw = r._raw_content;
    const { _raw_content: _, ...rest } = r;
    return { ...rest, last_message: raw ? (raw.length > 100 ? raw.slice(0, 100) + '…' : raw) : null };
  }) as Array<SessionRecord & { last_message: string | null; last_role: string | null }>;

  return { items: rows, total, limit, offset };
}

export function getSessionMessages(sessionId: string): MessageRecord[] {
  const db = getDb();
  // Resolve external_id (e.g. "s-1042") to the internal UUID before querying messages.
  const resolved = (db.prepare('SELECT id FROM sessions WHERE external_id = ?').get(sessionId) as { id: string } | undefined)?.id ?? sessionId;
  return db
    .prepare(`
      SELECT m.*, a.name AS agent_name
      FROM messages m
      LEFT JOIN agents a ON a.id = m.agent_id
      WHERE m.session_id = ?
      ORDER BY m.created_at ASC
    `)
    .all(resolved) as MessageRecord[];
}

export function updateSessionTitle(sessionId: string, title: string, source: 'auto' | 'user' = 'user'): void {
  getDb().prepare(
    `UPDATE sessions SET title = ?, title_source = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  ).run(title, source, sessionId);
}

export function setSessionPinned(sessionId: string, pinned: boolean): void {
  getDb().prepare(
    `UPDATE sessions SET pinned = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  ).run(pinned ? 1 : 0, sessionId);
}

export function setSessionStatus(sessionId: string, status: 'active' | 'archived'): void {
  getDb().prepare(
    `UPDATE sessions SET status = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  ).run(status, sessionId);
}

/** Recompute message_count from ground truth (the messages table) and persist it.
 *  Returns the recomputed count. Used by mergeSessions and available for any future
 *  path that trims messages without deleting the session. */
export function recalcMessageCount(sessionId: string): number {
  const db = getDb();
  const n = (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as { n: number }).n;
  db.prepare(
    `UPDATE sessions SET message_count = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  ).run(n, sessionId);
  return n;
}

export function deleteSession(sessionId: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM session_prompts WHERE session_id = ?').run(sessionId);
    // Clean up the session's purely-ephemeral children too. FK enforcement is
    // OFF at runtime, so without this they'd be left as orphan rows pointing at a
    // deleted session. runs (per-turn telemetry) and session_uploads (session-
    // scoped files) have no value once the session is gone.
    //
    // session_uploads is DELETED here, not evicted. Deliberate: the TTL sweep
    // evicts (keeps the row + its derived work, drops the bytes) because that is
    // capacity reclaim, but an explicit session delete is user intent to remove
    // the conversation — and the row carries the filename plus a vision
    // description / transcript OF the content. Retaining that past an explicit
    // delete would defeat the request. Do not "unify" these two paths.
    // tasks / memories /
    // memory_index are intentionally NOT touched here — they carry independent
    // value and their retention on session delete is a separate decision (and
    // memory is mid-migration to Supabase).
    db.prepare('DELETE FROM runs WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM session_uploads WHERE session_id = ?').run(sessionId);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
  })();
  logAudit('session_deleted', 'session', sessionId);
}

// ── Session prompts (WS1 prompt-cache stability) ───────────────────────────

export function getSessionPrompt(sessionId: string, agentId: string | undefined): { prompt: string; prompt_hash: string } | undefined {
  return getDb().prepare(
    'SELECT prompt, prompt_hash FROM session_prompts WHERE session_id = ? AND agent_id = ?',
  ).get(sessionId, agentId ?? '') as { prompt: string; prompt_hash: string } | undefined;
}

export function upsertSessionPrompt(sessionId: string, agentId: string | undefined, prompt: string, promptHash: string): void {
  getDb().prepare(`
    INSERT INTO session_prompts (session_id, agent_id, prompt, prompt_hash, updated_at)
    VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    ON CONFLICT(session_id, agent_id) DO UPDATE SET
      prompt = excluded.prompt,
      prompt_hash = excluded.prompt_hash,
      updated_at = excluded.updated_at
  `).run(sessionId, agentId ?? '', prompt, promptHash);
}

/**
 * Merge one or more sessions into a single target session.
 *
 * All messages from `mergeSessionIds` are re-homed onto `keepSessionId` via a
 * single UPDATE. The now-empty source sessions are then deleted (messages first,
 * then the session row). The `message_count` on the surviving session is
 * recalculated from the DB so it reflects the new total.
 *
 * Optionally stamps `externalId` on the survivor if it does not already have one.
 *
 * All three writes happen inside a transaction so a mid-flight crash cannot
 * leave messages orphaned on a deleted session.
 *
 * Returns the number of source sessions deleted and messages re-homed.
 */
export function mergeSessions(
  keepSessionId: string,
  mergeSessionIds: string[],
  externalId?: string | null,
): { merged: number; messagesRehoused: number } {
  if (mergeSessionIds.length === 0) return { merged: 0, messagesRehoused: 0 };

  const db = getDb();

  const doMerge = db.transaction(() => {
    // Build an IN(...) placeholder list — safe because these are our own UUIDs.
    const placeholders = mergeSessionIds.map(() => '?').join(', ');

    // Re-home all messages from the source sessions to the survivor.
    const moveResult = db.prepare(
      `UPDATE messages SET session_id = ? WHERE session_id IN (${placeholders})`
    ).run(keepSessionId, ...mergeSessionIds);

    // Delete the now-empty source sessions (messages row already re-homed above).
    db.prepare(`DELETE FROM sessions WHERE id IN (${placeholders})`).run(...mergeSessionIds);

    // Recalculate message_count on the survivor from ground truth.
    recalcMessageCount(keepSessionId);

    // Stamp external_id on the survivor only if it does not already have one.
    if (externalId) {
      db.prepare(
        `UPDATE sessions SET external_id = ? WHERE id = ? AND external_id IS NULL`
      ).run(externalId, keepSessionId);
    }

    return { merged: mergeSessionIds.length, messagesRehoused: moveResult.changes };
  });

  const result = doMerge();
  logAudit('sessions_merged', 'session', keepSessionId, {
    merged: mergeSessionIds,
    messagesRehoused: result.messagesRehoused,
    externalId: externalId ?? null,
  });
  return result;
}

export function saveMessage(
  sessionId: string,
  role: 'user' | 'assistant',
  content: string,
  agentId?: string,
): void {
  const id = randomUUID();
  const database = getDb();
  database.prepare(`
    INSERT INTO messages (id, session_id, role, content, agent_id) VALUES (?, ?, ?, ?, ?)
  `).run(id, sessionId, role, redactSecretShapes(content), agentId ?? null);
  database.prepare(`
    UPDATE sessions SET message_count = message_count + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?
  `).run(sessionId);
  // Auto-title hook. Dynamic import avoids a static db→session-namer→db cycle.
  // The namer is fully guarded (provenance + >=2 msgs + user-facing source) and
  // fire-and-forget; failures never affect the message write.
  if (role === 'assistant') {
    void import('./system/session-namer')
      .then(m => m.maybeGenerateSessionTitle(sessionId))
      .catch(() => { /* namer module load failed — ignore */ });
  }
}

export function deleteLastUserMessage(sessionId: string, agentId?: string): void {
  const db = getDb();
  const row = agentId
    ? db.prepare(`SELECT id FROM messages WHERE session_id = ? AND agent_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1`).get(sessionId, agentId) as { id: string } | undefined
    : db.prepare(`SELECT id FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1`).get(sessionId) as { id: string } | undefined;
  if (!row) return;
  db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
  db.prepare(`UPDATE sessions SET message_count = MAX(0, message_count - 1), updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`).run(sessionId);
}

export function getAlfredAgent(): AgentRecord | undefined {
  return getAgentByName('Alfred');
}

export function getSentinelAgent(): AgentRecord | undefined {
  return getAgentByName('Sentinel');
}

// ── Logging helpers ───────────────────────────────────────────────────────────

/** Who performed an audited action. `kind` separates a human operator from an
 *  agent-issued API call. NOTE: for HTTP callers this is SELF-ASSERTED via
 *  request header — it is attribution, not authorization. Treat 'asserted' as
 *  "claimed, unproven" and 'unattributed' as "caller said nothing". */
export interface AuditActor {
  id?: string | null;
  kind?: string | null;
}

export function logAudit(action: string, entityType?: string, entityId?: string, details?: unknown, actor?: AuditActor): void {
  getDb().prepare(`
    INSERT INTO audit_logs (id, action, entity_type, entity_id, details, actor, actor_kind)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(),
    action,
    entityType ?? null,
    entityId ?? null,
    details !== undefined ? redactSecretShapes(JSON.stringify(details)) : null,
    actor?.id ?? null,
    // Every pre-existing call site passes no actor, and that reads back as
    // 'unattributed' rather than being silently blank.
    actor?.kind ?? 'unattributed',
  );
}

export function logAnalytics(eventType: string, data?: unknown, sessionId?: string): void {
  getDb().prepare(`
    INSERT INTO analytics_events (id, event_type, data, session_id)
    VALUES (?, ?, ?, ?)
  `).run(
    randomUUID(),
    eventType,
    data !== undefined ? JSON.stringify(data) : null,
    sessionId ?? null,
  );
}

// ── Skill telemetry (Pillar 3 of MED skill plan) ─────────────────────────────
// Passive: every call records one row. No throttling, no warnings, no pruning
// suggestions. The Skills page reads aggregates from this table to show fire
// counts and last-used timestamps. That's it. Frontier-model users will
// ignore the data; low-tier users will use it to consolidate skills.
//
// We deliberately DON'T:
//   - Aggregate at write time (a row per injection is cheap; aggregation is
//     a single read-side query)
//   - Tie this to audit_logs (parsing JSON for every dashboard tick is wasteful)
//   - Track "correction rate" yet — that needs a clean signal we don't have
//     ergonomically today. Leave it for a future iteration.

export interface SkillInvocationInput {
  skillName:  string;
  agentId?:   string | null;
  sessionId?: string | null;
  /** Agent's model_tier at injection time. Lets us see if low-tier injections pay off. */
  tier?:      string | null;
  /** 'declared' (agent explicitly listed the skill) | 'always_on' (forced by frontmatter). */
  source?:    'declared' | 'always_on' | string | null;
}

export function recordSkillInvocation(inp: SkillInvocationInput): void {
  try {
    getDb().prepare(`
      INSERT INTO skill_invocations (skill_name, agent_id, session_id, tier, source)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      inp.skillName,
      inp.agentId  ?? null,
      inp.sessionId ?? null,
      inp.tier      ?? null,
      inp.source    ?? null,
    );
  } catch {
    // Telemetry must never throw — if the table is missing or locked, the
    // user's actual skill execution continues unaffected.
  }
}

/** Aggregate row returned by getSkillTelemetry(). One per skill in the table. */
export interface SkillTelemetryRow {
  skill_name:    string;
  fire_count:    number;       // total injections all-time
  last_fired_at: string | null;
  unique_agents: number;
  unique_sessions: number;
  /** Counts by tier — gives a sense of which tiers actually use the skill. */
  by_tier:       Record<string, number>;
}

/** Return one row per skill that has ever been injected. Skills with zero
 *  invocations are NOT returned — the caller (Skills page) merges this against
 *  the live catalog from skill-loader so dormant skills show as "never fired". */
export function getSkillTelemetry(): SkillTelemetryRow[] {
  const rows = getDb().prepare(`
    SELECT skill_name,
           COUNT(*)                              AS fire_count,
           MAX(injected_at)                      AS last_fired_at,
           COUNT(DISTINCT agent_id)              AS unique_agents,
           COUNT(DISTINCT session_id)            AS unique_sessions
    FROM skill_invocations
    GROUP BY skill_name
  `).all() as Array<{
    skill_name: string; fire_count: number; last_fired_at: string | null;
    unique_agents: number; unique_sessions: number;
  }>;

  // Pull per-tier breakdowns in one extra query, then join in memory. Saves us
  // from a much uglier GROUP BY with conditional aggregates.
  const tierRows = getDb().prepare(`
    SELECT skill_name, COALESCE(tier, 'unknown') AS tier, COUNT(*) AS n
    FROM skill_invocations
    GROUP BY skill_name, tier
  `).all() as Array<{ skill_name: string; tier: string; n: number }>;

  const tierMap = new Map<string, Record<string, number>>();
  for (const r of tierRows) {
    const m = tierMap.get(r.skill_name) ?? {};
    m[r.tier] = r.n;
    tierMap.set(r.skill_name, m);
  }

  return rows.map(r => ({
    skill_name:      r.skill_name,
    fire_count:      r.fire_count,
    last_fired_at:   r.last_fired_at,
    unique_agents:   r.unique_agents,
    unique_sessions: r.unique_sessions,
    by_tier:         tierMap.get(r.skill_name) ?? {},
  }));
}

// ── Runs (v2.0 run grouping) ─────────────────────────────────────────────────

export type RunStatus = 'running' | 'done' | 'error' | 'paused' | 'detached' | 'dropped' | 'stopped';

export interface RunRecord {
  id:                  string;
  session_id:          string | null;
  parent_run_id:       string | null;
  origin:              string;
  initiating_agent_id: string | null;
  user_message:        string;
  final_output:        string | null;
  status:              RunStatus;
  is_multi_agent:      number;
  step_count:          number;
  total_input_tokens:  number;
  total_output_tokens: number;
  duration_ms:         number | null;
  error_text:          string | null;
  started_at:          string;
  ended_at:            string | null;
  // v3.2: resumable runs.
  current_activity:    string | null;
  last_heartbeat_at:   string | null;
  partial_output:      string | null;
  turn_number:         number;
  detached_at:         string | null;
  // Background-generation delivery.
  delivery_target:     string | null;   // JSON: { botId, channelId, messageId, userId, guildId }
  delivered:           number;          // 0 = pending, 1 = delivered, -1 = permanently failed
  notify_attempts:     number;
}

/** Alias used by callers that just want the same row shape. */
export type RunRow = RunRecord;

export interface StartRunInput {
  origin:              string;
  sessionId?:          string | null;
  parentRunId?:        string | null;
  initiatingAgentId?:  string | null;
  userMessage:         string;
  deliveryTarget?:     Record<string, unknown> | null;
}

export function startRun(input: StartRunInput): string {
  const id = randomUUID();
  try {
    getDb().prepare(`
      INSERT INTO runs (
        id, session_id, parent_run_id, origin, initiating_agent_id, user_message, delivery_target
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.sessionId ?? null,
      input.parentRunId ?? null,
      input.origin,
      input.initiatingAgentId ?? null,
      redactSecretShapes(input.userMessage),
      input.deliveryTarget ? JSON.stringify(input.deliveryTarget) : null,
    );
  } catch (err) {
    logger.warn('startRun: insert failed', { error: (err as Error).message });
  }
  return id;
}

export interface EndRunPatch {
  status?:              'done' | 'error' | 'paused' | 'stopped' | 'dropped';
  final_output?:        string | null;
  is_multi_agent?:      boolean;
  step_count?:          number;
  total_input_tokens?:  number;
  total_output_tokens?: number;
  error_text?:          string | null;
}

/**
 * Persist a transcript marker for a turn that terminated WITHOUT producing an
 * assistant message. Exactly-once per run, independent of delivery.
 *
 * WHY THIS EXISTS AT THE RUN-LIFECYCLE LAYER AND NOT IN DELIVERY
 * --------------------------------------------------------------
 * A failed turn leaves the user's message in `messages` with no assistant reply
 * after it. The agent's next turn therefore cannot distinguish "I was asked this
 * and the attempt died" from "I was never asked this" — so a follow-up like
 * "did you finish it" / "you got cut off" resolves "it" to the most recent topic
 * the agent ACTUALLY answered, which is a different, earlier request. The agent
 * then confidently reports on the wrong task. Measured live 2026-10-16: agent
 * Asagi was given an instruction at 18:01:10Z, the turn aborted, and at 18:58:55Z
 * answered about a 2-day-old topic instead — twice in one afternoon, because the
 * second attempt aborted the same way.
 *
 * run-delivery.ts already understood this and persists a notice — but ONLY on its
 * non-Discord branch. The Discord branch posts to the channel and returns without
 * ever writing to `messages`, and discord-placeholder-monitor.ts (the second
 * Discord delivery path) does the same. Worse, the monitor claims the run by
 * setting delivered=1 at start specifically to make deliverRun() bail, so for the
 * common Discord path NEITHER writer runs. Net effect measured over 30 days:
 * 90 failed Discord-origin runs, 0 persisted notices.
 *
 * That is why this does not live in either delivery path. "The user was told" and
 * "the transcript was told" are different obligations with different audiences,
 * and tying the second to the first means every delivery race, retry, permanent
 * Discord error and optimistic claim silently drops the transcript record.
 *
 * EXACTLY-ONCE: the UPDATE is the claim. SQLite is single-writer, so the
 * conditional write either flips 0→1 (we own it, write the marker) or matches no
 * row (someone already did). This holds across both call sites and across
 * endRun()'s known double-fire, with no coordination between them.
 *
 * DELIBERATELY NOT INCLUDED: the run's partial_output. The user already saw it on
 * Discord. Writing streamed progress narration into the transcript as if it were
 * an answer is the exact thing that misled the agent above — confident prose
 * ("Found it —", "got both checks done") reads as a result. The marker's job is
 * to record that the request was NOT fulfilled; partial_output stays on the run
 * row for anyone debugging.
 *
 * Does NOT feed the memory pipeline: saveMessage() is a plain INSERT plus a
 * session counter bump (extraction is driven by providerSyncTurn, which a failed
 * turn never reaches). So a marker cannot be extracted as a finding.
 */
export function recordFailedTurnMarker(runId: string, reason?: string | null): void {
  try {
    const claim = getDb()
      .prepare('UPDATE runs SET failure_marked = 1 WHERE id = ? AND failure_marked = 0')
      .run(runId);
    if (claim.changes === 0) return; // already marked — nothing to do

    const row = getDb()
      .prepare('SELECT session_id, initiating_agent_id FROM runs WHERE id = ?')
      .get(runId) as { session_id: string | null; initiating_agent_id: string | null } | undefined;
    // No session → no transcript to repair (background/agent-task runs). The
    // claim still stands so a later call can't write a marker nowhere.
    if (!row?.session_id) return;

    // Bounded: error_text is provider-shaped and occasionally enormous.
    // Cap stays 200 here (a short parenthetical inside a longer marker), but
    // the normalization is now shared with the two alfred.ts relays — three
    // independent copies of this rule is how one of them stayed unbounded.
    const why = boundErrorText(reason, 200);
    const marker =
      `⚠️ **That turn failed before I could answer.**${why ? ` (${why})` : ''}\n\n` +
      `The request immediately above was NOT fulfilled — no answer was produced and no ` +
      `conclusions were reached. If the next message refers back ("did you do it", "you ` +
      `got cut off", "what happened"), it means THAT unanswered request — not any earlier topic.`;

    saveMessage(row.session_id, 'assistant', marker, row.initiating_agent_id ?? undefined);
    logger.info('recordFailedTurnMarker: wrote transcript marker', {
      runId, sessionId: row.session_id, agentId: row.initiating_agent_id ?? null,
    });
  } catch (err) {
    // Fail-safe: a missing marker degrades continuity, but throwing here would
    // break run termination itself. Never let this abort endRun/markRunDropped.
    logger.warn('recordFailedTurnMarker: failed', { runId, err: (err as Error).message });
  }
}

export function endRun(runId: string, patch: EndRunPatch = {}): void {
  // Single source of truth for the default: a caller that omits status is
  // reporting a clean finish. Derived once so the UPDATE, the error_text clear
  // and the event emit below can never disagree about what status was written.
  let finalStatus = patch.status ?? 'done';

  // BOUND ONCE, HERE, BECAUSE THIS IS THE ONLY WRITER.
  //
  // error_text is provider-shaped and occasionally enormous. MEASURED on this
  // database: 1137 of 1164 non-empty values are <=200 chars (97.7%), 1149 are
  // <=600 (98.7%) — and the longest is 43,795. So a 600-char bound passes
  // virtually every real error through UNTOUCHED and clips only the pathological
  // tail (a degenerate tool-call argument echoed back by the provider).
  //
  // Doing it at the write rather than at each read is what makes it complete:
  // every downstream consumer reads this value back, so one bound here covers
  // the agentBus 'error' emit below, the /api/chat/resume snapshot relay, and
  // the reconnect poll — four user-facing surfaces that were each interpolating
  // the raw value. Patching them individually would have left the next reader
  // unguarded by default.
  //
  // NULL AND undefined ARE PRESERVED EXACTLY. They are not "empty errors" —
  // undefined means "do not touch this column" and null means "clear it", and
  // the done-means-success invariant (plus its tests) distinguishes NULL from
  // ''. Coercing either into a string here would write '' and break that.
  const boundedErrorText =
    typeof patch.error_text === 'string' && patch.error_text.length > 0
      ? boundErrorText(patch.error_text)
      : patch.error_text;

  // A blind success-stamp must not relabel a run that already RECORDED a failure.
  //
  // The companion to the error_text clear below. That clause encodes "done means
  // the run succeeded"; this one stops a caller asserting 'done' over a run whose
  // own loop already reported otherwise. Both are needed: without the clear, a
  // survived drop reads as failed forever; without this, a real failure reads as
  // delivered success.
  //
  // The live offender is the dashboard chat route, which calls
  // endRun(status:'done', final_output) unconditionally after the agent call
  // returns — it cannot see a failure, because chatStream() reports one by
  // returning normally. That overwrote genuine failures as successes 14 times in
  // 14 days before this guard.
  //
  // Scoped to a prior 'error' ONLY, deliberately:
  //   * 'dropped' MUST still promote to 'done'. That is the legitimate recovery
  //     (a stale-heartbeat sweep or restart reconcile wrote the row off, the run
  //     was in fact alive and finished) and is exactly what the clear below
  //     exists to tidy up. Blocking it would resurrect the 504-row contradiction.
  //   * 'stopped' likewise — a user-stopped run that still completes is a
  //     success, and /api/chat/stop's reason is not a loop-reported failure.
  // 'error' is the only status written exclusively by endRun itself (markRunDropped
  // writes 'dropped'; /api/chat/stop writes 'stopped'), so it is the only one that
  // carries a first-hand verdict from the code that ran the turn.
  //
  // An explicit error_text opts out: a caller passing one is making a deliberate
  // statement about this run's outcome, not blind-stamping a default.
  let priorTerminalEmitted = false;
  if (finalStatus === 'done' && patch.error_text === undefined) {
    try {
      const prior = getDb()
        .prepare('SELECT status FROM runs WHERE id = ?')
        .get(runId) as { status: string } | undefined;
      if (prior?.status === 'error') {
        finalStatus = 'error';
        // Only endRun writes 'error', and it emits a terminal event whenever its
        // UPDATE lands — so one already fired for this run. Suppress the second
        // so watchers see exactly one terminal event per run. The non-status
        // fields below (final_output, token counts, ended_at) still apply: the
        // streamed text is a real artifact of the attempt and worth keeping.
        priorTerminalEmitted = true;
      }
    } catch {
      // Unreadable row — fall through and behave exactly as before the guard.
    }
  }

  const sets: string[] = [
    "ended_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')",
    "duration_ms = CAST((julianday('now') - julianday(started_at)) * 86400000 AS INTEGER)",
    'status = ?',
  ];
  const params: unknown[] = [finalStatus];

  if (patch.final_output        !== undefined) { sets.push('final_output = ?');        params.push(patch.final_output === null ? null : redactSecretShapes(patch.final_output)); }
  if (patch.is_multi_agent      !== undefined) { sets.push('is_multi_agent = ?');      params.push(patch.is_multi_agent ? 1 : 0); }
  if (patch.step_count          !== undefined) {
    // Explicit value wins verbatim — e.g. alfred.ts's decomposition path passes
    // decomp.steps.length, which counts SUB-AGENT LEGS, not tool calls. Do not
    // let the derivation below "unify" that with a traced-step count; the two
    // numbers mean different things and callers that pass one are asserting it
    // on purpose.
    sets.push('step_count = ?');
    params.push(patch.step_count);
  } else {
    // Derive from run_steps when the caller omits it. Most callers (notably
    // the entire openai-agents-backbone path) never pass step_count at all, so
    // without this the column just reads its DEFAULT 0 forever — covered by an
    // index on (run_id, seq) so the COUNT is cheap. A SET to the counted value,
    // never an increment, so a second endRun() call on the same run (the
    // dropped -> done recovery path) re-derives rather than double-counts.
    //
    // Meaning note: this counts rows in run_steps, i.e. "traced steps" per
    // Traces Phase A — it excludes Composio calls and exec-agent native
    // built-ins that never get a run_steps row. Not a complete tool-call count.
    try {
      const { count } = getDb()
        .prepare('SELECT COUNT(*) AS count FROM run_steps WHERE run_id = ?')
        .get(runId) as { count: number };
      sets.push('step_count = ?');
      params.push(count);
    } catch {
      // Step-count bookkeeping must never crash the chat path (bumpRunTokens
      // convention) — leave the column untouched for this UPDATE if it throws.
    }
  }
  if (patch.total_input_tokens  !== undefined) { sets.push('total_input_tokens = ?');  params.push(patch.total_input_tokens); }
  if (patch.total_output_tokens !== undefined) { sets.push('total_output_tokens = ?'); params.push(patch.total_output_tokens); }

  if (patch.error_text !== undefined) {
    // An explicit value always wins, including an explicit null.
    sets.push('error_text = ?');
    params.push(boundedErrorText);
  } else if (finalStatus === 'done') {
    // A run reaching 'done' succeeded, so any error_text still on the row is a
    // stale artifact from an earlier NON-clean write that this run then survived
    // — the restart reconcile (RESTART_RECONCILE_REASON), a stale-heartbeat drop,
    // or /api/chat/stop's raw UPDATE. Without this clear, 'done' + error_text
    // persists forever and reads as a failed-but-successful run; 504 historical
    // rows carry exactly that contradiction.
    //
    // Scoped to 'done' ONLY, deliberately. 'error'/'dropped'/'stopped' reaching
    // here without an explicit error_text must keep whatever reason an earlier
    // writer recorded — clearing those would erase the only diagnostic we have
    // (e.g. /api/chat/stop sets 'user requested stop' by raw SQL, then a later
    // endRun(status:'stopped') would blank it).
    sets.push('error_text = NULL');
  }

  params.push(runId);
  try {
    getDb().prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    // A failed turn produces no assistant message, which leaves the next turn
    // unable to tell "asked and the attempt died" from "never asked" — see
    // recordFailedTurnMarker() for the measured consequence. Written here rather
    // than in a delivery path because every delivery path is conditional on the
    // user's surface, and the transcript obligation is not.
    //
    // BEFORE the terminal emit, deliberately: run-delivery subscribes to that
    // event and reads the session, so the transcript must already be repaired.
    // Not gated on priorTerminalEmitted — the claim inside is the idempotency,
    // and on a downgraded done→error call the original endRun(error) already
    // wrote the marker, so the claim no-ops.
    if (finalStatus === 'error') {
      // RAW on purpose, unlike the two bounded consumers above: this applies its
      // OWN tighter 200-char bound, and handing it the already-clipped string
      // would make its "truncated N chars" count relative to the clip rather
      // than to the real error.
      recordFailedTurnMarker(runId, patch.error_text ?? null);
    }
    // Notify delivery subscribers once the terminal state is committed.
    // 'paused' is not terminal; 'dropped' is handled by the delivery sweeper.
    // Emitted inside the try so a failed UPDATE never fires a stale event.
    // Skipped when the guard above downgraded this call — the earlier
    // endRun(status:'error') already fired the one terminal event for this run.
    if (!priorTerminalEmitted
      && (finalStatus === 'done' || finalStatus === 'error' || finalStatus === 'stopped')) {
      try {
        runEvents.emit('run:terminal', { runId, status: finalStatus } as RunTerminalEvent);
      } catch {
        // Event emission must never crash the chat path.
      }
    }
    // Also announce on the live agent bus so attached SSE watchers (resume
    // connections, secondary tabs) learn about the terminal state instantly.
    // The primary /api/chat stream skips its 'done' SSE write when the client
    // disconnected mid-run — without this emit, those watchers only caught up
    // via the resume endpoint's 1.5s DB poll (or showed "thinking" forever).
    try {
      const row = priorTerminalEmitted
        ? undefined
        : getDb().prepare('SELECT session_id FROM runs WHERE id = ?').get(runId) as { session_id: string | null } | undefined;
      if (row?.session_id) {
        if (finalStatus === 'error' || finalStatus === 'dropped') {
          // Bounded: this event is relayed verbatim onto the user-facing
          // /api/chat/resume SSE stream (routes.ts), so an unbounded value here
          // becomes an oversized frame on the dashboard's own chat path.
          agentBus.emitAgent({ type: 'error', sessionId: row.session_id, runId, message: boundedErrorText ?? `run ended (${finalStatus})` });
        } else {
          agentBus.emitAgent({ type: 'thought_end', sessionId: row.session_id, runId, signal: finalStatus });
        }
      }
    } catch {
      // Bus emission must never crash the chat path.
    }
  } catch (err) {
    logger.warn('endRun: update failed', { runId, error: (err as Error).message });
  }
}

/**
 * Increment a run's running token counters. Called per LLM iteration so that
 * tool-loop turns and multi-agent step turns all roll up into the parent run.
 */
export function bumpRunTokens(runId: string, inputTokens: number, outputTokens: number): void {
  try {
    getDb().prepare(`
      UPDATE runs
         SET total_input_tokens  = total_input_tokens  + ?,
             total_output_tokens = total_output_tokens + ?
       WHERE id = ?
    `).run(inputTokens | 0, outputTokens | 0, runId);
  } catch {
    // Token bookkeeping must never crash the chat path.
  }
}

/**
 * v3.2: heartbeat + checkpoint write. Called every N seconds by the heartbeat
 * emitter so a detached / disconnected client can resume by reading
 * runs.partial_output + runs.current_activity. Best-effort — must never crash
 * the agent loop.
 */
export function updateRunHeartbeat(
  runId: string,
  activity: string,
  turnNumber: number,
  partialOutput?: string,
): void {
  try {
    const sets: string[] = [
      "last_heartbeat_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')",
      'current_activity = ?',
      'turn_number = ?',
    ];
    const params: unknown[] = [activity, turnNumber | 0];
    if (partialOutput !== undefined) {
      sets.push('partial_output = ?');
      params.push(partialOutput);
    }
    params.push(runId);
    getDb().prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  } catch {
    // bookkeeping must never crash the chat path
  }
}

/**
 * v3.2: append a chunk to runs.partial_output. Called on every streamed chunk
 * so a disconnected client can replay all accumulated output on resume.
 * Uses SQLite COALESCE-concat so we don't have to round-trip the full string.
 */
export function appendPartialOutput(runId: string, chunk: string): void {
  if (!chunk) return;
  try {
    getDb().prepare(
      `UPDATE runs SET partial_output = COALESCE(partial_output, '') || ? WHERE id = ?`
    ).run(chunk, runId);
  } catch {
    // bookkeeping must never crash the chat path
  }
}

/**
 * v3.2: mark a run as detached (client disconnected, but the agent loop is
 * still running and will continue writing to partial_output). The run will
 * naturally flip to 'done' / 'paused' / 'stopped' when the loop ends.
 */
export function detachRun(runId: string): void {
  try {
    getDb().prepare(
      `UPDATE runs
          SET status = 'detached',
              detached_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
        WHERE id = ?
          AND status = 'running'`
    ).run(runId);
  } catch (err) {
    logger.warn('detachRun: update failed', { runId, error: (err as Error).message });
  }
}

/**
 * v3.2: find the most recent resumable run for a session. Used by
 * GET /api/chat/resume/:sessionId to re-attach to an in-flight or just-
 * completed turn after a network blip.
 */
export function findResumableRun(sessionId: string): RunRecord | null {
  try {
    const row = getDb().prepare(`
      SELECT * FROM runs
       WHERE session_id = ?
         AND status IN ('running','detached','paused','done','error','stopped')
       ORDER BY started_at DESC
       LIMIT 1
    `).get(sessionId) as RunRecord | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * Most recent run for a session regardless of status — used by the subtask
 * continuation to recover the origin + Discord delivery_target so a proactive
 * follow-up lands on the same surface the user is on.
 */
export function getLatestRunForSession(sessionId: string): RunRecord | null {
  try {
    const row = getDb().prepare(
      `SELECT * FROM runs WHERE session_id = ? ORDER BY started_at DESC LIMIT 1`,
    ).get(sessionId) as RunRecord | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

/** True if the session has a run currently mid-flight (a live turn the user is
 *  watching / interacting with). The subtask continuation skips proactive
 *  follow-ups while one is active to avoid colliding with a live reply. */
export function sessionHasActiveRun(sessionId: string): boolean {
  try {
    const row = getDb().prepare(
      `SELECT 1 FROM runs WHERE session_id = ? AND status IN ('running','detached') LIMIT 1`,
    ).get(sessionId) as { 1: number } | undefined;
    return !!row;
  } catch {
    return false;
  }
}

/**
 * v3.2: mark a run as dropped (the heartbeat went stale — the host process
 * almost certainly died mid-run). Called by the sentinel sweep.
 */
export function markRunDropped(runId: string, reason: string): void {
  try {
    const res = getDb().prepare(`
      UPDATE runs
         SET status     = 'dropped',
             error_text = ?,
             ended_at   = strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
             duration_ms = CAST((julianday('now') - julianday(started_at)) * 86400000 AS INTEGER)
       WHERE id = ?
         AND status IN ('running','detached','paused')
    `).run(reason, runId);
    // Unstick any live watchers immediately (resume connections would
    // otherwise wait for their next DB poll to notice the drop).
    if (res.changes > 0) {
      // Same transcript obligation as endRun(status:'error') — a dropped run
      // (stale heartbeat, restart reconcile) also leaves the user's message with
      // no reply after it. This is the restart-killed-turn case specifically.
      recordFailedTurnMarker(runId, reason);
      try {
        const row = getDb().prepare('SELECT session_id FROM runs WHERE id = ?').get(runId) as { session_id: string | null } | undefined;
        if (row?.session_id) {
          agentBus.emitAgent({ type: 'error', sessionId: row.session_id, runId, message: reason });
        }
      } catch { /* best-effort */ }
      // Re-arm the subtask continuation for any session parked 'pending' behind
      // this run. A dropped run is NOT a clean terminal, so it does NOT fire
      // 'run:terminal' (that would also wake run-delivery / run-continuation and
      // double-deliver). This dedicated signal is consumed ONLY by the subtask
      // continuation's re-arm listener.
      try {
        runEvents.emit('run:dropped', { runId, status: 'dropped' } as RunTerminalEvent);
      } catch { /* event emission must never crash */ }
    }
  } catch (err) {
    logger.warn('markRunDropped: update failed', { runId, error: (err as Error).message });
  }
}

/**
 * v3.2: list runs whose heartbeat hasn't ticked within `maxAgeMs`. These are
 * candidates for the stale-run sweep. We only flag runs that are CURRENTLY
 * marked 'running' (or 'detached') — the others have already terminated.
 *
 * `last_heartbeat_at IS NULL` is treated as "never beat" — those are flagged
 * too if started_at is older than the threshold.
 */
export function listStaleRuns(maxAgeMs: number): RunRecord[] {
  try {
    return getDb().prepare(`
      SELECT * FROM runs
       WHERE status IN ('running','detached','paused')
         AND (
           (last_heartbeat_at IS NOT NULL
              AND (julianday('now') - julianday(last_heartbeat_at)) * 86400000 > ?)
           OR (last_heartbeat_at IS NULL
              AND (julianday('now') - julianday(started_at)) * 86400000 > ?)
         )
    `).all(maxAgeMs, maxAgeMs) as RunRecord[];
  } catch {
    return [];
  }
}

/** Drop reason written by the post-restart reconciliation pass. */
export const RESTART_RECONCILE_REASON = 'interrupted: server restarted';

/**
 * Reconcile runs left mid-flight by a process that has died.
 *
 * WHY THIS IS NOT A BOOT-TIME `UPDATE ... WHERE status='running'`:
 * it used to be exactly that, and it lived inside getDb()'s one-time
 * initialiser with no process scoping and no liveness check. Measured on
 * production — 857 runs carry this reason, and **500 of them went on to reach
 * status='done'**. They were declared interrupted and then completed
 * successfully, which is only possible if the owning process was alive the
 * whole time. 412 were Discord turns; they kept running for an average of 595s
 * (max 2,428s) past the moment they were declared dead. Two of them were live
 * turns killed mid-flight on 2026-10-04 at 07:14 and 07:16 by a FOREIGN
 * process merely opening the database — the user restarted once, at 07:04.
 *
 * (Note on evidence: `ended_at` is overwritten by endRun() when the run later
 * completes, so a heartbeat-vs-ended_at comparison only catches 41 of these.
 * The honest measure is status — a 'done' run bearing a restart drop reason is
 * proof the drop was false, because this reason is written in exactly one
 * place and only to runs that were mid-flight at the time.)
 *
 * Two layers, both required:
 *
 *   1. SCOPING — this is an exported function that only the dashboard's own
 *      boot path may call. Nothing else opening the database can trigger it.
 *      That alone closes the foreign-process path, which was the whole of the
 *      damage above.
 *
 *   2. STALENESS — a run is only reaped if its heartbeat has actually gone
 *      silent. The heartbeat is a 10s unref'd TIMER (agent/heartbeat.ts) that
 *      keeps beating through slow tool calls, so silence is real evidence of a
 *      dead driver while 'status = running' is not. This protects a run owned
 *      by a DIFFERENT live process (a `npm run code` session, an mcp:stdio
 *      server) across a dashboard restart — layer 1 cannot, since that run is
 *      genuinely foreign and genuinely alive.
 *
 * Reuses listStaleRuns + markRunDropped rather than re-issuing raw SQL. The old
 * statement bypassed both and therefore also: left duration_ms unset, wrote
 * ended_at via datetime() instead of strftime() (two timestamp formats in one
 * TEXT column — 357 space-form rows against 500 T-form), and emitted no
 * events, so resume watchers were never unstuck.
 *
 * Returns the number of runs reaped.
 */
export function reconcileRunsAfterRestart(staleMs: number): number {
  const stale = listStaleRuns(staleMs);
  let reaped = 0;
  for (const run of stale) {
    markRunDropped(run.id, RESTART_RECONCILE_REASON);
    reaped++;
  }
  return reaped;
}

export function getRun(id: string): RunRecord | undefined {
  return getDb().prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRecord | undefined;
}

export function listRuns(opts: { sessionId?: string; limit?: number } = {}): (RunRecord & { agent_name: string | null; event_count: number })[] {
  const where: string[] = [];
  const args:  unknown[] = [];
  if (opts.sessionId) { where.push('session_id = ?'); args.push(opts.sessionId); }
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  // Pre-limit the runs BEFORE joining/aggregating hive_mind — otherwise SQLite must
  // GROUP BY across every row in `runs` (joined against a 500k+ row hive_mind table)
  // before it can apply ORDER BY/LIMIT on the aggregated result. Doing the LIMIT in an
  // inner subquery first, then a correlated per-row COUNT via the indexed run_id lookup,
  // turns an O(all runs) scan into O(limit). Verified ~30x faster on the live DB.
  const sql = `
    SELECT r.*, a.name AS agent_name,
           (SELECT COUNT(*) FROM hive_mind hm WHERE hm.run_id = r.id) AS event_count
      FROM (
        SELECT * FROM runs
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY started_at DESC
        LIMIT ?
      ) r
 LEFT JOIN agents a ON r.initiating_agent_id = a.id
  `;
  return getDb().prepare(sql).all(...args, limit) as (RunRecord & { agent_name: string | null; event_count: number })[];
}

/** Set a run's delivery state: 0 = pending, 1 = delivered, -1 = permanently failed. */
export function markRunDelivered(runId: string, state: 0 | 1 | -1): void {
  try {
    getDb().prepare('UPDATE runs SET delivered = ? WHERE id = ?').run(state, runId);
  } catch (err) {
    logger.warn('markRunDelivered: update failed', { runId, error: (err as Error).message });
  }
}

/** Increment a run's delivery-attempt counter; returns the new count. */
export function bumpNotifyAttempts(runId: string): number {
  try {
    getDb().prepare('UPDATE runs SET notify_attempts = notify_attempts + 1 WHERE id = ?').run(runId);
    const row = getDb().prepare('SELECT notify_attempts FROM runs WHERE id = ?')
      .get(runId) as { notify_attempts: number } | undefined;
    return row?.notify_attempts ?? 0;
  } catch (err) {
    logger.warn('bumpNotifyAttempts: update failed', { runId, error: (err as Error).message });
    return 0;
  }
}

/** Terminal Discord-origin runs that have not yet been delivered and are still under the retry cap. */
export function listUndeliveredDiscordRuns(maxAttempts: number): RunRecord[] {
  try {
    return getDb().prepare(`
      SELECT * FROM runs
       WHERE origin = 'discord'
         AND delivered = 0
         AND status IN ('done','error','dropped')
         AND notify_attempts < ?
       ORDER BY started_at ASC
       LIMIT 50
    `).all(maxAttempts) as RunRecord[];
  } catch {
    return [];
  }
}

/** Fetch all hive_mind events tied to a run, oldest-first. */
export function getRunHiveEvents(runId: string): Array<{
  id: string; agent_id: string | null; agent_name: string | null;
  action: string; summary: string; metadata: string | null; created_at: string;
}> {
  return getDb().prepare(`
    SELECT hm.id, hm.agent_id, hm.action, hm.summary, hm.metadata, hm.created_at,
           a.name AS agent_name
      FROM hive_mind hm
 LEFT JOIN agents a ON hm.agent_id = a.id
     WHERE hm.run_id = ?
  ORDER BY hm.created_at ASC
  `).all(runId) as Array<{
    id: string; agent_id: string | null; agent_name: string | null;
    action: string; summary: string; metadata: string | null; created_at: string;
  }>;
}

// ── Agent messages (inter-agent comms) ───────────────────────────────────────

export interface AgentMessageRecord {
  id:            string;
  from_agent_id: string;
  from_name:     string;
  to_agent_id:   string;
  to_name:       string;
  content:       string;
  response:      string | null;
  status:        'pending' | 'delivered' | 'responded' | 'failed';
  session_id:    string | null;
  task_id:       string | null;
  signature:     string | null;
  created_at:    string;
  updated_at:    string;
}

export function createAgentMessage(
  fromAgentId: string | null,
  fromName: string,
  toAgentId: string,
  toName: string,
  content: string,
  sessionId?: string,
): AgentMessageRecord {
  const id = randomUUID();
  const db = getDb();
  db.prepare(`
    INSERT INTO agent_messages
      (id, from_agent_id, from_name, to_agent_id, to_name, content, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, fromAgentId ?? null, fromName, toAgentId, toName, redactSecretShapes(content), sessionId ?? null);
  const inserted = db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as AgentMessageRecord;

  // P1 trust boundary: stamp the HMAC origin envelope over the row's
  // AUTHORITATIVE stored fields (post-redaction content, DB-stamped
  // created_at). Signing here — the single choke point every producer passes
  // through — means no caller can influence what is signed, and legacy
  // producers (dashboard routes, Herald, sub-agent-runner) are covered with
  // zero per-call-site changes. Signature failure never fails the write: a
  // NULL signature reads as 'unsigned' (honest unknown) at verification time.
  try {
    const sig = signMessageOrigin(inserted);
    if (sig) {
      db.prepare('UPDATE agent_messages SET signature = ? WHERE id = ?').run(sig, id);
      inserted.signature = sig;
    }
  } catch (err) {
    logger.warn('createAgentMessage: origin signing failed; row left unsigned', {
      id, err: (err as Error).message,
    });
  }
  return inserted;
}

export function updateAgentMessageResponse(
  id: string,
  response: string,
  status: 'responded' | 'failed' = 'responded',
  taskId?: string,
): void {
  getDb().prepare(`
    UPDATE agent_messages
    SET response = ?, status = ?, task_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id = ?
  `).run(redactSecretShapes(response), status, taskId ?? null, id);
}

/**
 * Pending (undelivered) agent messages addressed to an agent, oldest first.
 * Used by the agent inbox to surface async messages into the agent's next turn.
 */
export function getPendingAgentMessages(agentId: string, limit: number): AgentMessageRecord[] {
  return getDb().prepare(`
    SELECT * FROM agent_messages
    WHERE to_agent_id = ? AND status = 'pending'
    ORDER BY created_at ASC
    LIMIT ?
  `).all(agentId, limit) as AgentMessageRecord[];
}

/**
 * Flip a batch of agent messages to 'delivered'. Called by the inbox when it
 * surfaces messages into an agent turn. No-op on an empty array.
 */
export function markAgentMessagesDelivered(ids: string[]): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(',');
  getDb().prepare(`
    UPDATE agent_messages
    SET status = 'delivered', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id IN (${placeholders})
  `).run(...ids);
}

/** Fetch a single agent_messages row by id — the poll target for a caller
 *  that got timedOut:true back from message_agent and wants to check later
 *  whether the peer's turn has since completed. */
export function getAgentMessageById(id: string): AgentMessageRecord | null {
  const row = getDb().prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as AgentMessageRecord | undefined;
  return row ?? null;
}

/**
 * Authoritative origin check for an agent_messages row — the read path behind
 * the verify_agent_message tool. Re-computes the HMAC envelope from the STORED
 * row and compares against the stored signature, then cross-checks that
 * from_agent_id/from_name agree with the live agents table, and (when given)
 * that the claimed sender matches the authoritative record.
 *
 * Returns a structured verdict instead of a bare boolean so the caller can say
 * WHY verification failed — 'unsigned' (pre-signing row or keyless write),
 * 'signature_mismatch' (envelope tampered post-write), 'sender_record_missing'
 * / 'sender_name_mismatch' (identity drift), 'claimed_sender_mismatch'.
 * A false verdict says "could NOT verify", never "forged" — absence of proof
 * is not proof of forgery, and the tool surface must not let one agent publish
 * that accusation against another (the second-order failure Nightwing documented).
 *
 * DELIBERATELY returns names/ids/timestamps only — never content or response
 * bodies (task 62ed6f17: response bodies have held plaintext credentials; this
 * record must not become a credential sink).
 */
export interface AgentMessageOriginVerdict {
  found:              boolean;
  signature_valid:    boolean;
  /** 'signed' | 'unsigned' | 'signature_mismatch' */
  envelope:           'signed' | 'unsigned' | 'signature_mismatch';
  from_agent_id:      string | null;
  from_name:          string | null;
  to_name:            string | null;
  session_id:         string | null;
  status:             string | null;
  created_at:         string | null;
  sender_agent_found: boolean;
  sender_name_live:   string | null;
  claimed_sender_match: boolean | null;
  reasons:            string[];
}

export function verifyAgentMessageOrigin(
  id: string,
  claimedSender?: string,
): AgentMessageOriginVerdict {
  const rec = getAgentMessageById(id);
  if (!rec) {
    return {
      found: false, signature_valid: false, envelope: 'unsigned',
      from_agent_id: null, from_name: null, to_name: null, session_id: null,
      status: null, created_at: null,
      sender_agent_found: false, sender_name_live: null,
      claimed_sender_match: null,
      reasons: ['no agent_messages record exists with this id — an id quoted in a message header may be fabricated'],
    };
  }

  const reasons: string[] = [];
  const sigValid = verifyMessageOrigin(rec, rec.signature);
  const envelope: AgentMessageOriginVerdict['envelope'] = !rec.signature
    ? 'unsigned'
    : sigValid ? 'signed' : 'signature_mismatch';
  if (envelope === 'unsigned') {
    reasons.push('row carries no origin signature (written before the signing migration or with no HMAC key available) — origin cannot be proven either way');
  }
  if (envelope === 'signature_mismatch') {
    reasons.push('stored signature does not match the stored envelope — at least one signed field was altered after the message was written');
  }

  let senderAgentFound = false;
  let senderNameLive: string | null = null;
  if (rec.from_agent_id) {
    const sender = getAgentById(rec.from_agent_id);
    if (sender) {
      senderAgentFound = true;
      senderNameLive = sender.name;
      if (sender.name !== rec.from_name) {
        reasons.push(`live agents table names this agent "${sender.name}" but the message claims "${rec.from_name}" — identity drift since the message was written`);
      }
    } else {
      reasons.push('from_agent_id no longer resolves to any agent in the registry');
    }
  } else {
    // NULL from_agent_id is legitimate for User/dashboard/system producers
    // (Herald, SubAgent Runner); the signature still covers that fact.
    reasons.push('no sending agent on record — message originated from a non-agent producer (dashboard User, Herald, sub-agent runner); from_name is covered by the signature but maps to no agent identity');
  }

  let claimedMatch: boolean | null = null;
  if (claimedSender !== undefined) {
    claimedMatch = rec.from_name.toLowerCase() === claimedSender.trim().toLowerCase();
    if (!claimedMatch) {
      reasons.push(`claimed sender "${claimedSender}" does not match the authoritative record ("${rec.from_name}")`);
    }
  }

  return {
    found: true,
    signature_valid: envelope === 'signed',
    envelope,
    from_agent_id:      rec.from_agent_id,
    from_name:          rec.from_name,
    to_name:            rec.to_name,
    session_id:         rec.session_id,
    status:             rec.status,
    created_at:         rec.created_at,
    sender_agent_found: senderAgentFound,
    sender_name_live:   senderNameLive,
    claimed_sender_match: claimedMatch,
    reasons,
  };
}

export function getAgentMessages(limit = 100): AgentMessageRecord[] {
  return getDb()
    .prepare('SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT ?')
    .all(limit) as AgentMessageRecord[];
}

export function getAgentMessagesByAgent(agentId: string, limit = 50): AgentMessageRecord[] {
  return getDb()
    .prepare(`
      SELECT * FROM agent_messages
      WHERE from_agent_id = ? OR to_agent_id = ?
      ORDER BY created_at DESC LIMIT ?
    `)
    .all(agentId, agentId, limit) as AgentMessageRecord[];
}

// ── Comms notes (user-authored annotations) ──────────────────────────────

export interface CommsNoteRecord {
  id:             string;
  author:         string;
  body:           string;
  visibility:     'private' | 'shared';
  agent_id:       string | null;
  session_id:     string | null;
  ref_message_id: string | null;
  pinned:         number;
  created_at:     string;
  updated_at:     string;
}

export function createCommsNote(input: {
  body: string;
  author?: string;
  visibility?: 'private' | 'shared';
  agentId?: string | null;
  sessionId?: string | null;
  refMessageId?: string | null;
  pinned?: boolean;
}): CommsNoteRecord {
  const id = randomUUID();
  const db = getDb();
  db.prepare(`
    INSERT INTO comms_notes
      (id, author, body, visibility, agent_id, session_id, ref_message_id, pinned)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.author ?? 'User',
    input.body,
    input.visibility ?? 'private',
    input.agentId ?? null,
    input.sessionId ?? null,
    input.refMessageId ?? null,
    input.pinned ? 1 : 0,
  );
  return db.prepare('SELECT * FROM comms_notes WHERE id = ?').get(id) as CommsNoteRecord;
}

export function getCommsNotes(limit = 100): CommsNoteRecord[] {
  return getDb()
    .prepare('SELECT * FROM comms_notes ORDER BY pinned DESC, created_at DESC LIMIT ?')
    .all(limit) as CommsNoteRecord[];
}

export function deleteCommsNote(id: string): boolean {
  const result = getDb().prepare('DELETE FROM comms_notes WHERE id = ?').run(id);
  return result.changes > 0;
}

export function updateCommsNote(
  id: string,
  patch: { body?: string; visibility?: 'private' | 'shared'; pinned?: boolean },
): CommsNoteRecord | null {
  const db = getDb();
  const fields: string[] = [];
  const values: unknown[] = [];
  if (patch.body !== undefined)       { fields.push('body = ?');       values.push(patch.body); }
  if (patch.visibility !== undefined) { fields.push('visibility = ?'); values.push(patch.visibility); }
  if (patch.pinned !== undefined)     { fields.push('pinned = ?');     values.push(patch.pinned ? 1 : 0); }
  if (fields.length === 0) {
    return db.prepare('SELECT * FROM comms_notes WHERE id = ?').get(id) as CommsNoteRecord | null;
  }
  fields.push("updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')");
  values.push(id);
  db.prepare(`UPDATE comms_notes SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  return db.prepare('SELECT * FROM comms_notes WHERE id = ?').get(id) as CommsNoteRecord | null;
}

/**
 * Returns 'shared' notes targeted at a given agent (or untargeted, i.e. broadcast
 * to all agents). Used by the agent runtime to inject user-authored guidance into
 * the system prompt. Capped to keep prompts bounded.
 */
export function getSharedCommsNotesForAgent(agentId: string | null, limit = 8): CommsNoteRecord[] {
  return getDb().prepare(`
    SELECT * FROM comms_notes
    WHERE (visibility = 'shared' OR pinned = 1)
      AND (agent_id IS NULL OR agent_id = ?)
    ORDER BY pinned DESC, created_at DESC
    LIMIT ?
  `).all(agentId ?? null, limit) as CommsNoteRecord[];
}

// ── Agent → User messages (notifications) ────────────────────────────────

export type AgentUserMessageKind = 'info' | 'question' | 'alert' | 'update';

export interface AgentUserMessageRecord {
  id:            string;
  from_agent_id: string;
  from_name:     string;
  kind:          AgentUserMessageKind;
  body:          string;
  metadata:      string | null;
  session_id:    string | null;
  created_at:    string;
  read_at:       string | null;
  dismissed_at:  string | null;
}

export function createAgentUserMessage(input: {
  // Nullable: background systems (alert-dispatcher etc.) are not agents, and
  // from_agent_id carries a FK to agents(id). Passing a synthetic string id
  // fails the constraint and silently drops the notification.
  fromAgentId: string | null;
  fromName: string;
  kind?: AgentUserMessageKind;
  body: string;
  metadata?: Record<string, unknown> | null;
  sessionId?: string | null;
}): AgentUserMessageRecord {
  const id = randomUUID();
  const db = getDb();
  db.prepare(`
    INSERT INTO agent_user_messages
      (id, from_agent_id, from_name, kind, body, metadata, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.fromAgentId,
    input.fromName,
    input.kind ?? 'info',
    input.body,
    input.metadata ? JSON.stringify(input.metadata) : null,
    input.sessionId ?? null,
  );
  const record = db.prepare('SELECT * FROM agent_user_messages WHERE id = ?').get(id) as AgentUserMessageRecord;
  const event: DashboardNotificationEvent = {
    type: 'agent_user_message',
    id: record.id,
    source: record.from_name,
    title: `${record.from_name} (${record.kind})`,
    body: record.body,
    severity: record.kind as DashboardNotificationEvent['severity'],
    metadata: record.metadata ? JSON.parse(record.metadata) : undefined,
    url: `/dashboard#/comms`,
  };
  notificationEvents.emit('new', event);
  return record;
}

export function getAgentUserMessages(opts: {
  limit?: number;
  unreadOnly?: boolean;
  undismissedOnly?: boolean;
} = {}): AgentUserMessageRecord[] {
  const { limit = 100, unreadOnly = false, undismissedOnly = true } = opts;
  const where: string[] = [];
  if (unreadOnly)       where.push('read_at IS NULL');
  if (undismissedOnly)  where.push('dismissed_at IS NULL');
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  return getDb()
    .prepare(`SELECT * FROM agent_user_messages ${whereClause} ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as AgentUserMessageRecord[];
}

export function getAgentUserMessageById(id: string): AgentUserMessageRecord | null {
  return getDb().prepare('SELECT * FROM agent_user_messages WHERE id = ?').get(id) as AgentUserMessageRecord | null;
}

export function markAgentUserMessageRead(id: string): AgentUserMessageRecord | null {
  getDb().prepare(`
    UPDATE agent_user_messages
    SET read_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id = ? AND read_at IS NULL
  `).run(id);
  return getDb().prepare('SELECT * FROM agent_user_messages WHERE id = ?').get(id) as AgentUserMessageRecord | null;
}

export function markAgentUserMessageDismissed(id: string): AgentUserMessageRecord | null {
  getDb().prepare(`
    UPDATE agent_user_messages
    SET dismissed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE id = ? AND dismissed_at IS NULL
  `).run(id);
  return getDb().prepare('SELECT * FROM agent_user_messages WHERE id = ?').get(id) as AgentUserMessageRecord | null;
}

export function getUnreadAgentUserMessageCount(): number {
  const row = getDb().prepare(`
    SELECT COUNT(*) as count FROM agent_user_messages
    WHERE read_at IS NULL AND dismissed_at IS NULL
  `).get() as { count: number };
  return row?.count ?? 0;
}

// ── MCP server registry (v1.9) ───────────────────────────────────────────
// User-managed remote MCP servers. Tools are probed and cached so the
// agent runtimes can expose them under mcp__<server>__<tool> names without
// hitting the network on every chat turn.

export interface McpServerRow {
  id:             string;
  name:           string;
  url:            string;
  transport:      string;
  headers:        string | null;     // JSON object
  enabled:        number;            // 0/1
  status:         string;            // 'unknown' | 'connecting' | 'ready' | 'error'
  status_detail:  string | null;
  tools_cached:   string | null;     // JSON array of {name, description, inputSchema}
  tools_count:    number;
  last_probed_at: string | null;
  created_at:     string;
  updated_at:     string;
}

/** Sanitize the user-supplied name into a safe tool prefix: lowercase, [a-z0-9_]. */
export function sanitizeMcpServerName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'server';
}

export function parseMcpHeaders(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const out: Record<string, string> = {};
      for (const [k, val] of Object.entries(v)) {
        if (val == null) continue;
        out[String(k)] = String(val);
      }
      return out;
    }
  } catch { /* fall through */ }
  return {};
}

export interface McpToolCacheEntry {
  name:        string;
  description: string;
  inputSchema: unknown;
}

export function parseMcpToolsCache(raw: string | null | undefined): McpToolCacheEntry[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) {
      return v.filter(t => t && typeof t.name === 'string').map(t => ({
        name:        String(t.name),
        description: typeof t.description === 'string' ? t.description : '',
        inputSchema: t.inputSchema ?? {},
      }));
    }
  } catch { /* fall through */ }
  return [];
}

export function listMcpServers(includeDisabled = true): McpServerRow[] {
  const where = includeDisabled ? '' : 'WHERE enabled = 1';
  return getDb()
    .prepare(`SELECT * FROM mcp_servers ${where} ORDER BY created_at ASC`)
    .all() as McpServerRow[];
}

export function getMcpServer(id: string): McpServerRow | null {
  return (getDb().prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as McpServerRow | undefined) ?? null;
}

export function getMcpServerByName(name: string): McpServerRow | null {
  const sanitized = sanitizeMcpServerName(name);
  return (getDb().prepare('SELECT * FROM mcp_servers WHERE name = ?').get(sanitized) as McpServerRow | undefined) ?? null;
}

export function createMcpServer(input: {
  name:       string;
  url:        string;
  transport?: 'auto' | 'http' | 'sse';
  headers?:   Record<string, string> | null;
  enabled?:   boolean;
}): McpServerRow {
  const id   = randomUUID();
  const name = sanitizeMcpServerName(input.name);
  const transport = input.transport === 'http' || input.transport === 'sse' ? input.transport : 'auto';
  const headers = input.headers && Object.keys(input.headers).length > 0
    ? JSON.stringify(input.headers)
    : null;
  getDb().prepare(`
    INSERT INTO mcp_servers (id, name, url, transport, headers, enabled, status)
    VALUES (?, ?, ?, ?, ?, ?, 'unknown')
  `).run(id, name, input.url.trim(), transport, headers, input.enabled === false ? 0 : 1);
  logAudit('mcp_server_created', 'mcp_server', id, { name, url: input.url, transport });
  return getMcpServer(id)!;
}

export function updateMcpServer(id: string, fields: Partial<{
  name:           string;
  url:            string;
  transport:      'auto' | 'http' | 'sse';
  headers:        Record<string, string> | null;
  enabled:        boolean;
  status:         string;
  status_detail:  string | null;
  tools_cached:   McpToolCacheEntry[];
  tools_count:    number;
  last_probed_at: string | null;
}>): void {
  const sets: string[] = ["updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')"];
  const args: unknown[] = [];
  if (fields.name           !== undefined) { sets.push('name = ?');           args.push(sanitizeMcpServerName(fields.name)); }
  if (fields.url            !== undefined) { sets.push('url = ?');            args.push(fields.url.trim()); }
  if (fields.transport      !== undefined) {
    const t = fields.transport === 'http' || fields.transport === 'sse' ? fields.transport : 'auto';
    sets.push('transport = ?'); args.push(t);
  }
  if (fields.headers        !== undefined) {
    sets.push('headers = ?');
    args.push(fields.headers && Object.keys(fields.headers).length > 0 ? JSON.stringify(fields.headers) : null);
  }
  if (fields.enabled        !== undefined) { sets.push('enabled = ?');        args.push(fields.enabled ? 1 : 0); }
  if (fields.status         !== undefined) { sets.push('status = ?');         args.push(fields.status); }
  if (fields.status_detail  !== undefined) { sets.push('status_detail = ?');  args.push(fields.status_detail); }
  if (fields.tools_cached   !== undefined) { sets.push('tools_cached = ?');   args.push(JSON.stringify(fields.tools_cached)); }
  if (fields.tools_count    !== undefined) { sets.push('tools_count = ?');    args.push(fields.tools_count); }
  if (fields.last_probed_at !== undefined) { sets.push('last_probed_at = ?'); args.push(fields.last_probed_at); }
  if (sets.length === 1) return;
  args.push(id);
  getDb().prepare(`UPDATE mcp_servers SET ${sets.join(', ')} WHERE id = ?`).run(...args);
}

export function deleteMcpServer(id: string): void {
  getDb().prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
  logAudit('mcp_server_deleted', 'mcp_server', id);
}

// ── Approvals (v2.2 remote approval queue) ──────────────────────────────────
// One row per tool-call approval request. The agent runtime creates a row
// (status='pending') and waits (polling getApproval) until the dashboard
// resolves it to 'approved' or 'denied'.

export interface ApprovalRecord {
  id:          string;
  agent_id:    string | null;
  agent_name:  string | null;
  session_id:  string | null;
  tool_name:   string;
  tool_input:  string;           // JSON string
  status:      'pending' | 'approved' | 'denied';
  reason:      string | null;
  created_at:  string;
  resolved_at: string | null;
}

export function createApproval(fields: {
  agent_id?:   string | null;
  agent_name?: string | null;
  session_id?: string | null;
  tool_name:   string;
  tool_input:  object;
}): ApprovalRecord {
  const id = randomUUID();
  getDb().prepare(`
    INSERT INTO approvals (id, agent_id, agent_name, session_id, tool_name, tool_input)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    id,
    fields.agent_id   ?? null,
    fields.agent_name ?? null,
    fields.session_id ?? null,
    fields.tool_name,
    JSON.stringify(fields.tool_input),
  );
  const record = getApproval(id)!;
  const event: DashboardNotificationEvent = {
    type: 'approval',
    id: record.id,
    source: record.agent_name ?? 'system',
    title: `Approval: ${record.tool_name}`,
    body: `Agent ${record.agent_name ?? 'system'} requests approval for \`${record.tool_name}\`.`,
    severity: 'warn',
    metadata: { toolInput: JSON.parse(record.tool_input) },
    url: `/dashboard#/approvals`,
  };
  notificationEvents.emit('new', event);
  return record;
}

export function getApproval(id: string): ApprovalRecord | undefined {
  return getDb()
    .prepare('SELECT * FROM approvals WHERE id = ?')
    .get(id) as ApprovalRecord | undefined;
}

export function resolveApproval(
  id: string,
  status: 'approved' | 'denied',
  reason?: string,
): boolean {
  // Guard on status='pending' so a resolved decision can't be overwritten by a
  // double-click, a retried request, or a race between two dashboard clients —
  // critically, this prevents flipping an already-`denied` tool-call approval to
  // `approved` after the fact. Returns true only if THIS call resolved it.
  const info = getDb().prepare(`
    UPDATE approvals
       SET status = ?, reason = ?, resolved_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE id = ? AND status = 'pending'
  `).run(status, reason ?? null, id);
  return info.changes > 0;
}

export function listApprovals(status?: string, limit = 50): ApprovalRecord[] {
  const cap = Math.min(Math.max(limit, 1), 200);
  if (status) {
    return getDb()
      .prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?')
      .all(status, cap) as ApprovalRecord[];
  }
  return getDb()
    .prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?')
    .all(cap) as ApprovalRecord[];
}

// ── Spawn config (runtime overrides stored in config_items) ──────────────────

const SPAWN_CONFIG_KEYS = ['spawn_enabled','spawn_max_depth','spawn_ttl_hours','spawn_soft_limit','spawn_hard_limit','spawn_auto_approve','spawn_eval_threshold'] as const;
type SpawnConfigKey = typeof SPAWN_CONFIG_KEYS[number];

export interface SpawnConfig {
  enabled:       boolean;
  maxDepth:      number;
  ttlHours:      number;
  softLimit:     number;
  hardLimit:     number;
  autoApprove:   boolean;
  evalThreshold: number;
}

export function getSpawnConfig(): SpawnConfig {
  const db = getDb();
  const row = (key: SpawnConfigKey) =>
    (db.prepare('SELECT value FROM config_items WHERE key = ?').get(key) as { value: string } | undefined)?.value;

  const env = config.spawning;

  return {
    enabled:       row('spawn_enabled')       !== undefined ? row('spawn_enabled') === '1' : env.enabled,
    maxDepth:      row('spawn_max_depth')      !== undefined ? parseInt(row('spawn_max_depth')!, 10) : 3,
    ttlHours:      row('spawn_ttl_hours')      !== undefined ? parseFloat(row('spawn_ttl_hours')!) : env.ttlHours,
    softLimit:     row('spawn_soft_limit')     !== undefined ? parseInt(row('spawn_soft_limit')!, 10) : env.softLimit,
    hardLimit:     row('spawn_hard_limit')     !== undefined ? parseInt(row('spawn_hard_limit')!, 10) : env.hardLimit,
    autoApprove:   row('spawn_auto_approve')   !== undefined ? row('spawn_auto_approve') === '1' : env.autoApprove,
    evalThreshold: row('spawn_eval_threshold') !== undefined ? parseFloat(row('spawn_eval_threshold')!) : 0.7,
  };
}

export function setSpawnConfig(patch: Partial<SpawnConfig>): void {
  const db = getDb();
  const upsert = db.prepare(
    `INSERT INTO config_items (key, value, description) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`,
  );
  const pairs: [SpawnConfigKey, string][] = [];
  if (patch.enabled       !== undefined) pairs.push(['spawn_enabled',        patch.enabled ? '1' : '0']);
  if (patch.maxDepth      !== undefined) pairs.push(['spawn_max_depth',      String(patch.maxDepth)]);
  if (patch.ttlHours      !== undefined) pairs.push(['spawn_ttl_hours',      String(patch.ttlHours)]);
  if (patch.softLimit     !== undefined) pairs.push(['spawn_soft_limit',     String(patch.softLimit)]);
  if (patch.hardLimit     !== undefined) pairs.push(['spawn_hard_limit',     String(patch.hardLimit)]);
  if (patch.autoApprove   !== undefined) pairs.push(['spawn_auto_approve',   patch.autoApprove ? '1' : '0']);
  if (patch.evalThreshold !== undefined) pairs.push(['spawn_eval_threshold', String(patch.evalThreshold)]);

  const tx = db.transaction(() => {
    for (const [k, v] of pairs) upsert.run(k, v, `spawn config: ${k}`);
  });
  tx();
}

// ── Cron jobs ──────────────────────────────────────────────────────────────

export interface CronJob {
  id: string; name: string; description: string | null; schedule: string | null;
  enabled: number; job_type: string; config: string; inbound_slug: string | null;
  on_complete_webhook_url: string | null; created_by: string;
  last_run_at: string | null; next_run_at: string | null;
  created_at: string; updated_at: string;
}

export interface CronRun {
  id: string; job_id: string; status: string; triggered_by: string;
  output: string | null; error_text: string | null; duration_ms: number | null;
  outbound_webhook_status: number | null; started_at: string; ended_at: string | null;
}

export function listCronJobs(type?: string, enabled?: boolean): CronJob[] {
  const db = getDb();
  let sql = 'SELECT * FROM cron_jobs WHERE 1=1';
  const params: (string | number)[] = [];
  if (type !== undefined)    { sql += ' AND job_type = ?'; params.push(type); }
  if (enabled !== undefined) { sql += ' AND enabled = ?';  params.push(enabled ? 1 : 0); }
  sql += ' ORDER BY created_at DESC';
  return db.prepare(sql).all(...params) as CronJob[];
}

export function getCronJob(id: string): CronJob | undefined {
  return getDb().prepare('SELECT * FROM cron_jobs WHERE id = ?').get(id) as CronJob | undefined;
}

export function getCronJobBySlug(slug: string): CronJob | undefined {
  return getDb().prepare('SELECT * FROM cron_jobs WHERE inbound_slug = ?').get(slug) as CronJob | undefined;
}

export function createCronJob(fields: Omit<CronJob, 'id' | 'created_at' | 'updated_at'>): CronJob {
  const db = getDb();
  const id = randomUUID();
  db.prepare(`INSERT INTO cron_jobs
    (id, name, description, schedule, enabled, job_type, config, inbound_slug,
     on_complete_webhook_url, created_by, last_run_at, next_run_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, fields.name, fields.description ?? null, fields.schedule ?? null,
    fields.enabled, fields.job_type, fields.config,
    fields.inbound_slug ?? null, fields.on_complete_webhook_url ?? null,
    fields.created_by, fields.last_run_at ?? null, fields.next_run_at ?? null,
  );
  return getCronJob(id)!;
}

export function updateCronJob(id: string, fields: Partial<Omit<CronJob, 'id' | 'created_at'>>): CronJob | undefined {
  const db = getDb();
  const ALLOWED_CRON_KEYS = new Set(['name','description','schedule','enabled','job_type','config','inbound_slug','on_complete_webhook_url','created_by','last_run_at','next_run_at','updated_at']);
  const keys = (Object.keys(fields) as Array<keyof typeof fields>).filter(k => ALLOWED_CRON_KEYS.has(k as string));
  if (keys.length === 0) return getCronJob(id);
  const sets = [...keys.map(k => `${k} = ?`), "updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')"].join(', ');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db.prepare(`UPDATE cron_jobs SET ${sets} WHERE id = ?`).run(...keys.map(k => (fields as any)[k] ?? null), id);
  return getCronJob(id);
}

export function deleteCronJob(id: string): void {
  getDb().prepare('DELETE FROM cron_jobs WHERE id = ?').run(id);
}

export function listCronRuns(jobId: string, limit = 50): CronRun[] {
  return getDb().prepare(
    'SELECT * FROM cron_runs WHERE job_id = ? ORDER BY started_at DESC LIMIT ?',
  ).all(jobId, limit) as CronRun[];
}

export function createCronRun(jobId: string, triggeredBy: string): CronRun {
  const db = getDb();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO cron_runs (id, job_id, status, triggered_by) VALUES (?, ?, 'running', ?)`,
  ).run(id, jobId, triggeredBy);
  return db.prepare('SELECT * FROM cron_runs WHERE id = ?').get(id) as CronRun;
}

export function finishCronRun(
  id: string, status: 'success' | 'error',
  output: string | null, errorText: string | null,
  durationMs: number, outboundStatus?: number,
): void {
  getDb().prepare(
    `UPDATE cron_runs SET status = ?, output = ?, error_text = ?, duration_ms = ?,
     outbound_webhook_status = ?, ended_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  ).run(status, output, errorText, durationMs, outboundStatus ?? null, id);
}

export function updateCronJobTimestamps(id: string, lastRunAt: string, nextRunAt: string | null): void {
  getDb().prepare(
    "UPDATE cron_jobs SET last_run_at = ?, next_run_at = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?",
  ).run(lastRunAt, nextRunAt, id);
}

// ── Analyst alerts (Stephanie) ────────────────────────────────────────────────

export interface AnalystAlert {
  id: string;
  type: 'overload' | 'idle' | 'role_drift' | 'recommend_spawn';
  agent_id: string | null;
  severity: 'info' | 'warn' | 'critical';
  message: string;
  metadata: string | null;
  created_at: string;
  dismissed_at: string | null;
}

export function createAnalystAlert(
  fields: Omit<AnalystAlert, 'id' | 'created_at' | 'dismissed_at'>,
): AnalystAlert {
  const db = getDb();
  const id = randomUUID();
  db.prepare(`
    INSERT INTO analyst_alerts (id, type, agent_id, severity, message, metadata)
    VALUES (?, ?, ?, ?, ?, ?)
  `  ).run(id, fields.type, fields.agent_id ?? null, fields.severity, fields.message, fields.metadata ?? null);
  const record = db.prepare('SELECT * FROM analyst_alerts WHERE id = ?').get(id) as AnalystAlert;
  const event: DashboardNotificationEvent = {
    type: 'analyst_alert',
    id: record.id,
    source: record.type,
    title: `${record.type.toUpperCase()} alert`,
    body: record.message,
    severity: record.severity,
    metadata: record.metadata ? JSON.parse(record.metadata) : undefined,
    url: `/dashboard#/comms`,
  };
  notificationEvents.emit('new', event);
  return record;
}

export function listAnalystAlerts(opts: { unreadOnly?: boolean; limit?: number } = {}): AnalystAlert[] {
  const db = getDb();
  const { unreadOnly = false, limit = 50 } = opts;
  const safeLimit = Math.max(1, Math.min(limit, 500));
  const where = unreadOnly ? 'WHERE dismissed_at IS NULL' : '';
  return db.prepare(
    `SELECT * FROM analyst_alerts ${where} ORDER BY created_at DESC LIMIT ?`,
  ).all(safeLimit) as AnalystAlert[];
}

export function dismissAnalystAlert(id: string): 'ok' | 'already_dismissed' | 'not_found' {
  const db = getDb();
  const row = db.prepare('SELECT dismissed_at FROM analyst_alerts WHERE id = ?').get(id) as { dismissed_at: string | null } | undefined;
  if (!row) return 'not_found';
  if (row.dismissed_at) return 'already_dismissed';
  db.prepare(
    `UPDATE analyst_alerts SET dismissed_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ?`,
  ).run(id);
  return 'ok';
}

export function getDiscordBotSkills(botId: string): string[] {
  return (getDb().prepare('SELECT skill_name FROM discord_bot_skills WHERE bot_id = ?').all(botId) as { skill_name: string }[]).map(r => r.skill_name);
}

export function addDiscordBotSkill(botId: string, skillName: string): void {
  getDb().prepare('INSERT OR IGNORE INTO discord_bot_skills (bot_id, skill_name) VALUES (?, ?)').run(botId, skillName);
}

export function removeDiscordBotSkill(botId: string, skillName: string): void {
  getDb().prepare('DELETE FROM discord_bot_skills WHERE bot_id = ? AND skill_name = ?').run(botId, skillName);
}

// ── Audio Cache ────────────────────────────────────────────────────────────

export interface AudioCacheRow {
  id:         string;
  cache_key:  string;
  provider:   string;
  voice_id:   string;
  model:      string;
  text_hash:  string;
  mime_type:  string;
  audio_blob: Buffer;
  hit_count:  number;
  created_at: string;
}

function hashText(text: string): string {
  // SHA-256 truncated to 16 hex chars — collision-resistant at any cache size.
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function buildAudioCacheKey(provider: string, voiceId: string, model: string, text: string): string {
  return `${provider}:${voiceId}:${model}:${hashText(text)}`;
}

export function getCachedAudio(key: string): AudioCacheRow | null {
  const row = getDb().prepare('SELECT * FROM audio_cache WHERE cache_key = ?').get(key) as AudioCacheRow | undefined;
  if (row) {
    getDb().prepare('UPDATE audio_cache SET hit_count = hit_count + 1 WHERE id = ?').run(row.id);
  }
  return row ?? null;
}

export function saveAudioCache(
  provider: string, voiceId: string, model: string, text: string,
  mimeType: string, audioBlob: Buffer,
): AudioCacheRow {
  const id = randomUUID();
  const key = buildAudioCacheKey(provider, voiceId, model, text);
  const now = new Date().toISOString();
  getDb().prepare(`
    INSERT OR IGNORE INTO audio_cache (id, cache_key, provider, voice_id, model, text_hash, mime_type, audio_blob, hit_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(id, key, provider, voiceId, model, hashText(text), mimeType, audioBlob, now);
  return getDb().prepare('SELECT * FROM audio_cache WHERE id = ?').get(id) as AudioCacheRow;
}

/**
 * SQL predicate for "this row is older than <modifier>", safe across BOTH
 * timestamp formats this schema contains. Bind the modifier (e.g. `'-7 day'`)
 * to the single `?`.
 *
 * Timestamp columns here are written two different ways:
 *   - `new Date().toISOString()` → `2026-10-01T14:25:17.963Z`   (audio_cache,
 *     tts_deliveries, debug_logs)
 *   - SQLite's own `datetime('now')` → `2026-10-01 14:25:17`    (analytics_events,
 *     model_spend, hive_mind)
 *
 * Comparing the first form against `datetime('now', ...)` as a STRING is wrong,
 * and wrong in one direction only: at offset 10 the ISO form holds 'T' (0x54)
 * and the SQLite form holds ' ' (0x20), so EVERY ISO timestamp sharing the
 * cutoff's calendar day sorts as NEWER than the cutoff and survives the sweep —
 * the entire cutoff day leaks no matter what the clock says. Nothing errors; the
 * retention window silently runs long.
 *
 * Measured on the live DB 2026-10-01: audio_cache's 1-day TTL matched 0 of 177
 * rows via string compare, and 124 of 177 via julianday() — ~430 MB of blobs
 * past their TTL and still resident.
 *
 * julianday() parses both forms to the same numeric instant (verified on SQLite
 * 3.45.1), so compare numerically instead. This is non-sargable, but every
 * caller's table is in the low thousands of rows.
 *
 * Rows whose timestamp is NULL or unparseable yield NULL here and are therefore
 * NEVER deleted. That is deliberate: an age-based sweep must not reap a row
 * whose age it cannot establish.
 */
export function olderThanClause(column = 'created_at'): string {
  return `julianday(${column}) < julianday('now', ?)`;
}

// minHits <= 0 → pure age-based sweep (delete every entry older than the TTL
// regardless of hit count). With the old `hit_count < minHits` clause, passing 0
// would have matched nothing (hit_count is never negative), so the guard is
// dropped entirely in that case.
export function pruneAudioCache(maxAgeDays = 30, minHits = 1): number {
  if (minHits <= 0) {
    return getDb().prepare(`
      DELETE FROM audio_cache
      WHERE ${olderThanClause()}
    `).run(`-${maxAgeDays} day`).changes;
  }
  const result = getDb().prepare(`
    DELETE FROM audio_cache
    WHERE ${olderThanClause()}
      AND hit_count < ?
  `).run(`-${maxAgeDays} day`, minHits);
  return result.changes;
}

// ── Job Queue ──────────────────────────────────────────────────────────────

export type JobType =
  | 'background_agent' | 'cron_run' | 'agent_task'
  | 'tts_synthesize' | 'memory_extract' | 'embedding_generate'
  | 'workflow_run' | 'dream_cycle' | 'maintenance'
  | 'memory_write_retry';

export interface JobRow {
  id:           string;
  type:         JobType;
  payload:      string;
  status:       'pending' | 'claimed' | 'done' | 'failed';
  attempts:     number;
  max_attempts: number;
  priority:     number;
  run_after:    string | null;
  created_at:   string;
  claimed_at:   string | null;
  first_claimed_at: string | null;
  completed_at: string | null;
  result:       string | null;
  error:        string | null;
}

export interface BackgroundAgentPayload {
  taskId:          string;
  agentId:         string;
  agentName:       string;
  sessionId:       string;
  taskDescription: string;
  systemPrompt:    string;
  runId?:          string;
}

export interface CronRunPayload {
  jobId:       string;
  triggeredBy: string;
}

export interface AgentTaskPayload {
  taskId:          string;
  agentId:         string;
  agentName:       string;
  taskTitle:       string;
  taskDescription: string;
  /** L3 same-agent retry: force a brand-new work session instead of resuming the
   *  task's existing agent_task session. Prevents a late-waking zombie run and the
   *  retry (which share agent_id, so stillOwner() passes for both) from interleaving
   *  writes into one shared conversation. Worst case degrades to a duplicate row. */
  freshSession?:   boolean;
}

export interface TtsPayload {
  text:      string;
  provider:  import('./audio/tts').TtsProvider;
  voiceId?:  string | null;
  format?:   'mp3' | 'wav' | 'opus';
  agentId?:  string | null;
  sessionId?: string | null;
  replyTarget?: 'dashboard' | 'discord' | { discord: { channelId: string; messageId?: string } } | null;
  // Full Discord delivery context — required to post audio back after async synthesis.
  // Without this, the job worker has no channel to send the file attachment to.
  discordContext?: {
    botId?:    string;
    channelId: string;
    messageId: string;
    userId?:   string;
  } | null;
}

export interface MemoryExtractPayload {
  source:      'chat' | 'task' | 'agent_result';
  agent_id?:   string | null;
  agent_name?: string | null;
  session_id?: string | null;
  user_text?:  string;
  assistant_text: string;
  context_hint?: string;
}

/**
 * Dead-letter payload for a memory whose *store write* failed (backend down).
 * The LLM extraction already succeeded, so we carry the finished memory rather
 * than the raw exchange — a replay must never re-run (or re-bill) the extractor.
 *
 * Sized deliberately small: the source `user_text`/`assistant_text` are dropped,
 * so a multi-hour backend outage can queue thousands of these without bloating
 * the local job DB.
 */
export interface MemoryWriteRetryPayload {
  /** Serialized ExtractedMemory (type/title/summary/tags/importance/entities/rels). */
  extracted:   Record<string, unknown>;
  agent_id?:   string | null;
  session_id?: string | null;
  source?:     string;
  /** 1-based index into the backoff schedule; also the give-up counter. */
  attempt:     number;
  /** ISO timestamp of the ORIGINAL write failure — preserves true memory age. */
  firstFailedAt: string;
}

export interface EmbeddingGeneratePayload {
  /** Memory path (existing behavior). Required when target is 'memory'/absent. */
  memoryIndexId?: string;
  text:           string;
  /** KB/memory path. When set, the vector is written to Supabase instead of SQLite. */
  target?:        'memory' | 'kb_pages' | 'kb_code_examples';
  /** Supabase row id: numeric for KB tables, text UUID for memory_index. */
  rowId?:         number | string;
}

export interface WorkflowRunPayload {
  workflowName: string;
  input:        string;
  runId?:       string;
}

export interface DreamCyclePayload {
  triggeredBy: 'schedule' | 'manual';
}

export interface MaintenancePayload {
  task: 'curator_sweep' | 'heartbeat_batch' | 'session_cleanup';
}

export type JobPayload =
  | BackgroundAgentPayload
  | CronRunPayload
  | AgentTaskPayload
  | TtsPayload
  | MemoryExtractPayload
  | MemoryWriteRetryPayload
  | EmbeddingGeneratePayload
  | WorkflowRunPayload
  | DreamCyclePayload
  | MaintenancePayload;

export function enqueueJob(
  type: JobType,
  payload: JobPayload,
  priority    = 5,
  maxAttempts = 3,
  runAfter?:   Date,
): JobRow {
  // agent_task retries are governed by the TASK budget (failure_count/max_retries
  // in _runAgentTask + the holdout reviewer), not the job's own attempts. Give the
  // job ample headroom so the job layer never caps a retry before failure_count
  // does (which would strand the task with no job). Terminal failures in
  // _runAgentTask return (not throw), so the job completes rather than re-pending.
  if (type === 'agent_task') maxAttempts = Math.max(maxAttempts, 25);

  // Idempotency for task-execution jobs: never create a SECOND open job for the
  // same task — two open agent_task/background_agent jobs would each run the
  // agent turn (and its tool side-effects) independently. enqueueJob is fully
  // synchronous up to the INSERT, so this check-then-insert is atomic within the
  // single-process worker (no await can interleave between the SELECT and INSERT).
  const dedupTaskId = (payload as { taskId?: string }).taskId;
  if (dedupTaskId && (type === 'agent_task' || type === 'background_agent')) {
    const existing = getDb().prepare(
      `SELECT * FROM job_queue
       WHERE type = ? AND status IN ('pending','claimed')
         AND json_extract(payload, '$.taskId') = ?
       LIMIT 1`,
    ).get(type, dedupTaskId) as JobRow | undefined;
    if (existing) {
      logger.warn('enqueueJob: dedup — open job already exists for task; returning existing', {
        taskId: dedupTaskId, type, existingJobId: existing.id,
      });
      return existing;
    }
  }

  const id  = randomUUID();
  const now = new Date().toISOString();
  // redactSecretShapes on the stringified payload: current job `type`s
  // (agent_task, cron_run, dream_cycle, embedding_generate, maintenance,
  // memory_extract, memory_write_retry, tts_synthesize) never carry a live
  // resolved credential — the broker resolves secrets by name at tool-
  // execution time, not into queued payloads — so this is pure leak
  // containment today. If a future job type legitimately needs to round-trip
  // a live credential through payload, it will need its own exemption here,
  // the same way mcp_servers.headers is exempted from the backfill/sweep.
  getDb().prepare(`
    INSERT INTO job_queue (id, type, payload, status, attempts, max_attempts, priority, run_after, created_at)
    VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)
  `).run(id, type, redactSecretShapes(JSON.stringify(payload)), maxAttempts, priority, runAfter ? runAfter.toISOString() : null, now);
  const job = getDb().prepare('SELECT * FROM job_queue WHERE id = ?').get(id) as JobRow;

  // ── Inngest dual-write (Phase 1: fires alongside the SQLite insert) ───────────
  // When INNGEST_ENABLED=dual|true, also emit the matching event so real job types
  // round-trip to the Inngest stub functions. The SQLite row above is still the
  // authoritative work item (job-worker.ts processes it) — this is observe-only
  // until Phase 2 flips enqueueJob to Inngest-only. Fire-and-forget so enqueueJob
  // stays synchronous and its return value/timing is unchanged.
  if (config.inngest.dualWrite) {
    const eventName = JOB_TYPE_TO_EVENT[type];
    if (eventName) {
      // Dynamic import keeps the Inngest client off db.ts's module-init path.
      import('./system/inngest-client').then(({ inngest }) => {
        inngest.send({ name: eventName, data: { ...payload, _sqliteJobId: id } })
          .catch((err: unknown) => logger.warn('enqueueJob: inngest dual-write send failed', { type, error: String(err) }));
      }).catch((err: unknown) => logger.warn('enqueueJob: inngest client load failed', { type, error: String(err) }));
    } else {
      logger.warn('enqueueJob: no Inngest event mapping for job type', { type });
    }
  }

  return job;
}

export function claimNextJob(): JobRow | null {
  const db = getDb();
  let claimed: JobRow | null = null;
  db.transaction(() => {
    const next = db.prepare(`
      SELECT * FROM job_queue
      WHERE status = 'pending' AND attempts < max_attempts
        AND (run_after IS NULL OR run_after <= ?)
      ORDER BY priority DESC, created_at ASC
      LIMIT 1
    `).get(new Date().toISOString()) as JobRow | undefined;
    if (!next) return;
    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE job_queue
      SET status = 'claimed', claimed_at = ?, attempts = attempts + 1,
          first_claimed_at = COALESCE(first_claimed_at, ?)
      WHERE id = ?
    `).run(nowIso, nowIso, next.id);
    claimed = db.prepare('SELECT * FROM job_queue WHERE id = ?').get(next.id) as JobRow;
  }).immediate();
  return claimed;
}

/**
 * Atomically claim the next actionable 'todo' task for an agent and flip it to
 * 'doing' (assigned to that agent, heartbeat stamped so it is immediately
 * "live" to Sentinel). Mirrors claimNextJob's IMMEDIATE-transaction pattern so
 * two agents never claim the same row. Eligible = status 'todo', not archived,
 * task_source = 'dashboard', and either unassigned or already
 * assigned to this agent. Optional project_id / feature filters.
 * Returns the claimed task row, or null if the board has nothing for this agent.
 */
export function claimNextTaskForAgent(
  agentId: string,
  opts?: { projectId?: string; feature?: string; sessionId?: string },
): Record<string, unknown> | null {
  const db = getDb();
  let claimed: Record<string, unknown> | null = null;
  db.transaction(() => {
    const filters: string[] = [
      "status = 'todo'",
      'archived = 0',
      "task_source = 'dashboard'",
      '(agent_id IS NULL OR agent_id = @agentId)',
      // Wave-2 Item D: never claim a task with an unmet blocker. A blocker is
      // "unmet" unless it is 'done' (a cancelled blocker still blocks — releasing
      // downstream work requires an explicit dependency-edge cleanup).
      `NOT EXISTS (
        SELECT 1 FROM task_dependencies d
        JOIN tasks bt ON bt.id = d.depends_on_id
        WHERE d.task_id = tasks.id AND bt.status NOT IN ('done')
      )`,
    ];
    if (opts?.projectId) filters.push('project_id = @projectId');
    if (opts?.feature)   filters.push('feature = @feature');
    const params: Record<string, unknown> = { agentId };
    if (opts?.projectId) params.projectId = opts.projectId;
    if (opts?.feature)   params.feature   = opts.feature;
    const next = db.prepare(
      `SELECT id FROM tasks WHERE ${filters.join(' AND ')}
       ORDER BY task_order ASC, priority DESC, created_at ASC LIMIT 1`,
    ).get(params) as { id: string } | undefined;
    if (!next) return;
    // Conditional update guards against a race: only claim if still 'todo'.
    // Bind the claiming chat session so that if the process dies mid-turn, the
    // recovered re-run resumes the SAME session (sees prior work) instead of
    // re-executing the task from scratch in a blank session.
    const res = db.prepare(
      `UPDATE tasks
       SET status = 'doing', agent_id = ?, session_id = COALESCE(?, session_id), last_heartbeat_at = ?,
           doing_since = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
       WHERE id = ? AND status = 'todo'`,
    ).run(agentId, opts?.sessionId ?? null, Date.now(), Date.now(), next.id);
    if (res.changes === 0) return; // someone else claimed it first
    claimed = db.prepare('SELECT * FROM tasks WHERE id = ?').get(next.id) as Record<string, unknown>;
  }).immediate();
  return claimed;
}

// ── Task dependency edges (Wave-2 Item D) ───────────────────────────────────

/** Count of a task's blockers that are not yet 'done'. 0 = clear to run.
 *  Drives both the claim/transition gate and the "⛔ blocked by N" badge. */
export function unmetBlockerCount(taskId: string): number {
  return (getDb().prepare(
    `SELECT COUNT(*) AS n FROM task_dependencies d
     JOIN tasks bt ON bt.id = d.depends_on_id
     WHERE d.task_id = ? AND bt.status NOT IN ('done')`,
  ).get(taskId) as { n: number }).n;
}

/** Blocker task ids this task depends on. */
export function getTaskDependencies(taskId: string): string[] {
  return (getDb().prepare(
    'SELECT depends_on_id FROM task_dependencies WHERE task_id = ? ORDER BY created_at ASC',
  ).all(taskId) as { depends_on_id: string }[]).map(r => r.depends_on_id);
}

/** Dependent task ids that this task blocks (reverse edge). */
export function getTaskDependents(dependsOnId: string): string[] {
  return (getDb().prepare(
    'SELECT task_id FROM task_dependencies WHERE depends_on_id = ? ORDER BY created_at ASC',
  ).all(dependsOnId) as { task_id: string }[]).map(r => r.task_id);
}

/** Would adding edge (taskId depends_on dependsOnId) create a cycle? DFS from
 *  dependsOnId over existing edges; if it reaches taskId, the edge closes a loop. */
function edgeWouldCycle(db: Database.Database, taskId: string, dependsOnId: string): boolean {
  const stack = [dependsOnId];
  const seen = new Set<string>();
  const stmt = db.prepare('SELECT depends_on_id FROM task_dependencies WHERE task_id = ?');
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === taskId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const r of stmt.all(cur) as { depends_on_id: string }[]) stack.push(r.depends_on_id);
  }
  return false;
}

/** Add a blocker edge: taskId is blocked until dependsOnId is 'done'. Rejects
 *  self-edges, cycles, and unknown/archived tasks. Wrapped in an IMMEDIATE
 *  transaction so two concurrent adds can't jointly form a cycle. */
export function addTaskDependency(taskId: string, dependsOnId: string): { ok: boolean; error?: string } {
  if (taskId === dependsOnId) return { ok: false, error: 'a task cannot depend on itself' };
  const db = getDb();
  let result: { ok: boolean; error?: string } = { ok: true };
  db.transaction(() => {
    const t = db.prepare('SELECT id FROM tasks WHERE id = ? AND archived = 0').get(taskId);
    const b = db.prepare('SELECT id FROM tasks WHERE id = ? AND archived = 0').get(dependsOnId);
    if (!t) { result = { ok: false, error: `task "${taskId}" not found` }; return; }
    if (!b) { result = { ok: false, error: `blocker "${dependsOnId}" not found` }; return; }
    if (edgeWouldCycle(db, taskId, dependsOnId)) {
      result = { ok: false, error: 'dependency would create a cycle' }; return;
    }
    db.prepare(
      'INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)',
    ).run(taskId, dependsOnId);
  }).immediate();
  return result;
}

/** Remove a single blocker edge. */
export function removeTaskDependency(taskId: string, dependsOnId: string): void {
  getDb().prepare(
    'DELETE FROM task_dependencies WHERE task_id = ? AND depends_on_id = ?',
  ).run(taskId, dependsOnId);
}

/** Drop ALL blocker edges for a task (the intentional "release downstream after
 *  cancelling an upstream blocker" path — see D2 cancelled-blocker note). */
export function clearTaskDependencies(taskId: string): void {
  getDb().prepare('DELETE FROM task_dependencies WHERE task_id = ?').run(taskId);
}

export function completeJob(id: string, result: string): void {
  getDb().prepare(`
    UPDATE job_queue SET status = 'done', completed_at = ?, result = ?
    WHERE id = ?
  `).run(new Date().toISOString(), redactSecretShapes(result), id);
}

export function failJob(id: string, error: string): void {
  const db  = getDb();
  const job = db.prepare('SELECT * FROM job_queue WHERE id = ?').get(id) as JobRow | undefined;
  if (!job) return;
  const exhausted = job.attempts >= job.max_attempts;
  db.prepare(`
    UPDATE job_queue SET status = ?, error = ?, completed_at = ?, claimed_at = ?
    WHERE id = ?
  `).run(
    exhausted ? 'failed' : 'pending',
    error,
    exhausted ? new Date().toISOString() : null,
    exhausted ? job.claimed_at : null,
    id,
  );
}

/**
 * Recover jobs whose worker died mid-run.
 *
 * MUST split on the retry budget. claimNextJob() bumps `attempts` at claim time
 * and only ever selects `attempts < max_attempts`, so a job whose worker died on
 * its FINAL allowed attempt already sits at attempts == max_attempts. Blanket-
 * requeuing it to 'pending' produces a row that is simultaneously unclaimable
 * (fails claimNextJob's filter) and un-failable (nothing else terminates a
 * pending row) — it leaks forever, invisible to every failure view while still
 * inflating queue depth. That is exactly how 5 production rows stranded for up
 * to 110 days. failJob() has always guarded this correctly; this path did not.
 *
 * Returns the number of jobs made claimable again (NOT including terminations),
 * which keeps the caller's "recovered N stale claimed job(s)" log honest.
 */
export function recoverStaleClaims(staleAfterMs = 60_000): number {
  const cutoff = new Date(Date.now() - staleAfterMs).toISOString();
  const db = getDb();
  let requeued = 0;
  let terminated = 0;
  // One IMMEDIATE transaction so a concurrent claim can't interleave between
  // the two statements and see a row in neither set.
  db.transaction(() => {
    const dead = db.prepare(`
      UPDATE job_queue
         SET status       = 'failed',
             completed_at = ?,
             error        = COALESCE(error, 'stale claim recovered with retry budget exhausted — worker died on the final attempt')
       WHERE status = 'claimed' AND claimed_at < ? AND attempts >= max_attempts
    `).run(new Date().toISOString(), cutoff);
    terminated = dead.changes;

    const live = db.prepare(`
      UPDATE job_queue SET status = 'pending', claimed_at = NULL
       WHERE status = 'claimed' AND claimed_at < ? AND attempts < max_attempts
    `).run(cutoff);
    requeued = live.changes;
  }).immediate();

  if (terminated > 0) {
    logger.warn('recoverStaleClaims: terminated stale claim(s) with no retry budget left', { terminated });
  }
  return requeued;
}

/**
 * Backstop for the unclaimable dead state: status = 'pending' AND
 * attempts >= max_attempts. Used by orphaned-job-sweeper.
 *
 * SAFETY: `max_attempts` is written once at enqueue and never UPDATEd, so a row
 * matching this predicate is provably unclaimable and provably not running.
 * There is no heartbeat, timeout or grace period to tune, and no window in which
 * this could terminate live work — the row is 'pending', not 'claimed'.
 *
 * Preserves any existing `error` via COALESCE so forensic evidence from the
 * original failure survives; only rows that never recorded one get the
 * diagnostic message.
 */
export function failExhaustedPendingJobs(): { swept: number; ids: string[] } {
  const db = getDb();
  let ids: string[] = [];
  db.transaction(() => {
    ids = (db.prepare(`
      SELECT id FROM job_queue WHERE status = 'pending' AND attempts >= max_attempts
    `).all() as { id: string }[]).map(r => r.id);
    if (ids.length === 0) return;
    db.prepare(`
      UPDATE job_queue
         SET status       = 'failed',
             completed_at = ?,
             claimed_at   = NULL,
             error        = COALESCE(error, 'orphaned-job-sweeper: pending with retry budget exhausted — unclaimable, terminated')
       WHERE status = 'pending' AND attempts >= max_attempts
    `).run(new Date().toISOString());
  }).immediate();
  return { swept: ids.length, ids };
}

// Heartbeat a job's claim so a still-RUNNING job (e.g. TTS behind a busy synth
// semaphore, or a multi-minute agent turn) is never treated as a stale claim and
// re-claimed mid-execution — which would re-run its side effects (duplicate TTS
// posts, repeated agent work). The worker calls this periodically while a job runs.
export function touchJobClaim(id: string): void {
  getDb().prepare(
    `UPDATE job_queue SET claimed_at = ? WHERE id = ? AND status = 'claimed'`,
  ).run(new Date().toISOString(), id);
}

/**
 * Stamp a task's liveness heartbeat (epoch-ms). Called periodically by the job
 * worker while a task is actively running so monitors can tell a busy task from
 * a dead one. Only touches 'doing' rows — a completed/failed task should not be
 * resurrected as "live".
 */
export function touchTaskHeartbeat(taskId: string): void {
  getDb().prepare(
    `UPDATE tasks SET last_heartbeat_at = ? WHERE id = ? AND status = 'doing'`,
  ).run(Date.now(), taskId);
}

// ── TTS delivery ledger (idempotent Discord delivery) ──────────────────────
// A re-run of the same TTS job (stale-claim recovery, or recovery after a
// restart that the heartbeat can't prevent) must NOT post the same voice note
// again. Keyed by channel+message+text so identical audio is delivered once.
let _ttsDeliveriesReady = false;
function ensureTtsDeliveriesTable(): void {
  if (_ttsDeliveriesReady) return;
  getDb().prepare(`
    CREATE TABLE IF NOT EXISTS tts_deliveries (
      delivery_key TEXT PRIMARY KEY,
      created_at   TEXT NOT NULL
    )
  `).run();
  _ttsDeliveriesReady = true;
}

export function wasTtsDelivered(deliveryKey: string): boolean {
  ensureTtsDeliveriesTable();
  return !!getDb().prepare('SELECT 1 FROM tts_deliveries WHERE delivery_key = ?').get(deliveryKey);
}

export function markTtsDelivered(deliveryKey: string): void {
  ensureTtsDeliveriesTable();
  getDb().prepare('INSERT OR IGNORE INTO tts_deliveries (delivery_key, created_at) VALUES (?, ?)')
    .run(deliveryKey, new Date().toISOString());
}

// ── Hand-off delivery ledger (idempotent recovered-result delivery) ─────────
// A single recovery sweep can encounter a nested hand-off chain (A→B→C) more
// than once: recovering C cascades through B and A, and then the sweep later
// iterates B directly. This ledger guarantees a recovered result is delivered
// into a target session exactly once, mirroring the tts_deliveries pattern.
let _handoffDeliveriesReady = false;
function ensureHandoffDeliveriesTable(): void {
  if (_handoffDeliveriesReady) return;
  getDb().prepare(`
    CREATE TABLE IF NOT EXISTS handoff_deliveries (
      handoff_id        TEXT NOT NULL,
      target_session_id TEXT NOT NULL,
      created_at        TEXT NOT NULL,
      PRIMARY KEY (handoff_id, target_session_id)
    )
  `).run();
  _handoffDeliveriesReady = true;
}

export function wasHandoffDelivered(handoffId: string, targetSessionId: string): boolean {
  ensureHandoffDeliveriesTable();
  return !!getDb()
    .prepare('SELECT 1 FROM handoff_deliveries WHERE handoff_id = ? AND target_session_id = ?')
    .get(handoffId, targetSessionId);
}

export function markHandoffDelivered(handoffId: string, targetSessionId: string): boolean {
  ensureHandoffDeliveriesTable();
  const result = getDb()
    .prepare('INSERT OR IGNORE INTO handoff_deliveries (handoff_id, target_session_id, created_at) VALUES (?, ?, ?)')
    .run(handoffId, targetSessionId, new Date().toISOString());
  return result.changes > 0;
}

/**
 * On startup, find any tasks that are 'todo' with an agent assigned but have
 * no pending/claimed job_queue row. Enqueue an agent_task job for each so
 * they are not silently dropped after a restart.
 */
export function recoverOrphanAgentTasks(): number {
  const db = getDb();
  const orphans = db.prepare(`
    SELECT t.id, t.title, t.description, t.agent_id, a.name AS agent_name
    FROM tasks t
    JOIN agents a ON a.id = t.agent_id
    WHERE t.status = 'todo'
      AND t.agent_id IS NOT NULL
      AND t.archived = 0
      AND NOT EXISTS (
        SELECT 1 FROM job_queue jq
        WHERE jq.status IN ('pending', 'claimed')
          AND json_extract(jq.payload, '$.taskId') = t.id
      )
  `).all() as { id: string; title: string; description: string | null; agent_id: string; agent_name: string }[];

  for (const orphan of orphans) {
    enqueueJob('agent_task', {
      taskId:          orphan.id,
      agentId:         orphan.agent_id,
      agentName:       orphan.agent_name,
      taskTitle:       orphan.title,
      taskDescription: orphan.description ?? '',
    });
  }
  return orphans.length;
}

/**
 * On startup, find tasks stuck in 'doing' with no active job (e.g., server
 * crashed after chatStream completed but before completeJob was written).
 * Resets them to 'todo' so recoverOrphanAgentTasks() or the worker can retry.
 */
/**
 * Atomically increment a task's failure_count and return the new value. This is
 * the SINGLE owner of failure_count mutation — every retry/recovery path routes
 * through here so the +1 is a single SQL statement (no read-modify-write race
 * across the holdout reviewer, job-worker, and watchdog).
 */
export function bumpFailureCount(id: string): number {
  const row = getDb().prepare(
    `UPDATE tasks
     SET failure_count = failure_count + 1,
         updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     WHERE id = ?
     RETURNING failure_count`,
  ).get(id) as { failure_count: number } | undefined;
  return row?.failure_count ?? 0;
}

export function recoverStuckDoingTasks(): number {
  const db = getDb();
  const result = db.prepare(`
    UPDATE tasks
    SET status = 'todo', updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
    WHERE status = 'doing'
      AND agent_id IS NOT NULL
      AND archived = 0
      AND NOT EXISTS (
        SELECT 1 FROM job_queue jq
        WHERE jq.status IN ('pending', 'claimed')
          AND json_extract(jq.payload, '$.taskId') = tasks.id
      )
  `).run();
  return result.changes;
}

// ── Downtime events ──────────────────────────────────────────────────────

export interface DowntimeEvent {
  id: string;
  type: 'heartbeat_gap' | 'heartbeat_fleet_down' | 'error_spike' | 'discord_offline' | 'provider_failure';
  started_at: string;
  ended_at: string | null;
  duration_minutes: number | null;
  severity: 'warning' | 'critical';
  summary: string | null;
  metadata: string | null;
  created_at: string;
}

export function insertDowntimeEvent(
  event: Omit<DowntimeEvent, 'created_at'>
): void {
  const db = getDb();
  db.prepare(`
    INSERT OR IGNORE INTO downtime_events
      (id, type, started_at, ended_at, duration_minutes, severity, summary, metadata)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    event.id, event.type, event.started_at, event.ended_at ?? null,
    event.duration_minutes ?? null, event.severity,
    event.summary ?? null, event.metadata ? JSON.stringify(event.metadata) : null,
  );
}

export function closeDowntimeEvent(id: string, endedAt: string, durationMinutes: number): void {
  const db = getDb();
  db.prepare(`
    UPDATE downtime_events SET ended_at = ?, duration_minutes = ? WHERE id = ?
  `).run(endedAt, durationMinutes, id);
}

export function getOpenDowntimeEvent(type: DowntimeEvent['type']): DowntimeEvent | null {
  const db = getDb();
  return (db.prepare(`
    SELECT * FROM downtime_events WHERE type = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1
  `).get(type) as DowntimeEvent | undefined) ?? null;
}

// ── Debug logs ────────────────────────────────────────────────────────────

export interface DebugLogRow {
  id:         string;
  session_id: string | null;
  agent_id:   string | null;
  source:     string;
  message:    string;
  data:       string | null;
  created_at: string;
}

export function insertDebugLog(row: Omit<DebugLogRow, 'created_at'> & { id?: string }): void {
  try {
    getDb().prepare(`
      INSERT INTO debug_logs (id, session_id, agent_id, source, message, data)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      row.id || randomUUID(),
      row.session_id ?? null,
      row.agent_id   ?? null,
      row.source,
      row.message.slice(0, 2000),
      row.data ?? null,
    );
  } catch { /* never crash callers */ }
}

export function getDebugLogs(opts: {
  limit?:      number;
  source?:     string;
  session_id?: string;
  agent_id?:   string;
}): DebugLogRow[] {
  try {
    const { limit = 500, source, session_id, agent_id } = opts;
    const conditions: string[] = [];
    const params: unknown[]    = [];

    if (source) {
      conditions.push("source LIKE ?");
      params.push(`%${source}%`);
    }
    if (session_id) {
      conditions.push("session_id = ?");
      params.push(session_id);
    }
    if (agent_id) {
      conditions.push("agent_id = ?");
      params.push(agent_id);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(Math.min(limit, 1000));

    return getDb().prepare(`
      SELECT * FROM debug_logs ${where} ORDER BY created_at DESC LIMIT ?
    `).all(...params) as DebugLogRow[];
  } catch {
    return [];
  }
}

// ── Workflow runs ──────────────────────────────────────────────────────────

export interface WorkflowRunRow {
  id: string;
  workflow_name: string;
  status: string;
  started_at: number | null;
  ended_at: number | null;
  worktree_path: string | null;
  branch_name: string | null;
  input: string;
  error: string | null;
  outputs: string;          // JSON: Record<string, { output: string; result?: unknown }>
  completed_nodes: string;  // JSON: string[]
  paused_at_node: string | null;
  created_at: number;
}

export function createWorkflowRun(workflowName: string, input: string): WorkflowRunRow {
  const id = randomUUID();
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO nclaw_workflow_runs (id, workflow_name, input, created_at)
    VALUES (?, ?, ?, ?)
  `).run(id, workflowName, input, now);
  return getWorkflowRun(id)!;
}

export function getWorkflowRun(id: string): WorkflowRunRow | null {
  return (getDb().prepare('SELECT * FROM nclaw_workflow_runs WHERE id = ?').get(id) as WorkflowRunRow | undefined) ?? null;
}

export function listWorkflowRuns(limit = 20): WorkflowRunRow[] {
  return getDb().prepare('SELECT * FROM nclaw_workflow_runs ORDER BY created_at DESC LIMIT ?').all(limit) as WorkflowRunRow[];
}

export function updateWorkflowRun(id: string, fields: Partial<{
  status: string;
  started_at: number | null;
  ended_at: number | null;
  error: string | null;
  outputs: string;
  completed_nodes: string;
  paused_at_node: string | null;
}>): void {
  const sets: string[] = [];
  const args: unknown[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    args.push(value);
  }
  if (sets.length === 0) return;
  args.push(id);
  getDb().prepare(`UPDATE nclaw_workflow_runs SET ${sets.join(', ')} WHERE id = ?`).run(...args);
}

export function addWorkflowEvent(runId: string, nodeId: string | null, type: string, data: Record<string, unknown>): void {
  getDb().prepare(`
    INSERT INTO nclaw_workflow_events (run_id, node_id, type, data, ts)
    VALUES (?, ?, ?, ?, ?)
  `).run(runId, nodeId, type, JSON.stringify(data), Date.now());
}

export function getWorkflowEvents(runId: string): Array<{ id: number; node_id: string | null; type: string; data: string; ts: number }> {
  return getDb().prepare('SELECT * FROM nclaw_workflow_events WHERE run_id = ? ORDER BY id ASC').all(runId) as Array<{ id: number; node_id: string | null; type: string; data: string; ts: number }>;
}

// ── Import Sessions ───────────────────────────────────────────────────────────

export interface ImportSession {
  id:          string;
  source:      string;
  filename:    string;
  status:      'running' | 'done' | 'failed' | 'cancelled';
  total:       number;
  processed:   number;
  created:     number;
  skipped:     number;
  error:       string | null;
  started_at:  string;
  finished_at: string | null;
}

export function createImportSession(
  id: string, source: string, filename: string, total: number,
): ImportSession {
  getDb().prepare(`
    INSERT INTO import_sessions (id, source, filename, total)
    VALUES (?, ?, ?, ?)
  `).run(id, source, filename, total);
  return getImportSession(id)!;
}

export function getImportSession(id: string): ImportSession | null {
  return getDb()
    .prepare('SELECT * FROM import_sessions WHERE id = ?')
    .get(id) as ImportSession | null;
}

export function listImportSessions(limit = 10): ImportSession[] {
  return getDb()
    .prepare('SELECT * FROM import_sessions ORDER BY started_at DESC LIMIT ?')
    .all(limit) as ImportSession[];
}

export function updateImportProgress(
  id: string, processed: number, created: number, skipped: number,
): void {
  getDb().prepare(`
    UPDATE import_sessions SET processed = ?, created = ?, skipped = ? WHERE id = ?
  `).run(processed, created, skipped, id);
}

export function finishImportSession(
  id: string,
  status: 'done' | 'failed' | 'cancelled',
  error?: string,
): void {
  getDb().prepare(`
    UPDATE import_sessions
    SET status = ?, error = ?, finished_at = datetime('now')
    WHERE id = ?
  `).run(status, error ?? null, id);
}

// ── CLI Tools ─────────────────────────────────────────────────────────────────

export interface CliToolRecord {
  id:              string;
  name:            string;
  slug:            string;
  description:     string | null;
  status:          string;
  install_command: string | null;
  features:        string;
  tool_order:      number;
  created_at:      string;
  updated_at:      string;
}

export function getCliTools(status?: string): CliToolRecord[] {
  const db = getDb();
  if (status) {
    return db.prepare('SELECT * FROM cli_tools WHERE status = ? ORDER BY tool_order DESC').all(status) as CliToolRecord[];
  }
  return db.prepare("SELECT * FROM cli_tools WHERE status != 'archived' ORDER BY tool_order DESC").all() as CliToolRecord[];
}

export function getCliTool(id: string): CliToolRecord | undefined {
  return getDb().prepare('SELECT * FROM cli_tools WHERE id = ?').get(id) as CliToolRecord | undefined;
}

export function createCliTool(data: {
  name: string;
  slug: string;
  description?: string;
  status?: string;
  install_command?: string;
  features?: string[];
  tool_order?: number;
}): CliToolRecord {
  const id = randomUUID();
  const db = getDb();
  db.prepare(`
    INSERT INTO cli_tools (id, name, slug, description, status, install_command, features, tool_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    data.name,
    data.slug,
    data.description ?? null,
    data.status ?? 'planned',
    data.install_command ?? null,
    JSON.stringify(data.features ?? []),
    data.tool_order ?? 0,
  );
  return db.prepare('SELECT * FROM cli_tools WHERE id = ?').get(id) as CliToolRecord;
}

export function updateCliTool(
  id: string,
  fields: {
    name?: string;
    slug?: string;
    description?: string | null;
    status?: string;
    install_command?: string | null;
    features?: string[];
    tool_order?: number;
  },
): void {
  const sets: string[] = ["updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')"];
  const params: unknown[] = [];

  if (fields.name !== undefined)            { sets.push('name = ?');            params.push(fields.name); }
  if (fields.slug !== undefined)            { sets.push('slug = ?');            params.push(fields.slug); }
  if (fields.description !== undefined)     { sets.push('description = ?');     params.push(fields.description); }
  if (fields.status !== undefined)          { sets.push('status = ?');          params.push(fields.status); }
  if (fields.install_command !== undefined) { sets.push('install_command = ?'); params.push(fields.install_command); }
  if (fields.features !== undefined)        { sets.push('features = ?');        params.push(JSON.stringify(fields.features)); }
  if (fields.tool_order !== undefined)      { sets.push('tool_order = ?');      params.push(fields.tool_order); }

  if (sets.length === 0) return;
  params.push(id);
  getDb().prepare(`UPDATE cli_tools SET ${sets.join(', ')} WHERE id = ?`).run(...params);
}

// ── Durable chat attachments ────────────────────────────────────────────────
// Backing store for the in-memory attachment-registry. See chat_attachments
// table in initSchema(). The registry stays the hot path; these helpers make
// uploads + their parse survive a restart so Discord follow-up turns (and the
// dashboard) don't lose a document mid-conversation.

export interface ChatAttachmentRow {
  id:              string;
  session_id:      string;
  content_hash:    string;
  name:            string;
  mime:            string;
  size:            number;
  bytes:           Buffer | null;
  disk_path:       string | null;
  parsed_title:    string | null;
  parsed_markdown: string | null;
  parsed_stats:    string | null;
  parsed_at:       number | null;
  parse_error:     string | null;
  // spec: uploaded-document-handling-overhaul — raw/parsed lifecycle decouple.
  storage_bucket:  string | null;
  storage_path:    string | null;
  raw_expires_at:  number | null;
  parse_status:    string | null;   // pending | done | failed
  parse_attempts:  number;
  created_at:      number;
}

export function upsertChatAttachment(rec: {
  id: string; sessionId: string; contentHash: string; name: string; mime: string;
  size: number; bytes: Buffer; diskPath?: string | null; createdAt: number;
}): void {
  getDb().prepare(
    `INSERT INTO chat_attachments (id, session_id, content_hash, name, mime, size, bytes, disk_path, created_at)
     VALUES (@id, @sessionId, @contentHash, @name, @mime, @size, @bytes, @diskPath, @createdAt)
     ON CONFLICT(session_id, content_hash) DO UPDATE SET created_at = excluded.created_at`
  ).run({
    id: rec.id, sessionId: rec.sessionId, contentHash: rec.contentHash, name: rec.name,
    mime: rec.mime, size: rec.size, bytes: rec.bytes, diskPath: rec.diskPath ?? null, createdAt: rec.createdAt,
  });
}

export function getChatAttachmentById(id: string): ChatAttachmentRow | undefined {
  return getDb().prepare('SELECT * FROM chat_attachments WHERE id = ?').get(id) as ChatAttachmentRow | undefined;
}

export function getChatAttachmentBySessionHash(sessionId: string, contentHash: string): ChatAttachmentRow | undefined {
  return getDb()
    .prepare('SELECT * FROM chat_attachments WHERE session_id = ? AND content_hash = ?')
    .get(sessionId, contentHash) as ChatAttachmentRow | undefined;
}

/** Global lookup by content hash across all sessions. Returns the most recent
 *  matching row so URL sources added from different sessions can reuse the same
 *  attachment_id + indexed chunks. */
export function getChatAttachmentByContentHash(contentHash: string): ChatAttachmentRow | undefined {
  return getDb()
    .prepare('SELECT * FROM chat_attachments WHERE content_hash = ? ORDER BY created_at DESC LIMIT 1')
    .get(contentHash) as ChatAttachmentRow | undefined;
}

export function listChatAttachmentsBySession(sessionId: string, sinceMs: number): ChatAttachmentRow[] {
  return getDb()
    .prepare('SELECT * FROM chat_attachments WHERE session_id = ? AND created_at >= ? ORDER BY created_at ASC')
    .all(sessionId, sinceMs) as ChatAttachmentRow[];
}

export function updateChatAttachmentParse(id: string, fields: {
  parsedTitle?: string; parsedMarkdown?: string; parsedStats?: string; parsedAt?: number; parseError?: string | null;
}): void {
  getDb().prepare(
    `UPDATE chat_attachments
        SET parsed_title = COALESCE(@parsedTitle, parsed_title),
            parsed_markdown = COALESCE(@parsedMarkdown, parsed_markdown),
            parsed_stats = COALESCE(@parsedStats, parsed_stats),
            parsed_at = COALESCE(@parsedAt, parsed_at),
            parse_error = @parseError
      WHERE id = @id`
  ).run({
    id,
    parsedTitle:    fields.parsedTitle    ?? null,
    parsedMarkdown: fields.parsedMarkdown ?? null,
    parsedStats:    fields.parsedStats    ?? null,
    parsedAt:       fields.parsedAt       ?? null,
    parseError:     fields.parseError     ?? null,
  });
}

export function refreshChatAttachmentCreatedAt(id: string, ts: number): void {
  getDb().prepare('UPDATE chat_attachments SET created_at = ? WHERE id = ?').run(ts, id);
}

// ── uploaded-document-handling-overhaul: raw/parsed lifecycle decouple ──────────

/** Record the Supabase bucket location + raw-file TTL for an attachment. */
export function updateChatAttachmentStorage(id: string, fields: {
  storageBucket?: string; storagePath?: string; rawExpiresAt?: number;
  parseStatus?: string; parseAttempts?: number;
}): void {
  getDb().prepare(
    `UPDATE chat_attachments
        SET storage_bucket = COALESCE(@storageBucket, storage_bucket),
            storage_path   = COALESCE(@storagePath,   storage_path),
            raw_expires_at = COALESCE(@rawExpiresAt,   raw_expires_at),
            parse_status   = COALESCE(@parseStatus,    parse_status),
            parse_attempts = COALESCE(@parseAttempts,  parse_attempts)
      WHERE id = @id`
  ).run({
    id,
    storageBucket: fields.storageBucket ?? null,
    storagePath:   fields.storagePath   ?? null,
    rawExpiresAt:  fields.rawExpiresAt   ?? null,
    parseStatus:   fields.parseStatus    ?? null,
    parseAttempts: fields.parseAttempts  ?? null,
  });
}

/** Touch a raw file's TTL — bump raw_expires_at forward on reference so active
 *  documents don't get swept while a conversation is still using them. */
export function touchChatAttachmentRawTtl(id: string, expiresAt: number): void {
  getDb().prepare('UPDATE chat_attachments SET raw_expires_at = ? WHERE id = ?').run(expiresAt, id);
}

/** Rows whose RAW file has expired but whose PARSED content is retained. The
 *  caller deletes the bucket object + clears raw-only columns; parsed_markdown
 *  and doc_chunks are left intact (the core no-data-loss guarantee). */
export function listExpiredRawAttachments(nowMs: number, limit = 200): Array<{ id: string; storage_bucket: string | null; storage_path: string | null }> {
  return getDb().prepare(
    `SELECT id, storage_bucket, storage_path
       FROM chat_attachments
      WHERE raw_expires_at IS NOT NULL AND raw_expires_at < ?
        AND (storage_path IS NOT NULL OR bytes IS NOT NULL)
      ORDER BY raw_expires_at ASC
      LIMIT ?`
  ).all(nowMs, limit) as Array<{ id: string; storage_bucket: string | null; storage_path: string | null }>;
}

/** Clear ONLY the raw-file columns (bucket object bytes) after the object is
 *  deleted from storage. Parsed markdown + parse metadata are preserved. */
export function clearChatAttachmentRaw(id: string): void {
  getDb().prepare(
    `UPDATE chat_attachments
        SET bytes = NULL, storage_path = NULL, raw_expires_at = NULL
      WHERE id = ?`
  ).run(id);
}

export function pruneChatAttachments(maxAgeMs: number): number {
  const cutoff = Date.now() - maxAgeMs;
  const r = getDb().prepare('DELETE FROM chat_attachments WHERE created_at < ?').run(cutoff);
  return r.changes ?? 0;
}

export function deleteChatAttachmentsBySession(sessionId: string): number {
  const r = getDb().prepare('DELETE FROM chat_attachments WHERE session_id = ?').run(sessionId);
  return r.changes ?? 0;
}

// ── session_uploads: universal inbound-upload manifest (see session-uploads.ts) ──

export interface SessionUploadRow {
  id:           string;
  session_id:   string;
  agent_id:     string | null;
  source:       string;
  name:         string;
  mime:         string | null;
  size:         number;
  kind:         string;
  rel_path:     string | null;
  content_hash: string | null;
  processed:    string | null;   // JSON
  created_at:   number;
  /** Set when the workspace sweep reclaimed the bytes. Row survives; rel_path is
   *  nulled. Non-null means "record and derived work intact, bytes gone". */
  bytes_evicted_at: number | null;
}

export function insertSessionUpload(rec: {
  id: string; sessionId: string; agentId: string | null; source: string;
  name: string; mime: string | null; size: number; kind: string;
  relPath: string | null; contentHash: string | null; processed: string | null; createdAt: number;
}): void {
  getDb().prepare(
    `INSERT INTO session_uploads
       (id, session_id, agent_id, source, name, mime, size, kind, rel_path, content_hash, processed, created_at)
     VALUES
       (@id, @sessionId, @agentId, @source, @name, @mime, @size, @kind, @relPath, @contentHash, @processed, @createdAt)`
  ).run(rec);
}

export function getSessionUploads(sessionId: string): SessionUploadRow[] {
  return getDb()
    .prepare('SELECT * FROM session_uploads WHERE session_id = ? ORDER BY created_at ASC')
    .all(sessionId) as SessionUploadRow[];
}

export function getSessionUpload(sessionId: string, id: string): SessionUploadRow | undefined {
  return getDb()
    .prepare('SELECT * FROM session_uploads WHERE session_id = ? AND id = ?')
    .get(sessionId, id) as SessionUploadRow | undefined;
}

export function getSessionUploadByHash(sessionId: string, hash: string): SessionUploadRow | undefined {
  return getDb()
    .prepare('SELECT * FROM session_uploads WHERE session_id = ? AND content_hash = ?')
    .get(sessionId, hash) as SessionUploadRow | undefined;
}

export function updateSessionUploadProcessed(id: string, processedJson: string): void {
  getDb().prepare('UPDATE session_uploads SET processed = ? WHERE id = ?').run(processedJson, id);
}

export function sumSessionUploadBytes(sessionId: string): number {
  const r = getDb()
    .prepare('SELECT COALESCE(SUM(size), 0) AS total FROM session_uploads WHERE session_id = ? AND rel_path IS NOT NULL')
    .get(sessionId) as { total: number };
  return r.total ?? 0;
}

export function deleteSessionUploadsBySession(sessionId: string): number {
  const r = getDb().prepare('DELETE FROM session_uploads WHERE session_id = ?').run(sessionId);
  return r.changes ?? 0;
}

/**
 * Byte-reclaim counterpart to deleteSessionUploadsBySession. Marks every live row
 * for a session as evicted (bytes gone) while KEEPING the record: content hash,
 * size, kind, and the processed JSON that holds LLM-derived work. Idempotent —
 * already-evicted rows are skipped, so a repeated sweep does not re-stamp them
 * and restart their retention clock. Returns rows stamped.
 */
export function evictSessionUploadsBySession(sessionId: string, at = Date.now()): number {
  const r = getDb().prepare(
    `UPDATE session_uploads
        SET rel_path = NULL, bytes_evicted_at = ?
      WHERE session_id = ? AND bytes_evicted_at IS NULL`
  ).run(at, sessionId);
  return r.changes ?? 0;
}

/**
 * Cross-session content lookup. Prefers a row whose bytes still exist, then the
 * most recently created — so a caller gets a usable file when one is available
 * and the richest surviving record otherwise. `excludeSessionId` skips the
 * caller's own session, which is what makes this a "has anyone else seen these
 * bytes?" query rather than a duplicate of getSessionUploadByHash.
 */
export function getSessionUploadByHashAnySession(
  hash: string,
  excludeSessionId?: string,
): SessionUploadRow | undefined {
  return getDb().prepare(
    `SELECT * FROM session_uploads
      WHERE content_hash = ? AND (? IS NULL OR session_id != ?)
      ORDER BY (rel_path IS NOT NULL) DESC, created_at DESC
      LIMIT 1`
  ).get(hash, excludeSessionId ?? null, excludeSessionId ?? null) as SessionUploadRow | undefined;
}

/** Unscoped id lookup. Callers crossing a session boundary MUST log it. */
export function getSessionUploadAnySession(id: string): SessionUploadRow | undefined {
  return getDb()
    .prepare('SELECT * FROM session_uploads WHERE id = ?')
    .get(id) as SessionUploadRow | undefined;
}

/** Re-point an evicted row at freshly written bytes, clearing the eviction mark. */
export function restoreSessionUploadBytes(id: string, relPath: string): void {
  getDb().prepare(
    'UPDATE session_uploads SET rel_path = ?, bytes_evicted_at = NULL WHERE id = ?'
  ).run(relPath, id);
}

/**
 * Final prune for rows whose bytes were evicted longer ago than the manifest
 * retention horizon. Capped per run so a large backlog cannot stall the sweep.
 */
export function pruneEvictedSessionUploads(olderThanMs: number, maxPerRun = 2000): number {
  const r = getDb().prepare(
    `DELETE FROM session_uploads
      WHERE id IN (
        SELECT id FROM session_uploads
         WHERE bytes_evicted_at IS NOT NULL AND bytes_evicted_at < ?
         LIMIT ?
      )`
  ).run(olderThanMs, maxPerRun);
  return r.changes ?? 0;
}

// ── Agent image archive (metadata index; bytes live in Supabase bucket) ───────

export interface AgentImageRecord {
  id:           string;
  bucket:       string;
  storage_path: string;
  prompt:       string;
  alt:          string;
  caption:      string | null;
  source_tool:  string;
  agent_id:     string | null;
  agent_name:   string;
  session_id:   string | null;
  run_id:       string | null;
  mime:         string;
  bytes:        number;
  created_at:   number;
  model:        string | null;
}

export function recordAgentImage(rec: Omit<AgentImageRecord, 'created_at' | 'model'> & { created_at?: number; model?: string | null }): void {
  getDb().prepare(`
    INSERT INTO agent_images
      (id, bucket, storage_path, prompt, alt, caption, source_tool,
       agent_id, agent_name, session_id, run_id, mime, bytes, created_at, model)
    VALUES
      (@id, @bucket, @storage_path, @prompt, @alt, @caption, @source_tool,
       @agent_id, @agent_name, @session_id, @run_id, @mime, @bytes, @created_at, @model)
  `).run({
    ...rec,
    caption:    rec.caption ?? null,
    agent_id:   rec.agent_id ?? null,
    session_id: rec.session_id ?? null,
    run_id:     rec.run_id ?? null,
    created_at: rec.created_at ?? Date.now(),
    model:      rec.model ?? null,
  });
}

// Escape SQLite LIKE wildcards (% _) so a search term containing them is matched
// literally rather than as a pattern.
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, c => `\\${c}`);
}

export function listAgentImages(opts?: {
  limit?: number; offset?: number; agentId?: string; sessionId?: string; runId?: string; q?: string;
}): AgentImageRecord[] {
  const limit  = Math.min(Math.max(opts?.limit ?? 60, 1), 200);
  const offset = Math.max(opts?.offset ?? 0, 0);
  const where: string[] = [];
  const params: Record<string, unknown> = { limit, offset };
  if (opts?.agentId)   { where.push('agent_id = @agentId');     params.agentId = opts.agentId; }
  if (opts?.sessionId) { where.push('session_id = @sessionId'); params.sessionId = opts.sessionId; }
  if (opts?.runId)     { where.push('run_id = @runId');         params.runId = opts.runId; }
  if (opts?.q?.trim()) {
    where.push(`(prompt LIKE @q ESCAPE '\\' OR alt LIKE @q ESCAPE '\\' OR caption LIKE @q ESCAPE '\\' OR model LIKE @q ESCAPE '\\' OR agent_name LIKE @q ESCAPE '\\')`);
    params.q = `%${escapeLike(opts.q.trim())}%`;
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return getDb().prepare(`
    SELECT * FROM agent_images
    ${clause}
    ORDER BY created_at DESC
    LIMIT @limit OFFSET @offset
  `).all(params) as AgentImageRecord[];
}

export function countAgentImages(opts?: { agentId?: string; sessionId?: string; q?: string }): number {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (opts?.agentId)   { where.push('agent_id = @agentId');     params.agentId = opts.agentId; }
  if (opts?.sessionId) { where.push('session_id = @sessionId'); params.sessionId = opts.sessionId; }
  if (opts?.q?.trim()) {
    where.push(`(prompt LIKE @q ESCAPE '\\' OR alt LIKE @q ESCAPE '\\' OR caption LIKE @q ESCAPE '\\' OR model LIKE @q ESCAPE '\\' OR agent_name LIKE @q ESCAPE '\\')`);
    params.q = `%${escapeLike(opts.q.trim())}%`;
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const row = getDb().prepare(`SELECT COUNT(*) AS n FROM agent_images ${clause}`).get(params) as { n: number };
  return row?.n ?? 0;
}

export function getAgentImage(id: string): AgentImageRecord | null {
  const row = getDb().prepare(`SELECT * FROM agent_images WHERE id = ?`).get(id) as AgentImageRecord | undefined;
  return row ?? null;
}

// Full distinct agent roster for the Gallery's "select any agent" dropdown.
// Deliberately independent of any current page/filter/search state — the UI
// used to derive this list from whatever page of results happened to be
// loaded, which meant agents outside that page (or filtered out by a search
// term) could never be selected at all. This always reflects every agent
// that has ever archived an image, regardless of what's currently on screen.
export function listDistinctGalleryAgents(): { id: string; name: string }[] {
  return getDb().prepare(`
    SELECT DISTINCT agent_id AS id, agent_name AS name
    FROM agent_images
    WHERE agent_id IS NOT NULL
    ORDER BY agent_name COLLATE NOCASE
  `).all() as { id: string; name: string }[];
}

// ── Agent file archive (mirrors agent_images; see send_document) ─────────────

export interface AgentFileRecord {
  id:          string;
  url:         string;
  filename:    string;
  caption:     string | null;
  source_tool: string;
  agent_id:    string | null;
  agent_name:  string;
  session_id:  string | null;
  run_id:      string | null;
  mime:        string;
  bytes:       number;
  created_at:  number;
}

export function recordAgentFile(rec: Omit<AgentFileRecord, 'created_at'> & { created_at?: number }): void {
  getDb().prepare(`
    INSERT INTO agent_files
      (id, url, filename, caption, source_tool, agent_id, agent_name, session_id, run_id, mime, bytes, created_at)
    VALUES
      (@id, @url, @filename, @caption, @source_tool, @agent_id, @agent_name, @session_id, @run_id, @mime, @bytes, @created_at)
  `).run({
    ...rec,
    caption:    rec.caption ?? null,
    agent_id:   rec.agent_id ?? null,
    session_id: rec.session_id ?? null,
    run_id:     rec.run_id ?? null,
    created_at: rec.created_at ?? Date.now(),
  });
}

export function listAgentFiles(opts?: {
  limit?: number; offset?: number; agentId?: string; sessionId?: string; runId?: string;
}): AgentFileRecord[] {
  const limit  = Math.min(Math.max(opts?.limit ?? 60, 1), 200);
  const offset = Math.max(opts?.offset ?? 0, 0);
  const where: string[] = [];
  const params: Record<string, unknown> = { limit, offset };
  if (opts?.agentId)   { where.push('agent_id = @agentId');     params.agentId = opts.agentId; }
  if (opts?.sessionId) { where.push('session_id = @sessionId'); params.sessionId = opts.sessionId; }
  if (opts?.runId)     { where.push('run_id = @runId');         params.runId = opts.runId; }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return getDb().prepare(`
    SELECT * FROM agent_files
    ${clause}
    ORDER BY created_at DESC
    LIMIT @limit OFFSET @offset
  `).all(params) as AgentFileRecord[];
}
