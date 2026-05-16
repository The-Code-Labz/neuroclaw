# Broker Secret Injection — Phase 2: Subprocess Adapter & bash_run Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the broker subprocess delivery adapter and wire `bash_run` to resolve agent-scoped broker secrets, inject them into the child process environment, and scrub their values out of the returned output.

**Architecture:** A new thin module (`subprocessSecrets.ts`) wraps the Phase 1 injector core's `resolveEnvBundle` — turning a list of broker secret names into a child-process `env` map plus the resolved name→value map used for output scrubbing. `bash_run` calls it before `spawn`, merges the result onto its scrubbed base env, and runs every captured stdout/stderr byte through the existing `scrubOutput` before returning. The agent only ever supplies secret *names*; values reach the child process and nothing else.

**Tech Stack:** TypeScript, Node `child_process.spawn`, the in-house broker test runner (`tests/broker/run-all.ts` — Node `assert/strict` + `suite()`/`it()` helpers, run via `npm run test:broker`).

**Spec:** `docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md` (rev 3), Component 2 + Layer A (`bash_run`).

---

## Reality check — spec drift (read before starting)

The spec says `bash_run` "already hand-rolls" broker injection (lines ~126-160) with a private `lookupAgentNameForBroker`, and Phase 2 "refactors" it. **That is not true of the current `main`.** Verified against `src/system/exec-tools.ts` at this branch's base:

- `bashRun` has **no** broker code, no `secrets` handling, no `lookupAgentNameForBroker`.
- `BashRunOpts` has only `command`, `cwd`, `timeout_ms`, `agentId`.
- `src/tools/registry.ts` (the `bash_run` tool handler, ~line 627) **already forwards** `secrets: args.secrets` and `purpose: args.purpose` to `bashRun()` — a half-wired stub. This currently produces one of the repo's pre-existing type errors: `registry.ts(632,9): TS2353 'secrets' does not exist in type 'BashRunOpts'`.
- `src/tools/schemas.ts` `bashRunShape` does **not** declare `secrets`/`purpose`, so the LLM cannot actually pass them yet.

So Phase 2 is a **first implementation**, not a refactor. There is nothing to dedupe against `agentNameForBroker`. Completing it also fixes the `registry.ts:632` pre-existing error.

## Pre-existing baseline (the worktree is NOT tsc-clean)

`main` carries **48 pre-existing `tsc` errors** from unrelated half-merged concurrent work (missing untracked modules, `implicitly any`, schema mismatches in `routes.ts`/`registry.ts`/`canvas/`). This is not Phase 2's concern and must not be "fixed."

- **Verification gate for this plan:** `npm run test:broker` stays green, and `npx tsc --noEmit` total error count **drops to exactly 47** — the single change being the disappearance of `src/tools/registry.ts(632,...)`. No other error may appear or vanish.
- One untracked module (`src/system/notification-events.ts`) was copied into the worktree uncommitted so the codebase loads. Do **not** commit it; do **not** `git add` it.

---

## File Structure

| File | Responsibility | Change |
|---|---|---|
| `src/broker/subprocessSecrets.ts` | Subprocess delivery adapter: resolve broker secret names into a child-process `env` map; expose resolved values for output scrubbing | **Create** |
| `src/system/exec-tools.ts` | `bash_run` resolves declared broker secrets via the adapter, injects them into the child env, and scrubs them from stdout/stderr | **Modify** |
| `src/tools/schemas.ts` | `bashRunShape` declares the `secrets` + `purpose` LLM-facing arguments | **Modify** |
| `tests/broker/run-all.ts` | Adapter unit tests + `bash_run` integration tests | **Modify** |

`subprocessSecrets.ts` is deliberately a separate, tiny module (not folded into `agentSecrets.ts`): Phase 5 routes MCP server spawns and skill-script subprocesses through this same adapter, so it has its own reuse boundary.

