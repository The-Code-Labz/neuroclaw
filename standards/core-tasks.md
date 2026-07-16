# TASK MANAGEMENT — USE THE NATIVE BOARD (Mission Control)

This project has its OWN built-in task system (the dashboard SQLite `tasks`
table, surfaced as **Mission Control**). There is NO external task tracker —
do not look for Archon or any MCP task server; use the native tools below.
Do not use TodoWrite for project task tracking — use the native board so work
is visible in Mission Control and the Hive Mind.

## Core Workflow: Task-Driven Development

1. **Get Task** → `find_tasks(filter_by="status", filter_value="todo")`, or
   `claim_next_task()` to atomically pull + assign yourself the next todo.
2. **Start Work** → `manage_task("update", task_id="...", status="doing")`
3. **Research** → use the knowledge base (see RAG workflow below)
4. **Implement** → write code based on research
5. **Review** → `manage_task("update", task_id="...", status="review")` — a
   holdout reviewer verifies the work and advances it to `done`. Set `review`,
   not `done`, yourself.
6. **Can't finish?** → set `status="blocked"` (needs input/dependency) or
   `status="cancelled"` (should not / cannot be done) to cleanly release the
   task off the active board — explain why in the description.

## RAG Workflow (Research Before Implementation)

The native knowledge base is backed by Supabase pgvector. Use the native tools:

```bash
# List indexed sources
list_knowledge_sources()

# Search the knowledge base (2-5 keywords only!)
search_knowledge_base(query="authentication JWT", match_count=5)

# Find code examples
search_code_examples(query="React hooks", match_count=3)
```

## Project Workflows

```bash
# Create a project, then tasks under it
manage_project("create", title="My Feature", description="...")
manage_task("create", project_id="proj-123", title="Setup environment", task_order=10)

# Find a project / its tasks
find_projects(query="auth")            # or find_projects() to list all
find_tasks(filter_by="project", filter_value="proj-123")
```

## Tool Reference

**Tasks:** `find_tasks`, `claim_next_task`, `manage_task("create"/"update"/"delete", ...)`
**Projects:** `find_projects`, `manage_project("create"/"update"/"delete", ...)`
**Knowledge Base:** `list_knowledge_sources`, `search_knowledge_base`, `search_code_examples`, `crawl_and_index`, `index_content`

## Important Notes

- Task status flow: `todo` → `doing` → `review` → `done` (plus terminal `failed`,
  and `blocked`/`cancelled` which an agent may set to release a task it can't do).
- Keep RAG queries SHORT (2-5 keywords) for better search results
- Higher `task_order` = higher priority (0-100)
- Tasks should be 30 min - 4 hours of work
