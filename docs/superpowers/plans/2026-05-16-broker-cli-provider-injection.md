# Broker Secret Injection — CLI Providers (Codex / Claude / Gemini) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make CLI-backed agents (`provider='codex'|'gemini'|'claude'` running the external `codex`/`gemini`/`claude` binaries) resolve broker secrets — the agent's full scoped set is injected into the CLI subprocess environment, and secret values are scrubbed from the streamed output.

**Architecture:** A CLI-backed agent's entire turn *is* an external-binary subprocess (`src/providers/{codex,gemini,claude}-cli.ts`), spawned by NeuroClaw. Unlike `bash_run`/`run_skill_script` (which name secrets per call), a CLI agent has no per-call tool argument — so it gets its **full broker identity**: every secret it is scoped to is injected into the child env. A new `buildAgentScopedEnv` helper resolves "all scoped secrets" via the Phase 1 core; a new `createStreamScrubber` redacts secret values from the providers' *streamed* output (needed because `claude-cli` yields character-level deltas, so per-chunk scrubbing would miss a value split across a chunk boundary).

**Tech Stack:** TypeScript, Node `child_process`, async generators, the in-house broker test runner (`tests/broker/run-all.ts`, `npm run test:broker`).

**Spec:** `docs/superpowers/specs/2026-05-15-agent-broker-secret-injection-design.md` (rev 3) — Component 2 (subprocess adapter) extended to the CLI-provider subprocess class.

---

## Context (read before starting)

The broker secret-injection initiative wired the broker into `bash_run`, `run_skill_script`, MCP spawns, and discovery (Phases 2/4/5, on `main`). The three CLI providers are the remaining subprocess consumers — each spawns an external coding-agent binary with **no broker awareness**:

