# Broker Secret Injection — Phase 5: Skill-Script Subprocess Injection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring the `run_skill_script` execution path onto the broker subprocess adapter — skill scripts can have agent-scoped broker secrets injected into their process environment, with values scrubbed from the returned output.

**Architecture:** `skill-runner.ts`'s `runSkillScript` is structurally a clone of Phase 2's `bash_run` (its own header says it "mirrors the behaviour from `exec-tools.ts`"). This phase applies the identical Phase 2 treatment: resolve declared broker secrets through the `buildSubprocessEnv` adapter, spawn the script with the merged env, and run stdout/stderr through `scrubOutput`. The `run_skill_script` tool gains `secrets`/`purpose` arguments.

**Tech Stack:** TypeScript, Node `child_process.spawn`, the in-house broker test runner (`tests/broker/run-all.ts`, run via `npm run test:broker`).

**Spec:** `docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md` (rev 3), Component 2 (subprocess adapter) — the "skill scripts use the same helper" item.

---

## Reality check & scope decisions (read before starting)

The spec's Phase 5 names three items. Two are dropped after verification against the current `main`; this plan delivers the third.

- **`mcpSpawner` re-route — dropped.** `src/mcp/mcpSpawner.ts` is **already broker-integrated**: it mints an `nc-supervisor` HMAC token and resolves secrets via the broker's HTTP API (`POST /api/broker/agent/inject`), then spawns with `env: { ...process.env, ...injected }`. This is a deliberate, documented "supervisor is the sole identity the broker talks to" design. Re-routing it onto the in-process `buildSubprocessEnv` would change the identity and scoping model (MCP-name-scoped, token-authenticated HTTP → agentId-scoped in-process resolution) — a rewrite, which the spec's own Non-goals explicitly forbid ("Not rewriting MCP injection — it works"). `mcpSpawner` is left untouched.
- **`no-restricted-syntax` ESLint guard — dropped.** The repo has **no ESLint configuration and no `lint` script** at all (`tsc --noEmit` is the project's stated correctness gate per `CLAUDE.md`). Standing up an entire ESLint toolchain to host a single `process.env`-assignment rule is disproportionate scaffolding, and that rule guards the in-process `ctx.secrets` design from Phase 3 — which was deferred (no consumer). If an ESLint setup is adopted project-wide later, the rule belongs in that effort.
- **Skill-script injection — delivered here.** `src/system/skill-runner.ts`'s `runSkillScript` spawns skill-bundled scripts and currently has no broker awareness. It is the genuine unaddressed subprocess consumer. This plan gives it the same `secrets[]` capability `bash_run` received in Phase 2.

## Pre-existing baseline (the worktree is NOT tsc-clean)

`main` carries pre-existing `tsc` errors from unrelated half-merged work; after Phases 2 & 4 the count is **47**. Relevant per-file baseline: `src/system/skill-runner.ts` = 0 errors, `src/tools/schemas.ts` = 0, `src/tools/registry.ts` = 6.

- **Verification gate for this plan:** `npm run test:broker` stays green; `npx tsc --noEmit` total error count stays at **exactly 47** — this phase adds zero errors. `skill-runner.ts` and `schemas.ts` stay tsc-clean; `registry.ts` stays at 6.
- The untracked `src/system/notification-events.ts` stays uncommitted. `git add -f` only the exact files each task touches.

---

## File Structure

| File | Responsibility | Change |
|---|---|---|
| `src/system/skill-runner.ts` | `runSkillScript` resolves declared broker secrets via the adapter, injects them into the skill-script child env, scrubs them from output | **Modify** |
| `src/tools/schemas.ts` | `runSkillScriptShape` declares the `secrets` + `purpose` LLM-facing arguments | **Modify** |
| `src/tools/registry.ts` | the `run_skill_script` tool handler forwards `secrets`/`purpose` to `runSkillScript` | **Modify** |
| `tests/broker/run-all.ts` | `runSkillScript` integration tests + schema test | **Modify** |

**Key facts (verified against the codebase):**
- `buildSubprocessEnv(agentId, names, purpose, baseEnv)` (`src/broker/subprocessSecrets.ts`, built in Phase 2) → `Promise<{ env, resolved, denied, missing }>`. Empty/undefined `names` is a no-op fast path returning `baseEnv` by reference.
- `scrubOutput(output, secrets)` (`src/broker/scrubber.ts`) → `{ scrubbed, triggered }`.
- `runSkillScript` (`src/system/skill-runner.ts`) builds its child env via `buildChildEnv(extra?)` and spawns with `shell: false`. It has a stdin-size early return, an `on('error')` handler, and an `on('close')` handler that caps output. It is the only caller-facing function; the `run_skill_script` tool (`registry.ts:1196`) is its sole caller.
- The `run_skill_script` tool handler's `args` are effectively `any` at the call site (the `tools: ToolDef[]` array widens `z.infer`), so adding fields to `runSkillScriptShape` plus forwarding `args.secrets`/`args.purpose` needs no other change.
- The broker test runner already imports `fs`, `os`, `path`, `setStorage`, and `type SecretStorage`. `runSkillScript` does **no** FS-boundary check, so a real temp-script integration test is safe. New suites are inserted immediately before the `// ── Result summary ──` block; each suite re-declares its own `fakeStorage`.
- `skill-runner.ts` can be imported by the broker test runner without crashing (it imports only `config`, `logger`, `logAudit` — no transitive missing modules).

---

## Task 1: `runSkillScript` resolves, injects, and scrubs broker secrets

**Files:**
- Modify: `src/system/skill-runner.ts` (`RunSkillScriptOpts`, `RunSkillScriptResult`, `runSkillScript`)
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { runSkillScript } from '../../src/system/skill-runner';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('runSkillScript — broker secret injection', async () => {
    const fakeStorage = (secrets: Record<string, string>): SecretStorage => ({
      async list() {
        return Object.keys(secrets).map((name) => ({
          name, tags: [], notes: '', createdAt: '', updatedAt: '',
        }));
      },
      async getValue(name) { return name in secrets ? secrets[name] : null; },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-skill-'));
    const scriptPath = path.join(tmpDir, 'echo-secret.sh');
    fs.writeFileSync(scriptPath, 'echo "out=$SHARED_DEMO_TOKEN"\n');

    await it('injects a resolved secret into the skill-script env and scrubs it from stdout', async () => {
      setStorage(fakeStorage({ SHARED_DEMO_TOKEN: 's3cr3t-skill-xyz' }));
      const r = await runSkillScript({
        skillName: 'test-skill',
        scriptPath,
        secrets: ['SHARED_DEMO_TOKEN'],
        purpose: 'test',
      });
      assert.equal(r.ok, true);
      assert.equal(r.stdout.trim(), 'out=***SHARED_DEMO_TOKEN***');
      assert.ok(!r.stdout.includes('s3cr3t-skill-xyz'));
      assert.equal(r.secrets_denied, undefined);
      assert.equal(r.secrets_missing, undefined);
    });

    await it('reports scope-denied and missing secrets without injecting them', async () => {
      setStorage(fakeStorage({ ORACLE_DEMO_TOKEN: 'should-never-be-read' }));
      const r = await runSkillScript({
        skillName: 'test-skill',
        scriptPath,
        secrets: ['ORACLE_DEMO_TOKEN', 'SHARED_ABSENT_TOKEN'],
        purpose: 'test',
      });
      assert.deepEqual(r.secrets_denied, ['ORACLE_DEMO_TOKEN']);
      assert.deepEqual(r.secrets_missing, ['SHARED_ABSENT_TOKEN']);
    });

    await it('no secrets requested — behaves exactly as before', async () => {
      setStorage(fakeStorage({}));
      const r = await runSkillScript({ skillName: 'test-skill', scriptPath });
      assert.equal(r.ok, true);
      assert.equal(r.secrets_denied, undefined);
      assert.equal(r.secrets_missing, undefined);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `RunSkillScriptOpts` does not accept `secrets`/`purpose` (type error), or the `secrets_denied`/`secrets_missing` assertions fail because those fields are never populated.

- [ ] **Step 3: Write minimal implementation**

In `src/system/skill-runner.ts`:

**3a.** Add two imports below the existing import block (after `import { logAudit } from '../db';`):

```ts
import { buildSubprocessEnv } from '../broker/subprocessSecrets';
import { scrubOutput } from '../broker/scrubber';
```

**3b.** Replace the `RunSkillScriptOpts` interface with (adds the last two fields):

```ts
export interface RunSkillScriptOpts {
  skillName:   string;
  scriptPath:  string;          // absolute path, already validated by skill-loader
  args?:       string[];
  stdin?:      string;
  cwd?:        string;
  timeout_ms?: number;
  agentId?:    string | null;
  /** Broker secret names to inject as env vars for this script, scoped to the agent. */
  secrets?:    string[];
  /** Reason the secrets are needed — recorded in the broker audit log. */
  purpose?:    string;
}
```

**3c.** Replace the `RunSkillScriptResult` interface with (adds the last two optional fields):

```ts
export interface RunSkillScriptResult {
  ok:          boolean;
  exit_code:   number | null;
  signal:      string | null;
  stdout:      string;
  stderr:      string;
  duration_ms: number;
  truncated:   boolean;
  interpreter: string;
  /** Requested broker secrets the agent is not scoped to. Present only when non-empty. */
  secrets_denied?:  string[];
  /** Requested broker secrets absent from the broker. Present only when non-empty. */
  secrets_missing?: string[];
}
```

**3d.** In `runSkillScript`, resolve the subprocess secrets after the stdin-size early-return and before the `return new Promise(...)`. Insert this block immediately after the closing `}` of the `if (opts.stdin && Buffer.byteLength(...) > STDIN_MAX_BYTES) { ... }` block:

```ts
  // Resolve any declared broker secrets, scoped to the calling agent, and
  // merge them onto the scrubbed base env. `sub.resolved` is the name→value
  // map used to scrub those values back out of the script's output.
  const sub = await buildSubprocessEnv(
    opts.agentId ?? null,
    opts.secrets,
    opts.purpose?.trim() || `skill:${opts.skillName}`,
    buildChildEnv({ NEUROCLAW_SKILL: opts.skillName }),
  );
  const secretsMeta: Pick<RunSkillScriptResult, 'secrets_denied' | 'secrets_missing'> = {};
  if (sub.denied.length)  secretsMeta.secrets_denied  = sub.denied;
  if (sub.missing.length) secretsMeta.secrets_missing = sub.missing;
```

**3e.** In the `spawn(...)` call inside the `return new Promise(...)`, replace the `env:` line. It currently reads:

```ts
      env: buildChildEnv({ NEUROCLAW_SKILL: opts.skillName }),
```

Replace with:

```ts
      env: sub.env,
```

**3f.** In the `child.on('error', ...)` handler, replace the `resolve({...})` call. It currently reads:

```ts
      resolve({
        ok: false, exit_code: null, signal: null,
        stdout, stderr: stderr + '\n' + err.message,
        duration_ms, truncated, interpreter: command,
      });
```

Replace with (scrub both streams, attach `secretsMeta`):

```ts
      resolve({
        ok: false, exit_code: null, signal: null,
        stdout: scrubOutput(stdout, sub.resolved).scrubbed,
        stderr: scrubOutput(stderr + '\n' + err.message, sub.resolved).scrubbed,
        duration_ms, truncated, interpreter: command,
        ...secretsMeta,
      });
```

**3g.** In the `child.on('close', ...)` handler, replace the two `capBytes(...)` lines and the final `resolve({...})`. They currently read:

```ts
      const cappedOut = capBytes(stdout, Math.floor(limit / 2));
      const cappedErr = capBytes(stderr, Math.floor(limit / 2));
```

...and the `resolve({...})` block below the `logAudit`/`logger.info` calls. Replace the two `capBytes` lines with (scrub BEFORE cap so a value split by truncation cannot survive redaction):

```ts
      const cappedOut = capBytes(scrubOutput(stdout, sub.resolved).scrubbed, Math.floor(limit / 2));
      const cappedErr = capBytes(scrubOutput(stderr, sub.resolved).scrubbed, Math.floor(limit / 2));
```

...and add `...secretsMeta` as the last property of the final `resolve({...})` object (after `interpreter: command,`):

```ts
      resolve({
        ok:          code === 0,
        exit_code:   code,
        signal:      signal ?? null,
        stdout:      cappedOut.text,
        stderr:      cappedErr.text,
        duration_ms,
        truncated:   truncated || cappedOut.truncated || cappedErr.truncated,
        interpreter: command,
        ...secretsMeta,
      });
```

Leave the stdin-too-large early return unchanged (it returns before secret resolution — no `secretsMeta`, which is correct).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all three `runSkillScript — broker secret injection` tests show `✓`.

- [ ] **Step 5: Type check**

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `47` (unchanged).
Run: `npx tsc --noEmit 2>&1 | grep 'skill-runner'`
Expected: no output — `skill-runner.ts` is type-clean.

- [ ] **Step 6: Commit**

```bash
git add -f src/system/skill-runner.ts tests/broker/run-all.ts
git commit -m "feat(broker): skill-script runner injects + scrubs agent-scoped broker secrets"
```

---

## Task 2: `run_skill_script` tool exposes `secrets` + `purpose`

**Files:**
- Modify: `src/tools/schemas.ts:290-298` (`runSkillScriptShape`)
- Modify: `src/tools/registry.ts` (`run_skill_script` handler, ~line 1204)
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { runSkillScriptSchema } from '../../src/tools/schemas';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('run_skill_script schema — secrets & purpose', async () => {
    await it('accepts secrets and purpose', () => {
      const r = runSkillScriptSchema.parse({
        skill_name: 'demo', script: 'go.sh',
        secrets: ['SHARED_GH_TOKEN'], purpose: 'deploy',
      });
      assert.deepEqual(r.secrets, ['SHARED_GH_TOKEN']);
      assert.equal(r.purpose, 'deploy');
    });

    await it('secrets and purpose are optional', () => {
      const r = runSkillScriptSchema.parse({ skill_name: 'demo', script: 'go.sh' });
      assert.equal(r.secrets, undefined);
      assert.equal(r.purpose, undefined);
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `runSkillScriptSchema.parse` strips the undeclared `secrets`/`purpose` keys, so `r.secrets` is `undefined` and the first test's `assert.deepEqual` fails.

- [ ] **Step 3: Write minimal implementation**

**3a.** In `src/tools/schemas.ts`, replace the `runSkillScriptShape` declaration (currently `skill_name`/`script`/`args`/`stdin`/`cwd`/`timeout_ms`) — append the two new fields:

```ts
export const runSkillScriptShape = {
  skill_name: z.string().describe('Name of the skill that owns the script (must already exist; create one with manage_skill first).'),
  script:     z.string().describe('Filename of the script inside that skill\'s scripts/ folder, e.g. "extract.py". Single segment — no path components.'),
  args:       z.array(z.string()).optional().describe('Argv passed to the script. Each element is one CLI argument; no shell interpolation.'),
  stdin:      z.string().optional().describe('Optional input piped to the script\'s stdin (capped at 1 MB).'),
  cwd:        z.string().optional().describe('Working directory for the script. Defaults to the script\'s folder.'),
  timeout_ms: z.number().int().optional().describe('Hard timeout in ms. Capped at 2× EXEC_TIMEOUT_MS.'),
  secrets:    z.array(z.string()).optional()
    .describe('Broker secret names to inject as environment variables for this script, scoped to you. Values are placed directly into the child process and never shown to you; script output is scrubbed of them.'),
  purpose:    z.string().optional()
    .describe('Short reason the secrets are needed — recorded in the broker audit log.'),
};
```

(The `runSkillScriptSchema = z.object(runSkillScriptShape)` line directly below is unchanged.)

**3b.** In `src/tools/registry.ts`, the `run_skill_script` tool handler calls `runSkillScript({ ... })`. Add two properties to that call object, after `agentId: ctx.agentId ?? null,`:

```ts
        secrets:    args.secrets,
        purpose:    args.purpose,
```

So the call becomes:

```ts
      const result = await runSkillScript({
        skillName:  args.skill_name,
        scriptPath,
        args:       args.args,
        stdin:      args.stdin,
        cwd:        args.cwd,
        timeout_ms: args.timeout_ms,
        agentId:    ctx.agentId ?? null,
        secrets:    args.secrets,
        purpose:    args.purpose,
      });
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — both `run_skill_script schema — secrets & purpose` tests show `✓`.

- [ ] **Step 5: Full regression check**

Run: `npm run test:broker`
Expected: `Broker tests: N passed, 0 failed` — N = the count after Phase 4 (75) plus this phase's suites (3 + 2 = 5), i.e. **80 passed, 0 failed**.

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `47` (unchanged).
Run: `npx tsc --noEmit 2>&1 | grep -E 'skill-runner|schemas.ts'`
Expected: no output. Run `npx tsc --noEmit 2>&1 | grep -c 'registry.ts'` — expected `6` (the pre-existing count, unchanged).

- [ ] **Step 6: Commit**

```bash
git add -f src/tools/schemas.ts src/tools/registry.ts tests/broker/run-all.ts
git commit -m "feat(broker): run_skill_script tool exposes secrets + purpose args"
```

---

## Phase 5 Done — Definition

After Task 2: the `run_skill_script` tool is a complete broker-secret consumer. An agent can pass `secrets: ["SHARED_GH_TOKEN"]` to `run_skill_script`; the broker resolves it scoped to that agent, injects it into the skill script's process environment, and scrubs the value from the returned stdout/stderr. Denied/missing names surface as `secrets_denied`/`secrets_missing`. `npm run test:broker` is green (80 tests); `npx tsc --noEmit` is unchanged at 47 errors. With Phase 2 (shell), Phase 4 (discovery + awareness), the pre-existing MCP path, and now skill scripts, every subprocess consumer of the broker is covered; the only remaining consumer class is in-process tools (Phase 3, deferred pending a real consumer).

## Self-Review

- **Spec coverage (Phase 5 scope):** the subprocess adapter is reused for skill-script spawns (Task 1) ✓; the LLM can declare the need via the tool schema (Task 2) ✓; output is scrubbed via the existing `scrubber`, before capping (Task 1, steps 3f/3g) ✓. `mcpSpawner` re-route and the ESLint guard are explicitly dropped with rationale — see Reality check.
- **Placeholders:** none — every step shows the exact code and command.
- **Type consistency:** `RunSkillScriptOpts.secrets`/`.purpose` (Task 1) match the `runSkillScriptShape` keys (Task 2) and the `args.secrets`/`args.purpose` the registry handler forwards. `buildSubprocessEnv(agentId, names, purpose, baseEnv)` and `scrubOutput(output, secrets)` are called with the signatures established in Phase 2. `secretsMeta` uses `Pick<RunSkillScriptResult, ...>` exactly as Phase 2's `bash_run` uses `Pick<BashRunResult, ...>`.
- **Consistency with Phase 2:** this is a deliberate mirror of the Phase 2 `bash_run` work (`exec-tools.ts`) — same adapter, same scrub-before-cap ordering, same `secretsMeta` sparse-property pattern, same result-field names — so the two subprocess consumers behave identically.
- **Verification gate:** broker tests green + `tsc` flat at 47 + `registry.ts` flat at 6 — a precise gate against the pre-existing broken baseline.
