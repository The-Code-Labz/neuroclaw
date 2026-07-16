## Pydantic AI agents

External Python agents live in `pydantic-agents/`. Each is a standalone Python process exposing a `fastmcp` HTTP MCP server. Register them in the dashboard (MCP Servers tab), then create a NeuroClaw agent with `provider='mcp'` pointing at the server + tool name. The agent appears as `@AgentName` in Discord/CLI and as `agent__<name>(query)` in every local agent's tool list. See `pydantic-agents/README.md` for the full setup.
