# Venice Image MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deploy a FastMCP Python sidecar at `/home/pydantic-compose/venice-mcp/` that wraps Venice AI image generation via session token auth, and register it in NeuroClaw as the `VeniceImage` agent.

**Architecture:** A standalone Python FastMCP server (Streamable HTTP on port 7206) runs in Docker Compose, authenticating with a Venice session Bearer token extracted from the browser. NeuroClaw's existing MCP infrastructure (`mcp-client.ts` + `mcp-backed-agent.ts`) connects to it without modification. Two new env vars (`VENICE_SESSION_TOKEN`, `VENICE_IMAGE_MCP_URL`) trigger auto-seeding of the MCP server row and `VeniceImage` agent in `seedDefaultData()`.

**Tech Stack:** Python 3.12-slim, FastMCP ≥2.0, httpx ≥0.27, python-dotenv ≥1.0, Docker Compose, TypeScript (NeuroClaw config/db patches)

---

## File Map

| File | Action | Responsibility |
|---|---|---|
| `/home/pydantic-compose/venice-mcp/agent.py` | Create | FastMCP server — `venice_image_generate` + `venice_check_auth` tools |
| `/home/pydantic-compose/venice-mcp/requirements.txt` | Create | Python dependencies |
| `/home/pydantic-compose/venice-mcp/Dockerfile` | Create | python:3.12-slim image |
| `/home/pydantic-compose/venice-mcp/docker-compose.yml` | Create | Service definition, port 7206 |
| `/home/pydantic-compose/venice-mcp/.env.example` | Create | Token extraction hint |
| `/home/pydantic-compose/venice-mcp/README.md` | Create | Token extraction guide, startup steps |
| `src/config.ts` | Modify (line 284) | Add `veniceImage` getter after `perplexity` getter |
| `src/db.ts` | Modify (line 1292) | Add VeniceImage seed block at end of `seedDefaultData()` |
| `.env.example` | Modify (after line 128) | Add Venice Image MCP vars block |

---

## Task 1: Create sidecar directory and agent.py

**Files:**
- Create: `/home/pydantic-compose/venice-mcp/agent.py`

- [ ] **Step 1: Create the directory**

```bash
mkdir -p /home/pydantic-compose/venice-mcp/outputs
```

- [ ] **Step 2: Write agent.py**

Create `/home/pydantic-compose/venice-mcp/agent.py` with this exact content:

