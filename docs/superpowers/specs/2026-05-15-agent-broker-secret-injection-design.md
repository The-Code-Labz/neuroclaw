# Agent-Native Broker Secret Injection

**Date:** 2026-05-15
**Status:** Design approved — pending spec review

## Problem

The NC Broker (`src/broker/`) has a complete agent-facing API
(`/api/broker/agent/{search,describe,use,exec,inject}`), per-agent scoping
(`scopeResolver.ts`), audit, and output scrubbing. But **nothing on the agent
side uses it**. A grep for `/api/broker/agent` across `src/tools` and
`src/agent` returns nothing.

Today the only consumer that touches the broker is `bash_run`, via its
`secrets[]` parameter (`src/system/exec-tools.ts`). MCP servers get env at
spawn via `secretManifest` + `mcpSpawner`. Every other consumer — in-process
tools like `create_n8n_workflow`, skills, ad-hoc HTTP — reads credentials
from `config.*` → `process.env`, which is process-global and broker-blind.

The result: an agent cannot natively discover or use a broker secret, agent
prompts have no awareness the broker exists, and per-agent scoped secrets
(e.g. `LIESE_N8N_KEY`) are invisible to the tools that would consume them.

## Goals

- Any consumer — tool, skill, shell/curl, MCP — can have broker secrets
  injected into it, scoped to the **calling agent**.
- One universal resolution path: declare → scope-check → resolve → audit →
  scrub. Consumers differ only in the final delivery hop.
- Agents are *aware* of the secrets they are scoped to (names + metadata).
- Agents can *discover* secrets on demand via a tool.

## Non-goals

- Raw secret values never enter an agent's LLM context, transcript, the
  `messages` table, the memory pipeline, or traces. (Decided: "Option 1".)
- No value-returning fetch tool. "Using" a secret = the broker injects it
  into a tool/command/process; the model only ever sees names.
- Not building a full declarative tool-dependency dispatcher (Approach C).
  A `secrets` declaration field is added as **optional metadata** only.
- Not migrating actual secret values into the broker — that is the separate
  `nc-broker migrate-env` task.
- Not rewriting MCP injection — it works; it is only re-routed through the
  unified helper.

## Key constraint — values never reach the model

Anything in an agent's context flows into the `messages` table, the memory
extractor / dream-cycle, logs, and Langfuse. The broker already ships a
`scrubber` / `memoryScrub` to fight leaks. This design keeps values out of
context entirely: agents see **names + metadata**; the broker performs all
value handling.

## Architecture — one injector core, two delivery adapters

```
            consumer declares a need
                      │
                      ▼
        ┌───────────────────────────────┐
        │  agentSecrets.ts (core)        │
        │  identity → scope-check →      │
        │  resolve → audit               │
        └───────────────────────────────┘
              │                     │
   subprocess │                     │ in-process
              ▼                     ▼
   child process env          ctx.secrets accessor
   (shell/curl, MCP,          (in-process JS tool
    skill scripts)             handlers)
```

The split between the two adapters is forced by the runtime, not chosen:

- **Subprocess work** (shell/curl via `bash_run`, MCP servers, skill
  scripts) runs in a child process. Each child has its own private `env`, so
  per-agent injection is clean and fully isolated.
- **In-process tools** (e.g. `create_n8n_workflow`) run as JavaScript inside
  the single NeuroClaw process. There is one `process.env`, and NeuroClaw
  runs agents concurrently (parallel orchestration). Mutating `process.env`
  per call would leak one agent's value into another agent's concurrent
  call. In-process tools therefore receive resolved secrets through the
  tool-call **`ctx`**, not the environment.

From the agent's perspective the two are identical: it declares a need,
never handles a value, the broker always injects.

## Component 1 — `src/broker/agentSecrets.ts` (injector core)

The single module every layer and adapter goes through. Depends on existing
`storage.ts`, `scopeResolver.ts`, `agentRegistry.ts`, `audit.ts`,
`nameParser.ts` — no new storage code.

