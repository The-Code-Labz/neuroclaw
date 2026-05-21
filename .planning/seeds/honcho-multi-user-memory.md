---
name: honcho-multi-user-memory
trigger_condition: When NeuroClaw adds multi-user support or starts serving users beyond the owner
planted_date: 2026-05-20
---

# Seed: Honcho for Multi-User Memory

## What it is

Honcho (https://github.com/plastic-labs/honcho) is purpose-built memory infrastructure for stateful AI agents. Unlike a simple vector store, it extracts deductive and inductive facts about users in the background, using a peer model where both humans and agents are first-class objects.

## Why it was parked

Evaluated 2026-05-20. NeuroClaw is currently solo-user. Honcho's core value is per-user personalization — knowing that User A prefers blunt answers, User B always wants citations, etc. That value is zero when there's only one user.

The infrastructure cost (PostgreSQL + pgvector for self-host, or external cloud dependency) wasn't justified.

## Why it gets interesting at multi-user

- **Peer modeling**: Both users AND agents (Alfred, etc.) are peers — the system can model what each user thinks of each agent and vice versa
- **Reasoning-aware extraction**: Not just embedding chunks — Honcho deduces facts ("this user is a backend dev") from conversation patterns
- **Hybrid retrieval**: BM25 + vector search, significantly better than naive similarity
- **TypeScript SDK**: `@honcho-ai/sdk` — fits directly into the NeuroClaw stack
- **Self-hostable**: AGPL-3.0, `docker compose up`, PostgreSQL + pgvector

## Integration path (when triggered)

1. Stand up Honcho via Docker alongside NeuroClaw
2. Replace/augment the `memories` table with Honcho's session/peer API
3. In `alfred.ts` `chatStream()`, call `session.context()` to inject user-specific memory into the system prompt
4. Retire or thin the Curator sweep — Honcho handles background extraction natively

## References

- GitHub: https://github.com/plastic-labs/honcho
- Managed cloud: api.honcho.dev (simpler but data leaves your infra)
- PyPI: `honcho-ai` | npm: `@honcho-ai/sdk`