```python
"""Venice Image MCP — generates images via Venice AI's Flux models, exposed as FastMCP.

Tools:
  venice_image_generate(prompt, model) — text → image file
  venice_check_auth()                  — validates the session token is working

Auth: VENICE_SESSION_TOKEN — Authorization Bearer token extracted from venice.ai
      DevTools → Network tab → any api.venice.ai request → Authorization header value.

Returns: "path: /abs/path.png\\ndescription: <prompt>" on success, "Error: ..." on failure.
"""

from __future__ import annotations

import base64
import os
import uuid

import httpx
from dotenv import load_dotenv
from fastmcp import FastMCP

load_dotenv()

PORT    = int(os.getenv("VENICE_MCP_PORT", "8000"))
TOKEN   = os.getenv("VENICE_SESSION_TOKEN", "").strip()

_AGENT_DIR = os.path.dirname(os.path.abspath(__file__))
OUTPUT_DIR = os.getenv("VENICE_OUTPUT_DIR") or os.path.join(_AGENT_DIR, "outputs")
os.makedirs(OUTPUT_DIR, exist_ok=True)

VENICE_IMAGE_URL  = "https://api.venice.ai/api/v1/image/generate"
VENICE_MODELS_URL = "https://api.venice.ai/api/v1/models"

mcp = FastMCP("venice-image-agent")


@mcp.tool()
async def venice_image_generate(prompt: str, model: str = "fluently-xl") -> str:
    """Generate an image from a text prompt using Venice AI's Flux models.

    Supported models (pass as model=):
      fluently-xl   — default, fast, high quality
      flux-dev      — highest quality, slower
      flux-schnell  — fastest, lower quality

    Returns "path: /abs/path.png\\ndescription: <prompt>" on success.
    Returns "Error: ..." on failure (token expired, API down, etc.).
    """
    if not TOKEN:
        return "Error: VENICE_SESSION_TOKEN is not set. Add it to .env and restart."

    headers = {
        "Authorization": f"Bearer {TOKEN}",
        "Content-Type": "application/json",
    }
    body = {
        "model": model,
        "prompt": prompt,
        "width": 1024,
        "height": 1024,
    }

    async with httpx.AsyncClient() as client:
        try:
            resp = await client.post(VENICE_IMAGE_URL, headers=headers, json=body, timeout=120.0)
        except httpx.TimeoutException:
            return "Error: Venice API timed out (>120s). Try again or use flux-schnell model."
        except Exception as exc:
            return f"Error: HTTP request failed — {exc}"

        if resp.status_code in (401, 403):
            return (
                f"Error: Venice token rejected (HTTP {resp.status_code}). "
                "Re-extract the Authorization Bearer value from venice.ai DevTools and restart."
            )
        if not resp.is_success:
            snippet = resp.text[:300]
            return f"Error: Venice API returned HTTP {resp.status_code}: {snippet}"

        try:
            data = resp.json()
        except Exception:
            return f"Error: Venice returned non-JSON response: {resp.text[:200]}"

        # Venice may use {"images": [...]} or OpenAI-compat {"data": [...]}
        images = data.get("images") or data.get("data") or []
        if not images:
            return f"Error: No images in Venice response. Raw keys: {list(data.keys())}"

        first = images[0]
        # Prefer b64_json — no second HTTP fetch, no CDN dependency
        b64 = first.get("b64_json") or first.get("b64")
        url = first.get("url")

        filename = f"{uuid.uuid4().hex}.png"
        out_path  = os.path.join(OUTPUT_DIR, filename)

        try:
            if b64:
                with open(out_path, "wb") as f:
                    f.write(base64.b64decode(b64))
            elif url:
                img_resp = await client.get(url, timeout=60.0)
                img_resp.raise_for_status()
                with open(out_path, "wb") as f:
                    f.write(img_resp.content)
            else:
                return f"Error: No image data in Venice response. First item keys: {list(first.keys())}"
        except Exception as exc:
            return f"Error saving image: {exc}"

        return f"path: {out_path}\ndescription: {prompt}"


@mcp.tool()
async def venice_check_auth() -> str:
    """Check whether the current VENICE_SESSION_TOKEN is valid.

    Returns "ok" if the token works, or an error message with rotation instructions.
    """
    if not TOKEN:
        return "Error: VENICE_SESSION_TOKEN is not set in the container environment."

    async with httpx.AsyncClient() as client:
        try:
            resp = await client.get(
                VENICE_MODELS_URL,
                headers={"Authorization": f"Bearer {TOKEN}"},
                timeout=15.0,
            )
        except Exception as exc:
            return f"Error: Could not reach Venice API — {exc}"

        if resp.status_code == 200:
            return "ok"
        return (
            f"Error: HTTP {resp.status_code} — token may be expired. "
            "Re-extract the Authorization Bearer value from venice.ai DevTools → Network tab "
            "and update VENICE_SESSION_TOKEN in .env, then: docker compose restart venice-mcp"
        )


if __name__ == "__main__":
    mcp.run(transport="http", host="0.0.0.0", port=PORT)
```

- [ ] **Step 3: Commit**

```bash
cd /home/pydantic-compose/venice-mcp
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose 2>/dev/null || true
# (venice-mcp is outside the neuroclaw repo — no git commit needed here yet)
```

> Note: `/home/pydantic-compose/` is outside the NeuroClaw git repo. No git add needed for sidecar files — they live standalone like perplexity-mcp.

---

## Task 2: Create requirements.txt and Dockerfile

**Files:**
- Create: `/home/pydantic-compose/venice-mcp/requirements.txt`
- Create: `/home/pydantic-compose/venice-mcp/Dockerfile`

- [ ] **Step 1: Write requirements.txt**

Create `/home/pydantic-compose/venice-mcp/requirements.txt`:

```
fastmcp>=2.0
httpx>=0.27
python-dotenv>=1.0
```

- [ ] **Step 2: Write Dockerfile**

