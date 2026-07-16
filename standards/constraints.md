## Key Constraints

- **Lazy OpenAI client**: `openai-client.ts` must not construct the client at module scope — `dotenv` hasn't run yet at import time. Always use `getClient()`.
- **VoidAI returns HTTP 500 for invalid keys** (not 401).
- **Dashboard binds to `127.0.0.1` only**. Token from `DASHBOARD_TOKEN` required on all `/dashboard` and `/api/*` routes.
- **Alfred is protected**: `deactivateAgent()` returns `{ok: false}` for Alfred; `PATCH /api/agents/:id` prevents renaming Alfred.
- **Schema migration via try/catch**: `runMigrations()` uses try/catch around `ALTER TABLE` statements. SQLite doesn't support `ADD COLUMN IF NOT EXISTS`.
- **History keys**: Per-agent conversation histories are keyed as `"sessionId::agentId"` in `sessionHistories` Map. Each agent has isolated context within a session.
- **Classifier fallback**: If JSON parse fails or confidence < `AUTO_DELEGATION_MIN_CONFIDENCE`, routing falls back silently to Alfred. All decisions logged to hive mind.
- **Spawn depth limit**: Max 3 levels deep. `buildTools()` suppresses `spawn_agent` at depth ≥ 3.
- **Dynamic system prompts**: `history[0]` is overwritten on every `chatStream` turn. Do not rely on the session's cached system message — it is always rebuilt from DB.
