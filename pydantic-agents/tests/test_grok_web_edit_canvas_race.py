"""Tests for grok_web_edit_image's wait on the Precise Edit canvas.

WHY THIS FILE EXISTS
--------------------
`_upload_image` used to end with a blind `await asyncio.sleep(1)`, and the tool
typed the prompt immediately afterwards. But `set_input_files` only ATTACHES the
file — measured live 2026-09-29 it returns in ~0.5-0.7s regardless of size,
while the Precise Edit canvas mounts much later:

    source size   canvas ready   composer y-position over time
    4.5 KB        2.8 s          200 -> 619 -> 595   (two-step settle)
    17.7 MB       9.8 s          200 -> 595

Until the canvas mounts, the page still shows the PLAIN GENERATE composer at
y=200, and `_find_input` returns it. Text typed there is discarded when the
canvas replaces the composer, so the real edit box ends up EMPTY —
`button[aria-label="Edit"]` never enables, the submit poll expires, and the
call fails. Reproduced deterministically: a 17.7 MB source failed 100% of the
time, a 4.5 KB source passed, purely because the old code typed at ~3s and the
small-image canvas happened to land at 2.8s. It was winning a race by ~0.2s.

Two things had to be pinned, and both are "wait for a condition" behaviours
that a later refactor can silently collapse back into a fixed sleep:

  1. Wait for the canvas to EXIST (the button-absent race).
  2. Wait for it to SETTLE (the two-step re-render race) — the intermediate
     layout eats typed text exactly like the generate composer does.

The ordering guard matters just as much: the wait must precede the baseline
capture, because segment detection keeps emitting generated/ crop URLs while
the canvas builds. Baselining too early lets those crops look "new" to the
watcher, which can then return a source thumbnail as the edit result.
"""

from __future__ import annotations

import asyncio
import inspect
import sys
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
import grok_web_agent.agent as agent_mod


EDIT_SEL = 'button[aria-label="Edit"]'
INPUT_SEL = agent_mod._INPUT_SELECTORS[0]


# ── Fakes ──────────────────────────────────────────────────────────────────────


class _Box:
    """An input element whose bounding box can change between polls."""

    def __init__(self, y=200.0, h=40.0):
        self.y = y
        self.h = h

    async def bounding_box(self):
        return {"x": 0.0, "y": self.y, "width": 740.0, "height": self.h}


class _ScriptedPage:
    """Page whose DOM is driven by a per-poll script.

    `frames` is a list of (edit_present, input_y) applied one per
    query_selector(EDIT_SEL) call — i.e. one per poll iteration of
    _wait_for_edit_canvas. The last frame repeats forever.
    """

    def __init__(self, frames):
        self.frames = list(frames)
        self.polls = 0
        self._box = _Box()
        self.url = "https://grok.com/imagine"

    def _frame(self):
        idx = min(self.polls, len(self.frames) - 1)
        return self.frames[idx]

    async def query_selector(self, sel):
        if sel == EDIT_SEL:
            present, y = self._frame()
            self.polls += 1
            self._box.y = float(y)
            return object() if present else None
        if sel == INPUT_SEL:
            return self._box
        return None


def _run(coro):
    return asyncio.get_event_loop_policy().new_event_loop().run_until_complete(coro)


# ── _wait_for_edit_canvas: the existence race ─────────────────────────────────


def test_returns_once_canvas_present_and_stable():
    """Happy path: button present and geometry unchanged across two polls."""
    page = _ScriptedPage([(True, 595), (True, 595)])
    waited = _run(agent_mod._wait_for_edit_canvas(page, timeout_s=5))
    assert waited >= 0
    assert page.polls >= 2, "must confirm stability over at least two polls"


def test_waits_while_edit_button_absent():
    """THE CORE FIX. While the canvas has not mounted, the page still shows the
    generate composer — returning early means typing into the wrong box."""
    # Absent for 4 polls, then present and stable.
    frames = [(False, 200)] * 4 + [(True, 595), (True, 595)]
    page = _ScriptedPage(frames)
    _run(agent_mod._wait_for_edit_canvas(page, timeout_s=10))
    assert page.polls >= 6, (
        f"returned after only {page.polls} polls — it did not wait for the "
        "canvas to mount, so the prompt would be typed into the generate composer"
    )


