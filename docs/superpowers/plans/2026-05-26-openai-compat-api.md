# OpenAI-Compatible `/v1` API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose NeuroClaw agents as an OpenAI-compatible `/v1/models` + `/v1/chat/completions` API on the existing dashboard server so any OpenAI-SDK client can call agents by name.

**Architecture:** A single new file `src/dashboard/openai-compat-routes.ts` exports `registerOpenAiCompatRoutes(app)`, which is called in `server.ts` immediately after `registerApiRoutes(app)`. Auth reuses `DASHBOARD_TOKEN` via `Authorization: Bearer`. Session continuity is backed by `getOrCreateSessionByExternalId()` — the derived external key is stable across restarts. All chat goes through the existing `chatStream()` in `alfred.ts`.

**Tech Stack:** Hono (already in use), Node.js `crypto` (built-in), existing db helpers (`getAllAgents`, `getAgentByName`, `getOrCreateSessionByExternalId`), existing `chatStream` from `alfred.ts`.

---

## File Map

| Action | Path | Responsibility |
|---|---|---|
| Create | `src/dashboard/openai-compat-routes.ts` | Auth, `/v1/models`, `/v1/chat/completions` (streaming + non-streaming) |
| Modify | `src/dashboard/server.ts` | Import + call `registerOpenAiCompatRoutes(app)` |

---

## Task 1: Auth middleware + `/v1/models` + wire into server

**Files:**
- Create: `src/dashboard/openai-compat-routes.ts`
- Modify: `src/dashboard/server.ts`

- [ ] **Step 1: Create `src/dashboard/openai-compat-routes.ts`**

```typescript
import { createHash, randomUUID } from 'crypto';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  getAllAgents,
  getAgentByName,
  getOrCreateSessionByExternalId,
  type AgentRecord,
} from '../db';
import { chatStream } from '../agent/alfred';
import { config } from '../config';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Extract the bearer token from an Authorization header. */
function extractBearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/**
 * Derive a stable, opaque external session key for the DB.
 * Never returned to the client — only used internally to look up a session UUID.
 */
function deriveExtId(token: string, agentId: string, agentName: string, userSuffix?: string): string {
  const salt   = userSuffix ? `:${userSuffix}` : '';
  const hash   = createHash('sha256').update(`${token}:${agentName}${salt}`).digest('hex').slice(0, 16);
  return `openai-compat::${agentId}::${hash}`;
}

/** Standard OpenAI-shaped error response. */
function oaiErr(c: Parameters<Parameters<Hono['get']>[1]>[0], status: 400 | 401 | 404 | 500, message: string, type: string, code: string) {
  return c.json({ error: { message, type, code } }, status);
}

// ── Route registration ────────────────────────────────────────────────────────

export function registerOpenAiCompatRoutes(app: Hono): void {

  // ── Auth middleware — all /v1/* routes ──────────────────────────────────
  app.use('/v1/*', async (c, next) => {
    const token = extractBearer(c.req.header('authorization'));
    if (!token || token !== config.dashboard.token) {
      return c.json(
        { error: { message: 'Invalid API key.', type: 'invalid_request_error', code: 'invalid_api_key' } },
        401,
      );
    }
    await next();
  });

  // ── GET /v1/models ───────────────────────────────────────────────────────
  app.get('/v1/models', (c) => {
    const agents = getAllAgents().filter(a => a.status === 'active' && a.temporary === 0);
    const data = agents.map(a => ({
      id:       a.name,
      object:   'model' as const,
      created:  Math.floor(new Date(a.created_at).getTime() / 1000),
      owned_by: 'neuroclaw',
    }));
    return c.json({ object: 'list' as const, data });
  });
}
```

- [ ] **Step 2: Wire into `src/dashboard/server.ts`**

Add the import alongside the existing routes import (around line 12):
```typescript
import { registerOpenAiCompatRoutes } from './openai-compat-routes';
```

Add the call immediately after `registerApiRoutes(app)` (currently line 376):
```typescript
registerApiRoutes(app);
registerOpenAiCompatRoutes(app);   // ← add this line
```

- [ ] **Step 3: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no output (clean).

