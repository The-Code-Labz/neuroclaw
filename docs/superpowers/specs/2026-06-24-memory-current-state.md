# Memory Current-State Findings (Task 0 de-risk gate)

**Date:** 2026-06-24
**Source:** `scripts/introspect-memory.ts` against the live `/home/neuroclaw-v1/neuroclaw.db`.

## HARD GATE: ✅ PASS — embedding parity confirmed

The migration may copy existing SQLite BLOB vectors directly into Supabase pgvector with **no re-embedding**.

## Counts

| Table | Rows |
|---|---|
| `memory_index` total | 19,568 |
| `memory_index` embedded | 19,532 |
| `memory_index` unembedded | 36 (below `MEMORY_EMBEDDING_MIN_CHARS` / never embedded — import as `embedding NULL`) |
| `memory_entities` | 49,650 |
| `memory_relationships` | 11,510 |

## Embedding model breakdown

| `embedding_model` | rows |
|---|---|
| `text-embedding-3-small` | 19,528 |
| `openai/text-embedding-3-small` (OpenRouter-prefixed; normalizes identically) | 4 |
| `NULL` (unembedded) | 36 |

- **Sample vector dim: 1536** ✓
- Every embedded row is `text-embedding-3-small` (1536). No foreign model. Matches the live embedder and the locked KB model.

## Type distribution (17 values — `type` column is free `text`, no enum needed)

procedural 7017 · insight 6159 · semantic 3570 · episodic 2089 · session_summary 316 · preference 166 · user_model 127 · plan 47 · project 39 · procedure 17 · strategic 8 · reference 5 · conceptual 2 · decision 2 · infrastructure 2 · advice 1 · philosophical 1

## Field sizing / shape

- max `title` length: 120 · max `summary`: 3,268 · max `tags`: 131
- `tags` is a JSON array string, e.g. `["neuroclaw","deployment","security","configuration"]` → parse to jsonb on import.

## Implications for the plan

- Import (Task 8): direct BLOB→`number[]` copy is safe; the 36 unembedded rows carry `embedding NULL` (will get embedded on next access path / are harmless).
- Schema (Task 1): `type` as free `text` (no CHECK), `tags` as `jsonb`, `summary` `text` (3.3k max well within limits). Confirmed correct as written.
- No surprises requiring a plan change. Proceed to Task 1.
