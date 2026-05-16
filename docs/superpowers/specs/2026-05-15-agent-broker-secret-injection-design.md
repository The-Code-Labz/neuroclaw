# Agent-Native Broker Secret Injection

**Date:** 2026-05-15
**Status:** Design — revised after spec review (rev 2)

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

- Any consumer — in-process tool, skill, shell/curl, MCP — can have broker
  secrets injected into it, scoped to the **calling agent**.
- One universal resolution path: declare → scope-check → resolve → audit →
  scrub. Consumers differ only in the final delivery hop.
- Agents are *aware* of the secrets they are scoped to (names + metadata).
- Agents can *discover* secrets on demand via a tool.

`curl` is **not** a distinct consumer type — it is an ordinary shell command
run through `bash_run`, and uses `bash_run`'s `secrets[]` path. No separate
delivery path exists or is needed for it.

## Non-goals

- Raw secret values never enter an agent's LLM context, transcript, the
  `messages` table, the memory pipeline, or traces. (Decided: "Option 1".)
- No value-returning fetch tool. "Using" a secret = the broker injects it
  into a tool/command/process; the model only ever sees names.
- Not building a full declarative tool-dependency dispatcher. A `secrets`
  declaration field is added as **optional metadata** only.
- Not migrating actual secret values into the broker — that is the separate
  `nc-broker migrate-env` task.
- Not rewriting MCP injection — it works; it is only re-routed through the
  unified helper.
- Not hardening every existing `process.env` mutation in the codebase. This
  design adds a *targeted* CI guard (see Security) but does not audit
  unrelated legacy code.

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

### Shared types (all exported)

```ts
interface SecretSpec { service: string; type: SecretType }   // SecretType from nameParser.ts

interface SecretMeta {
  name: string; scope: string; service: string;
  type: SecretType; notes: string; tags: string[];
}

interface EnvBundleResult {
  env: Record<string, string>;
  denied: string[];
  missing: string[];
}

// Discriminated union. Consumers MUST `switch (r.outcome)`; TypeScript then
// narrows each branch to exactly its own fields. Variants are intentionally
// NOT field-padded — `denied` and `missing` have no `value`/`source` by
// design, and the compiler enforces that. Do not add `value: null` etc.
type ResolveOutcome =
  | { outcome: 'ok';       name: string;       value: string; source: 'broker' }
  | { outcome: 'fallback'; name: string;       value: string; source: 'env' }
  | { outcome: 'denied';   name: string }
  | { outcome: 'missing';  attempted: string[] };
```

### Typed errors (all exported)

`ctx.secrets.get()` and other accessors throw **typed** errors — never bare
`Error` with a string message — so tool handlers can `catch` precisely
instead of string-matching:

```ts
class CredentialDeniedError  extends Error { secretName: string; agentId: string | null; purpose: string }
class CredentialMissingError extends Error { attempted: string[]; agentId: string | null; purpose: string }
```

### Functions

```ts
// Resolve by service + type — the common path.
resolveCredential(
  agentId: string | null,
  spec: SecretSpec,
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
): Promise<EnvBundleResult>;

// agentId → broker identity. Returns null for null/undefined/unknown/
// unregistered agentId. Never throws. A null result means resolution is
// limited to SHARED_* / NEUROCLAW_* (no <PREFIX>_* access).
agentNameForBroker(agentId: string | null): string | null;
```

**Identity validation.** In-process, `ctx.agentId` is set by NeuroClaw's tool
dispatch from the agent record — the model never supplies `ctx`, so it is not
agent-controlled and is trusted. The HTTP `/api/broker/agent/*` path validates
identity cryptographically via minted Bearer tokens (`agentToken.ts`). As a
defensive measure against bugs and stale references, `resolveCredential`
treats an `agentId` that is absent from the agents DB the same as a null
agent (SHARED/NEUROCLAW only) and logs `broker_unknown_agent`.

**Resolution order** (`resolveCredential`): given the agent's canonical
prefix `P`, try in order — `P_<SERVICE>_<TYPE>`, `SHARED_<SERVICE>_<TYPE>`,
`NEUROCLAW_<SERVICE>_<TYPE>`. The first candidate that the agent is scoped
to (`resolveScope`) **and** that exists in storage wins. Per-agent override,
shared fallback.