- `src/providers/codex-cli.ts` — `runQuery` async generator; `spawn(cmd, args, { env: buildChildEnv() })` (codex's `buildChildEnv()` = `{...process.env}` minus `OPENAI_API_KEY`). Yields whole `agent_message` texts and `\n[type] content\n` item summaries.
- `src/providers/claude-cli.ts` — `runQuery` async generator using the `@anthropic-ai/claude-agent-sdk` `query()`; the child env is the `env:` option (`buildChildEnv()` = `{...process.env}` minus `ANTHROPIC_API_KEY`). Yields **character-level `text_delta` chunks**.
- `src/providers/gemini-cli.ts` — `runQuery` async generator; `spawn(cmd, args, { cwd, env: process.env })` (raw `process.env`, no wrapper). Yields whole assistant-message texts.

All three options interfaces already carry `agentId?: string | null`.

**Design decisions (made during planning):**
- **Inject the agent's full scoped secret set**, not a per-call list — a CLI agent has no per-call tool arg. `listAccessible(agentId)` → names → `buildSubprocessEnv`. The broker has already scope-decided what the agent may access; injecting it = making "may access" into "has in env", the same model `mcpSpawner` uses for MCP servers.
- **One streaming scrubber for all three providers.** `codex`/`gemini` yield whole messages (a simple per-chunk scrub would suffice) but `claude` yields char-level deltas (it would not). A single `createStreamScrubber` with a tail-buffer handles all three uniformly and correctly.
- **`buildChildEnv` sensitive-key stripping is out of scope.** All three CLI providers already pass most of `process.env` to the child (codex/claude strip only their own provider key; gemini strips nothing). Broadly hardening which NeuroClaw env vars reach CLI subprocesses is a separate, pre-existing concern affecting all three equally — not this plan. Each provider keeps its existing base env; this plan only *adds* broker secrets onto it and routes it through the adapter.

## Pre-existing baseline

The worktree is off `main` (`2c3acb5`): `npm run test:broker` = **80 passed**, `npx tsc --noEmit` = **0 errors** (clean).

- **Verification gate:** `npm run test:broker` stays green and grows by the new suites; `npx tsc --noEmit` stays at **0 errors**.

---

## File Structure

| File | Responsibility | Change |
|---|---|---|
| `src/broker/subprocessSecrets.ts` | add `buildAgentScopedEnv` — resolve an agent's *entire* scoped secret set into a child-process env | **Modify** |
| `src/broker/scrubber.ts` | add `createStreamScrubber` — stateful, chunk-boundary-safe redaction for streamed output | **Modify** |
| `src/providers/codex-cli.ts` | `runQuery` injects scoped secrets into the codex subprocess env; scrubs streamed output | **Modify** |
| `src/providers/claude-cli.ts` | `runQuery` injects scoped secrets into the Claude Agent SDK child env; scrubs streamed deltas | **Modify** |
| `src/providers/gemini-cli.ts` | `runQuery` injects scoped secrets into the gemini subprocess env; scrubs streamed output | **Modify** |
| `tests/broker/run-all.ts` | tests for `buildAgentScopedEnv` and `createStreamScrubber` | **Modify** |

**Key facts (verified):**
- `subprocessSecrets.ts` exports `buildSubprocessEnv(agentId, names, purpose, baseEnv)` → `Promise<SubprocessSecrets>` = `{ env, resolved, denied, missing }`, and imports `resolveEnvBundle` from `./agentSecrets`.
- `agentSecrets.ts` exports `listAccessible(agentId: string | null): Promise<SecretMeta[]>` (`SecretMeta` has `.name`), degraded-safe (returns `[]` on storage error).
- `scrubber.ts` exports `scrubOutput(output, secrets): { scrubbed, triggered }` — replaces each secret value and its base64/base64url/url-encoded/hex encodings with `***<NAME>***`.
- The broker test runner already imports `setStorage` + `type SecretStorage` and `scrubOutput`. New suites go before the `// ── Result summary ──` block; each suite re-declares its own `fakeStorage`.
- The three CLI providers cannot be unit-tested in the broker runner (they spawn external `codex`/`claude`/`gemini` binaries that aren't installed/authed in CI). Tasks 3-5 are therefore verified by `tsc` + the fact that they only compose the two helpers proven in Tasks 1-2. This is a deliberate, honest test boundary — the resolution and scrubbing logic *is* unit-tested; the provider edits are wiring.

---

## Task 1: `buildAgentScopedEnv` — resolve an agent's full scoped secret set

**Files:**
- Modify: `src/broker/subprocessSecrets.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { buildAgentScopedEnv } from '../../src/broker/subprocessSecrets';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('subprocessSecrets — buildAgentScopedEnv', async () => {
    const fakeStorage = (secrets: Record<string, string>): SecretStorage => ({
      async list() {
        return Object.keys(secrets).map((name) => ({
          name, tags: [], notes: '', createdAt: '', updatedAt: '',
        }));
      },
      async getValue(name) { return name in secrets ? secrets[name] : null; },
      async create() {}, async update() {}, async delete() {}, async rotate() {},
    });

    await it('merges every SHARED/NEUROCLAW secret onto the base env for a null agent', async () => {
      setStorage(fakeStorage({
        SHARED_GH_TOKEN: 'gh', NEUROCLAW_DEMO_KEY: 'demo', LIESE_N8N_KEY: 'liese',
      }));
      const r = await buildAgentScopedEnv(null, 'codex-cli', { PATH: '/usr/bin' });
      assert.equal(r.env.PATH, '/usr/bin');
      assert.equal(r.env.SHARED_GH_TOKEN, 'gh');
      assert.equal(r.env.NEUROCLAW_DEMO_KEY, 'demo');
      assert.equal(r.env.LIESE_N8N_KEY, undefined);      // not in scope for a null agent
      assert.deepEqual(
        Object.keys(r.resolved).sort(), ['NEUROCLAW_DEMO_KEY', 'SHARED_GH_TOKEN']);
    });

    await it('returns the base env untouched when the agent has no scoped secrets', async () => {
      setStorage(fakeStorage({}));
      const base = { PATH: '/usr/bin' };
      const r = await buildAgentScopedEnv(null, 'codex-cli', base);
      assert.equal(r.env, base);                          // same reference — no-op fast path
      assert.deepEqual(r.resolved, {});
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `buildAgentScopedEnv` is not exported from `subprocessSecrets.ts`.

- [ ] **Step 3: Write minimal implementation**

In `src/broker/subprocessSecrets.ts`, change the import line:

```ts
import { resolveEnvBundle } from './agentSecrets';
```

to:

```ts
import { resolveEnvBundle, listAccessible } from './agentSecrets';
```

Then append this function to the end of the file:

```ts
/**
 * Resolve EVERY broker secret the agent is scoped to and merge the values onto
 * `baseEnv`. For a subprocess consumer whose whole turn is the child process
 * (a CLI-backed agent) — it receives its full broker identity as environment,
 * rather than naming individual secrets per call. `resolved` is the name→value
 * map for output scrubbing. An agent scoped to nothing is the no-op fast path.
 */
export async function buildAgentScopedEnv(
  agentId: string | null,
  purpose: string,
  baseEnv: Record<string, string | undefined>,
): Promise<SubprocessSecrets> {
  const metas = await listAccessible(agentId);
  return buildSubprocessEnv(agentId, metas.map((m) => m.name), purpose, baseEnv);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — both `subprocessSecrets — buildAgentScopedEnv` tests show `✓`.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/subprocessSecrets.ts tests/broker/run-all.ts
git commit -m "feat(broker): buildAgentScopedEnv — resolve an agent's full scoped secret set"
```

---

## Task 2: `createStreamScrubber` — chunk-boundary-safe streamed redaction

**Files:**
- Modify: `src/broker/scrubber.ts`
- Test: `tests/broker/run-all.ts`

- [ ] **Step 1: Write the failing test**

Add this import alongside the existing imports at the top of `tests/broker/run-all.ts`:

```ts
import { createStreamScrubber } from '../../src/broker/scrubber';
```

Add this suite immediately before the `// ── Result summary ──` block:

```ts
  await suite('scrubber — createStreamScrubber', async () => {
    await it('scrubs a secret value contained within a single chunk', () => {
      const s = createStreamScrubber({ SHARED_TOK: 's3cr3t-value' });
      const out = s.push('before s3cr3t-value after') + s.flush();
      assert.ok(out.includes('***SHARED_TOK***'));
      assert.ok(!out.includes('s3cr3t-value'));
      assert.equal(out, 'before ***SHARED_TOK*** after');
    });

    await it('scrubs a secret value split across two chunks', () => {
      const s = createStreamScrubber({ SHARED_TOK: 's3cr3t-value' });
      let out = s.push('start s3cr');     // first half of the secret
      out += s.push('3t-value end');      // second half arrives next chunk
      out += s.flush();
      assert.ok(!out.includes('s3cr3t-value'), 'raw secret must not survive a split');
      assert.ok(out.includes('***SHARED_TOK***'));
      assert.equal(out, 'start ***SHARED_TOK*** end');
    });

    await it('passes output through unchanged when there are no secrets', () => {
      const s = createStreamScrubber({});
      assert.equal(s.push('hello '), 'hello ');
      assert.equal(s.push('world'), 'world');
      assert.equal(s.flush(), '');
    });

    await it('flush emits the held-back tail', () => {
      const s = createStreamScrubber({ SHARED_TOK: 'abc' });
      const emitted = s.push('xy');       // shorter than the holdback — all retained
      assert.equal(emitted, '');
      assert.equal(s.flush(), 'xy');
    });
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:broker`
Expected: FAIL — `createStreamScrubber` is not exported from `scrubber.ts`.

- [ ] **Step 3: Write minimal implementation**

Append to `src/broker/scrubber.ts`:

```ts
/**
 * Stateful, chunk-boundary-safe wrapper around `scrubOutput` for streamed
 * output. A secret value split across two stream chunks would slip past a
 * naive per-chunk scrub; this holds back a tail long enough to catch any
 * secret (in any supported encoding) that straddles a boundary.
 */
export interface StreamScrubber {
  /** Feed a chunk; returns the safe-to-emit portion (may be ''). */
  push(chunk: string): string;
  /** Call once when the stream ends; returns the scrubbed remainder. */
  flush(): string;
}

export function createStreamScrubber(secrets: Record<string, string>): StreamScrubber {
  const values = Object.values(secrets).filter(Boolean);
  // Hold back enough trailing text to contain any secret straddling a chunk
  // boundary. 3x the longest value is a safe ceiling across the encodings
  // scrubOutput handles (hex = 2x, base64 ≈ 1.34x, url-encoding ≤ 3x).
  const holdback = values.length === 0
    ? 0
    : Math.max(...values.map((v) => v.length)) * 3;
  let buffer = '';

  return {
    push(chunk: string): string {
      if (holdback === 0) return chunk;            // no secrets — passthrough
      buffer += chunk;
      const scrubbed = scrubOutput(buffer, secrets).scrubbed;
      if (scrubbed.length <= holdback) {           // not enough yet — retain all
        buffer = scrubbed;
        return '';
      }
      const emit = scrubbed.slice(0, scrubbed.length - holdback);
      buffer = scrubbed.slice(scrubbed.length - holdback);
      return emit;
    },
    flush(): string {
      const out = holdback === 0 ? buffer : scrubOutput(buffer, secrets).scrubbed;
      buffer = '';
      return out;
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm run test:broker`
Expected: PASS — all four `scrubber — createStreamScrubber` tests show `✓`.

- [ ] **Step 5: Commit**

```bash
git add -f src/broker/scrubber.ts tests/broker/run-all.ts
git commit -m "feat(broker): createStreamScrubber — chunk-boundary-safe streamed redaction"
```

---

## Task 3: `codex-cli` injects scoped secrets + scrubs streamed output

**Files:**
- Modify: `src/providers/codex-cli.ts`

This task wires the two helpers from Tasks 1-2 into the codex provider. It is integration wiring — verified by `tsc` (the resolution + scrubbing logic is already unit-tested).

- [ ] **Step 1: Add the imports**

In `src/providers/codex-cli.ts`, add below the existing imports (after `import { ensureCodexMcpRegistered, syncComposioInCodexConfig } from '../system/codex-config-writer';`):

```ts
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber } from '../broker/scrubber';
```

- [ ] **Step 2: Resolve scoped secrets and build the scrubber before spawn**

In `runQuery`, find the spawn line:

```ts
  const child: ChildProcess = spawn(cmd, args, { env: buildChildEnv() });
```

Replace it with:

```ts
  // Inject the agent's full scoped broker secret set into the codex subprocess
  // env, and prepare a scrubber to redact those values from streamed output.
  const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'codex-cli', buildChildEnv());
  const scrubber = createStreamScrubber(sub.resolved);
  const child: ChildProcess = spawn(cmd, args, { env: sub.env });
```

- [ ] **Step 3: Scrub every yielded chunk**

In `runQuery`, the `for await (const chunkBuf of stdout)` loop yields in two places. Replace:

```ts
          if (it.type === 'agent_message' && typeof it.text === 'string' && it.text) {
            yield it.text;
          }
          // Other item types: tool_call, sandbox_exec, code_change. Surfaced
          // as visible chunks for now so the user sees what the agent did.
          else if (typeof it.title === 'string' || typeof it.text === 'string') {
            const label = it.type ? `[${it.type}] ` : '';
            const content = String(it.title ?? it.text ?? '');
            if (content) yield `\n${label}${content}\n`;
          }
```

with:

```ts
          if (it.type === 'agent_message' && typeof it.text === 'string' && it.text) {
            const safe = scrubber.push(it.text);
            if (safe) yield safe;
          }
          // Other item types: tool_call, sandbox_exec, code_change. Surfaced
          // as visible chunks for now so the user sees what the agent did.
          else if (typeof it.title === 'string' || typeof it.text === 'string') {
            const label = it.type ? `[${it.type}] ` : '';
            const content = String(it.title ?? it.text ?? '');
            if (content) {
              const safe = scrubber.push(`\n${label}${content}\n`);
              if (safe) yield safe;
            }
          }
```

- [ ] **Step 4: Flush the scrubber after the stream ends**

In `runQuery`, immediately after the `for await (const chunkBuf of stdout)` loop closes (the line is `}` ending the `for await`, before `// Wait for child to actually close`), insert:

```ts
    const tail = scrubber.flush();
    if (tail) yield tail;
```

- [ ] **Step 5: Type check**

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `0`.
Run: `npx tsc --noEmit 2>&1 | grep 'codex-cli'`
Expected: no output.

- [ ] **Step 6: Commit**

```bash
git add -f src/providers/codex-cli.ts
git commit -m "feat(broker): codex-cli injects agent-scoped broker secrets + scrubs output"
```

---

## Task 4: `claude-cli` injects scoped secrets + scrubs streamed deltas

**Files:**
- Modify: `src/providers/claude-cli.ts`

`claude-cli` yields character-level `text_delta` chunks, so the stream scrubber is load-bearing here — a per-chunk scrub would miss a secret split across deltas.

- [ ] **Step 1: Add the imports**

In `src/providers/claude-cli.ts`, add below the existing imports (after `import { getAgentById } from '../db';`):

```ts
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber } from '../broker/scrubber';
```

- [ ] **Step 2: Resolve scoped secrets and build the scrubber before `query()`**

In `runQuery`, find the `query({ ... })` call. Immediately before `const iter = query({`, insert:

```ts
    // Inject the agent's full scoped broker secret set into the Claude Agent
    // SDK child env, and prepare a scrubber for the streamed deltas.
    const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'claude-cli', buildChildEnv());
    const scrubber = createStreamScrubber(sub.resolved);
```

Then, in the `query({ options: { ... } })` call, change the `env:` line:

```ts
        env:                       buildChildEnv(),
```

to:

```ts
        env:                       sub.env,
```

- [ ] **Step 3: Scrub every yielded delta + flush after the stream**

In `runQuery`, the `for await (const msg of iter ...)` loop has:

```ts
    for await (const msg of iter as AsyncIterable<SDKMessage>) {
      const chunk = extractTextChunk(msg);
      if (chunk) yield chunk;
```

Replace those three lines with:

```ts
    for await (const msg of iter as AsyncIterable<SDKMessage>) {
      const chunk = extractTextChunk(msg);
      if (chunk) {
        const safe = scrubber.push(chunk);
        if (safe) yield safe;
      }
```

Then, immediately after the `for await` loop's closing `}` (before the closing `}` of the `try` block), insert:

```ts
    const tail = scrubber.flush();
    if (tail) yield tail;
```

- [ ] **Step 4: Type check**

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `0`.
Run: `npx tsc --noEmit 2>&1 | grep 'claude-cli'`
Expected: no output.

- [ ] **Step 5: Commit**

```bash
git add -f src/providers/claude-cli.ts
git commit -m "feat(broker): claude-cli injects agent-scoped broker secrets + scrubs deltas"
```

---

## Task 5: `gemini-cli` injects scoped secrets + scrubs streamed output

**Files:**
- Modify: `src/providers/gemini-cli.ts`

`gemini-cli` currently spawns with raw `env: process.env`. The retrofit routes it through the adapter; `process.env` stays the base env (broad sensitive-key stripping is out of scope — see Context).

- [ ] **Step 1: Add the imports**

In `src/providers/gemini-cli.ts`, add below the existing imports (after `import { ensureGeminiMcpRegistered, syncComposioInGeminiConfig } from '../system/gemini-config-writer';`):

```ts
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { createStreamScrubber } from '../broker/scrubber';
```

- [ ] **Step 2: Resolve scoped secrets and build the scrubber before spawn**

In `runQuery`, find the spawn line:

```ts
  const child: ChildProcess = spawn(cmd, args, { cwd: opts.cwd ?? process.cwd(), env: process.env });
```

Replace it with:

```ts
  // Inject the agent's full scoped broker secret set into the gemini subprocess
  // env, and prepare a scrubber to redact those values from streamed output.
  const sub = await buildAgentScopedEnv(opts.agentId ?? null, 'gemini-cli', process.env);
  const scrubber = createStreamScrubber(sub.resolved);
  const child: ChildProcess = spawn(cmd, args, { cwd: opts.cwd ?? process.cwd(), env: sub.env });
```

- [ ] **Step 3: Scrub every yielded chunk**

In `runQuery` there are three `yield` sites for assistant text. In the main `for await` loop:

```ts
        if (evt.type === 'message' && evt.role === 'assistant') {
          const chunk = extractText(evt);
          if (chunk) {
            textEmitted = true;
            yield chunk;
          }
        }
```

becomes:

```ts
        if (evt.type === 'message' && evt.role === 'assistant') {
          const chunk = extractText(evt);
          if (chunk) {
            textEmitted = true;
            const safe = scrubber.push(chunk);
            if (safe) yield safe;
          }
        }
```

In the trailing `if (buf.trim())` block:

```ts
        if (evt.type === 'message' && evt.role === 'assistant') {
          const chunk = extractText(evt);
          if (chunk) {
            textEmitted = true;
            yield chunk;
          }
        } else if (evt.type === 'result') {
```

becomes:

```ts
        if (evt.type === 'message' && evt.role === 'assistant') {
          const chunk = extractText(evt);
          if (chunk) {
            textEmitted = true;
            const safe = scrubber.push(chunk);
            if (safe) yield safe;
          }
        } else if (evt.type === 'result') {
```

- [ ] **Step 4: Flush the scrubber, and scrub the `finalResponse` fallback**

In `runQuery`, the stream ends with:

```ts
    if (!textEmitted && finalResponse) yield finalResponse;
  } finally {
    clearTimeout(timer);
  }
```

Replace with:

```ts
    if (!textEmitted && finalResponse) {
      const safe = scrubber.push(finalResponse);
      if (safe) yield safe;
    }
    const tail = scrubber.flush();
    if (tail) yield tail;
  } finally {
    clearTimeout(timer);
  }
```

(The `finalResponse` fallback only fires when nothing streamed; pushing it through the scrubber then flushing yields the fully-scrubbed text.)

- [ ] **Step 5: Type check**

Run: `npx tsc --noEmit 2>&1 | grep -c 'error TS'`
Expected: `0`.
Run: `npx tsc --noEmit 2>&1 | grep 'gemini-cli'`
Expected: no output.

- [ ] **Step 6: Full regression check**

Run: `npm run test:broker`
Expected: `Broker tests: 86 passed, 0 failed` — the 80-test baseline plus this plan's 6 new tests (Task 1: 2, Task 2: 4).

- [ ] **Step 7: Commit**

```bash
git add -f src/providers/gemini-cli.ts
git commit -m "feat(broker): gemini-cli injects agent-scoped broker secrets + scrubs output"
```

---

## Done — Definition

After Task 5: a CLI-backed agent (`provider='codex'|'gemini'|'claude'`) running an external binary gets its full scoped broker secret set injected into that subprocess's environment, and secret values are scrubbed (chunk-boundary-safe) from the streamed output before it reaches NeuroClaw's context. `npm run test:broker` is green (86 tests); `npx tsc --noEmit` is clean (0 errors). Combined with the existing `bash_run` / `run_skill_script` / MCP coverage, every subprocess consumer class of the broker is now covered.

**Manual verification (not automatable — needs the real binaries):** with a CLI-backed agent scoped to a broker secret, confirm the secret is present in the subprocess env (e.g. a codex task that reads the env var) and that its value does not appear verbatim in the agent's streamed output.

## Self-Review

- **Spec coverage:** the subprocess adapter (Component 2) is extended to the CLI-provider subprocess class — `buildAgentScopedEnv` (Task 1) resolves the agent's scoped set; all three providers inject it (Tasks 3-5); streamed output is scrubbed via `createStreamScrubber` (Task 2), satisfying the "values never reach NeuroClaw's context" invariant for streamed consumers. The full-scoped-set injection model (vs per-call naming) is the documented design decision — a CLI agent has no per-call tool argument.
- **Placeholders:** none — every step has exact code and an exact command.
- **Type consistency:** `buildAgentScopedEnv(agentId, purpose, baseEnv)` (Task 1) returns `SubprocessSecrets` (`.env`, `.resolved`); Tasks 3-5 use `sub.env` for the spawn and `sub.resolved` for `createStreamScrubber`. `StreamScrubber` (Task 2) exposes `push`/`flush`, used identically in all three providers. `buildSubprocessEnv` is reused unchanged from Phase 2.
- **Test boundary:** Tasks 1-2 (the resolution + scrubbing logic) are fully unit-tested. Tasks 3-5 are integration wiring of those tested helpers into async generators that spawn external binaries — not unit-testable in the broker runner; verified by `tsc` and the helpers' own tests. This is stated explicitly, not hidden.
