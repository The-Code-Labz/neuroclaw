# Agent-Native Broker Secret Injection — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the agent-scoped secret resolution core (`agentSecrets.ts`) so every later consumer — tools, shell, MCP — resolves broker secrets through one audited, scope-checked path.

**Architecture:** A single broker module exposes pure, DB-free resolution cores (`*ForName` functions) plus thin `agentId`-based public wrappers that do the DB identity lookup. Resolution tries `<PREFIX>_SVC_TYPE` → `SHARED_SVC_TYPE` → `NEUROCLAW_SVC_TYPE`; values are returned to caller *code* only, never to an agent's LLM context. Canonical agent prefixes are auto-derived from agent names so `<AGENT>_*` scoping works without manual setup.

**Tech Stack:** TypeScript, Node, `better-sqlite3` (existing `getDb()`), the in-house broker test runner (`tests/broker/run-all.ts` — Node `assert/strict` + a tiny `it()` helper, run via `npm run test:broker`).

**Scope:** This plan covers **Phase 1 — the injector core** only. It produces working, tested software on its own (a usable resolver library). Phases 2–5 (subprocess adapter, in-process `ctx.secrets` + n8n retrofit, discovery tool + awareness block, MCP/skill unification) get their own plans, written against the real Phase 1 module once it lands — see the roadmap at the end.

**Spec:** `docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md` (rev 3).

---

## File Structure

| File | Responsibility | Change |
|---|---|---|
| `src/broker/agentSecrets.ts` | Injector core: shared types, typed errors, identity lookup, DB-free resolution cores, `agentId` public wrappers | **Create** |
| `src/broker/agentRegistry.ts` | Add pure `deriveCanonicalPrefix`; `getCanonicalPrefix` falls back to it | **Modify** |
| `tests/broker/run-all.ts` | Add `agentSecrets` + `deriveCanonicalPrefix` test suites | **Modify** |

`agentSecrets.ts` has one responsibility — turning *(agent identity, secret request)* into a resolution outcome. The DB-touching identity lookup and the pure resolution algorithm are separated so the algorithm is unit-testable without a database.

**Key design facts (verified against the codebase):**
- `getStorage()` (`src/broker/storage.ts`) returns a `SecretStorage` with `list()` / `getValue(name)`. `setStorage()` swaps it — tests use this to inject a fake.
- `parseName(name)` (`src/broker/nameParser.ts`) → `{ scope, service, type, raw } | null`. `normalizeAgentPrefix(s)` upper-snakes a string. `SecretType` is exported.
- `auditLog(row)` (`src/broker/audit.ts`) takes `Omit<BrokerAuditRow,'ts'>`. `BrokerAuditRow.event` is a fixed enum that includes `'use'`; `outcome` is `'ok'|'denied'|'error'|'pending'`. New diagnostic conditions (`fallback`, `unavailable`, `unknown agent`) are surfaced via `logger.warn` — **not** new audit events — so the `BrokerAuditRow` type is untouched.
- `getCanonicalPrefix(agentName)` (`src/broker/agentRegistry.ts`) reads `agents.canonical_prefix`. `SUPERVISOR_IDENTITY = 'nc-supervisor'` is a module const there.
- `getAgentById(id)` (`src/db.ts`) returns an agent row with `.name`, or `undefined`.
- `resolveCredential` builds candidates only from the agent's own prefix + `SHARED` + `NEUROCLAW` — all in-scope by construction — so it returns only `ok`/`fallback`/`missing`. `denied` arises only from `resolveByName`.

---

## Task 1: Module skeleton — shared types and typed errors

**Files:**
- Create: `src/broker/agentSecrets.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this suite to `tests/broker/run-all.ts`. Insert it immediately before the `// ── Result summary ──` comment block (near line 324), and add the import alongside the existing imports at the top of the file:

```ts
// add to the import block at the top of tests/broker/run-all.ts:
import {
  CredentialDeniedError, CredentialMissingError,
} from '../../src/broker/agentSecrets';
```