**Key facts (verified against the codebase):**
- `resolveEnvBundle(agentId, names, purpose)` (`src/broker/agentSecrets.ts:299`) → `Promise<EnvBundleResult>` = `{ env: Record<string,string>, denied: string[], missing: string[] }`. `env` already contains only the names that resolved `ok`/`fallback`; `denied`/`missing` are reported separately and never appear in `env`.
- `scrubOutput(output, secrets)` (`src/broker/scrubber.ts:20`) → `{ scrubbed: string, triggered: boolean }`. `secrets` is a name→value map; it replaces each value (and base64/base64url/url-encoded/hex encodings) with `***<NAME>***`.
- `bashRun` (`src/system/exec-tools.ts:83`) builds the child env via `buildChildEnv()` (`process.env` minus `SCRUB_ENV_KEYS`) and spawns `bash -lc`.
- The `bash_run` tool handler args are effectively `any` at the call site (the `tools: ToolDef[]` array widens `z.infer<Schema>` to `any`), so adding fields to `bashRunShape` needs no change in `registry.ts` — the handler already forwards `args.secrets`/`args.purpose`.
- The broker test runner runs with no `EXEC_ROOT` set, so `config.exec.root` is `''` and `checkFsBoundary` is a no-op — a real `echo` subprocess test is safe and deterministic.
- The runner already imports `setStorage` + `type SecretStorage` from `../../src/broker/storage`. Each suite re-declares its own `fakeStorage` helper (existing convention).
- New suites are inserted immediately before the `// ── Result summary ──` comment block in `tests/broker/run-all.ts`.

---

## Task 1: Subprocess adapter — `buildSubprocessEnv`

**Files:**
- Create: `src/broker/subprocessSecrets.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { buildSubprocessEnv } from '../../src/broker/subprocessSecrets';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('subprocessSecrets — buildSubprocessEnv', async () => {
    const fakeStorage = (secrets: Record<string, string>): SecretStorage => ({
      async list() {
        return Object.keys(secrets).map((name) => ({
          name, tags: [], notes: '', createdAt: '', updatedAt: '',
        }));
      },
      async getValue(name) { return name in secrets ? secrets[name] : null; },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    await it('empty / undefined names is a no-op fast path', async () => {
      setStorage(fakeStorage({ SHARED_GH_TOKEN: 'tok' }));
      const base = { PATH: '/usr/bin' };
      const r = await buildSubprocessEnv(null, [], 'test', base);
      assert.equal(r.env, base);                 // same reference — untouched
      assert.deepEqual(r.resolved, {});
      assert.deepEqual(r.denied, []);
      assert.deepEqual(r.missing, []);
      const r2 = await buildSubprocessEnv(null, undefined, 'test', base);
      assert.equal(r2.env, base);
    });

    await it('merges a resolved SHARED secret onto the base env', async () => {
      setStorage(fakeStorage({ SHARED_GH_TOKEN: 'tok-value' }));
      const r = await buildSubprocessEnv(
        null, ['SHARED_GH_TOKEN'], 'test', { PATH: '/usr/bin' });
      assert.equal(r.env.PATH, '/usr/bin');
      assert.equal(r.env.SHARED_GH_TOKEN, 'tok-value');
      assert.deepEqual(r.resolved, { SHARED_GH_TOKEN: 'tok-value' });
      assert.deepEqual(r.denied, []);
      assert.deepEqual(r.missing, []);
    });

    await it('reports denied and missing names without injecting them', async () => {
      setStorage(fakeStorage({ SHARED_GH_TOKEN: 'tok' }));
      const r = await buildSubprocessEnv(
        null, ['SHARED_GH_TOKEN', 'ORACLE_GH_TOKEN', 'SHARED_GONE_KEY'], 'test', {});
      assert.deepEqual(r.resolved, { SHARED_GH_TOKEN: 'tok' });
      assert.deepEqual(r.denied, ['ORACLE_GH_TOKEN']);
      assert.deepEqual(r.missing, ['SHARED_GONE_KEY']);
      assert.equal(r.env.ORACLE_GH_TOKEN, undefined);
      assert.equal(r.env.SHARED_GONE_KEY, undefined);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `tsx` cannot resolve `../../src/broker/subprocessSecrets` (module does not exist yet); the run aborts with a module-not-found error.

- [ ] **Step 3: Write minimal implementation**

Create `src/broker/subprocessSecrets.ts`:

```ts
/**
 * broker/subprocessSecrets.ts — subprocess delivery adapter (spec §Component 2).
 *
 * Turns an agent's declared broker secret names into a child-process `env`
 * map, ready for `spawn({ env })`. Resolution, scope-checking, and auditing
 * happen in the Phase 1 injector core (`resolveEnvBundle`); this module only
 * adapts the result to the subprocess delivery hop and exposes the resolved
 * values so the caller can scrub them out of the child's stdout/stderr.
 *
 * Reused by bash_run (Phase 2) and MCP / skill-script spawns (Phase 5).
 *
 * See docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md
 */
