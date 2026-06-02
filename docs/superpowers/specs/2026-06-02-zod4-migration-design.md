# zod 3 → 4 Migration — Design (Phase 3a)

**Date:** 2026-06-02
**Status:** Reviewed & approved (2026-06-02) — 5 review corrections folded in; ready for planning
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

- **~~Keep `zod-to-json-schema`~~ → REVERSED during implementation (2026-06-02): switch to native
  `z.toJSONSchema()`.** The original plan kept `zod-to-json-schema`, assuming its `peer: zod ^3.25.28
  || ^4` meant it converts zod-4 schemas. **It does not.** That peer range only means the library
  *tolerates zod 4 as a peer while you still feed it v3 schemas* — given an actual zod-4 schema,
  `zodToJsonSchema()` silently returns `{"$schema": "..."}` (an empty schema, no `type`/`properties`).
  Keeping it would have shipped every tool to every OpenAI/MCP provider with empty parameters, breaking
  function-calling at runtime (tsc stays green because the lib accepts `any`). All 9 call sites across
  `openai.ts`, `http-mcp.ts`, `meta-tools.ts`, `sub-agent-runner.ts` were migrated to
  `z.toJSONSchema(schema, { target: 'draft-7' })`, and `zod-to-json-schema` was dropped as a direct
  dependency. The provider-compat strip functions (`stripSchemaMeta`/`stripMeta`) are unchanged and
  still apply. Provider-output equivalence was verified per-tool against the preserved zod-3 baseline
  (see §10). Net effect: the "deferred (YAGNI)" native switch was mandatory, not optional.
- **Target latest stable zod 4.x.** Pin via `^4` in `package.json`. (Resolved to `zod@4.4.3`.)
- **`legacy-peer-deps=true` via committed `.npmrc`** — the project's `openai@^4` SDK declares
  `peerOptional zod@^3.23.8`, which zod 4 does not satisfy, so npm refuses a clean install without
  this flag. The conflict is benign (openai@4's zod helpers are off NeuroClaw's path; suite + build
  pass under zod 4). Proper resolution is the openai SDK replacement tracked in the native-backend
  migration; the `.npmrc` makes installs reproducible until then.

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

