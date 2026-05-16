---
title: Workflow override convention
date: 2026-05-08
context: Adopted from Archon's per-project override pattern during explore session
---

# Workflow Override Convention

Two-tier resolution (lowest → highest precedence):

1. **Bundled** — `src/workflows/defaults/*.yaml` — shipped with NeuroClaw
2. **User** — `~/.nclaw/workflows/*.yaml` — personal overrides

A user workflow with the same `name:` field as a bundled workflow silently replaces it.

**Design decision (2026-05-08):** No per-target-repo `.nclaw/` directories. Workflows live centrally in the neuroclaw repo or in the user's home dir. This matches the existing skills 4-root pattern.

**Implementation:** `src/workflows/discovery.ts` — `discoverWorkflows()` loads both dirs, user overwrites bundled by name.