import { resolveEnvBundle } from './agentSecrets';

export interface SubprocessSecrets {
  /** Base env merged with resolved secret values — pass straight to spawn({ env }). */
  env: Record<string, string | undefined>;
  /** Resolved name→value map. Feed to scrubOutput() to redact the child's output. */
  resolved: Record<string, string>;
  /** Requested names the calling agent is not scoped to. Never injected. */
  denied: string[];
  /** Requested names absent from the broker. Never injected. */
  missing: string[];
}

/**
 * Resolve `names` (explicit broker secret names, scoped to `agentId`) and merge
 * the resolved values onto `baseEnv`. An empty or undefined `names` is a no-op
 * fast path: `baseEnv` is returned by reference, untouched, with empty
 * resolved / denied / missing. Never throws — `resolveEnvBundle` absorbs
 * storage errors and reports them as `missing`.
 */
export async function buildSubprocessEnv(
  agentId: string | null,
  names: string[] | undefined,
  purpose: string,
  baseEnv: Record<string, string | undefined>,
): Promise<SubprocessSecrets> {
  if (!names || names.length === 0) {
    return { env: baseEnv, resolved: {}, denied: [], missing: [] };
  }
  const bundle = await resolveEnvBundle(agentId, names, purpose);
  return {
    env: { ...baseEnv, ...bundle.env },
    resolved: bundle.env,
    denied: bundle.denied,
    missing: bundle.missing,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all three `subprocessSecrets — buildSubprocessEnv` tests show `✓`; the summary count rises by 3.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/subprocessSecrets.ts tests/broker/run-all.ts
git commit -m "feat(broker): subprocess delivery adapter — buildSubprocessEnv"
```

---

## Task 2: `bash_run` resolves, injects, and scrubs broker secrets

**Files:**
- Modify: `src/system/exec-tools.ts` (`BashRunOpts`, `BashRunResult`, `bashRun`)
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { bashRun } from '../../src/system/exec-tools';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('bash_run — broker secret injection', async () => {
    const fakeStorage = (secrets: Record<string, string>): SecretStorage => ({
      async list() {
        return Object.keys(secrets).map((name) => ({
          name, tags: [], notes: '', createdAt: '', updatedAt: '',
        }));
      },
      async getValue(name) { return name in secrets ? secrets[name] : null; },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    await it('injects a resolved secret into the child env and scrubs it from stdout', async () => {
      setStorage(fakeStorage({ SHARED_DEMO_TOKEN: 's3cr3t-value-xyz' }));
      const r = await bashRun({
        command: 'echo "out=$SHARED_DEMO_TOKEN"',
        cwd: process.cwd(),
        secrets: ['SHARED_DEMO_TOKEN'],
        purpose: 'test',
      });
      assert.equal(r.ok, true);
      // the value was injected (echo expanded it) but is scrubbed in the result
      assert.equal(r.stdout.trim(), 'out=***SHARED_DEMO_TOKEN***');
      assert.ok(!r.stdout.includes('s3cr3t-value-xyz'));
      assert.equal(r.secrets_denied, undefined);
      assert.equal(r.secrets_missing, undefined);
    });

    await it('reports a scope-denied secret and does not inject it', async () => {
      setStorage(fakeStorage({ ORACLE_DEMO_TOKEN: 'should-never-be-read' }));
      const r = await bashRun({
        command: 'echo "v=[$ORACLE_DEMO_TOKEN]"',
        cwd: process.cwd(),
        secrets: ['ORACLE_DEMO_TOKEN'],
        purpose: 'test',
      });
      assert.deepEqual(r.secrets_denied, ['ORACLE_DEMO_TOKEN']);
      assert.equal(r.secrets_missing, undefined);
      assert.equal(r.stdout.trim(), 'v=[]');   // env var unset → empty expansion
    });

    await it('reports a missing secret', async () => {
      setStorage(fakeStorage({}));
      const r = await bashRun({
        command: 'echo hi',
        cwd: process.cwd(),
        secrets: ['SHARED_ABSENT_TOKEN'],
        purpose: 'test',
      });
      assert.deepEqual(r.secrets_missing, ['SHARED_ABSENT_TOKEN']);
      assert.equal(r.secrets_denied, undefined);
      assert.equal(r.stdout.trim(), 'hi');
    });

    await it('no secrets requested — behaves exactly as before', async () => {
      setStorage(fakeStorage({}));
      const r = await bashRun({ command: 'echo plain', cwd: process.cwd() });
      assert.equal(r.ok, true);
      assert.equal(r.stdout.trim(), 'plain');
      assert.equal(r.secrets_denied, undefined);
      assert.equal(r.secrets_missing, undefined);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `bashRun`'s `BashRunOpts` does not accept `secrets`/`purpose`, so `tsx` aborts with a type error (or, if the typecheck is lax at runtime, the `secrets_denied`/`secrets_missing` assertions fail because those fields are never populated).

- [ ] **Step 3: Write minimal implementation**

In `src/system/exec-tools.ts`:

**3a.** Add two imports below the existing import block (after `import { logAudit } from '../db';`):

```ts
import { buildSubprocessEnv } from '../broker/subprocessSecrets';
import { scrubOutput } from '../broker/scrubber';
```

**3b.** Replace the `BashRunOpts` interface (currently lines 64-69) with:

```ts
export interface BashRunOpts {
  command:     string;
  cwd?:        string;
  timeout_ms?: number;
  agentId?:    string;
  /** Broker secret names to inject as env vars for this command, scoped to the agent. */
  secrets?:    string[];
  /** Reason the secrets are needed — recorded in the broker audit log. */
  purpose?:    string;
}
```

**3c.** Replace the `BashRunResult` interface (currently lines 71-81) with:

```ts
export interface BashRunResult {
  ok:          boolean;
  exit_code:   number | null;
  signal:      string | null;
  stdout:      string;
  stderr:      string;
  duration_ms: number;
  truncated:   boolean;
  command:     string;
  cwd:         string;
  /** Requested broker secrets the agent is not scoped to. Present only when non-empty. */
  secrets_denied?:  string[];
  /** Requested broker secrets absent from the broker. Present only when non-empty. */
  secrets_missing?: string[];
}
```

**3d.** Replace the entire `bashRun` function body (currently lines 83-160) with the version below. The changes vs. the original: resolve the subprocess secrets after the FS-boundary check; spawn with the merged env; scrub stdout/stderr through `scrubOutput` before capping; attach `secrets_denied`/`secrets_missing` to every resolved result.

```ts
export async function bashRun(opts: BashRunOpts): Promise<BashRunResult> {
  const command = opts.command;
  const cwd = path.resolve(opts.cwd?.trim() || config.exec.defaultCwd);
  const timeoutMs = Math.min(opts.timeout_ms ?? config.exec.timeoutMs, config.exec.timeoutMs * 2);
  const start = Date.now();

  const denied = isDeniedCommand(command);
  if (denied) {
    logger.warn('exec.bash_run: denied', { agentId: opts.agentId, pattern: denied });
    logAudit('exec_denied', 'exec', undefined, { tool: 'bash_run', pattern: denied, command: command.slice(0, 200), agentId: opts.agentId });
    return {
      ok: false, exit_code: null, signal: null,
      stdout: '', stderr: `Refused: command matched hard-deny pattern '${denied}'.`,
      duration_ms: 0, truncated: false, command, cwd,
    };
  }
  checkFsBoundary(cwd);

  // Resolve any declared broker secrets, scoped to the calling agent, and
  // merge them onto the scrubbed base env. `sub.resolved` is the name→value
  // map used to scrub those values back out of the child's output.
  const sub = await buildSubprocessEnv(
    opts.agentId ?? null,
    opts.secrets,
    opts.purpose?.trim() || 'bash_run',
    buildChildEnv(),
  );
  const secretsMeta: Pick<BashRunResult, 'secrets_denied' | 'secrets_missing'> = {};
  if (sub.denied.length)  secretsMeta.secrets_denied  = sub.denied;
  if (sub.missing.length) secretsMeta.secrets_missing = sub.missing;

  return new Promise<BashRunResult>(resolve => {
    const child = spawn('bash', ['-lc', command], {
      cwd,
      env: sub.env,
    });

    let stdout = '';
    let stderr = '';
    let truncated = false;
    const limit = config.exec.outputMaxBytes;

    const append = (which: 'out' | 'err', data: string): void => {
      if (which === 'out') stdout += data; else stderr += data;
      if (Buffer.byteLength(stdout, 'utf8') + Buffer.byteLength(stderr, 'utf8') > limit) {
        truncated = true;
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
      }
    };
    child.stdout.on('data', d => append('out', d.toString('utf8')));
    child.stderr.on('data', d => append('err', d.toString('utf8')));

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);

    child.on('error', err => {
      clearTimeout(timer);
      const duration_ms = Date.now() - start;
      logAudit('exec_run', 'exec', undefined, { tool: 'bash_run', command: command.slice(0, 200), error: err.message, duration_ms, agentId: opts.agentId });
      resolve({
        ok: false, exit_code: null, signal: null,
        stdout: scrubOutput(stdout, sub.resolved).scrubbed,
        stderr: scrubOutput(stderr + '\n' + err.message, sub.resolved).scrubbed,
        duration_ms, truncated, command, cwd,
        ...secretsMeta,
      });
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const duration_ms = Date.now() - start;
      // Scrub secret values BEFORE capping so a value split by truncation
      // cannot survive the redaction pass.
      const cappedOut = capBytes(scrubOutput(stdout, sub.resolved).scrubbed, Math.floor(limit / 2));
      const cappedErr = capBytes(scrubOutput(stderr, sub.resolved).scrubbed, Math.floor(limit / 2));
      const result: BashRunResult = {
        ok:          code === 0,
        exit_code:   code,
        signal:      signal ?? null,
        stdout:      cappedOut.text,
        stderr:      cappedErr.text,
        duration_ms,
        truncated:   truncated || cappedOut.truncated || cappedErr.truncated,
        command,
        cwd,
        ...secretsMeta,
      };
      logAudit('exec_run', 'exec', undefined, {
        tool: 'bash_run', command: command.slice(0, 200), cwd, exit_code: code, signal,
        duration_ms, truncated: result.truncated, agentId: opts.agentId,
      });
      resolve(result);
    });
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all four `bash_run — broker secret injection` tests show `✓`.

- [ ] **Step 5: Verify the pre-existing `registry.ts` error is gone**

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `47` (down from the 48-error baseline).

Run: `npx tsc --noEmit 2>&1 | grep 'registry.ts(632'`
Expected: no output — the `TS2353 'secrets' does not exist in type 'BashRunOpts'` error is resolved. No new error may appear in `src/system/exec-tools.ts` or `src/broker/subprocessSecrets.ts`.

- [ ] **Step 6: Commit**

```bash
git add -f src/system/exec-tools.ts tests/broker/run-all.ts
git commit -m "feat(broker): bash_run injects + scrubs agent-scoped broker secrets"
```

---

## Task 3: `bashRunShape` declares the `secrets` + `purpose` arguments

**Files:**
- Modify: `src/tools/schemas.ts:103-107`
- Test: `tests/broker/run-all.ts`

This task opens the LLM-facing path: until `bashRunShape` declares the fields, the model cannot pass `secrets`/`purpose` to the `bash_run` tool (the `registry.ts` handler already forwards them).

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { bashRunSchema } from '../../src/tools/schemas';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('bash_run schema — secrets & purpose', async () => {
    await it('accepts secrets and purpose', () => {
      const r = bashRunSchema.parse({
        command: 'echo hi', secrets: ['SHARED_GH_TOKEN'], purpose: 'deploy',
      });
      assert.deepEqual(r.secrets, ['SHARED_GH_TOKEN']);
      assert.equal(r.purpose, 'deploy');
    });

    await it('secrets and purpose are optional', () => {
      const r = bashRunSchema.parse({ command: 'echo hi' });
      assert.equal(r.secrets, undefined);
      assert.equal(r.purpose, undefined);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `bashRunSchema.parse({... secrets, purpose})` strips the undeclared keys, so `r.secrets` is `undefined` and the first test's `assert.deepEqual(r.secrets, ['SHARED_GH_TOKEN'])` fails.

- [ ] **Step 3: Write minimal implementation**

In `src/tools/schemas.ts`, replace the `bashRunShape` declaration (currently lines 103-107):

```ts
export const bashRunShape = {
  command:    z.string().describe('Full shell command (bash -lc).'),
  cwd:        z.string().optional(),
  timeout_ms: z.number().int().optional(),
  secrets:    z.array(z.string()).optional()
    .describe('Broker secret names to inject as environment variables for this command, scoped to you. Values are placed directly into the child process and never shown to you; command output is scrubbed of them.'),
  purpose:    z.string().optional()
    .describe('Short reason the secrets are needed — recorded in the broker audit log.'),
};
```

(The `bashRunSchema = z.object(bashRunShape)` line directly below is unchanged.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — both `bash_run schema — secrets & purpose` tests show `✓`.

- [ ] **Step 5: Full regression check**

Run: `npm run test:broker`
Expected: `Broker tests: N passed, 0 failed` — N is the Phase 1 count (60) plus the suites added here (3 + 4 + 2 = 9), i.e. **69 passed, 0 failed**.

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `47` — unchanged from Task 2. Adding optional fields to `bashRunShape` introduces no new error (the `bash_run` handler args are `any`).

- [ ] **Step 6: Commit**

```bash
git add -f src/tools/schemas.ts tests/broker/run-all.ts
git commit -m "feat(broker): bash_run tool schema declares secrets + purpose args"
```

---

## Phase 2 Done — Definition

After Task 3: `bash_run` is a complete broker-secret consumer. An agent can pass `secrets: ["SHARED_GH_TOKEN"]` to `bash_run`; the broker resolves it scoped to that agent, injects it into the child process env, and scrubs the value from the returned stdout/stderr. Denied/missing names are surfaced as `secrets_denied`/`secrets_missing`. `npm run test:broker` is green (69 tests); `npx tsc --noEmit` is at 47 errors (one fewer than the pre-existing 48 baseline — `registry.ts:632` resolved). `subprocessSecrets.ts` is ready for Phase 5 (MCP + skill spawns) to reuse.

## Self-Review

- **Spec coverage (Phase 2 scope):** Component 2 subprocess adapter — `buildSubprocessEnv` (Task 1) ✓; `bash_run` onto the unified adapter (Task 2) ✓; output scrubbed via the existing `scrubber` (Task 2, `scrubOutput` before `capBytes`) ✓; `curl` covered automatically (it is an ordinary command inside `bash_run` — no separate path, per spec) ✓; LLM can declare the need (Task 3, `bashRunShape`) ✓. MCP + skill-script spawns are explicitly Phase 5. The spec's "dedupe `lookupAgentNameForBroker`" item is void — that function does not exist on `main` (see Reality check).
- **Placeholders:** none — every step has complete code and an exact command.
- **Type consistency:** `SubprocessSecrets` defined in Task 1 (`env`/`resolved`/`denied`/`missing`) and consumed unchanged in Task 2 (`sub.env`, `sub.resolved`, `sub.denied`, `sub.missing`). `BashRunOpts.secrets`/`.purpose` (Task 2) match the `bashRunShape` keys (Task 3) and the `registry.ts` handler's existing `args.secrets`/`args.purpose` forwarding. `buildSubprocessEnv` signature `(agentId, names, purpose, baseEnv)` is called with exactly those in Task 2.
- **Verification gate:** broker tests green + `tsc` error count 48→47 with the sole delta being `registry.ts(632)` — a precise, regression-proof gate given the pre-existing broken baseline.