def test_does_not_return_on_unsettled_intermediate_layout():
    """Small sources settle in TWO steps (y=619 then y=595). Typing into the
    intermediate layout is discarded by the second re-render, so a moving box
    must not count as ready."""
    frames = [(True, 619), (True, 595), (True, 595)]
    page = _ScriptedPage(frames)
    _run(agent_mod._wait_for_edit_canvas(page, timeout_s=10))
    assert page.polls >= 3, (
        "returned while the composer was still moving — the second re-render "
        "would discard the typed prompt"
    )


def test_ignores_subpixel_jitter():
    """Rounding guard: sub-pixel drift is not a re-render, and treating it as
    one would spin until the timeout on a perfectly healthy canvas."""
    frames = [(True, 595.1), (True, 595.4)]
    page = _ScriptedPage(frames)
    waited = _run(agent_mod._wait_for_edit_canvas(page, timeout_s=5))
    assert waited >= 0


# ── _wait_for_edit_canvas: the failure path ───────────────────────────────────


def test_raises_when_canvas_never_appears():
    page = _ScriptedPage([(False, 200)])
    with pytest.raises(RuntimeError) as ei:
        _run(agent_mod._wait_for_edit_canvas(page, timeout_s=2))
    assert "never appeared" in str(ei.value)


def test_canvas_error_names_moderation_and_is_distinct_from_submit_error():
    """The two failures must stay distinguishable: 'canvas never appeared'
    means the upload produced no editor (grok silently refuses moderated
    sources); 'submit never became clickable' means the canvas mounted but its
    button did not enable. Conflating them points the reader at the wrong half
    of the flow."""
    page = _ScriptedPage([(False, 200)])
    with pytest.raises(RuntimeError) as ei:
        _run(agent_mod._wait_for_edit_canvas(page, timeout_s=2))
    msg = str(ei.value)
    assert "moderated" in msg, "must name the most likely cause"
    assert "never became clickable" not in msg, (
        "canvas-absent must not reuse the submit-button error wording"
    )


# ── Source guards: ordering and shared selector ───────────────────────────────


def test_upload_image_has_no_blind_sleep():
    """The fixed sleep is what made this size-dependent. A later refactor that
    reinstates it silently restores the race."""
    src = inspect.getsource(agent_mod._upload_image)
    body = src.split("set_input_files", 1)[1]
    assert "asyncio.sleep" not in body, (
        "a fixed sleep after set_input_files cannot cover a canvas whose "
        "arrival scales with upload size (2.8s at 4.5KB, 9.8s at 17.7MB)"
    )


def test_edit_tool_waits_for_canvas_before_capturing_baseline():
    """Ordering is load-bearing twice over: before typing (the race) and before
    the baseline (segment crops keep arriving while the canvas builds, and any
    that land after the baseline can be returned as the edit result)."""
    fn = getattr(agent_mod.grok_web_edit_image, "fn", agent_mod.grok_web_edit_image)
    src = inspect.getsource(fn)
    assert "_wait_for_edit_canvas" in src, "tool must await the canvas wait"
    wait_at = src.index("_wait_for_edit_canvas")
    base_at = src.index("baseline = await")
    submit_at = src.index("_submit_prompt")
    assert wait_at < base_at, "canvas wait must precede the baseline capture"
    assert wait_at < submit_at, "canvas wait must precede prompt submission"


def test_submit_selector_is_shared_with_readiness_check():
    """Readiness and submit must agree on what identifies the edit canvas —
    two literals would let one be updated and the other silently left behind."""
    assert agent_mod._EDIT_SUBMIT_SELECTOR == EDIT_SEL
    fn = getattr(agent_mod.grok_web_edit_image, "fn", agent_mod.grok_web_edit_image)
    src = inspect.getsource(fn)
    assert "_EDIT_SUBMIT_SELECTOR" in src, (
        "tool hardcodes the submit selector instead of sharing the constant "
        "that _wait_for_edit_canvas polls on"
    )


def test_canvas_timeout_is_env_tunable():
    """A slow link with a large source must be adjustable without a code edit."""
    src = inspect.getsource(agent_mod)
    assert "GROK_EDIT_CANVAS_TIMEOUT_S" in src
    assert agent_mod._EDIT_CANVAS_TIMEOUT_S >= 60, (
        "ceiling too low: 17.7MB measured at 9.8s on a fast link, so a slow "
        "one needs real headroom"
    )
