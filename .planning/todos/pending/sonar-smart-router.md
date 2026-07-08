---
title: "Sonar smart router — auto-detect depth for Perplexity queries"
date: 2026-05-27
priority: medium
---

# Sonar Smart Router

Build a Python FastMCP sidecar that wraps the existing `perplexity-web-api-mcp` container
and adds query classification + prompt enrichment so `@Sonar` automatically uses the right
Perplexity mode without the user needing separate agents.

## What it does

- Receives any query as `sonar(query: str)`
- Classifies query complexity using a lightweight heuristic (keyword signals + length):
  - Short/factual → `perplexity_ask` (fast)
  - Multi-part / "explain in depth" / "research" / "compare" → `perplexity_research` (deep)
  - "analyze" / "why" / "logical" → `perplexity_reason`
- Prepends a depth instruction to all queries:
  *"Provide a comprehensive answer. Include examples, edge cases, and cover multiple angles."*
- Calls the appropriate tool on `http://127.0.0.1:7205/sse` (existing container, unchanged)
- Returns the enriched response

## Architecture

```
@Sonar (NeuroClaw agent, provider=mcp)
    ↓
sonar-smart FastMCP sidecar  ← port 7206
    ↓ (MCP client to port 7205)
perplexity-web-api-mcp container  ← port 7205 (unchanged)
    ↓
Perplexity web API (session token auth)
```

## Location

`/home/pydantic-compose/sonar-smart/`
- `server.py` — FastMCP server with classify + route logic
- `Dockerfile` — Python 3.12 slim
- `docker-compose.yml` — port 7206, shares `.env` PERPLEXITY_SESSION_TOKEN
- `requirements.txt` — fastmcp, mcp (client), httpx

## NeuroClaw wiring change

Update `seedDefaultData()` in `src/db.ts`:
- Add `sonar-smart` MCP server row (`url=http://127.0.0.1:7206/sse`)
- Update Sonar agent to point at new server + tool `sonar`
- Old `perplexity-web` server row stays (perplexity-web-api-mcp still needed as backend)

## Classification signals (heuristics)

| Signal | Mode |
|---|---|
| query length > 100 chars | research |
| words: research, explain, compare, difference, overview, history, deep dive | research |
| words: analyze, why, reason, logical, argue, evaluate | reason |
| words: what is, who is, when, where, define, quick | ask |
| default | ask |

## Done when

- `@Sonar` short factual question → fast answer in < 5s
- `@Sonar` research-style question → comprehensive multi-section answer
- Existing perplexity-web-api-mcp container untouched