```ts
type ResolveOutcome =
  | { outcome: 'ok'; name: string; value: string; source: 'broker' }
  | { outcome: 'fallback'; value: string; source: 'env' }
  | { outcome: 'denied'; name: string }
  | { outcome: 'missing' };

// Resolve by service + type — the common path.
resolveCredential(
  agentId: string | null,
  service: string,
  type: SecretType,
  purpose: string,
  fallback?: string,          // legacy env value, used only on 'missing'
): Promise<ResolveOutcome>;

// Resolve an explicit broker name (used by bash_run's secrets[]).
resolveByName(
  agentId: string | null,
  name: string,
  purpose: string,
): Promise<ResolveOutcome>;

// Scope-filtered metadata — NO values. Powers secrets_list + awareness block.
listAccessible(agentId: string | null): Promise<SecretMeta[]>;

// Batch resolve into an env map for subprocess injection.
resolveEnvBundle(
  agentId: string | null,
  names: string[],
  purpose: string,
): Promise<{ env: Record<string, string>; denied: string[]; missing: string[] }>;

// agentId → broker identity (canonical version of exec-tools' helper).
agentNameForBroker(agentId: string | null): string | null;
```

**Resolution order** (`resolveCredential`): given the agent's canonical
prefix `P`, try in order — `P_<SERVICE>_<TYPE>`, `SHARED_<SERVICE>_<TYPE>`,
`NEUROCLAW_<SERVICE>_<TYPE>`. The first candidate that the agent is scoped
to (`resolveScope`) **and** that exists in storage wins. This gives a
per-agent override with a shared fallback.

**`missing` vs `denied`:**
- `denied` — the secret exists in the broker but the agent's scope check
  fails. Hard stop. **No env fallback** — falling back would bypass scoping.
- `missing` — no candidate exists in the broker at all. Env `fallback` (if
  supplied) is used and a `broker_fallback_to_env` warning is logged so
  un-migrated secrets are observable. This keeps tools working during the
  migration off `.env` and is intended to be transitional.

**Audit:** every call emits a broker audit row (`event: 'use'`, agent,
`secret_name`, `purpose`, outcome). `purpose` is the tool/skill name.

## Component 2 — subprocess delivery adapter

A single helper that turns resolved secrets into a child-process `env` map,
merged into `spawn({ env: { ...process.env, ...injected } })`. Output is
scrubbed via the existing `scrubber`.

- `bash_run` — `src/system/exec-tools.ts` already hand-rolls this
  (lines ~126-160); refactored to call the shared helper.
- MCP servers — `mcpSpawner` / `secretManifest` injection re-routed through
  the shared helper so manifest values resolve via the broker core.
- Skill scripts — when a skill executes a subprocess, it uses the same
  helper.

## Component 3 — in-process delivery adapter (`ctx.secrets`)

The tool-context (`ToolCtx`) — already carrying `ctx.agentId` — gains a lazy
accessor `ctx.secrets`, created per tool-call and bound to the agent:

```ts
ctx.secrets.get(service, type, { fallback?: string }): Promise<string>
```

Lazy on purpose: a secret is resolved (and audited) only if the handler
actually reaches the line that needs it — no resolution or audit noise for
tool paths that never touch a credential. On `denied` the accessor throws a
clear error; on `missing` with no `fallback` it throws "credential not
configured".

## Component 4 — tool/skill secret declaration (optional metadata)

Tool/skill definitions may carry an optional `secrets?: { service, type }[]`
field. It is **not** load-bearing for resolution — a handler resolves via
`ctx.secrets.get(...)` regardless. The declaration exists so the awareness
block and `secrets_list` can cross-reference "which tools consume which
secret". Omitting it is fine.

## Layer A — transparent resolution (retrofits)

In-process credential tools are changed to resolve via `ctx.secrets` instead
of `config.*`:

- `create_n8n_workflow`, `list_n8n_workflows`, `get_n8n_workflow`
  (`src/tools/registry.ts`) — `config.n8n.apiKey` →
  `ctx.secrets.get('N8N', 'KEY', { fallback: config.n8n.apiKey })`;
  base URL similarly (`N8N` / `URL`).
- A sweep of `registry.ts` for other `config.*` / `process.env` credential
  reads; each retrofitted the same way.
- `bash_run` and MCP — already broker-aware; unified onto Component 2.

## Layer B — `secrets_list` tool

A new tool, available to all agents, returning `listAccessible(ctx.agentId)`
— metadata only (`name`, `scope`, `service`, `type`, `notes`). Optional
`service` filter. The tool description tells the agent: credential-aware
tools resolve these automatically; for shell, pass the name into
`bash_run`'s `secrets` argument. No value is ever returned.

## Layer C — prompt awareness block

`buildSecretsBlock(agentName): string` renders the agent's scoped secrets
(names + service/type/notes, no values) into a compact block, appended to
the system prompt by the `alfred.ts` prompt builders each turn (prompts are
rebuilt per turn already). Local LLM agents only — MCP-backed agents have no
local prompt. Capped at ~30 entries with a "+N more — use `secrets_list`"
line to bound token cost.

## Prerequisite — canonical prefix auto-derivation

