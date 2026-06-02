# zod 3 → 4 Migration — Design (Phase 3a)

**Date:** 2026-06-02
**Status:** Draft for review
**Author:** brainstormed with Claude
**Scope:** Upgrade the project root from zod 3 → zod 4; prerequisite for Phase 3b (OpenAI Agents SDK backbone)
**Parent:** `docs/superpowers/specs/2026-06-01-native-backend-consolidation-design.md` (this is the V1-gate fallout for Phase 3)

---

## 1. Why

V1 verification for Phase 3 (the OpenAI Agents SDK backbone) revealed that `@openai/agents@latest`
requires `peer zod@^4.0.0`, while the project root is on `zod@3.25.76`. Investigation showed this is
not an isolated `@openai/agents` issue — **the project is already running a fleet of `invalid` peer
deps that all want zod 4 but resolve to zod 3:**

```
@anthropic-ai/claude-agent-sdk@0.2.123  → zod ^4.0.0  (INVALID, the backbone)
@modelcontextprotocol/sdk@1.29.0         → zod ^4.0.0  (INVALID, used by http-mcp.ts)
@anthropic-ai/sdk                        → zod ^4.0.0  (INVALID)
@composio/json-schema-to-zod, composio openai@6 → zod ^4.0.0 (INVALID)
```

These work today only by structural luck (zod 3.25.76 is close enough to what they call). The project
is **overdue** for zod 4. Upgrading fixes the latent breakage *and* unblocks `@openai/agents`.

## 2. Goal

Move the project root from `zod@3.25.76` → `zod@^4` (latest stable), fix the small breaking-API
surface, and resolve every `invalid` zod peer — **without changing any tool's externally-visible JSON
Schema and without breaking the live Claude tool path.**

## 3. Key decisions (settled)

- **Keep `zod-to-json-schema`** (do NOT switch to native `z.toJSONSchema()`). The library already
  supports zod 4 (`peer: zod ^3.25.28 || ^4`), so the conversion path and its output stay the same —
  no re-tuning of the provider-compat strip logic, no re-verifying every provider's tool schemas.
  Switching to native is explicitly deferred (YAGNI).
- **Target latest stable zod 4.x.** Pin via `^4` in `package.json`.

## 4. The safety net (core design element)

The tool registry is the heart of the system and is thinly tested. The migration is gated on a
**snapshot-and-compare regression test**:

1. **Before** any zod change, a snapshot generator walks every tool in the registry and serializes:
   - `zodToJsonSchema(tool.schema)` for each tool,
   - the OpenAI-adapter output (`buildOpenAiTools` → the `parameters` JSON Schema each tool sends to
     OpenAI-compatible providers),
   - the http-mcp adapter output (`inputSchema` per tool).
   It writes these to a committed baseline file (e.g. `src/tools/__snapshots__/tool-schemas.baseline.json`).
2. **After** the upgrade, the test regenerates the same structures and asserts **deep equality**
   against the baseline. Because `zod-to-json-schema` stays the same version, the output should be
   byte-identical; any diff is a real regression to investigate, not noise.

This converts "did the upgrade break the registry's tool schemas?" into a hard, mechanical check.

## 5. Migration steps

Each step is verified by `tsc --noEmit` + the snapshot test where applicable.

1. **Baseline (the gate).** Build the snapshot generator + capture the zod-3 baseline + a test that
   compares live output to it. Commit baseline. (At this point the test passes trivially — it's
   comparing zod 3 to zod 3.)
2. **Bump.** Set `zod` to `^4` in `package.json`, `npm install`. Confirm `npm ls zod` shows a single
   zod 4 with **zero `invalid` peers**.
3. **Fix the breaking surface** (precise occurrence list produced by a targeted scan in the plan):
   - `.passthrough()` ×2 → zod-4 equivalent.
   - String-format methods `.email()/.url()/.uuid()/.datetime()/.ip()` ×5 → top-level (`z.email()` …)
     or zod-4-supported form.
   - `z.record(...)` ×3 → ensure the 2-argument `z.record(keyType, valueType)` form.
   - Genuine `ZodError` usages → `.errors` → `.issues`; adjust `.flatten()`/`.format()` call sites.
     (The earlier grep count of 17 for `.errors/.format/.flatten` is an overcount — it matches
     non-zod `.format(`; the plan scans precisely and only touches real ZodError sites.)
   - Any `z.ZodTypeAny`/`ZodType` generic references that zod 4 renames.
