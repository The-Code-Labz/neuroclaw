# Spec — Gallery: capture + display the image MODEL (not just the tool)

**Date:** 2026-07-15
**Author:** Oracle
**Lead builder:** F.R.I.D.A.Y (own worktree)
**Gate:** A.S.A.G.I (schema migration on live DB + data backfill — review required)
**Status:** DRAFT → gate → build

## Problem
The Gallery tab (`src/dashboard/v2/src/page-gallery.jsx`) shows `SOURCE: <source_tool>`
(e.g. `abacus_image`) but never the actual model used (e.g. `flux_pro`,
`nano_banana`, `gemini-3.1-flash-image`). Root cause: the model was **never
captured**. The `agent_images` table (db.ts:602) has no `model` column;
`ArchiveInput` / `recordAgentImage` / `GalleryItem` never carry it. Unlike the
earlier Generate-tab fix (which just needed to display a saved column), here the
data does not exist yet — it must be captured at archive time and backfilled.

## Scope of changes

### 1. Schema (db.ts)
- Add `model TEXT` column to `agent_images` CREATE TABLE (default '' or NULL — pick NULL so "never captured" is distinguishable from "empty string").
- Add an **idempotent** migration for existing DBs: `ALTER TABLE agent_images ADD COLUMN model TEXT` guarded so it no-ops if the column already exists (wrap in try/catch or check pragma). MUST be safe to run repeatedly on the live ~2GB DB.
- Add `model: string | null` to `AgentImageRecord`.
- Update `recordAgentImage` INSERT to include `model` (default null).

### 2. Capture at archive time (image-archive.ts + registry.ts)
- Add `model?: string | null` to `ArchiveInput`.
- Pass `model` into `recordAgentImage` inside `archiveGeneratedImage` and `archiveUploadedImage` (uploads → null).
- Extend the `meta` object of `deliverAndArchive` / `deliverMcpImage` from `{ source, prompt }` to `{ source, prompt, model? }`.
- At each `deliverAndArchive(...)` call in registry.ts, pass the in-scope model:
  - `abacus_image` (≈1606) → `model`
  - `voidai_image` (≈1678) → `result.model`
  - `generate_image` (xAI, ≈1254) → `'grok-imagine-image'` (or `-quality` per quality arg)
  - `generate_image_venice` (≈1312) → the resolved venice model arg
  - remaining direct-API call sites → the in-scope model variable where present
  - `deliverMcpImage` web paths (grok_web / gemini_web / chatgpt / gpt_image / grok_image / gemini_image) → a known model label where confident (grok_web→`aurora`, gemini_web→`nano-banana`, chatgpt→`gpt-image`), else null. Do NOT guess wildly — null is acceptable.

### 3. API surface (image-archive.ts getGallery + routes.ts)
- Add `model: string | null` to `GalleryItem`.
- Map `r.model` through `getGallery`.
- Confirm `/api/gallery` returns it (it spreads GalleryItem, so it should — verify).

### 4. Frontend (page-gallery.jsx)
- Grid card: add a small `model` line/badge under the prompt (or beside `@agent`). Keep the card compact.
- Lightbox meta grid: add a `MODEL` cell next to the existing `SOURCE` cell. When model is null, render `—`.
- No behavior change; presentation only.

### 5. Backfill (one-time script, own file e.g. scripts/backfill-agent-image-model.ts)
Best-effort, HONEST — never guess a specific model for a multi-model tool:
- **Single-model tools** → set the default:
  - `voidai_image` → `gemini-3.1-flash-image`
  - `generate_image` → `grok-imagine-image`
  - `generate_image_venice` → `flux-2-pro`
  - `gemini_web_generate_image` → `nano-banana`; `grok_web_generate_image` → `aurora`
- **`abacus_image`** → correlate each row to the spend ledger (`logSpend` rows: provider='abacus_image', has model_id + session_id + timestamp) by `session_id` + nearest `created_at`. Where a confident match exists, use its `model_id`; else `unknown`.
- **`upload`** → leave null (`—`).
- **Anything else / no confident match** → `unknown` (NOT a guessed model).
- Idempotent: only fill rows where `model IS NULL`. Safe to re-run. Log a summary (filled / unknown / skipped counts). Snapshot/backup the table or DB before running.

## Non-goals
- Do not change the archive hot-path contract (still fire-and-forget, never throws).
- Do not alter bucket/storage layout.
- Do not touch the Generate tab (already fixed separately).

## Risks
- Migration on live 2GB DB — must be idempotent ADD COLUMN, no table rewrite.
- Backfill writes real rows — must be idempotent, model-honest (unknown > wrong), and reversible (snapshot first).
- Frontend needs `npm run build:dashboard` (v2 dist is gitignored).

## Acceptance
- New generations show exact model in gallery grid + lightbox.
- Existing rows: single-model tools + correlated abacus rows show a model; unrecoverable show `unknown`; uploads show `—`.
- `tsc` clean, dashboard builds clean, migration idempotent (re-run no-ops).