```ts
// add before the "Result summary" block:
  await suite('agentSecrets — types & errors', async () => {
    await it('CredentialDeniedError carries name/agent/purpose', () => {
      const e = new CredentialDeniedError('LIESE_N8N_KEY', 'agent-1', 'create_n8n_workflow');
      assert.equal(e.name, 'CredentialDeniedError');
      assert.equal(e.secretName, 'LIESE_N8N_KEY');
      assert.equal(e.agentId, 'agent-1');
      assert.equal(e.purpose, 'create_n8n_workflow');
      assert.ok(e instanceof Error);
    });

    await it('CredentialMissingError carries attempted/agent/purpose', () => {
      const e = new CredentialMissingError(['SHARED_N8N_KEY'], null, 'list_n8n_workflows');
      assert.equal(e.name, 'CredentialMissingError');
      assert.deepEqual(e.attempted, ['SHARED_N8N_KEY']);
      assert.equal(e.agentId, null);
      assert.ok(e instanceof Error);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `tsx` cannot resolve `../../src/broker/agentSecrets` (module does not exist yet); the run aborts with a module-not-found error.

- [ ] **Step 3: Write minimal implementation**

Create `src/broker/agentSecrets.ts`:

```ts
/**
 * broker/agentSecrets.ts — agent-scoped secret resolution (injector core).
 *
 * One audited, scope-checked resolution path for every consumer (in-process
 * tools, subprocess adapters, discovery). Resolved values are returned to
 * caller CODE only — never to an agent's LLM context.
 *
 * See docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md
 */
import type { SecretType } from './nameParser';

export interface SecretSpec {
  service: string;
  type: SecretType;
}

export interface SecretMeta {
  name: string;
  scope: string;
  service: string;
  type: SecretType;
  notes: string;
  tags: string[];
}

export interface EnvBundleResult {
  env: Record<string, string>;
  denied: string[];
  missing: string[];
}

/**
 * Discriminated union. Consumers MUST `switch (r.outcome)`; TypeScript then
 * narrows each branch to exactly its own fields. Variants are intentionally
 * NOT field-padded — `denied`/`missing` have no `value` by design.
 */
export type ResolveOutcome =
  | { outcome: 'ok';       name: string;     value: string; source: 'broker' }
  | { outcome: 'fallback'; name: string;     value: string; source: 'env' }
  | { outcome: 'denied';   name: string }
  | { outcome: 'missing';  attempted: string[] };

export class CredentialDeniedError extends Error {
  constructor(
    public readonly secretName: string,
    public readonly agentId: string | null,
    public readonly purpose: string,
  ) {
    super(`credential_denied: ${secretName} (agent=${agentId ?? 'none'}, purpose=${purpose})`);
    this.name = 'CredentialDeniedError';
  }
}