4. **Verify schemas unchanged.** Run the snapshot test → assert deep-equal with the baseline. Any diff
   is triaged: accept (documented intentional zod-4 difference) or fix.

## 6. Components touched

| File(s) | Change |
|---|---|
| `package.json` | `zod` `^3.23.8` → `^4` |
| `src/tools/schemas.ts` | Mostly no-op (stable API subset); fix any format-method usage |
| `src/tools/registry.ts`, `meta-tools.ts`, `tools/adapters/mcp-registry-adapter.ts`, `tools/adapters/mcp-backed-agent-adapter.ts` | zod-4 API fixes as flagged by `tsc` |
| `src/workflows/loader.ts`, `src/workflows/schema.ts` | zod-4 API fixes (likely `.passthrough()`, error API) |
| `src/tools/adapters/openai.ts`, `tools/adapters/http-mcp.ts`, `src/system/sub-agent-runner.ts`, `meta-tools.ts` | `zodToJsonSchema` calls unchanged (lib kept); verify output via snapshot |
| `src/tools/__snapshots__/tool-schemas.baseline.json` (new) + a snapshot test (new) | The regression gate |

## 7. Behavior change to watch

The live Claude path calls `tool(name, desc, tool.shape, handler)` (`tools/adapters/claude-sdk.ts`)
with the registry's zod shapes. Today those are zod-3 shapes handed to a zod-4-expecting SDK (latent
mismatch). After the upgrade they are genuine zod-4 shapes — a correctness improvement, but a live
change. Verification therefore includes a **runtime smoke test** (§8).

## 8. Testing

- **Snapshot-equivalence test** (new) — the gate; tool JSON schemas unchanged across the upgrade.
- **`tsc --noEmit`** — zod-4 types must compile across all 7 zod files + the 4 adapter files.
- **Existing Phase-1/2 test suite** — must still pass (`backend-event`, `claude-events`,
  `anthropic-auth`, `provider-error`).
- **`npm ls zod`** — asserts a single zod 4, zero `invalid` peers.
- **Runtime smoke test** — start the dashboard; run a tool call through (a) a Claude agent and (b) one
  OpenAI-compatible agent (OpenRouter); confirm both stream and execute a tool correctly under zod 4.

## 9. Out of scope (YAGNI)

- The OpenAI Agents SDK backbone (Phase 3b — proceeds after this lands).
- Switching to native `z.toJSONSchema()` (deferred; library kept).
- Any zod schema redesign or unrelated registry refactor.
- Upgrading other deps beyond what the zod bump requires.

## 10. Risks & mitigations

| Risk | Mitigation |
|---|---|
| zod-4 stricter parsing rejects inputs zod 3 accepted | Snapshot covers schema *shape*; runtime smoke covers *parsing* of a real tool call. If a stricter default surfaces, address per-schema. |
| `zodToJsonSchema` emits slightly different JSON for zod-4 input | Snapshot test catches it immediately; triage diff (accept/fix) before proceeding. |
| A transitive dep secretly needs zod 3 | `npm ls zod` after the bump; all current zod consumers already request `^4`, so this is unlikely. |
| Claude live path behaves differently with real zod-4 shapes | Runtime smoke test through a Claude agent before declaring done. |
| Thin registry test coverage | The snapshot generator covers *every* registered tool's schema, which is broad coverage for the exact thing at risk. |

## 11. Done criteria

- `npm ls zod` → one zod 4, zero `invalid` peers.
- Snapshot test passes (tool schemas unchanged, or diffs documented + accepted).
- `tsc --noEmit` clean; existing test suite green.
- Runtime smoke test: a tool call succeeds via a Claude agent and an OpenRouter agent.
- `@openai/agents` can be installed without an `ERESOLVE` zod conflict (re-run the dry-run as the
  hand-off check into Phase 3b).