`<AGENT>_*` scoping requires each agent to have a canonical prefix in
`agentRegistry`. Today that is manual. `getCanonicalPrefix` is changed to
**auto-derive** `normalizeAgentPrefix(agentName)` ("Liese" → `LIESE`) when no
explicit prefix is stored; an explicit dashboard override still wins. A
one-time backfill assigns derived prefixes to existing agents. If two agents
derive the same prefix, a warning is logged and explicit disambiguation is
required. This is additive — agents only gain `<PREFIX>_*` access on top of
the `SHARED_*` / `NEUROCLAW_*` they already had.

## Data flow

**In-process (Liese runs `create_n8n_workflow`):**

```
Liese → create_n8n_workflow handler
      → ctx.secrets.get('N8N', 'KEY', { fallback: config.n8n.apiKey })
      → resolveCredential(liese-id, 'N8N', 'KEY', 'create_n8n_workflow')
      → agentName "Liese" → prefix "LIESE"
      → try LIESE_N8N_KEY  (scoped ✓, exists ✓) → outcome 'ok'
      → value used in X-N8N-API-KEY header, inside the handler
      → never returned to Liese's LLM context
      → audit: use / Liese / LIESE_N8N_KEY / create_n8n_workflow
```

**Subprocess (any agent runs `bash_run` with `secrets:["SHARED_GH_TOKEN"]`):**

```
bash_run handler → resolveEnvBundle(agentId, ['SHARED_GH_TOKEN'], 'bash_run')
                 → scope-check each → { env: { SHARED_GH_TOKEN: '…' } }
                 → spawn('bash', …, { env: { ...process.env, ...env } })
                 → stdout/stderr scrubbed before return
```

## Error handling

| Case | Behaviour |
|---|---|
| Scope denied (secret exists, agent not allowed) | `denied`; hard error; no env fallback; audited `denied` |
| Missing from broker, `fallback` supplied | `fallback`; `broker_fallback_to_env` warning; audited `fallback` |
| Missing everywhere | accessor throws "credential not configured"; tool returns a clear error |
| Subprocess output contains a secret value | scrubbed by existing `scrubber`; `scrub_triggered` audit row |

## Security considerations

- Values never enter LLM context (the central constraint).
- Resolution is always scope-checked with the **calling agent's** identity —
  no agent can resolve another agent's `<PREFIX>_*` secret.
- `process.env` is never mutated; concurrency-safe by construction.
- Every resolution is audited with a `purpose`.

## Testing

Extend `tests/broker/run-all.ts`:

- `resolveCredential` resolution order: `PREFIX` > `SHARED` > `NEUROCLAW`.
- Scope-denied → `denied`, and **no** env fallback occurs.
- Missing-from-broker → `fallback` used, `broker_fallback_to_env` logged.
- `listAccessible` returns only scope-permitted entries, never a value.
- `resolveEnvBundle` omits denied/missing names from the env map.
- Prefix auto-derivation and same-prefix collision warning.

Manual: Liese runs `create_n8n_workflow` → `LIESE_N8N_KEY` used; a different
agent calling it is `denied` (or falls back to `SHARED_N8N_KEY` if present).

## Files touched

**New**
- `src/broker/agentSecrets.ts` — injector core + subprocess bundle helper.

**Modified**
- `src/broker/agentRegistry.ts` — canonical prefix auto-derivation + backfill.
- `src/system/exec-tools.ts` — `bash_run` onto the unified subprocess adapter.
- `src/mcp/mcpSpawner.ts` / `secretManifest` — MCP injection via the adapter.
- `src/tools/registry.ts` — n8n (and swept) handlers use `ctx.secrets`;
  new `secrets_list` tool; optional `secrets` declaration field.
- Tool-context assembly (in `src/tools/`) — populate `ctx.secrets`.
- `src/agent/alfred.ts` — prompt builders append `buildSecretsBlock`.
- Skill execution path — subprocess adapter for skill scripts.
- `tests/broker/run-all.ts` — new tests.

## Risks / open questions

- **Prefix collisions.** Two agents whose names normalise to the same prefix
  share a scope. Mitigated by a startup warning + explicit override; an
  edge case in practice.
- **`getCanonicalPrefix` behaviour change.** Auto-derivation changes scope
  results for every existing agent. It is purely additive (no agent loses
  access), but worth verifying no `<X>_*` secret was created expecting that
  prefix to be unassigned.
- **Skill subprocess surface.** The exact skill-execution entry point that
  spawns subprocesses must be located during planning; if skills never spawn
  their own processes, the skill-script adapter work drops out.