**`missing` vs `denied`:**
- `denied` — a candidate exists in the broker but the agent's scope check
  fails. Hard stop. **No env fallback** — falling back would bypass scoping.
- `missing` — no candidate exists in the broker at all. Env `fallback` (if
  supplied) is used and a `broker_fallback_to_env` warning is logged so
  un-migrated secrets are observable. Transitional; see Degraded Mode.

**Audit:** every call emits a broker audit row (`event: 'use'`, agent,
`secret_name`, `purpose`, outcome). `purpose` is the tool/skill name.

## Component 2 — subprocess delivery adapter

A single helper that turns resolved secrets into a child-process `env` map,
merged into `spawn({ env: { ...process.env, ...injected } })`. Output is
scrubbed via the existing `scrubber`.

- `bash_run` — `src/system/exec-tools.ts` already hand-rolls this
  (lines ~126-160); refactored to call the shared helper. `curl` invoked
  inside `bash_run` is covered automatically.
- MCP servers — `mcpSpawner` / `secretManifest` injection re-routed through
  the shared helper so manifest values resolve via the broker core.
- Skill scripts — when a skill executes a subprocess, it uses the same
  helper.

## Component 3 — in-process delivery adapter (`ctx.secrets`)

The tool-context (`ToolCtx`) — already carrying `ctx.agentId` — gains a lazy
accessor `ctx.secrets`, created per tool-call and bound to the agent:

```ts
ctx.secrets.get(spec: SecretSpec, opts?: { fallback?: string }): Promise<string>
```

Lazy on purpose: a secret is resolved (and audited) only if the handler
actually reaches the line that needs it. The accessor maps `ResolveOutcome`:
`ok`/`fallback` → returns the value; `denied` → throws `CredentialDeniedError`;
`missing` with no `fallback` → throws `CredentialMissingError`.

## Component 4 — tool/skill secret declaration (optional metadata)

Tool/skill definitions may carry an optional `secrets?: SecretSpec[]` field.
It is **not** load-bearing for resolution — a handler resolves via
`ctx.secrets.get(...)` regardless. The declaration exists so the awareness
block and `secrets_list` can cross-reference "which tools consume which
secret". Omitting it is fine.

## Layer A — transparent resolution (retrofits)

In-process credential tools are changed to resolve via `ctx.secrets` instead
of `config.*`:

- `create_n8n_workflow`, `list_n8n_workflows`, `get_n8n_workflow`
  (`src/tools/registry.ts`) — `config.n8n.apiKey` →
  `ctx.secrets.get({ service: 'N8N', type: 'KEY' }, { fallback: config.n8n.apiKey })`;
  base URL similarly (`N8N` / `URL`).
- A sweep of `registry.ts` for other `config.*` / `process.env` credential
  reads; each retrofitted the same way.
- `bash_run` and MCP — already broker-aware; unified onto Component 2.

## Layer B — `secrets_list` tool

A new tool, available to all agents, returning `listAccessible(ctx.agentId)`
— `SecretMeta[]`, metadata only. Optional `service` filter. The tool
description tells the agent: credential-aware tools resolve these
automatically; for shell, pass the name into `bash_run`'s `secrets`
argument.

**No-value guarantee.** The enforcement point is `listAccessible()`, whose
return type is `SecretMeta[]` — a type with no `value` field. No crafted
tool argument can make it return a value, because no value is ever fetched
on this code path. A test asserts the response shape contains no `value`
key.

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

## Degraded mode — broker storage unavailable

A storage *error* (e.g. Infisical unreachable) is distinct from `missing`.
`resolveCredential` catches storage errors, logs `broker_unavailable`, and
then behaves as `missing`: if a `fallback` was supplied it is used (so tools
whose secret still lives in `.env` keep working); otherwise it returns
`missing` and the `ctx.secrets` accessor throws `CredentialMissingError`.
Storage errors are never silently swallowed — every one is logged and
audited. There is no automatic retry in v1; the next tool call re-probes.

