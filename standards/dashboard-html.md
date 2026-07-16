## Dashboard HTML

`src/dashboard/html.ts` returns the entire dashboard as a single inline HTML string. All onclick handlers use `data-*` attributes + `this.dataset.*` — never inline string parameters — to avoid JS string escaping issues inside TypeScript template literals (where `\'` is NOT a valid escape and becomes a bare `'`).

**Agent tab filters**: `filterAgents(filter)` applies client-side filtering (all/active/temp/inactive) to the rendered agent cards.

**Chat spawn streaming**: When a sub-agent is spawned during chat, `spawn_chunk` and `spawn_done` SSE events stream the sub-agent's response into its own separate message bubble in the UI.
