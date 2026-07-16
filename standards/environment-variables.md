## Environment Variables

Copy `.env.example` → `.env`:

| Variable | Default | Notes |
|---|---|---|
| `VOIDAI_API_KEY` | — | Required |
| `VOIDAI_BASE_URL` | `https://api.voidai.app/v1` | OpenAI-compatible endpoint |
| `VOIDAI_MODEL` | `gpt-5.1` | Default model for all agents |
| `VENICE_API_KEY` | — | Enables the Venice provider; OpenAI-compatible |
| `VENICE_BASE_URL` | `https://api.venice.ai/api/v1` | Venice API base URL |
| `VENICE_MODEL` | `zai-org-glm-5` | Default model for Venice agents |
| `ABACUS_API_KEY` | — | Enables the Abacus AI (RouteLLM) provider; OpenAI-compatible. Used for its media models |
| `ABACUS_BASE_URL` | `https://routellm.abacus.ai/v1` | Abacus AI API base URL |
| `ABACUS_MODEL` | `gpt-5` | Default chat model for Abacus agents |
| `DASHBOARD_PORT` | `3141` | |
| `DASHBOARD_TOKEN` | `change-me` | Protects all dashboard routes |
| `DB_PATH` | `./neuroclaw.db` | SQLite file path |
| `AUTO_DELEGATION_ENABLED` | `false` | LLM classifier auto-routes messages |
| `AUTO_DELEGATION_MIN_CONFIDENCE` | `0.65` | Minimum confidence to act on classifier decision |
| `ROUTER_MODEL` | *(same as VOIDAI_MODEL)* | Override model for the classifier |
| `SPAWN_AGENTS_ENABLED` | `false` | Allow agents to spawn temp sub-agents |
| `TEMP_AGENTS_AUTO_APPROVE` | `true` | Auto-approve all spawn requests |
| `TEMP_AGENT_TTL_HOURS` | `6` | Hours before temp agent expires |
| `TEMP_AGENT_IDLE_TIMEOUT_MINUTES` | `30` | Reserved for future enforcement |
| `TEMP_AGENT_SOFT_LIMIT` | `10` | Log warning above this many active temp agents |
| `TEMP_AGENT_HARD_LIMIT` | `25` | Block spawns above this many active temp agents |
| `LANGFUSE_SECRET_KEY` | — | Langfuse secret key (enables tracing when set with public key) |
| `LANGFUSE_PUBLIC_KEY` | — | Langfuse public key |
| `LANGFUSE_HOST` | `https://cloud.langfuse.com` | Custom Langfuse host URL |
| `CURATOR_ENABLED` | `true` | Enable the nightly Curator memory-archiving sweep |
| `CURATOR_RUN_TIME` | `02:00` | Curator nightly run time (24h, before the Dream Cycle) |
| `CURATOR_CONCURRENCY` | `3` | Sessions archived in parallel per sweep |
| `CURATOR_MAX_SESSIONS_PER_RUN` | `100` | Hard cap on sessions per nightly sweep; overflow carried to next night |
| `CLEANUP_COMMS_MIN_HOURS` | `24` | Minimum idle hours before a bloat session is deletable |
| `CLEANUP_HARD_CAP_HOURS` | `54` | Force-delete age for bloat sessions, even if not ended |
| `CLEANUP_MAX_EXTRACT_PER_RUN` | `25` | Cap on fresh memory extractions per hourly cleanup pass |
| `AGENT_INBOX_ENABLED` | `true` | Drain pending agent_messages into an agent's next turn (Herald intros + async messages) |
| `TASK_LIVENESS_WINDOW_MIN` | `3` | Minutes; how recent a heartbeat counts as a task being "live" (used by every monitor) |
| `SENTINEL_USE_LIVENESS_READ` | `true` | Kill-switch; `false` reverts Sentinel to the legacy LLM check-in path |
| `SENTINEL_ESCALATION_COOLDOWN_MS` | `900000` | Min gap (ms) between escalations/alerts per task |
| `SENTINEL_SEND_NUDGE` | `true` | Send an optional `SENTINEL_MODEL` courtesy nudge before reassign |
