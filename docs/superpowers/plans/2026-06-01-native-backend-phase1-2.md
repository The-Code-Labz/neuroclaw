# Native Backend Consolidation — Phase 1 + 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lay the safe foundations of the native-backend migration — a frozen internal event
contract, a Claude-backbone mapper proving it, dead-code cleanup, and a structured provider-error
classifier + jittered backoff integrated at low-risk sites — without touching the live streaming hot
path.

**Architecture:** Two new pure, unit-tested modules (`backend-event.ts`, `provider-error.ts`) plus
small mechanical cleanups. Nothing in this plan changes runtime streaming behavior for any existing
provider; the new code is additive and tested in isolation. The risky structural work (removing the
VoidAI sentinel, rewriting the fallback chain, deleting `chatStreamOpenAI`) is deliberately deferred
to later phases that depend on the OpenAI Agents SDK backbone existing.

**Tech Stack:** TypeScript, Node 20+ native `node:test` (run via `npx tsx --test`), `tsc --noEmit`
as the type gate. No new dependencies.

**Source spec:** `docs/superpowers/specs/2026-06-01-native-backend-consolidation-design.md` (Phases 1–2).

---

## Scope & sequencing notes

- **Phase 1** (Tasks 1–5) and **Phase 2** (Tasks 6–9) are independent and may be done in either order
  (per spec §7 A2). They are presented Phase-1-first for narrative clarity.
- **Task 1 (the frozen contract) must merge before Tasks 2** depends on its type. Within Phase 2,
  Tasks 6–7 must precede Task 8–9.
- **Explicitly OUT of scope here** (later phases): removing the `voidaiPeekState` sentinel,
  consolidating the duplicated fallback sites into one chain, deleting `chatStreamOpenAI`, installing
  `@openai/agents`, the Antigravity sidecar. Doing those now would either be unsafe or premature.

## File structure

| File | Responsibility | Task |
|---|---|---|
| `src/agent/types/backend-event.ts` (create) | The frozen `BackendEvent` union + `bridgeBackendEvent` sink | 1 |
| `src/agent/types/backend-event.test.ts` (create) | Tests for the bridge | 1 |
| `src/providers/claude-events.ts` (create) | Pure `mapClaudeSdkMessage(msg) → BackendEvent \| null` | 2 |
| `src/providers/claude-events.test.ts` (create) | Tests for the mapper | 2 |
| `src/agent/anthropic-auth.ts` (create) | SDK-free Anthropic auth-status (moved out of anthropic-client) | 4 |
| `src/agent/anthropic-client.ts` (modify) | Re-export auth status; lose nothing else | 4 |
| `src/agent/alfred.ts` (modify) | Collapse `chatStreamAnthropic` to a delegation | 5 |
| `src/agent/provider-error.ts` (create) | `classifyProviderError` + `jitteredBackoff` | 6, 7 |
| `src/agent/provider-error.test.ts` (create) | Classifier + backoff tests | 6, 7 |
| `src/agent/alfred.ts` (modify) | `classifyApiError` delegates to classifier; Ollama retry uses backoff | 8, 9 |
| *(deletions)* `*.bak`, `src/providers/voidai-client.ts` | Remove dead weight | 3 |

---

## Task 1: Frozen internal event contract

**Files:**
- Create: `src/agent/types/backend-event.ts`
- Test: `src/agent/types/backend-event.test.ts`

This is the spec's "minimal contract PR" (A1). It defines the single event type every backbone will
normalize into, plus a `bridge` that translates one event into the existing `onChunk`/`onMeta`
callback surface so the contract can be adopted incrementally. It imports `MetaEvent` as a **type-only**
import (erased at compile time — no runtime cycle with `alfred.ts`). It intentionally does **not**
reference Phase 2's `FailoverReason`, keeping the two phases independent.

- [ ] **Step 1: Write the failing test**

Create `src/agent/types/backend-event.test.ts`:

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bridgeBackendEvent, type BackendEvent } from './backend-event';
import type { MetaEvent } from '../alfred';

function makeSink() {
  const chunks: string[] = [];
  const metas: MetaEvent[] = [];
  return {
    chunks, metas,
    sink: {
      onChunk: (c: string) => { chunks.push(c); },
      onMeta:  (e: MetaEvent) => { metas.push(e); },
    },
  };
}

test('text event forwards to onChunk and is non-terminal', async () => {
  const { chunks, sink } = makeSink();
  const terminal = await bridgeBackendEvent({ kind: 'text', delta: 'hello' }, sink);
  assert.equal(terminal, false);
  assert.deepEqual(chunks, ['hello']);
});

