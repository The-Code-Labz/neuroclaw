---
title: "Sonar — design decisions for smart router upgrade"
date: 2026-05-27
context: "Exploration session: improving Perplexity MCP depth and capabilities"
---

# Sonar Design Decisions

## Problem

`@Sonar` gives shallow, brief answers. Root cause: hardwired to `perplexity_ask` (Perplexity's
fast mode) with no depth instruction. The `perplexity_research` and `perplexity_reason` tools
are already running on port 7205 but not used.

## Decision: Auto-detect routing (not separate agents)

**Rejected alternatives:**
- *Separate agents* (`@Sonar` + `@SonarDeep`) — adds cognitive overhead; user has to remember which to use
- *Always deep* (wire to `perplexity_research` always) — too slow for simple factual queries

**Chosen:** Single `@Sonar` entrypoint backed by a smart sidecar that classifies and routes internally. Users get depth without thinking about it.

## Decision: Python FastMCP sidecar pattern

Consistent with other pydantic-agents in this project. Sidecar sits between NeuroClaw and the
existing `perplexity-web-api-mcp` container. The existing container (port 7205) is untouched —
only NeuroClaw's wiring changes to point at the new sidecar (port 7206).

## Auth: Session token only

`PERPLEXITY_SESSION_TOKEN` cookie approach. No Perplexity API key used.

**Note on API key:** Perplexity API keys do NOT require a paid subscription plan — they are
purchased separately as API credits (`perplexity.ai/settings/api`). If a switch to official
API is ever desired, it's available on free accounts with credits, not plan-gated.

## Prompt enrichment

Every query gets a depth instruction prepended before hitting Perplexity:
> "Provide a comprehensive answer. Include examples, edge cases, and cover multiple angles."

This addresses the "too brief" problem independent of which tool is selected.

## Classification approach

Lightweight keyword heuristics (no LLM call for classification — avoids latency and cost).
Signals: query length, presence of research/comparison/analysis keywords.
Default: `perplexity_ask` for anything ambiguous (fail towards speed).
