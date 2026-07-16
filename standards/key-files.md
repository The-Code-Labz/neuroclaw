## Key Files

| File | Purpose |
|---|---|
| `src/agent/alfred.ts` | `chatStream()`, `orchestrateMultiAgent()`, `resolveAgent()`, dynamic prompt builders |
| `src/system/decomposer.ts` | `decomposeTask()`, `mergeResults()`, `evaluateSpawn()` |
| `src/system/router.ts` | `classifyRoute()` — LLM classifier for auto-delegation |
| `src/system/background-tasks.ts` | Async sub-agent task runner, auto-deactivates temp agents |
| `src/system/spawner.ts` | `spawnAgent()` — validates and creates temp agents |
| `src/system/hive-mind.ts` | `logHive()`, `getHiveEvents()` |
| `src/system/cleanup.ts` | TTL cleanup scheduler |
| `src/system/task-manager.ts` | `createTask()` (async, auto-assigns), `updateTask()` |
| `src/dashboard/routes.ts` | All `/api/*` endpoints |
| `src/dashboard/html.ts` | Single-file dashboard SPA (inline HTML/CSS/JS) |
| `src/db.ts` | Schema, migrations, seed, all CRUD helpers |
| `src/config.ts` | Getter-based config (reads live `process.env`) |
