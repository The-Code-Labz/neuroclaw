# OpenAI-Compatible `/v1` API — Design Spec

**Date:** 2026-05-26  
**Status:** Approved (post-review)

---

## Goal

Expose NeuroClaw agents as an OpenAI-compatible API so any OpenAI-SDK client (Continue.dev, OpenWebUI, LM Studio, scripts using the `openai` Python/JS package, etc.) can talk to agents without custom integration code.

---

## Routes

Mounted on the existing Hono server (port `3141`, `127.0.0.1`) alongside `/api/*`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/models` | List all active, non-temporary agents as model objects |
| `POST` | `/v1/chat/completions` | Send a chat request to an agent |

### Auth

Both routes require:
```
Authorization: Bearer <DASHBOARD_TOKEN>
```
Same token as the dashboard. No new env var. Missing or wrong token → `401` with an OpenAI-shaped error body (`{"error": {"message": "…", "type": "invalid_request_error", "code": "invalid_api_key"}}`).

---

## `GET /v1/models`

Returns the standard OpenAI models list shape:

```json
{
  "object": "list",
  "data": [
    {
      "id": "Alfred",
      "object": "model",
      "created": 1748217600,
      "owned_by": "neuroclaw"
    }
  ]
}
```

- `id` = agent `name` (as stored in DB).
- `created` = `Math.floor(new Date(agent.created_at).getTime() / 1000)`. The DB stores `created_at` as an ISO string; it must be converted to a Unix integer — passing the raw string produces `NaN` for OpenAI clients that expect a number.
- **Filtering**: call `getAllAgents().filter(a => a.status === 'active' && a.temporary === 0)` in TypeScript. `getAllAgents()` returns all agents unfiltered; the handler owns the filter logic.

---

## `POST /v1/chat/completions`

### Request body

Follows the OpenAI spec. Relevant fields:

| Field | Type | Notes |
|---|---|---|
| `model` | string | Agent name, case-insensitive. Unknown → 404 error. |
| `messages` | array | OpenAI message array (`role`/`content`). |
| `stream` | boolean | `true` for SSE streaming, `false`/omitted for buffered. |
| `user` | string | Optional. Used as a session suffix for isolation (see Session identity). |
| `temperature` | number | Accepted but ignored (agents use their own settings). |
| `max_tokens` | number | Accepted but ignored. |

### Model resolution

1. Call `getAgentByName(model)` — the DB uses `COLLATE NOCASE` so case-insensitive lookup is handled by the existing helper. Do not write a new query.
2. Reject if agent is inactive or temporary.
3. If not found → `404 {"error": {"message": "Model 'X' not found", "type": "invalid_request_error", "code": "model_not_found"}}`.

### Message handling

The `messages` array is used for two things only:

- **System messages**: all messages with `role: "system"` are concatenated and passed as `extraSystemContext` to `chatStream()`.
- **Live input**: the content of the last `user` message is passed as `userMessage` to `chatStream()`.

**Prior turns in the array are ignored.** NeuroClaw maintains authoritative session history in its own DB. On each call, `chatStream()` loads the existing session history automatically — replaying the client's re-sent prior turns would cause double-insertion and exponential history growth. The client's `messages` array is treated as stateless context packaging, not as the source of truth for history.

If the last message is not a `user` role → `400` error.

### Session identity

Use `getOrCreateSessionByExternalId()` to resolve a stable, DB-backed session:

```ts
const salt   = body.user ? `:${body.user}` : '';
const extId  = `openai-compat::${agentRecord.id}::${sha256(token + ':' + agentRecord.name + salt).slice(0, 16)}`;
const session = getOrCreateSessionByExternalId(extId, agentRecord.id, undefined, 'openai-compat');
```

- `external_id` is a stable key persisted in the DB — the internal UUID is resolved or created on first use.
- The same client (same token + same model) always resumes the same conversation across restarts.
- Passing `user` in the request body isolates the session (useful for multi-tenant or fresh-session scenarios).
- The derived `extId` is **never echoed back to the client** in any response field (the `chatcmpl-<uuid>` in the response uses a separate `randomUUID()`).

### Abort signal

Wire `c.req.raw.signal` into `chatStream()` as the `signal` parameter. When the HTTP client disconnects, Hono's request signal aborts — `chatStream()` stops and the concurrency slot is released. Without this, a disconnected client leaves the call running to completion.

### Streaming response (`stream: true`)

SSE format matching OpenAI exactly:

```
data: {"id":"chatcmpl-<uuid>","object":"chat.completion.chunk","created":<unix>,"model":"Alfred","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}

data: {"id":"chatcmpl-<uuid>","object":"chat.completion.chunk","created":<unix>,"model":"Alfred","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}

data: {"id":"chatcmpl-<uuid>","object":"chat.completion.chunk","created":<unix>,"model":"Alfred","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]
```

Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`.

### Non-streaming response (`stream: false` or omitted)

Buffers all `onChunk` output, then returns:

```json
{
  "id": "chatcmpl-<uuid>",
  "object": "chat.completion",
  "created": 1748217600,
  "model": "Alfred",
  "choices": [{
    "index": 0,
    "message": { "role": "assistant", "content": "…full response…" },
    "finish_reason": "stop"
  }],
  "usage": {
    "prompt_tokens": 0,
    "completion_tokens": 0,
    "total_tokens": 0
  }
}
```

Token counts are `0` — `chatStream()` does not surface exact token counts, and wrong estimates confuse cost-tracking clients more than zeros do.

---

## New file

**`src/dashboard/openai-compat-routes.ts`**  
Single focused file. Exports one function:

```ts
export function registerOpenAiCompatRoutes(app: Hono): void
```

Registered in `server.ts` immediately after `registerApiRoutes(app)`. Dependencies: `chatStream`, `resolveAgent` (already in alfred), `getAllAgents`, `getAgentByName`, `getOrCreateSessionByExternalId` (already in db), `randomUUID` from `crypto`, and a minimal inline SHA-256 helper via Node's built-in `crypto.createHash`.

---

## Out of scope (this pass)

- Tool/function calling passthrough (agent tools run internally; API surface is text in, text out).
- Image inputs in messages.
- `/v1/embeddings`
- `/v1/completions` (legacy non-chat endpoint)
- Per-request `temperature` / `max_tokens` forwarding to the underlying provider.

---

## Success criteria

- `curl http://localhost:3141/v1/models -H "Authorization: Bearer <token>"` returns agents list with integer `created` fields.
- An OpenAI SDK client pointed at `base_url=http://localhost:3141/v1` with `api_key=<token>` can chat with any agent by name, both streaming and non-streaming.
- Client disconnect mid-stream stops the `chatStream()` call (abort signal wired).
- Unknown model name returns a well-formed `404` error.
- Bad/missing token returns a well-formed `401` error.
- Session ID is never echoed in any response field.