1. **Baseline (the gate).** First, **pin `zod-to-json-schema` as a direct dependency** — it is
   currently only a transitive dep, so after the zod bump npm could otherwise resolve a different
   version and silently change JSON Schema output. Add `"zod-to-json-schema": "^3.24.0"` to
   `package.json` dependencies (confirm the exact zod-4-compatible version via
   `npm info zod-to-json-schema versions`) and `npm install` **before** building the baseline, so the
   snapshot reflects a controlled library version. Then build the snapshot generator + capture the
   zod-3 baseline + a test that compares live output to it. Commit baseline. (At this point the test
   passes trivially — it's comparing zod 3 to zod 3.)
2. **Bump.** Set `zod` to `^4` in `package.json`, `npm install`. Confirm `npm ls zod` shows a single
   zod 4 with **zero `invalid` peers**.
3. **Fix the breaking surface** (precise occurrence list produced by a targeted scan in the plan):
   - `.passthrough()` ×2 → `z.looseObject(...)`. Both sites use an empty shape, so
     `z.object(passthroughShape).passthrough()` → `z.looseObject(passthroughShape)` (i.e.
     `z.looseObject({})`). In zod 4 `.passthrough()` was removed from `.object()`; `z.looseObject`
     is the direct replacement. Runtime behavior (pass through unknown keys) is identical; only the
     static type changes slightly. Sites: `mcp-registry-adapter.ts:22`, `mcp-backed-agent-adapter.ts:16`.
   - String-format methods `.email()/.url()/.uuid()/.datetime()/.ip()` — **×0 in this codebase; no
     action needed.** (Exhaustive grep found zero usages on `z.string()`. The tool schemas use only
     `z.string/object/array/boolean/number/enum/record/union/any`.)
   - `z.record(...)` — **×1 real usage** at `workflows/schema.ts:66` (`z.record(z.unknown()).optional()`);
     the other two grep hits are comments. The 1-argument `z.record(valueType)` form is preserved in
     zod 4 (keys default to `z.string()`), so this likely needs **no change** — verify under zod 4 and
     leave as-is if it compiles.
   - Genuine `ZodError` usages → `.errors` → `.issues`; adjust `.flatten()`/`.format()` call sites.
     Confirmed surface: exactly ×3 real `.errors` on zod `SafeParseError` objects in `loader.ts`
     (lines 68, 100, 271). Every other `.errors` in the codebase (`broker/storage.ts`,
     `env-manager.ts`, `routes.ts`) is on non-zod objects — leave untouched. (The earlier grep count
     of 17 was an overcount of non-zod `.format(`/`.errors`.)
   - `z.ZodTypeAny` → `z.ZodType` (zod-4 rename): `registry.ts:74` (the `ToolDef` generic bound) and
     `meta-tools.ts:89` (`paramHint` parameter). `ToolDef` is the core interface every tool
     implements, so this is structural — `tsc` will surface it, but treat it as a known change.
4. **Verify schemas unchanged.** Run the snapshot test → assert deep-equal with the baseline. Any diff
   is triaged: accept (documented intentional zod-4 difference) or fix.

## 6. Components touched

| File(s) | Change |
|---|---|
| `package.json` | `zod` `^3.23.8` → `^4`; **add `zod-to-json-schema` `^3.24.0` as a direct dep** (currently transitive — pin before the bump) |
| `src/tools/schemas.ts` | No-op expected (stable API subset; no format methods present) |
| `src/tools/registry.ts` | `ToolDef` generic bound `z.ZodTypeAny` → `z.ZodType` (line 74) — structural, core interface |
| `src/tools/meta-tools.ts` | `paramHint` param `z.ZodTypeAny` → `z.ZodType` (line 89); other zod-4 fixes as flagged by `tsc` |
| `tools/adapters/mcp-registry-adapter.ts` (line 22), `tools/adapters/mcp-backed-agent-adapter.ts` (line 16) | `.passthrough()` → `z.looseObject({})` |
| `src/workflows/loader.ts` | `ZodError` `.errors` → `.issues` ×3 (lines 68, 100, 271) |
| `src/workflows/schema.ts` | `z.record(z.unknown())` (line 66) — verify 1-arg form under zod 4; likely no change |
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
- ~~Switching to native `z.toJSONSchema()` (deferred; library kept).~~ **No longer out of scope —
  this was forced into scope during implementation (see §3); the native switch shipped.**
- Upgrading the `openai` SDK off v4 (the source of the residual benign invalid-peer; tracked in the
  native-backend migration, not here).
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

- `npm ls zod` → one zod 4 (`4.4.3`). ✅ The original invalid peers (claude-agent-sdk / mcp-sdk /
  composio wanting zod ^4 on zod 3) are resolved. **Amended:** one *benign* invalid peer remains —
  `openai@4`'s `peerOptional zod@^3.23.8` (inverse direction). Accepted as documented in §3; not a
  blocker. Clean install requires the committed `.npmrc` (`legacy-peer-deps=true`).
- Snapshot test passes (2 tests: baseline match + empty-schema guard). ✅
- `tsc --noEmit` clean; existing test suite green (7 files). ✅
- **Provider-output equivalence proven** (added during implementation): per-tool comparison of the
  preserved zod-3 baseline (commit `57fef4c`) vs the zod-4 `z.toJSONSchema` output showed only two
  difference classes — (a) integer fields gain JS safe-integer `minimum`/`maximum` bounds (benign,
  universally accepted, accepted as-is); (b) `call_tool.args_json` flipped to required under zod 4
  (real regression — fixed by adding `.optional()`, restoring the zod-3 contract). No other tool
  changed.
- Runtime smoke test. ✅ **Claude (native SDK) path verified live (2026-06-02):** a Claude agent saw
  the full tool catalog with correct schemas and the system logged successful
  `search_tools`/`get_tool_schema`/`call_tool` executions across agents under zod 4. Adapter-level
  proof also done (`buildOpenAiTools` emits non-empty params for all 15 core tools). **OpenAI-path
  deep test deferred to Phase 3b** (user decision, 2026-06-02) — a flaky Grok/Hermes agent is a poor
  test subject; the OpenAI surface is better validated once the OpenAI Agents SDK is stood up. Note:
  this surfaced a separate, non-zod finding — Grok/Hermes tool-USE is unreliable (declines to invoke
  tools); tracked as a Phase 3b consideration, not a zod-migration blocker.
- `@openai/agents` can be installed without an `ERESOLVE` zod conflict (re-run the dry-run as the
  hand-off check into Phase 3b). ✅ Verified — `npm install @openai/agents --dry-run` resolves
  cleanly ("added 76 packages", no ERESOLVE). The original V1-gate blocker is cleared.
