## SQLite Schema

Tables: `agents`, `sessions`, `messages`, `tasks`, `memories`, `audit_logs`, `analytics_events`, `config_items`, `hive_mind`. All IDs are `randomUUID()`. Schema created idempotently in `db.ts:initSchema()`. Additive migrations in `runMigrations()`.

**Agent columns**: `id`, `name`, `description`, `system_prompt`, `model`, `role` (`orchestrator`/`specialist`/`assistant`/`agent`), `capabilities` (JSON array), `status` (`active`/`inactive`), `temporary` (0/1), `spawn_depth`, `parent_agent_id`, `created_by_agent_id`, `expires_at`, timestamps.

**Hive Mind columns**: `id`, `agent_id`, `action` (see Hive Mind actions below), `summary`, `metadata` (JSON), `created_at`.

Task status flow: `todo` → `doing` → `review` → `done`.