## Data flow

**In-process (Liese runs `create_n8n_workflow`):**

```
Liese → create_n8n_workflow handler
      → ctx.secrets.get({service:'N8N',type:'KEY'}, {fallback: config.n8n.apiKey})
      → resolveCredential(liese-id, {N8N,KEY}, 'create_n8n_workflow')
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
| Scope denied (secret exists, agent not allowed) | `denied`; `CredentialDeniedError`; no env fallback; audited `denied` |
| Missing from broker, `fallback` supplied | `fallback`; `broker_fallback_to_env` warning; audited `fallback` |
| Missing everywhere | `CredentialMissingError`; tool returns a clear error |
| Broker storage unreachable | `broker_unavailable` logged; treated as `missing` (see Degraded mode) |
| Unknown / unregistered `agentId` | treated as null agent (SHARED/NEUROCLAW only); `broker_unknown_agent` logged |
| Subprocess output contains a secret value | scrubbed by existing `scrubber`; `scrub_triggered` audit row |

## Security considerations

- Values never enter LLM context (the central constraint).
- Resolution is always scope-checked with the **calling agent's** identity.
  In-process `ctx.agentId` is framework-set (not model-controlled); the HTTP
  agent API validates via minted tokens. `resolveCredential` additionally
  rejects unknown agent IDs.
- `process.env` is never mutated by this design; concurrency-safety is by
  construction. **Guard:** a CI lint rule (`no-restricted-syntax` on
  `process.env.* = …` assignment within `src/`) prevents regressions.
  `Object.freeze(process.env)` and a throwing `Proxy` were considered and
  **rejected** — `config-watcher.ts` legitimately re-runs `dotenv.config()`
  on `.env` change, which writes `process.env`; freezing it would break
  config hot-reload.
- Every resolution is audited with a `purpose`.

## Testing

Extend `tests/broker/run-all.ts`:

- `resolveCredential` resolution order: `PREFIX` > `SHARED` > `NEUROCLAW`.
- Scope-denied → `denied`, and **no** env fallback occurs.
- Missing-from-broker → `fallback` used, `broker_fallback_to_env` logged.
- Storage error → `broker_unavailable` logged, treated as `missing`.
- Unknown `agentId` → treated as null agent, `broker_unknown_agent` logged.
- `listAccessible` returns only scope-permitted entries; response shape has
  no `value` key.
- `resolveEnvBundle` omits denied/missing names from the env map.
- Prefix auto-derivation and same-prefix collision warning.
- **Multi-agent concurrency:** two agents resolve different `<PREFIX>_*`
  secrets in parallel; assert each gets its own value with zero
  cross-contamination. This exercises the in-process `ctx.secrets` model —
  the hardest runtime scenario.

Manual: Liese runs `create_n8n_workflow` → `LIESE_N8N_KEY` used; a different
agent calling it is `denied` (or falls back to `SHARED_N8N_KEY` if present).

## Delivery sequencing

High-level order (detailed task breakdown belongs in the implementation
plan produced by writing-plans):

1. **Core** — `agentSecrets.ts` (types, errors, resolver) + unit tests.
2. **Subprocess adapter** — unify `bash_run` onto it.
3. **In-process adapter** — `ctx.secrets` + retrofit the n8n tools.
4. **Discovery + awareness** — `secrets_list` tool, `buildSecretsBlock`.
5. **MCP + skill scripts** — re-route onto the subprocess adapter.

Step 1 is the anchor — every later step depends on it. The canonical-prefix
auto-derivation prerequisite lands with Step 1.

## Files touched

**New**
- `src/broker/agentSecrets.ts` — injector core, types, errors, subprocess
  bundle helper.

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
- ESLint config — `no-restricted-syntax` guard on `process.env` assignment.

## Risks / residual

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
- **No broker circuit breaker in v1.** On sustained storage unavailability
  every tool call re-probes independently, with no backoff — under
  concurrent agent load this multiplies probe attempts against the storage
  layer. A simple in-memory `lastFailedAt` gate with a ~5s cooldown would
  mitigate it; deferred to v2.
