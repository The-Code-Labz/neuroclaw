"""Browser agent — wraps the agent-browser CLI as a FastMCP server.

Agents navigate to URLs, inspect compact page snapshots, and interact with
any website using element refs (@e1, @e2 …) returned by browser_snapshot.

Typical agent workflow:
  1. browser_open(url)           → snapshot with refs
  2. browser_click("@e3")        → updated snapshot after click
  3. browser_fill("@e5", "text") → updated snapshot after fill
  4. Repeat until task complete

Sessions are isolated browser instances. Multiple agents can work in parallel
using different session names. The daemon auto-starts on first command.
"""

from __future__ import annotations

import base64
import os
import subprocess
from pathlib import Path

from dotenv import load_dotenv
from fastmcp import FastMCP

load_dotenv()

PORT    = int(os.getenv("PYDANTIC_BROWSER_AGENT_PORT", "7107"))
AB_BIN  = os.getenv("AGENT_BROWSER_BIN", "agent-browser")

mcp = FastMCP("browser-agent")


def _run(*args: str, session: str = "default", timeout: int = 30) -> str:
    """Run an agent-browser command with JSON output and session isolation."""
    cmd = [AB_BIN, "--session", session, "--json", *args]
    try:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return f"Error: command timed out after {timeout}s"
    except FileNotFoundError:
        return f"Error: agent-browser CLI not found at '{AB_BIN}'. Run 'npm install -g agent-browser && agent-browser install' first."

    out = result.stdout.strip()
    err = result.stderr.strip()
    if result.returncode != 0 and not out:
        return f"Error (exit {result.returncode}): {err or '(no output)'}"
    return out or err or "(no output)"


def _snapshot(session: str) -> str:
    """Return a compact interactive-only snapshot of the current page."""
    return _run("snapshot", "-i", "-c", session=session, timeout=15)


# ── Navigation ────────────────────────────────────────────────────────────────

@mcp.tool()
def browser_open(url: str, session: str = "default") -> str:
    """Navigate to a URL and return a compact interactive snapshot.
    Element refs (@e1, @e2 …) in the snapshot can be passed to browser_click
    or browser_fill. Use a unique session name to isolate parallel browsing."""
    _run("open", url, session=session, timeout=30)
    return _snapshot(session)


@mcp.tool()
def browser_go_back(session: str = "default") -> str:
    """Navigate back in browser history and return the updated snapshot."""
    _run("go", "back", session=session, timeout=15)
    return _snapshot(session)


# ── Observation ───────────────────────────────────────────────────────────────

@mcp.tool()
def browser_snapshot(session: str = "default", interactive_only: bool = True) -> str:
    """Get the current page state as a structured snapshot with element refs.
    interactive_only=True (default) returns only clickable/fillable elements —
    use False for a full accessibility tree including static text."""
    flags = ["-i"] if interactive_only else []
    return _run("snapshot", *flags, "-c", session=session, timeout=15)


@mcp.tool()
def browser_get(what: str = "text", session: str = "default") -> str:
    """Get a specific piece of page information.
    what: text | title | url | html | value"""
    return _run("get", what, session=session, timeout=15)


@mcp.tool()
def browser_screenshot(session: str = "default") -> str:
    """Take a screenshot of the current page and return it as base64.
    Useful when the agent needs visual confirmation of page state."""
    raw = _run("screenshot", session=session, timeout=20)
    # agent-browser returns a file path; read and encode it so the agent can
    # reason on the image directly without filesystem access.
    try:
        import json
        parsed = json.loads(raw)
        path = parsed.get("path") or parsed.get("file") or raw.strip('"')
    except Exception:
        path = raw.strip()

    if path and Path(path).is_file():
        data = base64.b64encode(Path(path).read_bytes()).decode()
        return f"data:image/png;base64,{data}"
    return raw  # fall back to raw output if path resolution fails


# ── Interaction ───────────────────────────────────────────────────────────────

@mcp.tool()
def browser_click(ref: str, session: str = "default") -> str:
    """Click an element by its ref (@e1, @e2 …) from a snapshot.
    Returns the updated page snapshot so you can see the result of the click."""
    _run("click", ref, session=session, timeout=15)
    return _snapshot(session)


@mcp.tool()
def browser_fill(ref: str, value: str, session: str = "default") -> str:
    """Fill an input field by its ref (@e1, @e2 …) with a value.
    Clears any existing value before typing. Returns the updated snapshot."""
    _run("fill", ref, value, session=session, timeout=15)
    return _snapshot(session)


@mcp.tool()
def browser_type(text: str, session: str = "default") -> str:
    """Type text at the current cursor position (no element targeting).
    Useful after clicking into a field manually. Returns the updated snapshot."""
    _run("type", text, session=session, timeout=15)
    return _snapshot(session)


@mcp.tool()
def browser_scroll(direction: str = "down", amount: int = 3, session: str = "default") -> str:
    """Scroll the page. direction: up | down | left | right. amount: number of
    scroll steps. Returns the updated snapshot (new elements may appear)."""
    _run("scroll", direction, str(amount), session=session, timeout=15)
    return _snapshot(session)


@mcp.tool()
def browser_wait(condition: str, value: str = "", session: str = "default") -> str:
    """Wait for a condition before continuing.
    condition: element (CSS selector) | text | url | timeout (seconds).
    value: the selector / text / URL pattern / number of seconds to wait."""
    args = ["wait", condition]
    if value:
        args.append(value)
    return _run(*args, session=session, timeout=60)


# ── Advanced ──────────────────────────────────────────────────────────────────

@mcp.tool()
def browser_eval(js: str, session: str = "default") -> str:
    """Execute JavaScript in the current page context and return the result.
    Use for reading dynamic values, triggering JS events, or extracting data
    that isn't in the accessibility tree."""
    return _run("eval", js, session=session, timeout=15)


@mcp.tool()
def browser_find(description: str, action: str = "click", session: str = "default") -> str:
    """Find and interact with an element by semantic description.
    description: natural language element description (e.g. 'Submit button').
    action: click | hover | focus. Returns the updated snapshot."""
    _run("find", "role", "button", action, "--name", description, session=session, timeout=15)
    return _snapshot(session)


if __name__ == "__main__":
    host = os.getenv("HOST", "127.0.0.1")
    mcp.run(transport="http", host=host, port=PORT)
