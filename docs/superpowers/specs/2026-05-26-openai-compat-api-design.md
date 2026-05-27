# OpenAI-Compatible `/v1` API — Design Spec

**Date:** 2026-05-26  
**Status:** Approved  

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
    },
    ...
  ]
}
```

- `id` = agent `name` (as stored in DB).
- `created` = agent `created_at` as Unix seconds.
- Filters: `status = 'active'` AND `temporary = 0`. Inactive and temp agents are excluded.

---

## `POST /v1/chat/completions`

### Request body

Follows the OpenAI spec. Relevant fields:

| Field | Type | Notes |
|---|---|---|
| `model` | string | Agent name, case-insensitive. Unknown → 404 error. |
| `messages` | array | OpenAI message array (`role`/`content`). |
| `stream` | boolean | `true` for SSE streaming, `false`/omitted for buffered. |
| `temperature` | number | Accepted but ignored (agents use their own settings). |
| `max_tokens` | number | Accepted but ignored. |

### Model resolution

1. Lookup agent by `LOWER(name) = LOWER(model)` among active, non-temporary agents.
2. If not found → `404 {"error": {"message": "Model 'X' not found", "type": "invalid_request_error", "code": "model_not_found"}}`.

### Message handling

The `messages` array is processed as follows:

- **System messages**: concatenated and passed as `extraSystemContext` to `chatStream()`.
- **Prior turns**: all messages before the last user message are replayed into the agent's session history before the live call, giving the agent conversation context across turns.
- **Live input**: the content of the last `user` message is the actual input passed to `chatStream()`.
- If the last message is not a `user` role → `400` error.

### Session identity

A stable session ID is derived from:
```
sha256(DASHBOARD_TOKEN + ":" + agentName).slice(0, 36)
```

This means:
- The same client (same token + same model) always continues the same conversation.
- Different models get isolated sessions.
- No session cookie or explicit session management needed.

If a client wants a fresh session per request, they can pass a `user` field in the request body (used as a session ID suffix).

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

Token counts are set to `0` — alfred's streaming path does not surface exact token counts, and exposing wrong estimates risks confusing cost-tracking clients more than zeros do.

---

## New file

**`src/dashboard/openai-compat-routes.ts`**  
Single focused file. Exports one function:

```ts
export function registerOpenAiCompatRoutes(app: Hono): void
```

Registered in `server.ts` immediately after `registerApiRoutes(app)`. No new dependencies beyond what's already imported in `routes.ts`.

---

## Out of scope (this pass)

- Tool/function calling passthrough (agent tools run internally; API surface is text in, text out).
- Image inputs in messages.
- `/v1/embeddings`
- `/v1/completions` (legacy non-chat endpoint)
- Per-request `temperature` / `max_tokens` forwarding to the underlying provider.

---

## Success criteria

- `curl http://localhost:3141/v1/models -H "Authorization: Bearer <token>"` returns agents list.
- An OpenAI SDK client pointed at `base_url=http://localhost:3141/v1` with `api_key=<token>` can chat with any agent by name, both streaming and non-streaming.
- Unknown model name returns a well-formed `404` error.
- Bad/missing token returns a well-formed `401` error.