export class CredentialMissingError extends Error {
  constructor(
    public readonly attempted: string[],
    public readonly agentId: string | null,
    public readonly purpose: string,
  ) {
    super(`credential_missing: ${attempted.join(', ')} (agent=${agentId ?? 'none'}, purpose=${purpose})`);
    this.name = 'CredentialMissingError';
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — the two new `agentSecrets — types & errors` tests show `✓`; summary count rises by 2.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/agentSecrets.ts tests/broker/run-all.ts
git commit -m "feat(broker): agentSecrets module skeleton — types and typed errors"
```

---

## Task 2: `deriveCanonicalPrefix` — pure prefix derivation

**Files:**
- Modify: `src/broker/agentRegistry.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add to the import block in `tests/broker/run-all.ts`:

```ts
import { deriveCanonicalPrefix } from '../../src/broker/agentRegistry';
```

Add this suite before the `// ── Result summary ──` block:

```ts
  await suite('agentRegistry — prefix derivation', async () => {
    await it('derives an upper-snake prefix from an agent name', () => {
      assert.equal(deriveCanonicalPrefix('Liese'), 'LIESE');
      assert.equal(deriveCanonicalPrefix('Cassandra Cain'), 'CASSANDRA_CAIN');
      assert.equal(deriveCanonicalPrefix('F.R.I.D.A.Y'), 'FRIDAY');
    });

    await it('returns null for reserved or empty derivations', () => {
      assert.equal(deriveCanonicalPrefix('shared'), null);
      assert.equal(deriveCanonicalPrefix('NeuroClaw'), null);
      assert.equal(deriveCanonicalPrefix(''), null);
      assert.equal(deriveCanonicalPrefix('123'), null);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `tsx` cannot resolve the named export `deriveCanonicalPrefix` from `agentRegistry`.

- [ ] **Step 3: Write minimal implementation**

In `src/broker/agentRegistry.ts`, add the function below the imports (the file already imports `normalizeAgentPrefix` from `./nameParser`):

```ts
/**
 * Derive a canonical prefix from an agent's display name. Pure — no DB.
 * Returns null when the derivation is empty, reserved, or not a valid
 * upper-snake identifier (such an agent simply gets SHARED_/NEUROCLAW_ scope).
 */
export function deriveCanonicalPrefix(agentName: string): string | null {
  const derived = normalizeAgentPrefix(agentName);
  if (!derived) return null;
  if (derived === 'SHARED' || derived === 'NEUROCLAW') return null;
  if (!/^[A-Z][A-Z0-9_]*$/.test(derived)) return null;
  return derived;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — `agentRegistry — prefix derivation` tests show `✓`.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/agentRegistry.ts tests/broker/run-all.ts
git commit -m "feat(broker): add pure deriveCanonicalPrefix"
```

---

## Task 3: `getCanonicalPrefix` auto-derivation

**Files:**
- Modify: `src/broker/agentRegistry.ts:18-25`

- [ ] **Step 1: Write the implementation**

This task wires the pure function from Task 2 into the DB-backed lookup. It is not separately unit-tested — the DB path is exercised by the integration test in Task 8. Replace the existing `getCanonicalPrefix` body in `src/broker/agentRegistry.ts`:

```ts
export function getCanonicalPrefix(agentName: string): string | null {
  if (agentName === SUPERVISOR_IDENTITY) return null;
  const db = getDb();
  const row = db
    .prepare('SELECT canonical_prefix FROM agents WHERE name = ? COLLATE NOCASE LIMIT 1')
    .get(agentName) as { canonical_prefix: string | null } | undefined;
  if (!row) return null;                                 // unknown agent
  if (row.canonical_prefix) return row.canonical_prefix;  // explicit override wins
  return deriveCanonicalPrefix(agentName);                // auto-derive when unset
}
```

- [ ] **Step 2: Run the type check**

Run: `npx tsc --noEmit`
Expected: exit 0, no errors.

- [ ] **Step 3: Run the broker tests (regression check)**

Run: `npm run test:broker`
Expected: PASS — all suites still green; no count regression.

- [ ] **Step 4: Commit**

```bash
git add -f src/broker/agentRegistry.ts
git commit -m "feat(broker): getCanonicalPrefix auto-derives when no explicit prefix set"
```

---

## Task 4: `agentNameForBroker` + `inScope` helper

**Files:**
- Modify: `src/broker/agentSecrets.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Update the `agentSecrets` import in `tests/broker/run-all.ts` to add `agentNameForBroker`:

```ts
import {
  CredentialDeniedError, CredentialMissingError, agentNameForBroker,
} from '../../src/broker/agentSecrets';
```

Add this suite before the `// ── Result summary ──` block:

```ts
  await suite('agentSecrets — agentNameForBroker', async () => {
    await it('returns null for null/empty agentId', () => {
      assert.equal(agentNameForBroker(null), null);
      assert.equal(agentNameForBroker(''), null);
    });

    await it('returns null for an unknown agentId', () => {
      assert.equal(agentNameForBroker('00000000-0000-0000-0000-000000000000'), null);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `agentNameForBroker` is not yet exported from `agentSecrets`.

- [ ] **Step 3: Write minimal implementation**

Append to `src/broker/agentSecrets.ts`. Add these imports to the top of the file:

```ts
import { getStorage } from './storage';
import { parseName, normalizeAgentPrefix } from './nameParser';
import { auditLog } from './audit';
import { getCanonicalPrefix } from './agentRegistry';
import { getAgentById } from '../db';
import { logger } from '../utils/logger';
```

Append the functions:

```ts
/**
 * Map an internal agent id to the canonical agent name the broker scopes by.
 * Returns null for a null/undefined/unknown id, and never throws. A null
 * result means resolution is limited to SHARED_* / NEUROCLAW_* — no
 * <PREFIX>_* access.
 */
export function agentNameForBroker(agentId: string | null): string | null {
  if (!agentId) return null;
  try {
    const row = getAgentById(agentId);
    if (!row) {
      logger.warn('broker: secret resolution for unknown agentId', { agentId });
      return null;
    }
    return row.name;
  } catch {
    return null;
  }
}

/** Inline scope check — DB-free. Mirrors scopeResolver minus the prefix lookup. */
function inScope(prefix: string | null, scope: string): boolean {
  return scope === 'SHARED' || scope === 'NEUROCLAW' || (prefix !== null && scope === prefix);
}

/** Write a broker audit row for a resolution attempt. */
function auditUse(
  agentName: string | null,
  agentId: string | null,
  secretName: string | undefined,
  purpose: string,
  outcome: 'ok' | 'denied' | 'error',
  detail: string,
): void {
  auditLog({
    event: 'use',
    agent: agentName ?? 'unknown',
    session_id: agentId ?? 'unknown',
    secret_name: secretName,
    purpose,
    outcome,
    detail,
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — `agentSecrets — agentNameForBroker` tests show `✓`.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/agentSecrets.ts tests/broker/run-all.ts
git commit -m "feat(broker): agentNameForBroker identity lookup + scope/audit helpers"
```

---

## Task 5: `resolveCredentialForName` — service+type resolution core

**Files:**
- Modify: `src/broker/agentSecrets.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add to the import block in `tests/broker/run-all.ts`:

```ts
import { setStorage } from '../../src/broker/storage';
import type { SecretStorage } from '../../src/broker/storage';
import { resolveCredentialForName } from '../../src/broker/agentSecrets';
```

Add this suite before the `// ── Result summary ──` block. The `fakeStorage` helper is defined once here and reused by Tasks 6–8:

```ts
  await suite('agentSecrets — resolveCredentialForName', async () => {
    // Fake SecretStorage so resolution is tested without .env or Infisical.
    const fakeStorage = (secrets: Record<string, string>): SecretStorage => ({
      async list() {
        return Object.keys(secrets).map((name) => ({
          name, tags: [], notes: '', createdAt: '', updatedAt: '',
        }));
      },
      async getValue(name) { return name in secrets ? secrets[name] : null; },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    await it('prefers <PREFIX>_ over SHARED_ over NEUROCLAW_', async () => {
      setStorage(fakeStorage({
        LIESE_N8N_KEY: 'liese-key',
        SHARED_N8N_KEY: 'shared-key',
        NEUROCLAW_N8N_KEY: 'nc-key',
      }));
      const r = await resolveCredentialForName('Liese', 'LIESE',
        { service: 'N8N', type: 'KEY' }, 'test');
      assert.equal(r.outcome, 'ok');
      if (r.outcome === 'ok') {
        assert.equal(r.name, 'LIESE_N8N_KEY');
        assert.equal(r.value, 'liese-key');
        assert.equal(r.source, 'broker');
      }
    });

    await it('falls back to SHARED_ when no agent-prefixed secret exists', async () => {
      setStorage(fakeStorage({ SHARED_N8N_KEY: 'shared-key' }));
      const r = await resolveCredentialForName('Liese', 'LIESE',
        { service: 'N8N', type: 'KEY' }, 'test');
      assert.equal(r.outcome, 'ok');
      if (r.outcome === 'ok') assert.equal(r.name, 'SHARED_N8N_KEY');
    });

    await it('returns fallback when the secret is in neither broker nor missing', async () => {
      setStorage(fakeStorage({}));
      const r = await resolveCredentialForName('Liese', 'LIESE',
        { service: 'N8N', type: 'KEY' }, 'test', 'env-value');
      assert.equal(r.outcome, 'fallback');
      if (r.outcome === 'fallback') {
        assert.equal(r.value, 'env-value');
        assert.equal(r.source, 'env');
      }
    });

    await it('returns missing when absent and no fallback supplied', async () => {
      setStorage(fakeStorage({}));
      const r = await resolveCredentialForName('Liese', 'LIESE',
        { service: 'N8N', type: 'KEY' }, 'test');
      assert.equal(r.outcome, 'missing');
      if (r.outcome === 'missing') {
        assert.deepEqual(r.attempted,
          ['LIESE_N8N_KEY', 'SHARED_N8N_KEY', 'NEUROCLAW_N8N_KEY']);
      }
    });

    await it('a null-prefix agent never tries a <PREFIX>_ candidate', async () => {
      setStorage(fakeStorage({ SHARED_N8N_KEY: 'shared-key' }));
      const r = await resolveCredentialForName(null, null,
        { service: 'N8N', type: 'KEY' }, 'test');
      assert.equal(r.outcome, 'ok');
      if (r.outcome === 'ok') assert.equal(r.name, 'SHARED_N8N_KEY');
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `resolveCredentialForName` is not yet exported.

- [ ] **Step 3: Write minimal implementation**

Append to `src/broker/agentSecrets.ts`:

```ts
/**
 * Resolve a credential by service + type, scoped to the named agent.
 *
 * Tries <PREFIX>_SVC_TYPE, then SHARED_SVC_TYPE, then NEUROCLAW_SVC_TYPE.
 * Every candidate is in-scope for this agent by construction, so this
 * function never returns `denied` — only `ok`, `fallback`, or `missing`.
 *
 * DB-free: pass an already-resolved `agentName` + `prefix`. `getStorage()`
 * is the only external dependency (swap it in tests via `setStorage`).
 */
export async function resolveCredentialForName(
  agentName: string | null,
  prefix: string | null,
  spec: SecretSpec,
  purpose: string,
  fallback?: string,
): Promise<ResolveOutcome> {
  const service = normalizeAgentPrefix(spec.service);
  const candidates: string[] = [];
  if (prefix) candidates.push(`${prefix}_${service}_${spec.type}`);
  candidates.push(`SHARED_${service}_${spec.type}`, `NEUROCLAW_${service}_${spec.type}`);

  let sawStorageError = false;
  for (const name of candidates) {
    let value: string | null;
    try {
      value = await getStorage().getValue(name);
    } catch (err) {
      sawStorageError = true;
      logger.warn('broker: storage error during resolveCredential candidate probe', {
        secret: name, err: (err as Error).message,
      });
      continue;
    }
    if (value === null) continue;
    auditUse(agentName, null, name, purpose, 'ok', 'resolved from broker');
    return { outcome: 'ok', name, value, source: 'broker' };
  }

  if (sawStorageError) {
    logger.warn('broker: storage unavailable — degraded resolution', { purpose, attempted: candidates });
  }

  const lastCandidate = candidates[candidates.length - 1];
  if (fallback !== undefined) {
    logger.warn('broker: falling back to env value (secret not resolved from broker)', {
      service, type: spec.type, purpose, attempted: candidates,
    });
    auditUse(agentName, null, lastCandidate, purpose, 'ok', 'env fallback');
    return { outcome: 'fallback', name: lastCandidate, value: fallback, source: 'env' };
  }

  auditUse(agentName, null, undefined, purpose, 'error', `missing: ${candidates.join(',')}`);
  return { outcome: 'missing', attempted: candidates };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all five `resolveCredentialForName` tests show `✓`.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/agentSecrets.ts tests/broker/run-all.ts
git commit -m "feat(broker): resolveCredentialForName — service+type resolution core"
```

---

## Task 6: `resolveByNameForName` — explicit-name resolution core

**Files:**
- Modify: `src/broker/agentSecrets.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add `resolveByNameForName` to the `agentSecrets` import in `tests/broker/run-all.ts`. Add this suite before the `// ── Result summary ──` block (it re-declares its own `fakeStorage` so the task is self-contained):

```ts
  await suite('agentSecrets — resolveByNameForName', async () => {
    const fakeStorage = (secrets: Record<string, string>): SecretStorage => ({
      async list() {
        return Object.keys(secrets).map((name) => ({
          name, tags: [], notes: '', createdAt: '', updatedAt: '',
        }));
      },
      async getValue(name) { return name in secrets ? secrets[name] : null; },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    await it('resolves an in-scope name that exists', async () => {
      setStorage(fakeStorage({ SHARED_GH_TOKEN: 'tok' }));
      const r = await resolveByNameForName('Liese', 'LIESE', 'SHARED_GH_TOKEN', 'test');
      assert.equal(r.outcome, 'ok');
      if (r.outcome === 'ok') assert.equal(r.value, 'tok');
    });

    await it('denies a name scoped to a different agent — without fetching it', async () => {
      let fetched = false;
      const spyStorage: SecretStorage = {
        async list() { return []; },
        async getValue() { fetched = true; return 'should-not-be-read'; },
        async create() {}, async update() {}, async delete() {}, async rotate() {},
      };
      setStorage(spyStorage);
      const r = await resolveByNameForName('Liese', 'LIESE', 'ORACLE_GH_TOKEN', 'test');
      assert.equal(r.outcome, 'denied');
      if (r.outcome === 'denied') assert.equal(r.name, 'ORACLE_GH_TOKEN');
      assert.equal(fetched, false); // denied path must not call getValue
    });

    await it('returns missing for an in-scope name that does not exist', async () => {
      setStorage(fakeStorage({}));
      const r = await resolveByNameForName('Liese', 'LIESE', 'SHARED_GH_TOKEN', 'test');
      assert.equal(r.outcome, 'missing');
      if (r.outcome === 'missing') assert.deepEqual(r.attempted, ['SHARED_GH_TOKEN']);
    });

    await it('returns missing for a malformed name', async () => {
      setStorage(fakeStorage({}));
      const r = await resolveByNameForName('Liese', 'LIESE', 'not-a-valid-name', 'test');
      assert.equal(r.outcome, 'missing');
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `resolveByNameForName` is not yet exported.

- [ ] **Step 3: Write minimal implementation**

Append to `src/broker/agentSecrets.ts`:

```ts
/**
 * Resolve an explicit broker secret name, scoped to the named agent.
 *
 * Used by the subprocess adapter (bash_run's secrets[]). Unlike
 * resolveCredentialForName, the name is arbitrary, so this CAN return
 * `denied`. The scope check happens before any storage read — a denied
 * name's value is never fetched.
 */
export async function resolveByNameForName(
  agentName: string | null,
  prefix: string | null,
  name: string,
  purpose: string,
): Promise<ResolveOutcome> {
  const parsed = parseName(name);
  if (!parsed) {
    auditUse(agentName, null, name, purpose, 'error', 'invalid name shape');
    return { outcome: 'missing', attempted: [name] };
  }
  if (!inScope(prefix, parsed.scope)) {
    auditUse(agentName, null, name, purpose, 'denied', 'scope denied');
    return { outcome: 'denied', name };
  }
  let value: string | null;
  try {
    value = await getStorage().getValue(name);
  } catch (err) {
    logger.warn('broker: storage unavailable during resolveByName', {
      secret: name, err: (err as Error).message,
    });
    auditUse(agentName, null, name, purpose, 'error', 'storage unavailable');
    return { outcome: 'missing', attempted: [name] };
  }
  if (value === null) {
    auditUse(agentName, null, name, purpose, 'error', 'not found');
    return { outcome: 'missing', attempted: [name] };
  }
  auditUse(agentName, null, name, purpose, 'ok', 'resolved from broker');
  return { outcome: 'ok', name, value, source: 'broker' };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all four `resolveByNameForName` tests show `✓`.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/agentSecrets.ts tests/broker/run-all.ts
git commit -m "feat(broker): resolveByNameForName — explicit-name resolution core"
```

---

## Task 7: `listAccessibleForName` + `resolveEnvBundleForName`

**Files:**
- Modify: `src/broker/agentSecrets.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add `listAccessibleForName` and `resolveEnvBundleForName` to the `agentSecrets` import. Add this suite before the `// ── Result summary ──` block:

```ts
  await suite('agentSecrets — listAccessible & envBundle', async () => {
    const fakeStorage = (secrets: Record<string, string>): SecretStorage => ({
      async list() {
        return Object.keys(secrets).map((name) => ({
          name, tags: ['secret'], notes: `notes for ${name}`,
          createdAt: '', updatedAt: '',
        }));
      },
      async getValue(name) { return name in secrets ? secrets[name] : null; },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    await it('listAccessibleForName returns only in-scope entries, no value field', async () => {
      setStorage(fakeStorage({
        SHARED_N8N_KEY: 'a', LIESE_GH_TOKEN: 'b', ORACLE_GH_TOKEN: 'c',
      }));
      const rows = await listAccessibleForName('LIESE');
      const names = rows.map((r) => r.name).sort();
      assert.deepEqual(names, ['LIESE_GH_TOKEN', 'SHARED_N8N_KEY']);
      for (const row of rows) {
        assert.equal((row as Record<string, unknown>).value, undefined);
      }
    });

    await it('listAccessibleForName with null prefix sees only SHARED/NEUROCLAW', async () => {
      setStorage(fakeStorage({ SHARED_N8N_KEY: 'a', LIESE_GH_TOKEN: 'b' }));
      const rows = await listAccessibleForName(null);
      assert.deepEqual(rows.map((r) => r.name), ['SHARED_N8N_KEY']);
    });

    await it('resolveEnvBundleForName splits ok / denied / missing', async () => {
      setStorage(fakeStorage({ SHARED_N8N_KEY: 'a' }));
      const r = await resolveEnvBundleForName('Liese', 'LIESE',
        ['SHARED_N8N_KEY', 'ORACLE_GH_TOKEN', 'SHARED_GONE_KEY'], 'test');
      assert.deepEqual(r.env, { SHARED_N8N_KEY: 'a' });
      assert.deepEqual(r.denied, ['ORACLE_GH_TOKEN']);
      assert.deepEqual(r.missing, ['SHARED_GONE_KEY']);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `listAccessibleForName` / `resolveEnvBundleForName` not yet exported.

- [ ] **Step 3: Write minimal implementation**

Append to `src/broker/agentSecrets.ts`:

```ts
/**
 * List the secrets a given prefix is scoped to — metadata only, never values.
 * Powers the secrets_list tool and the prompt awareness block (Phase 4).
 */
export async function listAccessibleForName(prefix: string | null): Promise<SecretMeta[]> {
  let all;
  try {
    all = await getStorage().list();
  } catch (err) {
    logger.warn('broker: storage unavailable during listAccessible', {
      err: (err as Error).message,
    });
    return [];
  }
  const out: SecretMeta[] = [];
  for (const sec of all) {
    const parsed = parseName(sec.name);
    if (!parsed) continue;
    if (!inScope(prefix, parsed.scope)) continue;
    out.push({
      name: sec.name,
      scope: parsed.scope,
      service: parsed.service,
      type: parsed.type as SecretType,
      notes: sec.notes,
      tags: sec.tags,
    });
  }
  return out;
}

/**
 * Batch-resolve explicit names into an env map for subprocess injection.
 * Denied and missing names are reported separately, never injected.
 */
export async function resolveEnvBundleForName(
  agentName: string | null,
  prefix: string | null,
  names: string[],
  purpose: string,
): Promise<EnvBundleResult> {
  const env: Record<string, string> = {};
  const denied: string[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const r = await resolveByNameForName(agentName, prefix, name, purpose);
    if (r.outcome === 'ok' || r.outcome === 'fallback') env[name] = r.value;
    else if (r.outcome === 'denied') denied.push(name);
    else missing.push(name);
  }
  return { env, denied, missing };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all three tests show `✓`.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/agentSecrets.ts tests/broker/run-all.ts
git commit -m "feat(broker): listAccessibleForName + resolveEnvBundleForName"
```

---

## Task 8: `agentId` public wrappers + concurrency test

**Files:**
- Modify: `src/broker/agentSecrets.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add `resolveCredential` and `resolveEnvBundle` to the `agentSecrets` import. Add this suite before the `// ── Result summary ──` block:

```ts
  await suite('agentSecrets — public wrappers & concurrency', async () => {
    const fakeStorage = (secrets: Record<string, string>): SecretStorage => ({
      async list() {
        return Object.keys(secrets).map((name) => ({
          name, tags: [], notes: '', createdAt: '', updatedAt: '',
        }));
      },
      async getValue(name) {
        // small async hop so concurrent calls genuinely interleave
        await new Promise((res) => setTimeout(res, 1));
        return name in secrets ? secrets[name] : null;
      },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    await it('resolveCredential with an unknown agentId resolves SHARED only', async () => {
      setStorage(fakeStorage({ SHARED_N8N_KEY: 'shared' }));
      const r = await resolveCredential(
        '00000000-0000-0000-0000-000000000000',
        { service: 'N8N', type: 'KEY' }, 'test');
      assert.equal(r.outcome, 'ok');
      if (r.outcome === 'ok') assert.equal(r.name, 'SHARED_N8N_KEY');
    });

    await it('resolveEnvBundle with a null agentId denies <PREFIX>_ names', async () => {
      setStorage(fakeStorage({ SHARED_N8N_KEY: 'a', LIESE_GH_TOKEN: 'b' }));
      const r = await resolveEnvBundle(null, ['SHARED_N8N_KEY', 'LIESE_GH_TOKEN'], 'test');
      assert.deepEqual(r.env, { SHARED_N8N_KEY: 'a' });
      assert.deepEqual(r.denied, ['LIESE_GH_TOKEN']);
    });

    await it('two agents resolving in parallel get their own values — no cross-talk', async () => {
      setStorage(fakeStorage({
        LIESE_N8N_KEY: 'liese-value',
        ORACLE_N8N_KEY: 'oracle-value',
      }));
      const [liese, oracle] = await Promise.all([
        resolveCredentialForName('Liese', 'LIESE', { service: 'N8N', type: 'KEY' }, 'test'),
        resolveCredentialForName('Oracle', 'ORACLE', { service: 'N8N', type: 'KEY' }, 'test'),
      ]);
      assert.equal(liese.outcome, 'ok');
      assert.equal(oracle.outcome, 'ok');
      if (liese.outcome === 'ok') assert.equal(liese.value, 'liese-value');
      if (oracle.outcome === 'ok') assert.equal(oracle.value, 'oracle-value');
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `resolveCredential` / `resolveEnvBundle` not yet exported.

- [ ] **Step 3: Write minimal implementation**

Append to `src/broker/agentSecrets.ts`:

```ts
// ── Public agentId-based wrappers ─────────────────────────────────────────
// Thin: look up identity from the DB, then delegate to the *ForName cores.

function identityFor(agentId: string | null): { name: string | null; prefix: string | null } {
  const name = agentNameForBroker(agentId);
  const prefix = name ? getCanonicalPrefix(name) : null;
  return { name, prefix };
}

export function resolveCredential(
  agentId: string | null,
  spec: SecretSpec,
  purpose: string,
  fallback?: string,
): Promise<ResolveOutcome> {
  const { name, prefix } = identityFor(agentId);
  return resolveCredentialForName(name, prefix, spec, purpose, fallback);
}

export function resolveByName(
  agentId: string | null,
  name: string,
  purpose: string,
): Promise<ResolveOutcome> {
  const { name: agentName, prefix } = identityFor(agentId);
  return resolveByNameForName(agentName, prefix, name, purpose);
}

export function listAccessible(agentId: string | null): Promise<SecretMeta[]> {
  const { prefix } = identityFor(agentId);
  return listAccessibleForName(prefix);
}

export function resolveEnvBundle(
  agentId: string | null,
  names: string[],
  purpose: string,
): Promise<EnvBundleResult> {
  const { name, prefix } = identityFor(agentId);
  return resolveEnvBundleForName(name, prefix, names, purpose);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all three tests show `✓`.

- [ ] **Step 5: Run the type check**

Run: `npx tsc --noEmit`
Expected: exit 0, no errors.

- [ ] **Step 6: Commit**

```bash
git add -f src/broker/agentSecrets.ts tests/broker/run-all.ts
git commit -m "feat(broker): agentId public wrappers; multi-agent concurrency test"
```

---

## Phase 1 Done — Definition

After Task 8: `agentSecrets.ts` is a complete, tested resolver library. `npm run test:broker` is green with the new suites; `npx tsc --noEmit` is clean. Nothing consumes it yet — that is Phases 2–5.

## Roadmap — Phases 2–5 (separate plans)

Each phase below gets its own plan document, written against the real Phase 1 module:

- **Phase 2 — Subprocess adapter.** A `resolveEnvBundle`-backed helper; refactor `bash_run` (`src/system/exec-tools.ts`, the broker block ~lines 126-185) onto it; dedupe its private `lookupAgentNameForBroker` against `agentNameForBroker`.
- **Phase 3 — In-process `ctx.secrets`.** Add `secrets` to `ToolContext` (`src/tools/context.ts`); populate it where `ctx` is built (`src/tools/adapters/claude-sdk.ts`); retrofit the n8n tool handlers (`src/tools/registry.ts`) to `ctx.secrets.get(...)`. The accessor maps `resolveCredential` outcomes — note it can only throw `CredentialMissingError` (service+type resolution never denies); `CredentialDeniedError` is reserved for the explicit-name path.
- **Phase 4 — Discovery + awareness.** `secrets_list` tool (`registry.ts`) over `listAccessible`; `buildSecretsBlock(agentName)` appended in `alfred.ts` prompt builders; optional `secrets?: SecretSpec[]` field on `ToolDef`.
- **Phase 5 — MCP + skill unification.** Route `mcpSpawner` / `secretManifest` injection and skill-script subprocesses through the Phase 2 adapter; add the `no-restricted-syntax` ESLint guard on `process.env` assignment.

## Self-Review

- **Spec coverage (Phase 1 scope):** injector-core types/errors (Tasks 1, 4) ✓; resolution order + `missing`/`fallback` (Task 5) ✓; `denied` semantics + no-fetch-on-deny (Task 6) ✓; `listAccessible` no-value guarantee (Task 7) ✓; `EnvBundleResult` (Task 7) ✓; `agentNameForBroker` contract + unknown-id handling (Tasks 4, 8) ✓; canonical-prefix auto-derivation (Tasks 2, 3) ✓; degraded mode (Tasks 5, 6) ✓; multi-agent concurrency test (Task 8) ✓. Phases 2–5 spec items are explicitly deferred to their own plans.
- **Placeholders:** none — every step has complete code and an exact command.
- **Type consistency:** `ResolveOutcome`, `SecretSpec`, `SecretMeta`, `EnvBundleResult` defined in Task 1 and used unchanged in Tasks 5–8; `*ForName` cores and `agentId` wrappers share signatures; `fakeStorage` implements the real `SecretStorage` interface.
- **Spec refinement found during planning:** `resolveCredential` cannot return `denied` (all candidates are in-scope by construction). Recorded in Task 5's doc comment and the Phase 3 roadmap note so the `ctx.secrets` error mapping is built correctly.