Create `/home/pydantic-compose/venice-mcp/Dockerfile`:

```dockerfile
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
RUN mkdir -p /app/outputs
CMD ["python", "agent.py"]
```

---

## Task 3: Create docker-compose.yml

**Files:**
- Create: `/home/pydantic-compose/venice-mcp/docker-compose.yml`

- [ ] **Step 1: Write docker-compose.yml**

Create `/home/pydantic-compose/venice-mcp/docker-compose.yml`:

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
      test: ["CMD", "python", "-c", "import socket; s=socket.create_connection(('localhost',8000),2); s.close()"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s
```

---

## Task 4: Create .env.example and README.md for the sidecar

**Files:**
- Create: `/home/pydantic-compose/venice-mcp/.env.example`
- Create: `/home/pydantic-compose/venice-mcp/README.md`

- [ ] **Step 1: Write .env.example**

Create `/home/pydantic-compose/venice-mcp/.env.example`:

```
VENICE_SESSION_TOKEN=   # Authorization Bearer token from venice.ai DevTools Network tab
```

- [ ] **Step 2: Write README.md**

Create `/home/pydantic-compose/venice-mcp/README.md`:

```markdown
# Venice Image MCP

FastMCP sidecar that exposes Venice AI image generation as an MCP tool on `http://127.0.0.1:7206`.
Register in NeuroClaw as the **VeniceImage** agent (auto-seeded when `VENICE_SESSION_TOKEN` is set).

## Getting your session token

Venice's web app authenticates API calls with a Bearer token in the `Authorization` header.

1. Open **https://venice.ai** and log in
2. Open DevTools — `F12` or `Cmd+Option+I`
3. Go to **Network** tab → trigger an image generation (or just reload the page)
4. Find any request to `api.venice.ai` → click it → **Headers** tab
5. Copy the value from `Authorization: Bearer <token>` (everything after `Bearer `)
6. Paste that value as `VENICE_SESSION_TOKEN` in `.env`

> If no `api.venice.ai` request appears: DevTools → **Application** → **Local Storage** →
> `https://venice.ai` → look for `token` or `access_token`.

Tokens expire after days to weeks. When VeniceImage returns auth errors, repeat the above
and run `docker compose restart venice-mcp`.

## Setup

```bash
cd /home/pydantic-compose/venice-mcp

# Create .env
cp .env.example .env
# edit .env and paste your VENICE_SESSION_TOKEN

# Build and start
docker compose up -d --build

# Verify token works (wait ~15s on first build)
docker compose exec venice-mcp python -c "
import asyncio, sys
sys.path.insert(0, '.')
from agent import venice_check_auth
print(asyncio.run(venice_check_auth()))
"
```

## Register in NeuroClaw

Auto-seeded when `VENICE_SESSION_TOKEN` is in NeuroClaw's `.env`. Alternatively, register manually:

1. Dashboard → **MCP Servers** → Add server
   - Name: `venice-image`
   - URL: `http://127.0.0.1:7206`
   - Transport: `http`
2. Dashboard → **Agents** → Create agent
   - Name: `VeniceImage`
   - Provider: `mcp`
   - MCP Server: `venice-image`
   - MCP Tool: `venice_image_generate`
   - Input Field: `prompt`

## Token Rotation

1. Extract new Bearer token from venice.ai DevTools Network tab
2. Update `VENICE_SESSION_TOKEN` in `.env`
3. `docker compose restart venice-mcp`

## Exposed MCP tools

| Tool | Description |
|---|---|
| `venice_image_generate(prompt, model="fluently-xl")` | Generate image, save to outputs/, return path |
| `venice_check_auth()` | Validate token — returns "ok" or error with instructions |
```
```

---

## Task 5: Add `veniceImage` getter to src/config.ts

**Files:**
- Modify: `src/config.ts:284`

- [ ] **Step 1: Insert the getter**

In `src/config.ts`, the `perplexity` getter ends at line 284 (`  },`). Insert the new getter immediately after:

Find this exact block:
```typescript
  get perplexity() {
    return {
      mcpUrl:  process.env.PERPLEXITY_MCP_URL?.trim() || 'http://127.0.0.1:7205/sse',
      enabled: !!(process.env.PERPLEXITY_SESSION_TOKEN?.trim()),
    };
  },
  get hermes() {
```

Replace with:
```typescript
  get perplexity() {
    return {
      mcpUrl:  process.env.PERPLEXITY_MCP_URL?.trim() || 'http://127.0.0.1:7205/sse',
      enabled: !!(process.env.PERPLEXITY_SESSION_TOKEN?.trim()),
    };
  },
  get veniceImage() {
    return {
      mcpUrl:  process.env.VENICE_IMAGE_MCP_URL?.trim() || 'http://127.0.0.1:7206',
      enabled: !!(process.env.VENICE_SESSION_TOKEN?.trim()),
    };
  },
  get hermes() {
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: zero new errors (any pre-existing errors are unrelated).

- [ ] **Step 3: Commit**

```bash
git add src/config.ts
git commit -m "feat(config): add veniceImage getter for Venice Image MCP sidecar"
```

---

## Task 6: Add VeniceImage seed block to src/db.ts

**Files:**
- Modify: `src/db.ts:1292`

- [ ] **Step 1: Insert the seed block**

In `src/db.ts`, the Sonar seed block closes at line 1292 (`  }`), and `seedDefaultData` closes at line 1293 (`}`). Insert the VeniceImage block between those two lines.

Find this exact text at the end of `seedDefaultData`:
```typescript
      logger.info('Seeded Sonar agent (Perplexity-backed)');
    }
  }
}
```

Replace with:
```typescript
      logger.info('Seeded Sonar agent (Perplexity-backed)');
    }
  }

  // VeniceImage — Venice AI image generation (seeded when session token present)
  if (config.veniceImage.enabled) {
    const existingVeniceServer = database.prepare(
      "SELECT id FROM mcp_servers WHERE name = 'venice-image'"
    ).get() as { id: string } | undefined;

    let veniceServerId: string;
    if (!existingVeniceServer) {
      veniceServerId = randomUUID();
      database.prepare(
        `INSERT INTO mcp_servers (id, name, url, transport, headers, enabled, status)
         VALUES (?, ?, ?, ?, ?, 1, 'ok')`
      ).run(veniceServerId, 'venice-image', config.veniceImage.mcpUrl, 'http', '{}');
      logger.info('Seeded venice-image MCP server');
    } else {
      veniceServerId = existingVeniceServer.id;
      database.prepare('UPDATE mcp_servers SET url = ? WHERE id = ?')
        .run(config.veniceImage.mcpUrl, veniceServerId);
    }

    const veniceImageExists = database.prepare("SELECT id FROM agents WHERE name = 'VeniceImage'").get();
    if (!veniceImageExists) {
      database.prepare(`
        INSERT INTO agents
          (id, name, description, system_prompt, model, role, capabilities,
           provider, mcp_server_id, mcp_tool_name, mcp_input_field)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        'VeniceImage',
        'Image generation via Venice AI Flux models — text-to-image using your Venice subscription',
        'You are VeniceImage, an image generation specialist powered by Venice AI. Generate high-quality images from text prompts.',
        null,
        'specialist',
        JSON.stringify(['image-generation', 'flux', 'venice', 'text-to-image']),
        'mcp',
        veniceServerId,
        'venice_image_generate',
        'prompt',
      );
      logger.info('Seeded VeniceImage agent (Venice-backed)');
    }
  }
}
```

- [ ] **Step 2: Type-check**

```bash
cd /home/neuroclaw-v1 && npx tsc --noEmit 2>&1 | head -30
```

Expected: zero new errors.

- [ ] **Step 3: Commit**

```bash
git add src/db.ts
git commit -m "feat(db): seed VeniceImage MCP agent when VENICE_SESSION_TOKEN present"
```

---

## Task 7: Add Venice Image MCP vars to .env.example

**Files:**
- Modify: `.env.example` (after the Perplexity block, line 128)

- [ ] **Step 1: Insert the block**

In `.env.example`, find the Perplexity block ending:
```
# PERPLEXITY_MCP_URL=         # optional override; default: http://127.0.0.1:7205/sse
```

Add immediately after it:
```
# ── Venice Image MCP (image generation via Venice AI subscription — https://venice.ai) ──
# NOTE: distinct from VENICE_API_KEY above — this uses a browser session token, not an API key.
# Get token: DevTools → Network tab on venice.ai → find any api.venice.ai request → copy Authorization Bearer value
# VENICE_SESSION_TOKEN=        # Bearer token from venice.ai DevTools Network tab
# VENICE_IMAGE_MCP_URL=        # optional override; default: http://127.0.0.1:7206
```

- [ ] **Step 2: Commit**

```bash
git add .env.example
git commit -m "feat(env): add Venice Image MCP vars to .env.example"
```

---

## Task 8: Build, start, and smoke-test

- [ ] **Step 1: Set up .env for the sidecar**

```bash
cp /home/pydantic-compose/venice-mcp/.env.example /home/pydantic-compose/venice-mcp/.env
```

Then open `/home/pydantic-compose/venice-mcp/.env` and paste your `VENICE_SESSION_TOKEN` value (extracted from venice.ai DevTools).

- [ ] **Step 2: Build and start the container**

```bash
cd /home/pydantic-compose/venice-mcp
docker compose up -d --build
```

Expected: build completes, container starts. Check logs:
```bash
docker compose logs -f venice-mcp
```
Expected output: FastMCP startup message, no errors.

- [ ] **Step 3: Confirm the port is listening**

```bash
curl -s --max-time 5 http://127.0.0.1:7206 2>&1 | head -5
```

Expected: any response (HTTP 4xx, JSON error, or MCP handshake) — not "connection refused".

> If you see "connection refused": check `docker compose ps` and `docker compose logs venice-mcp`.

- [ ] **Step 4: Run venice_check_auth() to validate the token**

```bash
docker compose exec venice-mcp python -c "
import asyncio, os
os.environ.setdefault('VENICE_SESSION_TOKEN', os.getenv('VENICE_SESSION_TOKEN', ''))
from agent import venice_check_auth
print(asyncio.run(venice_check_auth()))
"
```

Expected: `ok`

If you see `Error: HTTP 401`: re-extract the token from venice.ai DevTools, update `.env`, and run `docker compose restart venice-mcp`.

- [ ] **Step 5: Generate a test image**

```bash
docker compose exec venice-mcp python -c "
import asyncio
from agent import venice_image_generate
result = asyncio.run(venice_image_generate('a serene mountain lake at sunset'))
print(result)
"
```

Expected: `path: /app/outputs/<uuid>.png\ndescription: a serene mountain lake at sunset`

Verify the file was written to the host volume:
```bash
ls -lh /home/pydantic-compose/venice-mcp/outputs/
```

- [ ] **Step 6: Add VENICE_SESSION_TOKEN to NeuroClaw's .env**

In `/home/neuroclaw-v1/.env`, add:
```
VENICE_SESSION_TOKEN=<your token here>
```

- [ ] **Step 7: Restart NeuroClaw and confirm auto-seed**

```bash
cd /home/neuroclaw-v1 && npm run dev
```

Watch startup logs for:
```
Seeded venice-image MCP server
Seeded VeniceImage agent (Venice-backed)
```

(Only appears on first run — subsequent starts just update the URL and skip the already-seeded rows.)

- [ ] **Step 8: Test via NeuroClaw dashboard**

Open `http://127.0.0.1:3141/dashboard?token=<DASHBOARD_TOKEN>` → **Agents** tab → confirm `VeniceImage` agent appears with provider `mcp`.

Send a message via the dashboard selecting the VeniceImage agent: `generate an image of a neon-lit cyberpunk city`

Expected: response contains a path to a saved PNG.

---

## Endpoint Path Note

FastMCP 2.x HTTP transport serves at the root `/` by default. The NeuroClaw `mcp-client.ts` uses `StreamableHTTPClientTransport` for `http://127.0.0.1:7206` (no `/sse` suffix → HTTP transport auto-detected). If connection errors occur after the container starts and the port is confirmed listening, try updating `VENICE_IMAGE_MCP_URL=http://127.0.0.1:7206/mcp` in NeuroClaw's `.env` in case the FastMCP version in the image mounts at `/mcp` instead of `/`.
