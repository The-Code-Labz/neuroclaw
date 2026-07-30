"""Tests for browser_agent.agent — session teardown, idle reaping, and the
LRU cap that bounds how many Chromium instances can be alive at once."""

from __future__ import annotations

import sys
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
import browser_agent.agent as agent_mod


@pytest.fixture(autouse=True)
def reset_sessions():
    """Reset module-level session state between every test."""
    agent_mod._sessions.clear()
    yield
    agent_mod._sessions.clear()


def make_session(name: str, idle_sec: float, log: list[str]) -> dict:
    """A fake session whose page/context/browser record their own close()."""
    def obj(kind: str):
        m = MagicMock()
        m.close.side_effect = lambda: log.append(f"{name}.{kind}")
        return m

    return {
        "browser": obj("browser"),
        "context": obj("context"),
        "page": obj("page"),
        "last_used": time.monotonic() - idle_sec,
    }


# ── _close_session ────────────────────────────────────────────────────────────

def test_close_session_closes_in_order():
    log: list[str] = []
    agent_mod._sessions["s"] = make_session("s", 0, log)

    assert agent_mod._close_session("s") is True
    assert log == ["s.page", "s.context", "s.browser"]
    assert "s" not in agent_mod._sessions


def test_close_session_missing_is_noop():
    assert agent_mod._close_session("nope") is False


def test_close_session_survives_a_raising_close():
    """A browser that's already dead must not strand the session in the dict."""
    log: list[str] = []
    sess = make_session("bad", 0, log)
    sess["page"].close.side_effect = RuntimeError("already dead")
    agent_mod._sessions["bad"] = sess

    agent_mod._close_session("bad")

    assert "bad" not in agent_mod._sessions
    # context and browser are still released despite the page blowing up
    assert log == ["bad.context", "bad.browser"]


# ── _sweep_idle ───────────────────────────────────────────────────────────────

def test_sweep_closes_only_idle_sessions():
    log: list[str] = []
    agent_mod._sessions["old"] = make_session("old", agent_mod._IDLE_SEC + 60, log)
    agent_mod._sessions["fresh"] = make_session("fresh", 5, log)

    agent_mod._sweep_idle()

    assert set(agent_mod._sessions) == {"fresh"}


def test_sweep_excludes_the_callers_session():
    """Resuming a long-idle session should refresh it, not close-then-relaunch."""
    log: list[str] = []
    agent_mod._sessions["mine"] = make_session("mine", agent_mod._IDLE_SEC + 60, log)
    agent_mod._sessions["other"] = make_session("other", agent_mod._IDLE_SEC + 60, log)

    agent_mod._sweep_idle(exclude="mine")

    assert set(agent_mod._sessions) == {"mine"}


def test_sweep_disabled_when_idle_sec_is_zero(monkeypatch):
    log: list[str] = []
    monkeypatch.setattr(agent_mod, "_IDLE_SEC", 0)
    agent_mod._sessions["ancient"] = make_session("ancient", 999_999, log)

    agent_mod._sweep_idle()

    assert "ancient" in agent_mod._sessions


# ── _evict_lru ────────────────────────────────────────────────────────────────

def test_evict_drops_least_recently_used_first():
    log: list[str] = []
    for i in range(agent_mod._MAX_SESSIONS):
        # s0 is the oldest
        agent_mod._sessions[f"s{i}"] = make_session(
            f"s{i}", agent_mod._MAX_SESSIONS - i, log
        )

    agent_mod._evict_lru()

    assert len(agent_mod._sessions) == agent_mod._MAX_SESSIONS - 1
    assert "s0" not in agent_mod._sessions


def test_burst_of_unique_sessions_stays_under_cap():
    """The regression this fix exists for: 140 unique session names produced
    140 live Chromium instances (~2.6GB) that were never released."""
    log: list[str] = []

    for i in range(140):
        agent_mod._evict_lru()
        agent_mod._sessions[f"burst{i}"] = make_session(f"burst{i}", 0, log)

    assert len(agent_mod._sessions) <= agent_mod._MAX_SESSIONS


# ── shutdown ──────────────────────────────────────────────────────────────────

def test_close_all_releases_every_session():
    log: list[str] = []
    agent_mod._sessions["a"] = make_session("a", 0, log)
    agent_mod._sessions["b"] = make_session("b", 0, log)

    agent_mod._close_all()

    assert agent_mod._sessions == {}
    assert len(log) == 6  # 2 sessions × page/context/browser


# ── browser_close tool ────────────────────────────────────────────────────────

def test_browser_close_star_closes_all():
    log: list[str] = []
    agent_mod._sessions["a"] = make_session("a", 0, log)
    agent_mod._sessions["b"] = make_session("b", 0, log)

    result = agent_mod.browser_close("*")

    assert agent_mod._sessions == {}
    assert "2" in result


def test_browser_close_reports_unknown_session():
    assert "No open session" in agent_mod.browser_close("ghost")