test('tool_start maps to mcp_call_start meta', async () => {
  const { metas, sink } = makeSink();
  await bridgeBackendEvent({ kind: 'tool_start', tool: 'fs_read', server: 'neuroclaw' }, sink);
  assert.deepEqual(metas, [{ type: 'mcp_call_start', server: 'neuroclaw', tool: 'fs_read' }]);
});

test('done event is terminal and emits nothing', async () => {
  const { chunks, metas, sink } = makeSink();
  const terminal = await bridgeBackendEvent({ kind: 'done' }, sink);
  assert.equal(terminal, true);
  assert.equal(chunks.length, 0);
  assert.equal(metas.length, 0);
});

test('error event is terminal and emits an error meta', async () => {
  const { metas, sink } = makeSink();
  const ev: BackendEvent = { kind: 'error', message: 'boom', retryable: true };
  const terminal = await bridgeBackendEvent(ev, sink);
  assert.equal(terminal, true);
  assert.deepEqual(metas, [{ type: 'error', error: 'boom' }]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test src/agent/types/backend-event.test.ts`
Expected: FAIL — `Cannot find module './backend-event'`.

- [ ] **Step 3: Write the contract + bridge**

Create `src/agent/types/backend-event.ts`:

```typescript
// The internal backend event contract. Every model backbone (Claude Agent SDK,
// OpenAI Agents SDK, Antigravity sidecar, CLI relays) normalizes its native
// stream into this single discriminated union. Downstream consumers (SSE, CLI)
// read ONLY this type.
//
// Contract (enforced by convention + the bridge below):
//   - Adapters NEVER throw mid-stream. A failure is emitted as { kind: 'error' }.
//   - Every stream terminates with exactly ONE terminal event: 'done' or 'error'.
//   - Partial output already emitted via 'text' is preserved on 'error'.
//
// This file deliberately does NOT depend on the Phase 2 error classifier, so the
// two phases can ship independently. The 'error' event carries a plain message +
// a coarse `retryable` flag; richer classification is attached by the caller.

import type { MetaEvent } from '../alfred';

export interface BackendTextEvent      { kind: 'text';       delta: string; }
export interface BackendThinkingEvent  { kind: 'thinking';   delta: string; }
export interface BackendToolStartEvent { kind: 'tool_start'; tool: string; server?: string; }
export interface BackendToolDoneEvent  { kind: 'tool_done';  tool: string; server?: string; ok: boolean; }
export interface BackendUsageEvent     { kind: 'usage';      inputTokens?: number; outputTokens?: number; costUsd?: number; }
export interface BackendDoneEvent      { kind: 'done'; }
export interface BackendErrorEvent     { kind: 'error';      message: string; retryable: boolean; }

export type BackendEvent =
  | BackendTextEvent
  | BackendThinkingEvent
  | BackendToolStartEvent
  | BackendToolDoneEvent
  | BackendUsageEvent
  | BackendDoneEvent
  | BackendErrorEvent;

export interface BackendEventSink {
  onChunk: (chunk: string) => void | Promise<void>;
  onMeta?: (e: MetaEvent) => void | Promise<void>;
}

/**
 * Translate ONE BackendEvent into the legacy callback surface.
 * Returns true if the event was terminal ('done' | 'error').
 */
export async function bridgeBackendEvent(ev: BackendEvent, sink: BackendEventSink): Promise<boolean> {
  switch (ev.kind) {
    case 'text':
      await sink.onChunk(ev.delta);
      return false;
    case 'thinking':
      // UIs currently hide reasoning deltas; drop for now.
      return false;
    case 'tool_start':
      await sink.onMeta?.({ type: 'mcp_call_start', server: ev.server ?? '', tool: ev.tool });
      return false;
    case 'tool_done':
      await sink.onMeta?.({ type: 'mcp_call_done', server: ev.server ?? '', tool: ev.tool, length: 0 });
      return false;
    case 'usage':
      // Token/cost accounting is handled by the provider's onUsage path; nothing to surface here.
      return false;
    case 'done':
      return true;
    case 'error':
      await sink.onMeta?.({ type: 'error', error: ev.message });
      return true;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test src/agent/types/backend-event.test.ts`
Expected: PASS — 4 tests.

- [ ] **Step 5: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/agent/types/backend-event.ts src/agent/types/backend-event.test.ts
git commit -m "feat(backend): freeze internal BackendEvent contract + bridge"
```

---

## Task 2: Claude SDK message → BackendEvent mapper

**Files:**
- Create: `src/providers/claude-events.ts`
- Test: `src/providers/claude-events.test.ts`

Proves the Claude backbone maps cleanly onto the contract. This is a **pure function** mirroring the
existing `extractTextChunk` + `detectError` + usage logic in `src/providers/claude-cli.ts:199-251` —
it is unit-tested in isolation and is **not** yet wired into the live generator (live adoption lands
when the OpenAI Agents backbone is built, so all backbones switch together). Zero behavior change now.

- [ ] **Step 1: Write the failing test**

Create `src/providers/claude-events.test.ts`:

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapClaudeSdkMessage } from './claude-events';

test('text_delta stream_event maps to a text event', () => {
  const msg: any = { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } };
  assert.deepEqual(mapClaudeSdkMessage(msg), { kind: 'text', delta: 'hi' });
});

test('non-text stream_event maps to null', () => {
  const msg: any = { type: 'stream_event', event: { type: 'content_block_start' } };
  assert.equal(mapClaudeSdkMessage(msg), null);
});

test('assistant rate_limit error maps to a retryable error event', () => {
  const msg: any = { type: 'assistant', error: 'rate_limit' };
  assert.deepEqual(mapClaudeSdkMessage(msg), { kind: 'error', message: 'Claude CLI rate limit', retryable: true });
});

test('assistant auth error maps to a non-retryable error event', () => {
  const msg: any = { type: 'assistant', error: 'authentication_failed' };
  assert.deepEqual(mapClaudeSdkMessage(msg), { kind: 'error', message: 'Claude CLI authentication failed', retryable: false });
});

test('successful result maps to a usage event', () => {
  const msg: any = { type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.01 };
  assert.deepEqual(mapClaudeSdkMessage(msg), { kind: 'usage', inputTokens: 10, outputTokens: 5, costUsd: 0.01 });
});

test('non-success result maps to a non-retryable error event', () => {
  const msg: any = { type: 'result', subtype: 'error_max_turns' };
  assert.deepEqual(mapClaudeSdkMessage(msg), { kind: 'error', message: 'Claude CLI ended with subtype=error_max_turns', retryable: false });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test src/providers/claude-events.test.ts`
Expected: FAIL — `Cannot find module './claude-events'`.

- [ ] **Step 3: Write the mapper**

Create `src/providers/claude-events.ts`:

```typescript
// Pure mapper: Claude Agent SDK `SDKMessage` → internal BackendEvent.
// Mirrors the live logic in claude-cli.ts (extractTextChunk / detectError /
// result-usage). Kept pure + standalone so it is unit-testable and so the live
// generator can adopt it later without behavior change.

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { BackendEvent } from '../agent/types/backend-event';

export function mapClaudeSdkMessage(msg: SDKMessage): BackendEvent | null {
  // Text deltas.
  if (msg.type === 'stream_event') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ev: any = (msg as any).event;
    if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
      return { kind: 'text', delta: ev.delta.text as string };
    }
    return null;
  }

  // Assistant-level errors.
  if (msg.type === 'assistant' && (msg as any).error) {
    const e = (msg as any).error as string;
    if (e === 'rate_limit')            return { kind: 'error', message: 'Claude CLI rate limit', retryable: true };
    if (e === 'authentication_failed') return { kind: 'error', message: 'Claude CLI authentication failed', retryable: false };
    return { kind: 'error', message: `Claude CLI error: ${e}`, retryable: false };
  }

  // Terminal result: either an error subtype or success-with-usage.
  if (msg.type === 'result') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m: any = msg;
    if (m.subtype && m.subtype !== 'success') {
      return { kind: 'error', message: `Claude CLI ended with subtype=${m.subtype}`, retryable: false };
    }
    return {
      kind: 'usage',
      inputTokens:  m.usage?.input_tokens,
      outputTokens: m.usage?.output_tokens,
      costUsd:      m.total_cost_usd,
    };
  }

  return null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test src/providers/claude-events.test.ts`
Expected: PASS — 6 tests.

- [ ] **Step 5: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/providers/claude-events.ts src/providers/claude-events.test.ts
git commit -m "feat(backend): pure Claude SDKMessage -> BackendEvent mapper + tests"
```

---

## Task 3: Delete dead weight

**Files:**
- Delete: `src/agent/alfred.ts.bak`, `src/agent/alfred.ts.bak3`, `src/agent/alfred.ts.bak_sentinel_audit`, `src/agent/alfred.ts.token-guard.bak`
- Delete: `src/tools/adapters/composio.ts.bak`, `src/tools/adapters/openai.ts.bak`
- Delete: `src/providers/voidai-client.ts` (already-dead, zero live imports)

- [ ] **Step 1: Verify the voidai-client circuit breaker is truly unused**

Run: `grep -rn "voidai-client" src/ --include=*.ts | grep -v "\.bak"`
Expected: **no output** (zero live imports). If there is output, STOP — do not delete; report the importer.

- [ ] **Step 2: Delete the files**

```bash
git rm src/agent/alfred.ts.bak src/agent/alfred.ts.bak3 src/agent/alfred.ts.bak_sentinel_audit src/agent/alfred.ts.token-guard.bak
git rm src/tools/adapters/composio.ts.bak src/tools/adapters/openai.ts.bak
git rm src/providers/voidai-client.ts
```

(If any path is untracked rather than tracked, use `rm` instead of `git rm` for that path.)

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors (nothing imported the deleted files).

- [ ] **Step 4: Commit**

```bash
git commit -m "chore(cleanup): delete stale .bak files and dead voidai-client circuit breaker"
```

---

## Task 4: Extract SDK-free Anthropic auth status

**Files:**
- Create: `src/agent/anthropic-auth.ts`
- Modify: `src/agent/anthropic-client.ts:1-65` (move auth-status logic out; re-export it)

`getAnthropicAuthStatus()` powers the dashboard + doctor and must survive the eventual removal of the
SDK chat client. It already only reads config + `~/.claude/.credentials.json`. Move it (and its
helpers) into a module with **no `@anthropic-ai/sdk` import**, then re-export from `anthropic-client.ts`
so existing importers keep working.

- [ ] **Step 1: Write the failing test**

Create `src/agent/anthropic-auth.test.ts`:

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAnthropicAuthStatus } from './anthropic-auth';

test('getAnthropicAuthStatus returns a status with a known source', () => {
  const status = getAnthropicAuthStatus();
  assert.ok(['api_key', 'cli_oauth', 'none'].includes(status.source));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test src/agent/anthropic-auth.test.ts`
Expected: FAIL — `Cannot find module './anthropic-auth'`.

- [ ] **Step 3: Create the SDK-free module**

Create `src/agent/anthropic-auth.ts` (move `CredentialsPath`, `readCliCredentials`, `resolveAuth`,
the `AnthropicAuthSource`/`AnthropicAuthStatus` types, and `getAnthropicAuthStatus` here — **no
`import Anthropic`**):

```typescript
import fs from 'fs';
import os from 'os';
import path from 'path';
import { config } from '../config';

interface CliCredentials {
  claudeAiOauth: {
    accessToken:      string;
    refreshToken:     string;
    expiresAt:        number;
    subscriptionType: string;
    rateLimitTier:    string;
  };
}

const CREDENTIALS_PATH = path.join(os.homedir(), '.claude', '.credentials.json');

export type AnthropicAuthSource = 'api_key' | 'cli_oauth' | 'none';

export interface AnthropicAuthStatus {
  source:            AnthropicAuthSource;
  subscriptionType?: string;
  expiresAt?:        number;
  expired?:          boolean;
}

function readCliCredentials(): CliCredentials['claudeAiOauth'] | null {
  try {
    const raw = fs.readFileSync(CREDENTIALS_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as CliCredentials;
    return parsed.claudeAiOauth ?? null;
  } catch {
    return null;
  }
}

export function resolveAuth(): { token: string; status: AnthropicAuthStatus } {
  if (config.anthropic.apiKey) {
    return { token: config.anthropic.apiKey, status: { source: 'api_key' } };
  }
  const cliCreds = readCliCredentials();
  if (cliCreds?.accessToken) {
    const expired = Date.now() > cliCreds.expiresAt;
    return {
      token: cliCreds.accessToken,
      status: {
        source:           'cli_oauth',
        subscriptionType: cliCreds.subscriptionType,
        expiresAt:        cliCreds.expiresAt,
        expired,
      },
    };
  }
  return { token: '', status: { source: 'none' } };
}

export function getAnthropicAuthStatus(): AnthropicAuthStatus {
  return resolveAuth().status;
}
```

- [ ] **Step 4: Rewrite `anthropic-client.ts` to consume the new module**

In `src/agent/anthropic-client.ts`: remove the moved code (the duplicate `CliCredentials`,
`CREDENTIALS_PATH`, `readCliCredentials`, `resolveAuth`, the type definitions, and
`getAnthropicAuthStatus`). At the top add:

```typescript
import { resolveAuth, getAnthropicAuthStatus, type AnthropicAuthStatus, type AnthropicAuthSource } from './anthropic-auth';
```

And at the bottom re-export so existing importers (`dashboard/routes.ts`, `diagnostics/claude-check.ts`)
are unaffected:

```typescript
export { getAnthropicAuthStatus, type AnthropicAuthStatus, type AnthropicAuthSource };
```

Keep `getAnthropicClient()` and `resetAnthropicClient()` exactly as they are — they call the imported
`resolveAuth()` now instead of a local copy.

- [ ] **Step 5: Run tests + type-check**

Run: `npx tsx --test src/agent/anthropic-auth.test.ts`
Expected: PASS.
Run: `npx tsc --noEmit`
Expected: no errors (re-exports preserve every existing import).

- [ ] **Step 6: Commit**

```bash
git add src/agent/anthropic-auth.ts src/agent/anthropic-auth.test.ts src/agent/anthropic-client.ts
git commit -m "refactor(anthropic): extract SDK-free auth-status into anthropic-auth.ts"
```

---

## Task 5: Collapse the redundant Anthropic SDK chat backend

**Files:**
- Modify: `src/agent/alfred.ts:1303-1394+` (replace the body of `chatStreamAnthropic` with the
  delegation that already exists at line 1316)

The `chatStreamAnthropic` SDK body only runs under `CLAUDE_BACKEND=anthropic-api` (non-default); the
default `claude-cli` backend already delegates to `chatStreamClaudeCli` at line 1316. Collapse the
function to always delegate, deleting the dead SDK-loop body. This removes the only live use of
`getAnthropicClient()` in `alfred.ts` (line 1394). (Heartbeat + model-catalog still use it — leave
those for a later cleanup phase.)

- [ ] **Step 1: Confirm no production agent depends on the anthropic-api backend**

Run: `grep -rn "CLAUDE_BACKEND" .env* 2>/dev/null; grep -rn "backend === 'anthropic-api'\|anthropic-api" src/ --include=*.ts | grep -v "\.bak"`
Expected: the default is `claude-cli` (`config.ts:381`). If `.env` sets `CLAUDE_BACKEND=anthropic-api`,
STOP and confirm with the user before proceeding — this task removes that path.

- [ ] **Step 2: Replace the function body**

In `src/agent/alfred.ts`, replace the entire `chatStreamAnthropic` function (starting at line 1303)
with this delegation-only version:

```typescript
async function chatStreamAnthropic(
  userMessage: string,
  sessionId: string,
  onChunk: (chunk: string) => void | Promise<void>,
  systemPrompt: string,
  agentId?: string,
  onMeta?: (e: MetaEvent) => void | Promise<void>,
  extraSystemContext?: string,
  runId?: string,
  suppressUserMessage?: boolean,
): Promise<void> {
  // The direct Anthropic SDK chat backend is retired. The Claude Agent SDK
  // (claude-cli) is the sole Anthropic backbone; subscription OAuth tokens are
  // throttled on the raw API anyway. Always delegate.
  return chatStreamClaudeCli(
    userMessage, sessionId, onChunk, systemPrompt, agentId,
    onMeta, extraSystemContext, runId, suppressUserMessage,
  );
}
```

- [ ] **Step 3: Remove the now-unused `getAnthropicClient` import if orphaned**

Run: `grep -n "getAnthropicClient" src/agent/alfred.ts`
If there are **no** remaining references, delete the import line `import { getAnthropicClient } from './anthropic-client';` (currently `alfred.ts:16`). If references remain, leave the import.

- [ ] **Step 4: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors. (If `compactAnthropic` / `getOrCreateAnthropicHistory` become unused and your
config flags `noUnusedLocals`, this surfaces here — if so, leave those helpers in place; they are
still referenced by history restoration. Only remove genuinely-orphaned symbols that `tsc` flags.)

- [ ] **Step 5: Manual UAT**

Start the app (`npm run dashboard`), open a chat with the default Claude agent (Alfred), send a
message, and confirm it streams a normal reply. (This exercises `chatStream → chatStreamAnthropic →
chatStreamClaudeCli` only if an agent has `provider='anthropic'`; the default Alfred path is
unaffected, so this primarily confirms no import/compile regression.)

- [ ] **Step 6: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "refactor(alfred): retire direct Anthropic SDK chat backend; delegate to claude-cli"
```

---

## Task 6: Structured provider-error classifier

**Files:**
- Create: `src/agent/provider-error.ts`
- Test: `src/agent/provider-error.test.ts`

A single source of truth that maps any thrown error to a `FailoverReason` + recovery hints
(Hermes `error_classifier.py` pattern). **Duck-typed** (reads `err.status` / `err.message`) so it
needs no `openai` import and is trivially unit-testable.

- [ ] **Step 1: Write the failing test**

Create `src/agent/provider-error.test.ts`:

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyProviderError } from './provider-error';

test('401 -> auth, not retryable, should fallback', () => {
  const c = classifyProviderError({ status: 401, message: 'invalid api key' });
  assert.equal(c.reason, 'auth');
  assert.equal(c.retryable, false);
  assert.equal(c.shouldFallback, true);
});

test('402 -> billing', () => {
  assert.equal(classifyProviderError({ status: 402, message: 'payment required' }).reason, 'billing');
});

test('429 with credit language -> billing', () => {
  assert.equal(classifyProviderError({ status: 429, message: 'insufficient credits, please top up' }).reason, 'billing');
});

test('429 plain -> rate_limit, retryable', () => {
  const c = classifyProviderError({ status: 429, message: 'rate limit exceeded' });
  assert.equal(c.reason, 'rate_limit');
  assert.equal(c.retryable, true);
});

test('502 -> server_error, retryable', () => {
  assert.equal(classifyProviderError({ status: 502, message: 'bad gateway' }).reason, 'server_error');
});

test('503 -> overloaded', () => {
  assert.equal(classifyProviderError({ status: 503, message: 'service unavailable' }).reason, 'overloaded');
});

test('413 -> context_overflow, should compress', () => {
  const c = classifyProviderError({ status: 413, message: 'payload too large' });
  assert.equal(c.reason, 'context_overflow');
  assert.equal(c.shouldCompress, true);
});

test('timeout message with no status -> timeout', () => {
  assert.equal(classifyProviderError({ message: 'socket hang up ETIMEDOUT' }).reason, 'timeout');
});

test('content policy message -> content_blocked, not retryable', () => {
  const c = classifyProviderError({ message: 'request blocked by content policy' });
  assert.equal(c.reason, 'content_blocked');
  assert.equal(c.retryable, false);
});

test('unknown -> retryable fallback', () => {
  const c = classifyProviderError({ message: 'who knows' });
  assert.equal(c.reason, 'unknown');
  assert.equal(c.retryable, true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test src/agent/provider-error.test.ts`
Expected: FAIL — `Cannot find module './provider-error'`.

- [ ] **Step 3: Write the classifier**

Create `src/agent/provider-error.ts`:

```typescript
// Structured provider-error classification. Maps any thrown error to a
// FailoverReason + recovery hints. Duck-typed (reads err.status / err.message)
// so it needs no provider SDK import and is trivially testable.

export type FailoverReason =
  | 'auth' | 'auth_permanent' | 'billing' | 'rate_limit'
  | 'overloaded' | 'server_error' | 'timeout'
  | 'context_overflow' | 'content_blocked' | 'model_not_found' | 'unknown';

export interface ClassifiedError {
  reason:         FailoverReason;
  httpStatus:     number | null;
  retryable:      boolean;
  shouldCompress: boolean;
  shouldFallback: boolean;
  message:        string;
}

const BILLING_RE  = /insufficient|credit|quota.*exceed|billing|top ?up|payment required/i;
const RATELIMIT_RE = /rate limit|too many requests|throttl/i;
const BLOCKED_RE  = /content (policy|filter)|safety (filter|system)|\bblocked\b/i;
const TIMEOUT_RE  = /timeout|timed out|etimedout|econnreset|socket hang up|network error|enotfound/i;
const CONTEXT_RE  = /context length|maximum context|context window|too long|token.*exceed/i;

export function classifyProviderError(err: unknown): ClassifiedError {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyErr: any = err ?? {};
  const status: number | null =
    typeof anyErr.status === 'number' ? anyErr.status
    : typeof anyErr.httpStatus === 'number' ? anyErr.httpStatus
    : null;
  const message: string =
    err instanceof Error ? err.message
    : typeof anyErr.message === 'string' ? anyErr.message
    : String(err);
  const lower = message.toLowerCase();

  const make = (reason: FailoverReason, over: Partial<ClassifiedError> = {}): ClassifiedError => ({
    reason, httpStatus: status, message,
    retryable: false, shouldCompress: false, shouldFallback: false,
    ...over,
  });

  // Status-code first (most reliable).
  if (status === 401 || status === 403) return make('auth',            { shouldFallback: true });
  if (status === 402)                    return make('billing',         { shouldFallback: true });
  if (status === 404)                    return make('model_not_found', { shouldFallback: true });
  if (status === 413)                    return make('context_overflow',{ shouldCompress: true, retryable: true });
  if (status === 429) {
    if (BILLING_RE.test(lower)) return make('billing', { shouldFallback: true });
    return make('rate_limit', { retryable: true, shouldFallback: true });
  }
  if (status === 500 || status === 502)  return make('server_error', { retryable: true, shouldFallback: true });
  if (status === 503 || status === 529)  return make('overloaded',   { retryable: true, shouldFallback: true });

  // Message-pattern fallback (missing or non-standard status).
  if (RATELIMIT_RE.test(lower)) return make('rate_limit',      { retryable: true, shouldFallback: true });
  if (BILLING_RE.test(lower))   return make('billing',         { shouldFallback: true });
  if (BLOCKED_RE.test(lower))   return make('content_blocked', { retryable: false });
  if (TIMEOUT_RE.test(lower))   return make('timeout',         { retryable: true, shouldFallback: true });
  if (CONTEXT_RE.test(lower))   return make('context_overflow',{ shouldCompress: true, retryable: true });

  return make('unknown', { retryable: true, shouldFallback: true });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test src/agent/provider-error.test.ts`
Expected: PASS — 10 tests.

- [ ] **Step 5: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/agent/provider-error.ts src/agent/provider-error.test.ts
git commit -m "feat(provider): structured error classifier with FailoverReason + hints"
```

---

## Task 7: Jittered exponential backoff

**Files:**
- Modify: `src/agent/provider-error.ts` (add `jitteredBackoff`)
- Modify: `src/agent/provider-error.test.ts` (add bounds tests)

Decorrelated backoff to avoid thundering-herd retries (Hermes `retry_utils.py`).

- [ ] **Step 1: Add the failing test**

Append to `src/agent/provider-error.test.ts`:

```typescript
import { jitteredBackoff } from './provider-error';

test('jitteredBackoff attempt 0 is within [base, base*1.5]', () => {
  for (let i = 0; i < 50; i++) {
    const d = jitteredBackoff(0, 250, 8000);
    assert.ok(d >= 250 && d <= 375, `got ${d}`);
  }
});

test('jitteredBackoff is capped at maxMs (+jitter)', () => {
  for (let i = 0; i < 50; i++) {
    const d = jitteredBackoff(20, 250, 8000); // 250*2^20 >> max -> capped at 8000
    assert.ok(d >= 8000 && d <= 12000, `got ${d}`);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test src/agent/provider-error.test.ts`
Expected: FAIL — `jitteredBackoff` is not exported.

- [ ] **Step 3: Implement `jitteredBackoff`**

Append to `src/agent/provider-error.ts`:

```typescript
/**
 * Exponential backoff with additive jitter (0–50% of the capped delay), in ms.
 * attempt is 0-based. Decorrelates concurrent retries against the same provider.
 */
export function jitteredBackoff(attempt: number, baseMs = 250, maxMs = 8000): number {
  const capped = Math.min(baseMs * 2 ** attempt, maxMs);
  const jitter = Math.random() * 0.5 * capped;
  return Math.round(capped + jitter);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test src/agent/provider-error.test.ts`
Expected: PASS — 12 tests total.

- [ ] **Step 5: Type-check + commit**

Run: `npx tsc --noEmit` → no errors.

```bash
git add src/agent/provider-error.ts src/agent/provider-error.test.ts
git commit -m "feat(provider): jittered exponential backoff helper"
```

---

## Task 8: Route `classifyApiError` through the new classifier

**Files:**
- Modify: `src/agent/provider-error.ts` (add the pure `reasonToLegacyAction` mapper)
- Modify: `src/agent/provider-error.test.ts` (test the mapper)
- Modify: `src/agent/alfred.ts:445-461` (`classifyApiError` delegates to the classifier + mapper)

Low-risk integration: keep `classifyApiError`'s existing return shape (`action`/`httpStatus`/
`requestId`/`message`) and call sites unchanged, but derive `action` from the new classifier so the
two stay in sync. The `reason → legacy action` mapping lives in `provider-error.ts` (pure, testable)
so **no test ever imports the heavy `alfred.ts` module**. `requestId` extraction (OpenAI-specific
header) stays local to `classifyApiError`.

- [ ] **Step 1: Add the failing test**

Append to `src/agent/provider-error.test.ts`:

```typescript
import { reasonToLegacyAction } from './provider-error';

test('reasonToLegacyAction maps reasons to legacy action strings', () => {
  assert.equal(reasonToLegacyAction('auth'),           'llm_auth_error');
  assert.equal(reasonToLegacyAction('auth_permanent'), 'llm_auth_error');
  assert.equal(reasonToLegacyAction('rate_limit'),     'llm_rate_limit');
  assert.equal(reasonToLegacyAction('server_error'),   'llm_server_error');
  assert.equal(reasonToLegacyAction('overloaded'),     'llm_server_error');
  assert.equal(reasonToLegacyAction('timeout'),        'llm_server_error');
  assert.equal(reasonToLegacyAction('billing'),        'llm_error');
  assert.equal(reasonToLegacyAction('unknown'),        'llm_error');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx --test src/agent/provider-error.test.ts`
Expected: FAIL — `reasonToLegacyAction` is not exported.

- [ ] **Step 3: Add the mapper to `provider-error.ts`**

Append to `src/agent/provider-error.ts`:

```typescript
export type LegacyLlmAction = 'llm_auth_error' | 'llm_rate_limit' | 'llm_server_error' | 'llm_error';

/** Map a FailoverReason to the legacy hive-mind action string used by alfred.ts logging. */
export function reasonToLegacyAction(reason: FailoverReason): LegacyLlmAction {
  switch (reason) {
    case 'auth':
    case 'auth_permanent':
      return 'llm_auth_error';
    case 'rate_limit':
      return 'llm_rate_limit';
    case 'server_error':
    case 'overloaded':
    case 'timeout':
      return 'llm_server_error';
    default:
      return 'llm_error';
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx --test src/agent/provider-error.test.ts`
Expected: PASS — 13 tests total.

- [ ] **Step 5: Rewrite `classifyApiError` in `alfred.ts` to delegate**

In `src/agent/alfred.ts`, add the import near the other imports:

```typescript
import { classifyProviderError, reasonToLegacyAction, type LegacyLlmAction } from './provider-error';
```

Replace the existing `classifyApiError` (lines 445-461) with:

```typescript
function classifyApiError(err: unknown): {
  action: LegacyLlmAction;
  httpStatus: number | null;
  requestId:  string | null;
  message:    string;
} {
  const c = classifyProviderError(err);
  // OpenAI SDK exposes a request id on its error headers; keep extracting it.
  let requestId: string | null = null;
  if (err instanceof OpenAI.APIError) {
    requestId = (err.headers?.['x-request-id'] as string | undefined) ?? null;
  }
  return { action: reasonToLegacyAction(c.reason), httpStatus: c.httpStatus, requestId, message: c.message };
}
```

- [ ] **Step 6: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add src/agent/provider-error.ts src/agent/provider-error.test.ts src/agent/alfred.ts
git commit -m "refactor(alfred): derive classifyApiError action from the shared classifier"
```

---

## Task 9: Use jittered backoff in the Ollama retry

**Files:**
- Modify: `src/agent/alfred.ts:696-735` (the Ollama transient-retry `setTimeout` delay)

Replace the hand-computed exponential delay in the Ollama retry path with `jitteredBackoff`. This is
the one existing retry loop; switching it proves the helper in a live (but low-risk, non-VoidAI) site.

- [ ] **Step 1: Locate the current delay line**

Run: `grep -n "config.ollama.retryBaseMs \* (2 \*\* (ollamaAttempt - 1))" src/agent/alfred.ts`
Expected: one match inside the `resolver.key === 'ollama'` retry block (~line 704).

- [ ] **Step 2: Replace the delay computation**

Change:

```typescript
          await new Promise(r => setTimeout(r, config.ollama.retryBaseMs * (2 ** (ollamaAttempt - 1))));
```

to:

```typescript
          await new Promise(r => setTimeout(r, jitteredBackoff(ollamaAttempt - 1, config.ollama.retryBaseMs)));
```

(`jitteredBackoff` is already imported via `./provider-error` from Task 8. If doing Phase 2 before
Task 8, add `import { jitteredBackoff } from './provider-error';` to `alfred.ts`.)

- [ ] **Step 3: Type-check**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "refactor(alfred): use jittered backoff for Ollama transient retries"
```

---

## Final verification

- [ ] **Run the full new test set:**

```bash
npx tsx --test src/agent/types/backend-event.test.ts \
                src/providers/claude-events.test.ts \
                src/agent/anthropic-auth.test.ts \
                src/agent/provider-error.test.ts
```
Expected: all PASS.

- [ ] **Full type gate:**

Run: `npx tsc --noEmit`
Expected: no errors.

- [ ] **Confirm no behavior regression:** start the dashboard, send a chat to the default Claude agent
  and to one OpenAI-compatible agent (e.g. an OpenRouter agent), and confirm both still stream
  normally. Nothing in this plan changed the streaming hot path, so both should be unaffected.

---

## What this plan does NOT do (next phases)

- Install `@openai/agents` or stand up the OpenAI Agents SDK backbone (Phase 3, gated on V1).
- Remove the `voidaiPeekState` sentinel / 6-format text parser / param stripping, or delete
  `chatStreamOpenAI` (Phase 4 — only safe once the Agents SDK backbone replaces it).
- Consolidate the duplicated fallback sites into one ordered chain (Phase 4).
- Stand up the Antigravity Python sidecar (Phase 5, gated on V2).
- Live-wire `mapClaudeSdkMessage` / `bridgeBackendEvent` into the streaming generators (happens when
  the backbones are built, so all adopt the contract together).
