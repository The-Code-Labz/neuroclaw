# Venice Image MCP Design

**Date:** 2026-05-21  
**Status:** Approved  
**Scope:** Custom Python FastMCP server wrapping Venice AI image generation, deployed as a Docker Compose sidecar and registered in NeuroClaw as the **Venice Image** agent

---

## Architecture

```
.env (VENICE_SESSION_TOKEN)
    │
    └── Docker → nc-venice-mcp container (python:3.12-slim)
                      │  HTTP FastMCP on port 8000
                      │  (no supergateway needed — FastMCP HTTP mode is Streamable HTTP)
                      │
               NeuroClaw mcp-client.ts (StreamableHTTPClientTransport)
                      │
               mcp-backed-agent.ts → VeniceImage agent (provider=mcp)
                      │
            agent__veniceimage() tool auto-synthesized into
            Alfred and all local agents
```

**Key decisions:**
- Venice's web app sends an `Authorization: Bearer <token>` header to `api.venice.ai` — this token is extractable from DevTools Network tab and usable directly in server-side HTTP calls
- FastMCP in HTTP mode (`mcp.run(transport="http")`) exposes a Streamable HTTP endpoint natively — no supergateway bridge needed unlike the Node-based Perplexity MCP
- Container binds only to `127.0.0.1:7206` — loopback-only, consistent with all other NC sidecars
- **Token fragility acknowledged**: Venice's session tokens may expire (days to weeks). Re-extract from DevTools and `docker compose restart venice-mcp` to recover. This is intentional for v1.
- **Error surfacing**: tool returns `"Error: ..."` string on failure — `mcp-backed-agent.ts` propagates this as an assistant message, same as all other MCP agents

---

## Token Extraction (one-time setup)

1. Open **https://venice.ai** in a browser and log in
2. Open DevTools → **Network** tab → trigger any image generation (or navigate to the generate page)
3. Find any request to `api.venice.ai` → **Headers** → copy the value of `Authorization: Bearer <token>`
4. That token value (without the `Bearer ` prefix) goes in `VENICE_SESSION_TOKEN`

> If no `api.venice.ai` request appears, try: DevTools → Application → Local Storage → look for a `token`, `access_token`, or `session` key on the `venice.ai` origin.

---

## Files

### `/home/pydantic-compose/venice-mcp/agent.py`

FastMCP server exposing two tools:

**`venice_image_generate(prompt, model="fluently-xl")`**
- POST `https://api.venice.ai/api/v1/image/generate`
- Auth: `Authorization: Bearer <VENICE_SESSION_TOKEN>`
- Body: `{ "model": model, "prompt": prompt, "width": 1024, "height": 1024 }`
- Response: image URL or `b64_json` field — download/decode and save to `outputs/<uuid>.png`
- Returns: `"path: /abs/path.png\ndescription: <prompt>"` on success, `"Error: ..."` on failure

**`venice_check_auth()`**
- GET `https://api.venice.ai/api/v1/models` with same Bearer token
- Returns `"ok"` if 200, `"Error: token invalid or expired"` if 401/403

Supported models (parameter hint in docstring, not enforced):
- `fluently-xl` — default, fast, high quality
- `flux-dev` — higher quality, slower
- `flux-schnell` — fastest, lower quality

> **Implementation note**: Venice's exact image endpoint path and request body must be confirmed against a live Network tab capture during implementation. The spec uses `POST /api/v1/image/generate` based on Venice's published OpenAI-compatible API pattern. If the path or field names differ, update `agent.py` accordingly.

### `/home/pydantic-compose/venice-mcp/requirements.txt`

```
fastmcp>=2.0
httpx>=0.27
python-dotenv>=1.0
```

### `/home/pydantic-compose/venice-mcp/Dockerfile`

```dockerfile
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
CMD ["python", "agent.py"]
```

### `/home/pydantic-compose/venice-mcp/docker-compose.yml`

```yaml
services:
  venice-mcp:
    build: .
    image: venice-mcp:latest
    container_name: nc-venice-mcp
    restart: unless-stopped
    environment:
      VENICE_SESSION_TOKEN: ${VENICE_SESSION_TOKEN:-}
    ports:
      - '127.0.0.1:7206:8000'
    volumes:
      - ./outputs:/app/outputs
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:8000/health')"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
```

### `/home/pydantic-compose/venice-mcp/.env.example`

```
VENICE_SESSION_TOKEN=   # Authorization Bearer token from venice.ai DevTools Network tab
```

---

## NeuroClaw Integration

### `src/config.ts` — new getter

```typescript
get veniceImage() {
  return {
    mcpUrl:  process.env.VENICE_IMAGE_MCP_URL?.trim() || 'http://127.0.0.1:7206',
    enabled: !!(process.env.VENICE_SESSION_TOKEN?.trim()),
  };
}
```

### `src/db.ts` — append to `seedDefaultData()`

Idempotent seed block:
1. If `config.veniceImage.enabled`:
   - Insert MCP server row named `venice-image` if absent; if present, **update URL only**
   - Create `VeniceImage` agent (`provider='mcp'`, `mcp_tool_name='venice_image_generate'`, `mcp_input_field='prompt'`) if not already present; never overwrite existing row

### `.env.example` additions

```
# ── Venice Image MCP ─────────────────────────────────────────────────────────
VENICE_SESSION_TOKEN=         # Bearer token from venice.ai DevTools (see /home/pydantic-compose/venice-mcp/README)
VENICE_IMAGE_MCP_URL=         # optional, defaults to http://127.0.0.1:7206
```

---

## Files Changed

| File | Change |
|---|---|
| `/home/pydantic-compose/venice-mcp/agent.py` | New — FastMCP server |
| `/home/pydantic-compose/venice-mcp/requirements.txt` | New |
| `/home/pydantic-compose/venice-mcp/Dockerfile` | New |
| `/home/pydantic-compose/venice-mcp/docker-compose.yml` | New |
| `/home/pydantic-compose/venice-mcp/.env.example` | New |
| `/home/pydantic-compose/venice-mcp/README.md` | New — token extraction guide |
| `src/config.ts` | Add `veniceImage` getter |
| `src/db.ts` | Append VeniceImage seeding block to `seedDefaultData()` |
| `.env.example` | Add two Venice Image MCP vars |

No changes to: `mcp-client.ts`, `mcp-backed-agent.ts`, `alfred.ts`, `server.ts`, `routes.ts`.

---

## Token Rotation Procedure

1. Extract fresh `Authorization` Bearer value from venice.ai DevTools Network tab
2. Update `VENICE_SESSION_TOKEN` in `/home/pydantic-compose/venice-mcp/.env`
3. `docker compose restart venice-mcp`

NeuroClaw does not restart. The VeniceImage agent remains registered; only the container needs recycling.

---

## Out of Scope (v1)

- Image-to-image / edit endpoint
- Upscaling or inpainting
- Automatic token refresh
- Rate limiting / throttle handling
- Pre-built Docker Hub image
- Multiple agent registrations for different models
- Health probe wired to NeuroClaw startup (add during production hardening)