- [ ] **Step 4: Smoke-test `/v1/models`**

Start the dashboard in one terminal, then:
```bash
TOKEN=$(grep DASHBOARD_TOKEN /home/neuroclaw-v1/.env | cut -d= -f2 | tr -d '"' | tr -d ' ')
curl -s http://localhost:3141/v1/models \
  -H "Authorization: Bearer $TOKEN" | jq '.data[0]'
```

Expected: a JSON object with `"id"`, `"object": "model"`, integer `"created"`, `"owned_by": "neuroclaw"`.

Also verify auth rejection:
```bash
curl -s http://localhost:3141/v1/models \
  -H "Authorization: Bearer wrong-token" | jq '.error.code'
```

Expected: `"invalid_api_key"`.

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/openai-compat-routes.ts src/dashboard/server.ts
git commit -m "feat(api): add OpenAI-compat /v1/models endpoint

- registerOpenAiCompatRoutes() mounts on existing Hono server (port 3141)
- Bearer token auth reuses DASHBOARD_TOKEN
- GET /v1/models returns active non-temp agents as model objects
- created_at ISO string converted to Unix int"
```

---

## Task 2: `POST /v1/chat/completions` — non-streaming + streaming

**Files:**
- Modify: `src/dashboard/openai-compat-routes.ts`

- [ ] **Step 1: Add the completions handler to `openai-compat-routes.ts`**

Insert this block inside `registerOpenAiCompatRoutes`, after the `/v1/models` handler:

```typescript
  // ── POST /v1/chat/completions ─────────────────────────────────────────────
  app.post('/v1/chat/completions', async (c) => {
    // Token already validated by the /v1/* middleware.
    const token = extractBearer(c.req.header('authorization'))!;

    // ── Parse body ──────────────────────────────────────────────────────────
    let body: {
      model?:    string;
      messages?: Array<{ role: string; content: string }>;
      stream?:   boolean;
      user?:     string;
    };
    try { body = await c.req.json(); }
    catch { return oaiErr(c, 400, 'Invalid JSON body.', 'invalid_request_error', 'invalid_request'); }

    const { model, messages, stream = false, user: userSuffix } = body;

    if (!model) {
      return oaiErr(c, 400, "'model' is required.", 'invalid_request_error', 'invalid_request');
    }
    if (!Array.isArray(messages) || messages.length === 0) {
      return oaiErr(c, 400, "'messages' must be a non-empty array.", 'invalid_request_error', 'invalid_request');
    }

    // ── Model resolution ────────────────────────────────────────────────────
    const agentRecord: AgentRecord | undefined = getAgentByName(model);
    if (!agentRecord || agentRecord.status !== 'active' || agentRecord.temporary !== 0) {
      return oaiErr(c, 404, `Model '${model}' not found.`, 'invalid_request_error', 'model_not_found');
    }

    // ── Message handling ────────────────────────────────────────────────────
    // System messages → extraSystemContext (appended, not replacing agent's prompt).
    // Last user message → live input.  Prior turns are ignored — NeuroClaw's DB
    // is authoritative for session history.
    const systemParts = messages
      .filter(m => m.role === 'system' && typeof m.content === 'string')
      .map(m => m.content);

    const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
    if (!lastUserMsg) {
      return oaiErr(c, 400, "Last message must have role 'user'.", 'invalid_request_error', 'invalid_request');
    }

    const userMessage       = lastUserMsg.content;
    const extraSystemContext = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;
    const systemPrompt       = agentRecord.system_prompt ?? 'You are a helpful AI assistant.';

    // ── Session identity ────────────────────────────────────────────────────
    // getOrCreateSessionByExternalId() resolves a stable DB-backed UUID from
    // the derived external key.  The extId is NEVER echoed in any response.
    const extId    = deriveExtId(token, agentRecord.id, agentRecord.name, userSuffix);
    const sessionId = getOrCreateSessionByExternalId(extId, agentRecord.id, undefined, 'openai-compat');

    // ── Dispatch ────────────────────────────────────────────────────────────
    const completionId = `chatcmpl-${randomUUID()}`;
    const created      = Math.floor(Date.now() / 1000);

    if (stream) {
      // ── Streaming ─────────────────────────────────────────────────────────
      c.header('X-Accel-Buffering', 'no');
      return streamSSE(c, async (sseStream) => {
        // Opening chunk — role announcement
        await sseStream.writeSSE({ data: JSON.stringify({
          id:      completionId,
          object:  'chat.completion.chunk',
          created,
          model:   agentRecord.name,
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
        })});

        try {
          await chatStream(
            userMessage,
            sessionId,
            async (chunk) => {
              await sseStream.writeSSE({ data: JSON.stringify({
                id:      completionId,
                object:  'chat.completion.chunk',
                created,
                model:   agentRecord.name,
                choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
              })});
            },
            systemPrompt,
            agentRecord.id,
            undefined,          // onMeta
            undefined,          // attachments
            extraSystemContext,
            undefined,          // runId
            c.req.raw.signal,
          );
        } catch {
          // Client may have disconnected — best-effort final chunk
        }

        // Closing chunk — finish_reason
        await sseStream.writeSSE({ data: JSON.stringify({
          id:      completionId,
          object:  'chat.completion.chunk',
          created,
          model:   agentRecord.name,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })});

        await sseStream.writeSSE({ data: '[DONE]' });
      });
    }

    // ── Non-streaming ────────────────────────────────────────────────────────
    let fullContent = '';
    try {
      await chatStream(
        userMessage,
        sessionId,
        (chunk) => { fullContent += chunk; },
        systemPrompt,
        agentRecord.id,
        undefined,          // onMeta
        undefined,          // attachments
        extraSystemContext,
        undefined,          // runId
        c.req.raw.signal,
      );
    } catch (err) {
      return oaiErr(c, 500, `Agent error: ${(err as Error).message.slice(0, 200)}`, 'server_error', 'agent_error');
    }

    return c.json({
      id:      completionId,
      object:  'chat.completion',
      created,
      model:   agentRecord.name,
      choices: [{
        index:         0,
        message:       { role: 'assistant', content: fullContent },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  });
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit
```

Expected: no output.

- [ ] **Step 3: Smoke-test non-streaming**

```bash
TOKEN=$(grep DASHBOARD_TOKEN /home/neuroclaw-v1/.env | cut -d= -f2 | tr -d '"' | tr -d ' ')
curl -s http://localhost:3141/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"Alfred","messages":[{"role":"user","content":"say hi in one word"}]}' \
  | jq '{id: .id, model: .model, content: .choices[0].message.content}'
```

Expected: object with `"id"` starting with `chatcmpl-`, `"model": "Alfred"`, and a one-word reply in `"content"`.

- [ ] **Step 4: Smoke-test streaming**

```bash
TOKEN=$(grep DASHBOARD_TOKEN /home/neuroclaw-v1/.env | cut -d= -f2 | tr -d '"' | tr -d ' ')
curl -s http://localhost:3141/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"Alfred","messages":[{"role":"user","content":"say hi in one word"}],"stream":true}'
```

Expected: multiple `data: {...}` lines ending with `data: [DONE]`.

- [ ] **Step 5: Smoke-test unknown model returns 404**

```bash
TOKEN=$(grep DASHBOARD_TOKEN /home/neuroclaw-v1/.env | cut -d= -f2 | tr -d '"' | tr -d ' ')
curl -s http://localhost:3141/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"does-not-exist","messages":[{"role":"user","content":"hi"}]}' \
  | jq '.error.code'
```

Expected: `"model_not_found"`.

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/openai-compat-routes.ts
git commit -m "feat(api): add POST /v1/chat/completions — streaming + non-streaming

- Model resolved via getAgentByName() (COLLATE NOCASE)
- Session via getOrCreateSessionByExternalId() — stable across restarts
- System messages injected as extraSystemContext
- Prior turns in messages array ignored — NeuroClaw DB is authoritative
- Streaming: SSE chunks matching OpenAI format, terminates with [DONE]
- Non-streaming: buffered response with usage zeroed (not available)
- c.req.raw.signal wired as AbortSignal — disconnect stops chatStream()
- Session extId never echoed in any response field"
```
