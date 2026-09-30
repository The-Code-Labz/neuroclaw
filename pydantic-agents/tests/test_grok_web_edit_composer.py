"""Tests for grok_web_agent's Precise Edit composer handling.

WHY THIS FILE EXISTS
--------------------
grok_web_edit_image degraded into a *generator* without ever raising an error.
Measured live 2026-09-29 (A/B, same session, same source image):

    after upload    Edit=DISABLED  Submit=ABSENT   input @y=595 w=627
    after Escape    Edit=ABSENT    Submit=ABSENT   input @y=200 w=740
    after typing    Edit=ABSENT    Submit=enabled  input @y=200 w=740

`_submit_prompt` opens with `_dismiss_overlays`, which presses Escape. On the
post-upload Precise Edit canvas Escape is not scoped to modals — it tears the
edit composer down and restores the plain generate composer, dropping the
uploaded source image with it. The prompt then lands in the generate box, the
generic `_SEND_SELECTORS` fallback finds `button[aria-label="Submit"]`
(present and enabled there), and a brand-new image is generated from the
prompt alone.

That output still emits `assets.grok.com/.../generated/` URLs, so the edit
watcher accepts it. The caller gets a confident, plausible, WRONG "edit" that
never saw the source — or, when the watcher's readiness check doesn't match,
burns the full 300-600s watcher budget and reports a bogus timeout.

The guards below pin the three behaviours that prevent that. All of them are
about *not* doing something, which is exactly the kind of thing a later
refactor silently reinstates.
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


# ── Fakes ──────────────────────────────────────────────────────────────────────


class _FakeElement:
    def __init__(self, *, enabled=True, visible=True, name="el"):
        self._enabled = enabled
        self._visible = visible
        self.name = name
        self.clicks = 0

    async def is_enabled(self):
        return self._enabled

    async def is_visible(self):
        return self._visible

    async def click(self, **_kw):
        self.clicks += 1

    async def evaluate(self, *_a, **_kw):
        return "div"


class _FakePage:
    """Minimal Playwright Page stand-in that records keyboard + selector traffic.

    `available` maps a CSS selector to a _FakeElement. Anything not in it
    behaves as absent (query_selector -> None, wait_for_selector -> raises),
    which is how Playwright itself distinguishes the two.
    """

    def __init__(self, available=None):
        self.available = dict(available or {})
        self.keys: list[str] = []
        self.typed: list[str] = []
        self.url = "https://grok.com/imagine"
        self.keyboard = MagicMock()
        self.keyboard.press = AsyncMock(side_effect=self._press)
        self.keyboard.type = AsyncMock(side_effect=self._type)

    async def _press(self, key):
        self.keys.append(key)

    async def _type(self, text, delay=None):
        self.typed.append(text)

    async def query_selector(self, sel):
        return self.available.get(sel)

    async def wait_for_selector(self, sel, timeout=None, state=None):
        el = self.available.get(sel)
        if el is None:
            raise RuntimeError(f"timeout waiting for {sel}")
        return el


def _input_available(extra=None):
    """Page state where _find_input succeeds via the first input selector."""
    avail = {agent_mod._INPUT_SELECTORS[0]: _FakeElement(name="input")}
    avail.update(extra or {})
    return avail


def _run(coro):
    return asyncio.get_event_loop_policy().new_event_loop().run_until_complete(coro)


# ── _dismiss_overlays ──────────────────────────────────────────────────────────


def test_dismiss_overlays_presses_escape_by_default():
    """Generate flow still needs Escape — this is the pre-existing behaviour."""
    page = _FakePage()
    _run(agent_mod._dismiss_overlays(page))
    assert "Escape" in page.keys


def test_dismiss_overlays_skips_escape_when_disabled():
    """THE FIX. Escape must be suppressible: on the Precise Edit canvas it
    destroys the composer rather than dismissing a modal."""
    page = _FakePage()
    _run(agent_mod._dismiss_overlays(page, use_escape=False))
    assert "Escape" not in page.keys, (
        "Escape was pressed with use_escape=False — this tears down the "
        "Precise Edit canvas and silently degrades edit into generate"
    )


def test_dismiss_overlays_still_clicks_close_buttons_without_escape():
    """Suppressing Escape must not disable overlay dismissal entirely —
    a genuine modal would then block the submit click."""
    sel = (agent_mod._ONBOARD_DISMISS_SELECTORS + agent_mod._DIALOG_CLOSE_SELECTORS)[0]
    closer = _FakeElement(name="closer")
    page = _FakePage({sel: closer})
    _run(agent_mod._dismiss_overlays(page, use_escape=False))
    assert closer.clicks >= 1
    assert "Escape" not in page.keys


# ── _submit_prompt: preserve_composer suppression ──────────────────────────────


def test_submit_preserve_composer_does_not_press_escape():
    edit_btn = _FakeElement(name="Edit")
    page = _FakePage(_input_available({'button[aria-label="Edit"]': edit_btn}))
    _run(agent_mod._submit_prompt(
        page, "make it blue",
        extra_send_selectors=['button[aria-label="Edit"]'],
        preserve_composer=True,
    ))
    assert "Escape" not in page.keys
    assert edit_btn.clicks == 1


def test_submit_preserve_composer_does_not_click_image_mode_tab():
    """`button:text-is("Image")` is a generate-mode control. Clicking it once an
    image is attached is at best meaningless and at worst navigates away."""
    img_tab = _FakeElement(name="ImageTab")
    edit_btn = _FakeElement(name="Edit")
    page = _FakePage(_input_available({
        'button:text-is("Image")': img_tab,
        'button[aria-label="Edit"]': edit_btn,
    }))
    _run(agent_mod._submit_prompt(
        page, "make it blue",
        extra_send_selectors=['button[aria-label="Edit"]'],
        preserve_composer=True,
    ))
    assert img_tab.clicks == 0, "Image mode tab clicked on the edit canvas"
    assert edit_btn.clicks == 1


def test_submit_generate_flow_still_clicks_image_mode_tab():
    """Guard against over-correcting: the generate path must be unchanged."""
    img_tab = _FakeElement(name="ImageTab")
    send = _FakeElement(name="Submit")
    page = _FakePage(_input_available({
        'button:text-is("Image")': img_tab,
        agent_mod._SEND_SELECTORS[0]: send,
    }))
    _run(agent_mod._submit_prompt(page, "a cat"))
    assert img_tab.clicks == 1
    assert "Escape" in page.keys


# ── _submit_prompt: the silent-wrong-result guard ──────────────────────────────


def test_submit_preserve_composer_raises_instead_of_generic_fallback():
    """THE IMPORTANT ONE.

    With the editor gone, `button[aria-label="Submit"]` IS present and enabled.
    The old code clicked it and returned a from-scratch generation as an
    "edit". Failing loudly beats a confident wrong answer.
    """
    generic = _FakeElement(name="GenericSubmit")
    page = _FakePage(_input_available({agent_mod._SEND_SELECTORS[0]: generic}))
    with pytest.raises(RuntimeError, match="edit composer submit control"):
        _run(agent_mod._submit_prompt(
            page, "make it blue",
            extra_send_selectors=['button[aria-label="Edit"]'],
            preserve_composer=True,
        ))
    assert generic.clicks == 0, (
        "fell back to the generate composer's Submit — this returns a new "
        "image that never saw the source image"
    )


def test_submit_preserve_composer_does_not_press_enter_as_last_resort():
    """Enter is the other silent fallback: it leaves the prompt sitting in the
    box and the caller waits out the whole watcher budget for nothing."""
    page = _FakePage(_input_available())
    with pytest.raises(RuntimeError):
        _run(agent_mod._submit_prompt(
            page, "make it blue",
            extra_send_selectors=['button[aria-label="Edit"]'],
            preserve_composer=True,
        ))
    assert "Enter" not in page.keys


def test_submit_generate_flow_keeps_enter_fallback():
    """Regression guard: the generate path must keep its lenient fallbacks."""
    page = _FakePage(_input_available())
    _run(agent_mod._submit_prompt(page, "a cat"))
    assert "Enter" in page.keys


def test_submit_preserve_composer_disabled_button_is_not_clicked():
    """A disabled Edit button means the prompt never reached the edit box —
    treat it as failure, not as something to wait out silently."""
    disabled = _FakeElement(name="Edit", enabled=False)
    page = _FakePage(_input_available({'button[aria-label="Edit"]': disabled}))
    with pytest.raises(RuntimeError):
        _run(agent_mod._submit_prompt(
            page, "make it blue",
            extra_send_selectors=['button[aria-label="Edit"]'],
            preserve_composer=True,
        ))
    assert disabled.clicks == 0


# ── Call-site wiring ───────────────────────────────────────────────────────────


def _edit_tool_source() -> str:
    fn = getattr(agent_mod.grok_web_edit_image, "fn", agent_mod.grok_web_edit_image)
    return inspect.getsource(fn)


def test_edit_tool_passes_preserve_composer():
    """The flag is worthless if the one caller that needs it forgets it."""
    src = _edit_tool_source()
    assert "preserve_composer=True" in src, (
        "grok_web_edit_image no longer passes preserve_composer=True — its "
        "Escape keypress will tear down the Precise Edit canvas again"
    )


def test_edit_tool_still_targets_the_edit_button():
    """The selector moved into `_EDIT_SUBMIT_SELECTOR` so the canvas-readiness
    wait and the submit step poll the same control — they must never disagree
    about what identifies the edit canvas. Assert the EFFECTIVE selector (the
    constant's value, plus the tool referencing it) rather than a source
    literal, so this keeps guarding the behaviour instead of the spelling."""
    src = _edit_tool_source()
    assert agent_mod._EDIT_SUBMIT_SELECTOR == 'button[aria-label="Edit"]', (
        "the shared submit selector no longer points at the Edit button"
    )
    assert (
        "_EDIT_SUBMIT_SELECTOR" in src or 'button[aria-label="Edit"]' in src
    ), "grok_web_edit_image no longer targets the Precise Edit submit button"


def test_generate_tools_do_not_preserve_composer():
    """Generate has no special composer to protect; forcing the flag there
    would remove its Escape/Enter fallbacks for no reason."""
    for name in ("grok_web_generate_image", "grok_web_generate_image_batch"):
        tool = getattr(agent_mod, name)
        src = inspect.getsource(getattr(tool, "fn", tool))
        assert "preserve_composer" not in src, f"{name} should not set preserve_composer"


def test_submit_prompt_signature_defaults_to_generate_behaviour():
    """Default must stay False so every existing caller is unaffected."""
    sig = inspect.signature(agent_mod._submit_prompt)
    assert sig.parameters["preserve_composer"].default is False
    sig2 = inspect.signature(agent_mod._dismiss_overlays)
    assert sig2.parameters["use_escape"].default is True
