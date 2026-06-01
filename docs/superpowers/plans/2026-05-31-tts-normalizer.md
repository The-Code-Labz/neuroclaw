# TTS Normalizer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a standalone FastAPI normalization service at `/home/pydantic-compose/tts-normalizer/` that transforms AI-generated text into TTS-friendly form, and wire it into NeuroClaw's `synthesize()` function.

**Architecture:** Two-tier pipeline — synchronous regex/rule stages (MarkdownCleaner → URLHandler → TechnicalDetector → NumberConverter → AcronymExpander) followed by optional LLM assist (OpenRouter or LiteLLM, pluggable) with a TTL cache. NeuroClaw's `tts.ts` calls `POST /normalize` before dispatching to any TTS provider; if the service is unreachable it falls back silently to raw text.

**Tech Stack:** Python 3.12, FastAPI 0.115, Pydantic v2, uvicorn, httpx (async HTTP for LLM backends), num2words (integer→words), PyYAML, pytest + pytest-asyncio.

---

## File Map

**New service** at `/home/pydantic-compose/tts-normalizer/`:
```
requirements.txt
pytest.ini
Dockerfile
docker-compose.yml
README.md
config/
  default.yaml
  agents.yaml
app/
  __init__.py
  models.py          NormalizeRequest, NormalizeResponse, HealthResponse
  config.py          load_config(), resolve_effective_config(), dataclasses
  normalizer.py      TTSNormalizer — orchestrates stages + LLM
  cache.py           TTLCache (sha256 key, lazy expiry)
  pipeline/
    __init__.py      StageResult dataclass, PipelineStage Protocol
    markdown.py      Stage 1: MarkdownCleaner
    urls.py          Stage 2: URLHandler
    technical.py     Stage 3: TechnicalDetector (IPs, versions, hardware)
    numbers.py       Stage 4: NumberConverter
    acronyms.py      Stage 5: AcronymExpander
    whitespace.py    Stage 6: WhitespaceCleaner
  llm/
    __init__.py
    base.py          abstract LLMBackend
    openrouter.py    OpenRouterBackend
    litellm_backend.py  LiteLLMBackend
tests/
  __init__.py
  conftest.py        pipeline_cfg fixture, async test client fixture
  test_pipeline.py   unit tests per stage
  test_normalizer.py integration tests (full pipeline)
  test_api.py        FastAPI endpoint tests
```

**Modified in `/home/neuroclaw-v1/`:**
- `src/audio/tts.ts` — add `agentName?` to `TtsRequest`, add `maybeNormalize()`, call in `synthesize()`
- `src/tools/registry.ts` line ~712 — add `agentName: undefined` (no agent context available)
- `src/integrations/discord-voice.ts` lines ~350, ~378 — add `agentName` from agent lookup
- `src/dashboard/routes.ts` line ~4816 — add `agentName` from resolved agent
- `src/system/job-worker.ts` line ~290 — add `agentName: agent?.name`
- `.env.example` — add `TTS_NORMALIZER_URL`

---

## Task 1: Project scaffold

**Files:**
- Create: `/home/pydantic-compose/tts-normalizer/requirements.txt`
- Create: `/home/pydantic-compose/tts-normalizer/pytest.ini`
- Create: `/home/pydantic-compose/tts-normalizer/app/__init__.py`
- Create: `/home/pydantic-compose/tts-normalizer/app/pipeline/__init__stub.py` (empty for now)
- Create: `/home/pydantic-compose/tts-normalizer/app/llm/__init__.py`
- Create: `/home/pydantic-compose/tts-normalizer/tests/__init__.py`

- [ ] **Step 1: Create directory tree**

```bash
mkdir -p /home/pydantic-compose/tts-normalizer/{app/pipeline,app/llm,config,tests}
touch /home/pydantic-compose/tts-normalizer/app/__init__.py
touch /home/pydantic-compose/tts-normalizer/app/pipeline/__init__.py
touch /home/pydantic-compose/tts-normalizer/app/llm/__init__.py
touch /home/pydantic-compose/tts-normalizer/tests/__init__.py
```

- [ ] **Step 2: Write `requirements.txt`**

```
fastapi==0.115.5
uvicorn[standard]==0.32.1
pydantic==2.10.3
pyyaml==6.0.2
httpx==0.28.1
num2words==0.5.14
pytest==8.3.4
pytest-asyncio==0.24.0
httpx[httpx]==0.28.1
```

Save to `/home/pydantic-compose/tts-normalizer/requirements.txt`

- [ ] **Step 3: Write `pytest.ini`**

```ini
[pytest]
asyncio_mode = auto
testpaths = tests
```

Save to `/home/pydantic-compose/tts-normalizer/pytest.ini`

- [ ] **Step 4: Install deps and verify**

```bash
cd /home/pydantic-compose/tts-normalizer
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python -c "import fastapi, pydantic, num2words, yaml, httpx; print('OK')"
```

Expected output: `OK`

- [ ] **Step 5: Commit**

```bash
cd /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): project scaffold"
```

---

## Task 2: Pydantic models

**Files:**
- Create: `app/models.py`

- [ ] **Step 1: Write failing test**

Create `tests/test_models.py`:
```python
from app.models import NormalizeRequest, NormalizeResponse, HealthResponse

def test_normalize_request_defaults():
    req = NormalizeRequest(text="hello")
    assert req.mode is None
    assert req.agent is None
    assert req.llm_assist is None
    assert req.backend is None

def test_normalize_response_fields():
    r = NormalizeResponse(
        original="hi",
        normalized="hi",
        rules_applied=[],
        llm_used=False,
        backend=None,
        latency_ms=1.0,
    )
    assert r.llm_used is False

def test_health_response():
    h = HealthResponse(status="ok", cache_size=0)
    assert h.status == "ok"
```

- [ ] **Step 2: Run — expect ImportError**

```bash
cd /home/pydantic-compose/tts-normalizer && source .venv/bin/activate
pytest tests/test_models.py -v
```

Expected: `ImportError: cannot import name 'NormalizeRequest'`

- [ ] **Step 3: Write `app/models.py`**

```python
from __future__ import annotations
from typing import Literal, Optional
from pydantic import BaseModel

Mode = Literal["casual", "narration", "technical", "code", "roleplay", "phone", "mixed"]
Backend = Literal["openrouter", "litellm"]


class NormalizeRequest(BaseModel):
    text: str
    mode: Optional[Mode] = None
    agent: Optional[str] = None
    llm_assist: Optional[bool] = None
    backend: Optional[Backend] = None


class NormalizeResponse(BaseModel):
    original: str
    normalized: str
    rules_applied: list[str]
    llm_used: bool
    backend: Optional[str]
    latency_ms: float


class HealthResponse(BaseModel):
    status: str
    cache_size: int
```

- [ ] **Step 4: Run — expect PASS**

```bash
pytest tests/test_models.py -v
```

Expected: 3 passed

- [ ] **Step 5: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): Pydantic models"
```

---

## Task 3: Config YAML files + config loader

**Files:**
- Create: `config/default.yaml`
- Create: `config/agents.yaml`
- Create: `app/config.py`

- [ ] **Step 1: Write `config/default.yaml`**

```yaml
service:
  host: "0.0.0.0"
  port: 8080
  log_level: "info"

llm:
  backend: "openrouter"
  model: "google/gemini-2.0-flash-exp"
  temperature: 0.1
  max_tokens: 512
  cache_ttl_seconds: 3600
  timeout_seconds: 10

pipeline:
  ip_addresses:
    enabled: true
    style: "dot_words"
  urls:
    enabled: true
    strip_protocol: true
    strip_www: true
  versions:
    enabled: true
  numbers:
    enabled: true
  acronyms:
    enabled: true
    dictionary:
      GPT: "G P T"
      CPU: "C P U"
      GPU: "G P U"
      API: "A P I"
      DNS: "D N S"
      SQL: "S Q L"
      LLM: "L L M"
      RTX: "R T X"
      URL: "U R L"
      SSH: "S S H"
      TTS: "T T S"
      RAM: "R A M"
      SSD: "S S D"
      VPN: "V P N"
      CDN: "C D N"
      JWT: "J W T"
      HTTP: "H T T P"
      HTTPS: "H T T P S"
      RX: "R X"
      GTX: "G T X"
      GT: "G T"
  hardware:
    enabled: true
  markdown:
    enabled: true
    code_block_replacement: ""
  whitespace:
    enabled: true

modes:
  casual:    {llm_assist: false, acronym_expansion: true,  number_conversion: true}
  narration: {llm_assist: false, acronym_expansion: true,  number_conversion: true}
  technical: {llm_assist: false, acronym_expansion: true,  number_conversion: true}
  code:      {llm_assist: false, acronym_expansion: true,  number_conversion: false}
  roleplay:  {llm_assist: false, acronym_expansion: false, number_conversion: true}
  phone:     {llm_assist: false, acronym_expansion: false, number_conversion: true}
  mixed:     {llm_assist: true,  acronym_expansion: true,  number_conversion: true}
```

- [ ] **Step 2: Write `config/agents.yaml`**

```yaml
agents:
  Oracle:
    mode: technical
    extra_acronyms:
      VLAN: "V LAN"
      BGP: "B G P"
  Alfred:
    mode: narration
    llm_assist: false
  Batman:
    mode: casual
    acronym_expansion: false
    llm_assist: false
  Rias:
    mode: casual
    llm_assist: false
```

- [ ] **Step 3: Write failing test**

Create `tests/test_config.py`:
```python
import os
from pathlib import Path
from app.config import load_config, resolve_effective_config

CONFIG_DIR = Path(__file__).parent.parent / "config"

def test_load_config():
    cfg = load_config(CONFIG_DIR / "default.yaml", CONFIG_DIR / "agents.yaml")
    assert "GPT" in cfg.pipeline.acronym_dict
    assert cfg.pipeline.acronym_dict["GPT"] == "G P T"
    assert "casual" in cfg.modes
    assert cfg.modes["casual"].llm_assist is False
    assert "mixed" in cfg.modes
    assert cfg.modes["mixed"].llm_assist is True

def test_resolve_agent_oracle():
    cfg = load_config(CONFIG_DIR / "default.yaml", CONFIG_DIR / "agents.yaml")
    resolved = resolve_effective_config(None, "Oracle", None, None, cfg)
    assert resolved.mode == "technical"
    assert "VLAN" in resolved.pipeline.acronym_dict
    assert resolved.llm_assist is False

def test_resolve_request_overrides_agent():
    cfg = load_config(CONFIG_DIR / "default.yaml", CONFIG_DIR / "agents.yaml")
    resolved = resolve_effective_config("mixed", "Batman", None, None, cfg)
    assert resolved.mode == "mixed"
    assert resolved.llm_assist is True  # mixed mode overrides Batman's llm_assist=false

def test_resolve_llm_assist_override():
    cfg = load_config(CONFIG_DIR / "default.yaml", CONFIG_DIR / "agents.yaml")
    resolved = resolve_effective_config(None, None, True, "litellm", cfg)
    assert resolved.llm_assist is True
    assert resolved.backend_override == "litellm"

def test_unknown_agent_uses_defaults():
    cfg = load_config(CONFIG_DIR / "default.yaml", CONFIG_DIR / "agents.yaml")
    resolved = resolve_effective_config(None, "Unknown", None, None, cfg)
    assert resolved.mode == "casual"
```

- [ ] **Step 4: Run — expect ImportError**

```bash
pytest tests/test_config.py -v
```

Expected: `ImportError: cannot import name 'load_config'`

- [ ] **Step 5: Write `app/config.py`**

```python
from __future__ import annotations
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional
import yaml

_DEFAULT_CONFIG = Path(__file__).parent.parent / "config" / "default.yaml"
_DEFAULT_AGENTS = Path(__file__).parent.parent / "config" / "agents.yaml"


@dataclass
class LLMConfig:
    backend: str = "openrouter"
    model: str = "google/gemini-2.0-flash-exp"
    temperature: float = 0.1
    max_tokens: int = 512
    cache_ttl_seconds: int = 3600
    timeout_seconds: int = 10


@dataclass
class ModeConfig:
    llm_assist: bool = False
    acronym_expansion: bool = True
    number_conversion: bool = True


@dataclass
class PipelineConfig:
    ip_style: str = "dot_words"
    strip_protocol: bool = True
    strip_www: bool = True
    code_block_replacement: str = ""
    acronym_dict: dict = field(default_factory=dict)


@dataclass
class ServiceConfig:
    host: str = "0.0.0.0"
    port: int = 8080
    log_level: str = "info"


@dataclass
class ResolvedConfig:
    mode: str
    llm_assist: bool
    acronym_expansion: bool
    number_conversion: bool
    pipeline: PipelineConfig
    llm: LLMConfig
    backend_override: Optional[str] = None


@dataclass
class AppConfig:
    service: ServiceConfig
    llm: LLMConfig
    pipeline: PipelineConfig
    modes: dict  # str -> ModeConfig
    agents: dict  # str -> raw dict


def load_config(
    config_path: Path = _DEFAULT_CONFIG,
    agents_path: Path = _DEFAULT_AGENTS,
) -> AppConfig:
    with open(config_path) as f:
        data = yaml.safe_load(f)

    agents_data: dict = {}
    if agents_path.exists():
        with open(agents_path) as f:
            raw = yaml.safe_load(f)
            agents_data = (raw or {}).get("agents", {})

    p = data.get("pipeline", {})
    pipeline = PipelineConfig(
        ip_style=p.get("ip_addresses", {}).get("style", "dot_words"),
        strip_protocol=p.get("urls", {}).get("strip_protocol", True),
        strip_www=p.get("urls", {}).get("strip_www", True),
        code_block_replacement=p.get("markdown", {}).get("code_block_replacement", ""),
        acronym_dict=p.get("acronyms", {}).get("dictionary", {}),
    )

    lc = data.get("llm", {})
    llm = LLMConfig(
        backend=os.getenv("TTS_LLM_BACKEND", lc.get("backend", "openrouter")),
        model=os.getenv("OPENROUTER_MODEL", lc.get("model", "google/gemini-2.0-flash-exp")),
        temperature=lc.get("temperature", 0.1),
        max_tokens=lc.get("max_tokens", 512),
        cache_ttl_seconds=lc.get("cache_ttl_seconds", 3600),
        timeout_seconds=lc.get("timeout_seconds", 10),
    )

    modes_raw = data.get("modes", {})
    modes = {
        name: ModeConfig(
            llm_assist=bool(mc.get("llm_assist", False)),
            acronym_expansion=bool(mc.get("acronym_expansion", True)),
            number_conversion=bool(mc.get("number_conversion", True)),
        )
        for name, mc in modes_raw.items()
    }
    modes.setdefault("casual", ModeConfig())

    svc = data.get("service", {})
    service = ServiceConfig(
        host=os.getenv("HOST", svc.get("host", "0.0.0.0")),
        port=int(os.getenv("TTS_NORMALIZER_PORT", svc.get("port", 8080))),
        log_level=os.getenv("LOG_LEVEL", svc.get("log_level", "info")),
    )

    return AppConfig(service=service, llm=llm, pipeline=pipeline, modes=modes, agents=agents_data)


def resolve_effective_config(
    req_mode: Optional[str],
    req_agent: Optional[str],
    req_llm_assist: Optional[bool],
    req_backend: Optional[str],
    app: AppConfig,
) -> ResolvedConfig:
    # Start: casual defaults
    mode_name = "casual"
    base = app.modes.get("casual", ModeConfig())
    llm_assist = base.llm_assist
    acronym_expansion = base.acronym_expansion
    number_conversion = base.number_conversion
    extra_acronyms: dict = {}

    # Agent profile
    if req_agent and req_agent in app.agents:
        profile = app.agents[req_agent]
        if "mode" in profile:
            mode_name = profile["mode"]
            m = app.modes.get(mode_name, base)
            llm_assist = m.llm_assist
            acronym_expansion = m.acronym_expansion
            number_conversion = m.number_conversion
        if "llm_assist" in profile:
            llm_assist = bool(profile["llm_assist"])
        if "acronym_expansion" in profile:
            acronym_expansion = bool(profile["acronym_expansion"])
        extra_acronyms = profile.get("extra_acronyms", {})

    # Request mode (overrides agent profile mode)
    if req_mode:
        mode_name = req_mode
        m = app.modes.get(req_mode, base)
        llm_assist = m.llm_assist
        acronym_expansion = m.acronym_expansion
        number_conversion = m.number_conversion

    # Request llm_assist (highest priority)
    if req_llm_assist is not None:
        llm_assist = req_llm_assist

    combined = {**app.pipeline.acronym_dict, **extra_acronyms}
    pipeline = PipelineConfig(
        ip_style=app.pipeline.ip_style,
        strip_protocol=app.pipeline.strip_protocol,
        strip_www=app.pipeline.strip_www,
        code_block_replacement=app.pipeline.code_block_replacement,
        acronym_dict=combined,
    )

    return ResolvedConfig(
        mode=mode_name,
        llm_assist=llm_assist,
        acronym_expansion=acronym_expansion,
        number_conversion=number_conversion,
        pipeline=pipeline,
        llm=app.llm,
        backend_override=req_backend,
    )
```

- [ ] **Step 6: Run — expect PASS**

```bash
pytest tests/test_config.py -v
```

Expected: 5 passed

- [ ] **Step 7: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): config loader + YAML files"
```

---

## Task 4: Pipeline protocol + conftest

**Files:**
- Modify: `app/pipeline/__init__.py`
- Create: `tests/conftest.py`

- [ ] **Step 1: Write `app/pipeline/__init__.py`**

```python
from __future__ import annotations
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from app.config import PipelineConfig


@dataclass
class StageResult:
    text: str
    rules_applied: list[str] = field(default_factory=list)


class PipelineStage(Protocol):
    def process(self, text: str, cfg: "PipelineConfig") -> StageResult:
        ...
```

- [ ] **Step 2: Write `tests/conftest.py`**

```python
import pytest
from pathlib import Path
from app.config import PipelineConfig, load_config, AppConfig

_CONFIG_DIR = Path(__file__).parent.parent / "config"


@pytest.fixture
def pipeline_cfg() -> PipelineConfig:
    return PipelineConfig(
        ip_style="dot_words",
        strip_protocol=True,
        strip_www=True,
        code_block_replacement="",
        acronym_dict={
            "GPT": "G P T",
            "CPU": "C P U",
            "GPU": "G P U",
            "API": "A P I",
            "LLM": "L L M",
            "RTX": "R T X",
            "SSH": "S S H",
        },
    )


@pytest.fixture
def app_config() -> AppConfig:
    return load_config(
        _CONFIG_DIR / "default.yaml",
        _CONFIG_DIR / "agents.yaml",
    )
```

- [ ] **Step 3: Verify fixtures import cleanly**

```bash
pytest tests/conftest.py --collect-only
```

Expected: no errors, fixtures collected

- [ ] **Step 4: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): pipeline protocol + test fixtures"
```

---

## Task 5: MarkdownCleaner

**Files:**
- Create: `app/pipeline/markdown.py`
- Modify: `tests/test_pipeline.py` (create file, add markdown section)

- [ ] **Step 1: Write failing tests**

Create `tests/test_pipeline.py`:
```python
import pytest
from app.config import PipelineConfig
from app.pipeline import StageResult


# ── Markdown ────────────────────────────────────────────────────────────────

def test_markdown_strips_fenced_code_block(pipeline_cfg):
    from app.pipeline.markdown import MarkdownCleaner
    r = MarkdownCleaner().process("Here:\n```python\nx = 1\n```\nDone.", pipeline_cfg)
    assert "x = 1" not in r.text
    assert "Done." in r.text
    assert "markdown_code_block" in r.rules_applied

def test_markdown_strips_inline_code(pipeline_cfg):
    from app.pipeline.markdown import MarkdownCleaner
    r = MarkdownCleaner().process("Run `pip install foo` now.", pipeline_cfg)
    assert "`" not in r.text
    assert "pip install foo" in r.text
    assert "markdown_inline_code" in r.rules_applied

def test_markdown_strips_link(pipeline_cfg):
    from app.pipeline.markdown import MarkdownCleaner
    r = MarkdownCleaner().process("See [the docs](https://example.com) for details.", pipeline_cfg)
    assert "the docs" in r.text
    assert "https://example.com" not in r.text
    assert "markdown_link" in r.rules_applied

def test_markdown_strips_heading(pipeline_cfg):
    from app.pipeline.markdown import MarkdownCleaner
    r = MarkdownCleaner().process("## Section Header\nBody.", pipeline_cfg)
    assert "##" not in r.text
    assert "Section Header" in r.text

def test_markdown_strips_bold(pipeline_cfg):
    from app.pipeline.markdown import MarkdownCleaner
    r = MarkdownCleaner().process("This is **important** text.", pipeline_cfg)
    assert "**" not in r.text
    assert "important" in r.text

def test_markdown_strips_table(pipeline_cfg):
    from app.pipeline.markdown import MarkdownCleaner
    table = "| Col1 | Col2 |\n|------|------|\n| A | B |"
    r = MarkdownCleaner().process(table, pipeline_cfg)
    assert "|" not in r.text

def test_markdown_strips_html_tags(pipeline_cfg):
    from app.pipeline.markdown import MarkdownCleaner
    r = MarkdownCleaner().process("Hello <br/> world.", pipeline_cfg)
    assert "<br/>" not in r.text
    assert "Hello" in r.text

def test_markdown_no_change_returns_empty_rules(pipeline_cfg):
    from app.pipeline.markdown import MarkdownCleaner
    r = MarkdownCleaner().process("Plain text only.", pipeline_cfg)
    assert r.text == "Plain text only."
    assert r.rules_applied == []
```

- [ ] **Step 2: Run — expect ImportError**

```bash
pytest tests/test_pipeline.py -k "markdown" -v
```

Expected: `ImportError: cannot import name 'MarkdownCleaner'`

- [ ] **Step 3: Write `app/pipeline/markdown.py`**

```python
from __future__ import annotations
import re
from app.pipeline import StageResult
from app.config import PipelineConfig


class MarkdownCleaner:
    def process(self, text: str, cfg: PipelineConfig) -> StageResult:
        rules: list[str] = []
        result = text

        # Fenced code blocks ```...``` and ~~~...~~~
        fenced = re.sub(r"```[\s\S]*?```", cfg.code_block_replacement, result)
        fenced = re.sub(r"~~~[\s\S]*?~~~", cfg.code_block_replacement, fenced)
        if fenced != result:
            rules.append("markdown_code_block")
            result = fenced

        # Inline code `...`
        inline = re.sub(r"`([^`\n]+)`", r"\1", result)
        if inline != result:
            rules.append("markdown_inline_code")
            result = inline

        # Markdown links [text](url) → text
        links = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", result)
        if links != result:
            rules.append("markdown_link")
            result = links

        # Headings ## Header → Header
        headings = re.sub(r"^#{1,6}\s+", "", result, flags=re.MULTILINE)
        if headings != result:
            rules.append("markdown_heading")
            result = headings

        # Bold **text** or __text__ → text
        bold = re.sub(r"\*\*(.+?)\*\*", r"\1", result)
        bold = re.sub(r"__(.+?)__", r"\1", bold)
        if bold != result:
            rules.append("markdown_bold")
            result = bold

        # Italic *text* or _text_ → text
        italic = re.sub(r"\*(.+?)\*", r"\1", result)
        italic = re.sub(r"(?<!\w)_(.+?)_(?!\w)", r"\1", italic)
        if italic != result:
            rules.append("markdown_italic")
            result = italic

        # Tables (lines containing |...|)
        table = re.sub(r"^\|.+\|$", "", result, flags=re.MULTILINE)
        table = re.sub(r"^\s*\|[-:|\s]+\|\s*$", "", table, flags=re.MULTILINE)
        if table != result:
            rules.append("markdown_table")
            result = table

        # HTML tags
        html = re.sub(r"<[^>]+>", "", result)
        if html != result:
            rules.append("html_tag")
            result = html

        return StageResult(text=result, rules_applied=rules)
```

- [ ] **Step 4: Run — expect PASS**

```bash
pytest tests/test_pipeline.py -k "markdown" -v
```

Expected: 8 passed

- [ ] **Step 5: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): MarkdownCleaner stage"
```

---

## Task 6: URLHandler

**Files:**
- Create: `app/pipeline/urls.py`
- Modify: `tests/test_pipeline.py` (append URL tests)

- [ ] **Step 1: Append failing tests to `tests/test_pipeline.py`**

```python
# ── URL ─────────────────────────────────────────────────────────────────────

def test_url_converts_full_url(pipeline_cfg):
    from app.pipeline.urls import URLHandler
    r = URLHandler().process("Server at https://auth.neurolabz.com/login", pipeline_cfg)
    assert r.text == "Server at auth dot neurolabz dot com"
    assert "url" in r.rules_applied

def test_url_strips_www(pipeline_cfg):
    from app.pipeline.urls import URLHandler
    r = URLHandler().process("Visit https://www.google.com", pipeline_cfg)
    assert r.text == "Visit google dot com"

def test_url_strips_path(pipeline_cfg):
    from app.pipeline.urls import URLHandler
    r = URLHandler().process("See https://example.com/docs/api", pipeline_cfg)
    assert r.text == "See example dot com"

def test_url_bare_domain_unchanged(pipeline_cfg):
    from app.pipeline.urls import URLHandler
    r = URLHandler().process("contact support today", pipeline_cfg)
    assert r.text == "contact support today"
    assert r.rules_applied == []

def test_url_http_protocol(pipeline_cfg):
    from app.pipeline.urls import URLHandler
    r = URLHandler().process("http://example.com", pipeline_cfg)
    assert r.text == "example dot com"
```

- [ ] **Step 2: Run — expect ImportError**

```bash
pytest tests/test_pipeline.py -k "url" -v
```

Expected: `ImportError: cannot import name 'URLHandler'`

- [ ] **Step 3: Write `app/pipeline/urls.py`**

```python
from __future__ import annotations
import re
from app.pipeline import StageResult
from app.config import PipelineConfig

_URL_RE = re.compile(
    r"https?://"
    r"(?:www\.)?"
    r"([a-zA-Z0-9][-a-zA-Z0-9]*(?:\.[a-zA-Z0-9][-a-zA-Z0-9]*)+)"
    r"(?:/[^\s,;!?\"'<>()\[\]{}]*)?"
)


class URLHandler:
    def process(self, text: str, cfg: PipelineConfig) -> StageResult:
        rules: list[str] = []

        def _replace(m: re.Match) -> str:
            full = m.group(0)
            # Strip protocol
            without_proto = re.sub(r"^https?://", "", full)
            # Strip path (everything after first /)
            domain = without_proto.split("/")[0]
            # Strip www if configured
            if cfg.strip_www and domain.startswith("www."):
                domain = domain[4:]
            return " dot ".join(domain.split("."))

        replaced = _URL_RE.sub(_replace, text)
        if replaced != text:
            rules.append("url")
        return StageResult(text=replaced, rules_applied=rules)
```

- [ ] **Step 4: Run — expect PASS**

```bash
pytest tests/test_pipeline.py -k "url" -v
```

Expected: 5 passed

- [ ] **Step 5: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): URLHandler stage"
```

---

## Task 7: TechnicalDetector (IPs, versions, hardware)

**Files:**
- Create: `app/pipeline/technical.py`
- Modify: `tests/test_pipeline.py` (append technical tests)

- [ ] **Step 1: Append failing tests**

```python
# ── Technical ────────────────────────────────────────────────────────────────

def test_tech_ip_dot_words(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    r = TechnicalDetector().process("Server at 10.0.1.8 is up.", pipeline_cfg)
    assert r.text == "Server at ten dot zero dot one dot eight is up."
    assert "ip_address" in r.rules_applied

def test_tech_ip_digit_words(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    cfg = PipelineConfig(ip_style="digit_words", acronym_dict={})
    r = TechnicalDetector().process("10.0.1.8", cfg)
    assert r.text == "one zero dot zero dot one dot eight"

def test_tech_version_two_part(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    r = TechnicalDetector().process("Running 3.5 in prod.", pipeline_cfg)
    assert r.text == "Running three point five in prod."
    assert "version_number" in r.rules_applied

def test_tech_version_three_part(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    r = TechnicalDetector().process("v3.5.17", pipeline_cfg)
    assert r.text == "version three point five point seventeen"

def test_tech_rtx_basic(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    r = TechnicalDetector().process("Has RTX 3080.", pipeline_cfg)
    assert r.text == "Has R T X thirty eighty."
    assert "hardware_name" in r.rules_applied

def test_tech_rtx_ti_suffix(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    r = TechnicalDetector().process("RTX 3060 Ti", pipeline_cfg)
    assert r.text == "R T X thirty sixty T I"

def test_tech_rtx_super_suffix(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    r = TechnicalDetector().process("RTX 2080 Super", pipeline_cfg)
    assert r.text == "R T X twenty eighty Super"

def test_tech_rx_zero_last_two(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    r = TechnicalDetector().process("RX 6700 XT", pipeline_cfg)
    assert r.text == "R X sixty-seven hundred X T"

def test_tech_ip_not_confused_with_version(pipeline_cfg):
    from app.pipeline.technical import TechnicalDetector
    r = TechnicalDetector().process("IP 192.168.1.1 ver 2.0", pipeline_cfg)
    assert "one dot one dot one" in r.text   # IP matched first
    assert "two point zero" in r.text         # version matched after
```

- [ ] **Step 2: Run — expect ImportError**

```bash
pytest tests/test_pipeline.py -k "tech" -v
```

- [ ] **Step 3: Write `app/pipeline/technical.py`**

```python
from __future__ import annotations
import re
from num2words import num2words
from app.pipeline import StageResult
from app.config import PipelineConfig

_IP_RE = re.compile(r"\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b")
_VERSION_RE = re.compile(r"\bv?(\d+)\.(\d+)(?:\.(\d+))?\b")
_GPU_RE = re.compile(r"\b(RTX|GTX|GT|RX)\s+(\d{4})\s*(Ti|Super|XT|SUPER|OC)?\b", re.IGNORECASE)

_WORD_SUFFIXES = {"super"}


def _n2w(n: int) -> str:
    return num2words(n).replace(" and ", " ")


def _ip_to_words(m: re.Match, style: str) -> str:
    octets = [m.group(i) for i in range(1, 5)]
    if style == "digit_words":
        parts = [" ".join(_n2w(int(d)) for d in o) for o in octets]
    else:
        parts = [_n2w(int(o)) for o in octets]
    return " dot ".join(parts)


def _version_to_words(m: re.Match) -> str:
    parts = [m.group(1), m.group(2)]
    if m.group(3) is not None:
        parts.append(m.group(3))
    spoken = " point ".join(_n2w(int(p)) for p in parts)
    return f"version {spoken}" if m.group(0).startswith("v") else spoken


def _gpu_suffix_to_words(suffix: str) -> str:
    if suffix.lower() in _WORD_SUFFIXES:
        return suffix.capitalize()
    return " ".join(c.upper() for c in suffix)


def _gpu_number_to_words(digits: str) -> str:
    first2 = int(digits[:2])
    last2 = int(digits[2:])
    first_word = _n2w(first2)
    if last2 == 0:
        return f"{first_word} hundred"
    return f"{first_word} {_n2w(last2)}"


class TechnicalDetector:
    def process(self, text: str, cfg: PipelineConfig) -> StageResult:
        rules: list[str] = []
        result = text

        # IPs first — avoids version regex treating them as 4-part versions
        replaced = _IP_RE.sub(lambda m: _ip_to_words(m, cfg.ip_style), result)
        if replaced != result:
            rules.append("ip_address")
            result = replaced

        # GPU hardware — before version so e.g. "3080" isn't consumed as "308.0"
        def _replace_gpu(m: re.Match) -> str:
            prefix = " ".join(c.upper() for c in m.group(1).upper())
            number_words = _gpu_number_to_words(m.group(2))
            suffix_raw = m.group(3)
            suffix_words = f" {_gpu_suffix_to_words(suffix_raw)}" if suffix_raw else ""
            return f"{prefix} {number_words}{suffix_words}"

        replaced = _GPU_RE.sub(_replace_gpu, result)
        if replaced != result:
            rules.append("hardware_name")
            result = replaced

        # Version numbers
        replaced = _VERSION_RE.sub(_version_to_words, result)
        if replaced != result:
            rules.append("version_number")
            result = replaced

        return StageResult(text=result, rules_applied=rules)
```

- [ ] **Step 4: Run — expect PASS**

```bash
pytest tests/test_pipeline.py -k "tech" -v
```

Expected: 9 passed

- [ ] **Step 5: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): TechnicalDetector stage"
```

---

## Task 8: NumberConverter

**Files:**
- Create: `app/pipeline/numbers.py`
- Modify: `tests/test_pipeline.py` (append number tests)

- [ ] **Step 1: Append failing tests**

```python
# ── Numbers ──────────────────────────────────────────────────────────────────

def test_num_integer(pipeline_cfg):
    from app.pipeline.numbers import NumberConverter
    r = NumberConverter().process("There are 111 items.", pipeline_cfg)
    assert r.text == "There are one hundred eleven items."
    assert "number" in r.rules_applied

def test_num_large_integer(pipeline_cfg):
    from app.pipeline.numbers import NumberConverter
    r = NumberConverter().process("12345 bytes", pipeline_cfg)
    assert r.text == "twelve thousand three hundred forty-five bytes"

def test_num_currency(pipeline_cfg):
    from app.pipeline.numbers import NumberConverter
    r = NumberConverter().process("Cost is $1,247.50", pipeline_cfg)
    assert r.text == "Cost is one thousand two hundred forty-seven dollars and fifty cents"
    assert "currency" in r.rules_applied

def test_num_percentage(pipeline_cfg):
    from app.pipeline.numbers import NumberConverter
    r = NumberConverter().process("CPU at 9.9%", pipeline_cfg)
    assert r.text == "CPU at nine point nine percent"
    assert "percentage" in r.rules_applied

def test_num_date(pipeline_cfg):
    from app.pipeline.numbers import NumberConverter
    r = NumberConverter().process("Date: 01/15/2026", pipeline_cfg)
    assert r.text == "Date: January fifteenth, twenty twenty-six"
    assert "date" in r.rules_applied

def test_num_time(pipeline_cfg):
    from app.pipeline.numbers import NumberConverter
    r = NumberConverter().process("At 3:45 PM", pipeline_cfg)
    assert r.text == "At three forty-five P M"
    assert "time" in r.rules_applied

def test_num_phone(pipeline_cfg):
    from app.pipeline.numbers import NumberConverter
    r = NumberConverter().process("Call 7025551234", pipeline_cfg)
    assert r.text == "Call seven zero two five five five one two three four"
    assert "phone_number" in r.rules_applied

def test_num_single_digit_unchanged(pipeline_cfg):
    from app.pipeline.numbers import NumberConverter
    r = NumberConverter().process("I have 1 cat", pipeline_cfg)
    assert r.text == "I have 1 cat"
```

- [ ] **Step 2: Run — expect ImportError**

```bash
pytest tests/test_pipeline.py -k "num" -v
```

- [ ] **Step 3: Write `app/pipeline/numbers.py`**

```python
from __future__ import annotations
import re
from datetime import datetime
from num2words import num2words
from app.pipeline import StageResult
from app.config import PipelineConfig

_MONTHS = ["January","February","March","April","May","June",
           "July","August","September","October","November","December"]


def _n2w(n: int) -> str:
    return num2words(n).replace(" and ", " ")


def _year_to_words(year: int) -> str:
    first, second = year // 100, year % 100
    return f"{_n2w(first)} hundred" if second == 0 else f"{_n2w(first)} {_n2w(second)}"


def _currency_to_words(m: re.Match) -> str:
    amount = m.group(1).replace(",", "")
    if "." in amount:
        dol_s, cen_s = amount.split(".", 1)
        dollars, cents = int(dol_s), int(cen_s[:2].ljust(2, "0"))
    else:
        dollars, cents = int(amount), 0
    result = f"{_n2w(dollars)} dollar{'s' if dollars != 1 else ''}"
    if cents > 0:
        result += f" and {_n2w(cents)} cent{'s' if cents != 1 else ''}"
    return result


def _percent_to_words(m: re.Match) -> str:
    n = m.group(1)
    if "." in n:
        i, d = n.split(".", 1)
        return f"{_n2w(int(i))} point {_n2w(int(d))} percent"
    return f"{_n2w(int(n))} percent"


def _date_to_words(m: re.Match) -> str:
    try:
        dt = datetime.strptime(m.group(0), "%m/%d/%Y")
        day_ord = num2words(dt.day, to="ordinal")
        return f"{_MONTHS[dt.month - 1]} {day_ord}, {_year_to_words(dt.year)}"
    except ValueError:
        return m.group(0)


def _time_to_words(m: re.Match) -> str:
    hour, minute = int(m.group(1)), int(m.group(2))
    period = " ".join(m.group(3).upper())
    if minute == 0:
        return f"{_n2w(hour)} o'clock {period}"
    return f"{_n2w(hour)} {_n2w(minute)} {period}"


class NumberConverter:
    def process(self, text: str, cfg: PipelineConfig) -> StageResult:
        rules: list[str] = []
        result = text

        # Date MM/DD/YYYY — most specific, first
        r2 = re.sub(
            r"\b(0[1-9]|1[0-2])/(0[1-9]|[12]\d|3[01])/(\d{4})\b",
            _date_to_words, result
        )
        if r2 != result:
            rules.append("date"); result = r2

        # Time H:MM AM/PM
        r2 = re.sub(r"\b(\d{1,2}):(\d{2})\s*(AM|PM)\b", _time_to_words, result, flags=re.IGNORECASE)
        if r2 != result:
            rules.append("time"); result = r2

        # Currency $1,234.56
        r2 = re.sub(r"\$(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?)", _currency_to_words, result)
        if r2 != result:
            rules.append("currency"); result = r2

        # Percentage 9.9%
        r2 = re.sub(r"\b(\d+(?:\.\d+)?)%", _percent_to_words, result)
        if r2 != result:
            rules.append("percentage"); result = r2

        # Phone (10 consecutive digits)
        r2 = re.sub(r"\b(\d{10})\b",
                    lambda m: " ".join(_n2w(int(d)) for d in m.group(0)), result)
        if r2 != result:
            rules.append("phone_number"); result = r2

        # Integers with commas
        r2 = re.sub(r"\b\d{1,3}(?:,\d{3})+\b",
                    lambda m: _n2w(int(m.group(0).replace(",", ""))), result)
        if r2 != result:
            rules.append("number"); result = r2

        # Plain integers 2+ digits (skip single digits)
        r2 = re.sub(r"\b\d{2,}\b", lambda m: _n2w(int(m.group(0))), result)
        if r2 != result:
            rules.append("number"); result = r2

        return StageResult(text=result, rules_applied=list(dict.fromkeys(rules)))
```

- [ ] **Step 4: Run — expect PASS**

```bash
pytest tests/test_pipeline.py -k "num" -v
```

Expected: 8 passed

- [ ] **Step 5: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): NumberConverter stage"
```

---

## Task 9: AcronymExpander + WhitespaceCleaner

**Files:**
- Create: `app/pipeline/acronyms.py`
- Create: `app/pipeline/whitespace.py`
- Modify: `tests/test_pipeline.py` (append tests)

- [ ] **Step 1: Append failing tests**

```python
# ── Acronyms ─────────────────────────────────────────────────────────────────

def test_acronym_expands_known(pipeline_cfg):
    from app.pipeline.acronyms import AcronymExpander
    r = AcronymExpander().process("Using GPT for inference.", pipeline_cfg)
    assert r.text == "Using G P T for inference."
    assert "acronym" in r.rules_applied

def test_acronym_skips_unknown(pipeline_cfg):
    from app.pipeline.acronyms import AcronymExpander
    r = AcronymExpander().process("The ZORK system.", pipeline_cfg)
    assert r.text == "The ZORK system."
    assert r.rules_applied == []

def test_acronym_case_sensitive(pipeline_cfg):
    from app.pipeline.acronyms import AcronymExpander
    r = AcronymExpander().process("gpt is lowercase.", pipeline_cfg)
    assert r.text == "gpt is lowercase."

def test_acronym_multiple_in_one_sentence(pipeline_cfg):
    from app.pipeline.acronyms import AcronymExpander
    r = AcronymExpander().process("CPU and GPU usage.", pipeline_cfg)
    assert "C P U" in r.text
    assert "G P U" in r.text

# ── Whitespace ────────────────────────────────────────────────────────────────

def test_whitespace_collapses_double_spaces(pipeline_cfg):
    from app.pipeline.whitespace import WhitespaceCleaner
    r = WhitespaceCleaner().process("Hello  world", pipeline_cfg)
    assert r.text == "Hello world"
    assert "whitespace" in r.rules_applied

def test_whitespace_strips_trailing(pipeline_cfg):
    from app.pipeline.whitespace import WhitespaceCleaner
    r = WhitespaceCleaner().process("Hello world   ", pipeline_cfg)
    assert r.text == "Hello world"

def test_whitespace_collapses_newlines(pipeline_cfg):
    from app.pipeline.whitespace import WhitespaceCleaner
    r = WhitespaceCleaner().process("Para 1\n\n\n\nPara 2", pipeline_cfg)
    assert "\n\n\n" not in r.text

def test_whitespace_normalizes_hyphen_after_uppercase(pipeline_cfg):
    from app.pipeline.whitespace import WhitespaceCleaner
    # "T-five" → "T five" (cleans up GPT-5.5 after stages process it)
    r = WhitespaceCleaner().process("G P T-five point five", pipeline_cfg)
    assert r.text == "G P T five point five"
    assert "hyphen_normalize" in r.rules_applied
```

- [ ] **Step 2: Run — expect ImportError**

```bash
pytest tests/test_pipeline.py -k "acronym or whitespace" -v
```

- [ ] **Step 3: Write `app/pipeline/acronyms.py`**

```python
from __future__ import annotations
import re
from app.pipeline import StageResult
from app.config import PipelineConfig


class AcronymExpander:
    def process(self, text: str, cfg: PipelineConfig) -> StageResult:
        rules: list[str] = []
        result = text
        for acronym, expansion in cfg.acronym_dict.items():
            pattern = r"\b" + re.escape(acronym) + r"\b"
            replaced = re.sub(pattern, expansion, result)
            if replaced != result:
                rules.append("acronym")
                result = replaced
        return StageResult(text=result, rules_applied=list(dict.fromkeys(rules)))
```

- [ ] **Step 4: Write `app/pipeline/whitespace.py`**

```python
from __future__ import annotations
import re
from app.pipeline import StageResult
from app.config import PipelineConfig


class WhitespaceCleaner:
    def process(self, text: str, cfg: PipelineConfig) -> StageResult:
        rules: list[str] = []
        result = text

        # Uppercase letter followed by hyphen + word char: T-five → T five
        dashed = re.sub(r"([A-Z])-(\w)", r"\1 \2", result)
        if dashed != result:
            rules.append("hyphen_normalize")
            result = dashed

        # Collapse multiple spaces
        spaced = re.sub(r"  +", " ", result)
        if spaced != result:
            rules.append("whitespace")
            result = spaced

        # Collapse 3+ newlines to 2
        nl = re.sub(r"\n{3,}", "\n\n", result)
        if nl != result:
            rules.append("whitespace")
            result = nl

        # Strip trailing whitespace per line
        stripped = "\n".join(line.rstrip() for line in result.split("\n"))
        if stripped != result:
            rules.append("whitespace")
            result = stripped

        return StageResult(text=result.strip(), rules_applied=list(dict.fromkeys(rules)))
```

- [ ] **Step 5: Run — expect PASS**

```bash
pytest tests/test_pipeline.py -k "acronym or whitespace" -v
```

Expected: 8 passed

- [ ] **Step 6: Run full pipeline suite**

```bash
pytest tests/test_pipeline.py -v
```

Expected: all passed

- [ ] **Step 7: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): AcronymExpander + WhitespaceCleaner stages"
```

---

## Task 10: TTSNormalizer (rules pipeline)

**Files:**
- Create: `app/normalizer.py`
- Create: `tests/test_normalizer.py`

- [ ] **Step 1: Write failing integration tests**

Create `tests/test_normalizer.py`:
```python
import pytest
from app.models import NormalizeRequest
from app.normalizer import TTSNormalizer


@pytest.mark.asyncio
async def test_spec_example(app_config):
    n = TTSNormalizer(app_config)
    req = NormalizeRequest(text="Server available at 10.0.1.8 running RTX 3080 with GPT-5.5.")
    result = await n.normalize(req)
    assert "ten dot zero dot one dot eight" in result.normalized
    assert "R T X thirty eighty" in result.normalized
    assert "G P T" in result.normalized
    assert result.llm_used is False

@pytest.mark.asyncio
async def test_markdown_stripped(app_config):
    n = TTSNormalizer(app_config)
    req = NormalizeRequest(text="## Heading\nHere is `code`.")
    result = await n.normalize(req)
    assert "##" not in result.normalized
    assert "`" not in result.normalized

@pytest.mark.asyncio
async def test_code_mode_skips_number_conversion(app_config):
    n = TTSNormalizer(app_config)
    req = NormalizeRequest(text="offset 1024", mode="code")
    result = await n.normalize(req)
    # code mode has number_conversion=false — numbers should NOT be expanded
    assert "1024" in result.normalized

@pytest.mark.asyncio
async def test_batman_skips_acronym_expansion(app_config):
    n = TTSNormalizer(app_config)
    req = NormalizeRequest(text="Use the API now.", agent="Batman")
    result = await n.normalize(req)
    # Batman profile: acronym_expansion=false
    assert "API" in result.normalized

@pytest.mark.asyncio
async def test_oracle_extra_acronyms(app_config):
    n = TTSNormalizer(app_config)
    req = NormalizeRequest(text="Check the VLAN config.", agent="Oracle")
    result = await n.normalize(req)
    assert "V LAN" in result.normalized

@pytest.mark.asyncio
async def test_rules_applied_list(app_config):
    n = TTSNormalizer(app_config)
    req = NormalizeRequest(text="IP 10.0.0.1 with GPT model.")
    result = await n.normalize(req)
    assert "ip_address" in result.rules_applied
    assert "acronym" in result.rules_applied

@pytest.mark.asyncio
async def test_latency_ms_populated(app_config):
    n = TTSNormalizer(app_config)
    result = await TTSNormalizer(app_config).normalize(NormalizeRequest(text="hello"))
    assert result.latency_ms >= 0
```

- [ ] **Step 2: Run — expect ImportError**

```bash
pytest tests/test_normalizer.py -v
```

Expected: `ImportError: cannot import name 'TTSNormalizer'`

- [ ] **Step 3: Write `app/normalizer.py`**

```python
from __future__ import annotations
import time
from app.models import NormalizeRequest, NormalizeResponse
from app.config import AppConfig, resolve_effective_config
from app.pipeline.markdown import MarkdownCleaner
from app.pipeline.urls import URLHandler
from app.pipeline.technical import TechnicalDetector
from app.pipeline.numbers import NumberConverter
from app.pipeline.acronyms import AcronymExpander
from app.pipeline.whitespace import WhitespaceCleaner


class TTSNormalizer:
    def __init__(self, app_config: AppConfig) -> None:
        self._config = app_config
        self._markdown = MarkdownCleaner()
        self._urls = URLHandler()
        self._technical = TechnicalDetector()
        self._numbers = NumberConverter()
        self._acronyms = AcronymExpander()
        self._whitespace = WhitespaceCleaner()

    async def normalize(self, req: NormalizeRequest) -> NormalizeResponse:
        start = time.monotonic()
        effective = resolve_effective_config(
            req.mode, req.agent, req.llm_assist, req.backend, self._config
        )

        rules: list[str] = []
        text = req.text

        for stage in [self._markdown, self._urls, self._technical]:
            r = stage.process(text, effective.pipeline)
            text = r.text
            rules.extend(r.rules_applied)

        if effective.number_conversion:
            r = self._numbers.process(text, effective.pipeline)
            text = r.text
            rules.extend(r.rules_applied)

        if effective.acronym_expansion:
            r = self._acronyms.process(text, effective.pipeline)
            text = r.text
            rules.extend(r.rules_applied)

        # Whitespace always last (also after LLM in Task 13)
        r = self._whitespace.process(text, effective.pipeline)
        text = r.text
        rules.extend(r.rules_applied)

        elapsed = (time.monotonic() - start) * 1000

        return NormalizeResponse(
            original=req.text,
            normalized=text,
            rules_applied=list(dict.fromkeys(rules)),
            llm_used=False,
            backend=None,
            latency_ms=round(elapsed, 2),
        )
```

- [ ] **Step 4: Run — expect PASS**

```bash
pytest tests/test_normalizer.py -v
```

Expected: 7 passed

- [ ] **Step 5: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): TTSNormalizer rules pipeline"
```

---

## Task 11: TTL Cache + LLM backends

**Files:**
- Create: `app/cache.py`
- Create: `app/llm/base.py`
- Create: `app/llm/openrouter.py`
- Create: `app/llm/litellm_backend.py`

- [ ] **Step 1: Write failing cache tests**

Append to `tests/test_normalizer.py`:
```python
from app.cache import TTLCache

def test_cache_set_and_get():
    c = TTLCache(ttl_seconds=60)
    c.set("hello", "casual", "", "hello world")
    assert c.get("hello", "casual", "") == "hello world"

def test_cache_miss():
    c = TTLCache(ttl_seconds=60)
    assert c.get("missing", "casual", "") is None

def test_cache_different_keys():
    c = TTLCache(ttl_seconds=60)
    c.set("text", "casual", "Alfred", "result_a")
    c.set("text", "casual", "Batman", "result_b")
    assert c.get("text", "casual", "Alfred") == "result_a"
    assert c.get("text", "casual", "Batman") == "result_b"

def test_cache_size():
    c = TTLCache(ttl_seconds=60)
    c.set("a", "casual", "", "x")
    c.set("b", "casual", "", "y")
    assert c.size == 2
```

- [ ] **Step 2: Run — expect ImportError**

```bash
pytest tests/test_normalizer.py -k "cache" -v
```

- [ ] **Step 3: Write `app/cache.py`**

```python
from __future__ import annotations
import hashlib
import time
from dataclasses import dataclass
from typing import Optional


@dataclass
class _Entry:
    value: str
    expires_at: float


class TTLCache:
    def __init__(self, ttl_seconds: int = 3600) -> None:
        self._store: dict[str, _Entry] = {}
        self._ttl = ttl_seconds

    def _key(self, text: str, mode: str, agent: str) -> str:
        return hashlib.sha256(f"{text}|{mode}|{agent}".encode()).hexdigest()

    def get(self, text: str, mode: str, agent: str) -> Optional[str]:
        k = self._key(text, mode, agent)
        entry = self._store.get(k)
        if entry is None:
            return None
        if time.monotonic() > entry.expires_at:
            del self._store[k]
            return None
        return entry.value

    def set(self, text: str, mode: str, agent: str, value: str) -> None:
        k = self._key(text, mode, agent)
        self._store[k] = _Entry(value=value, expires_at=time.monotonic() + self._ttl)

    @property
    def size(self) -> int:
        now = time.monotonic()
        expired = [k for k, v in self._store.items() if now > v.expires_at]
        for k in expired:
            del self._store[k]
        return len(self._store)
```

- [ ] **Step 4: Run cache tests — expect PASS**

```bash
pytest tests/test_normalizer.py -k "cache" -v
```

Expected: 4 passed

- [ ] **Step 5: Write `app/llm/base.py`**

```python
from abc import ABC, abstractmethod


class LLMBackend(ABC):
    @abstractmethod
    async def normalize(self, text: str, mode: str) -> tuple[str, float]:
        """Returns (normalized_text, latency_ms)."""
        ...

    @property
    @abstractmethod
    def name(self) -> str:
        ...
```

- [ ] **Step 6: Write `app/llm/openrouter.py`**

```python
from __future__ import annotations
import os
import time
import httpx
from app.llm.base import LLMBackend

_SYSTEM_PROMPT = (
    "You are a text-to-speech preprocessor. Convert the input text into natural "
    "speech-friendly form. Rules:\n"
    "- Technical identifiers are already partially processed (IPs, versions, hardware names)\n"
    "- Fix any remaining patterns that sound awkward when read aloud\n"
    "- Preserve all information and meaning\n"
    "- Output ONLY the normalized text, no explanations or metadata"
)


class OpenRouterBackend(LLMBackend):
    def __init__(self, model: str, temperature: float, max_tokens: int, timeout_seconds: int) -> None:
        self._api_key = os.getenv("OPENROUTER_API_KEY", "")
        self._model = os.getenv("OPENROUTER_MODEL", model)
        self._temperature = temperature
        self._max_tokens = max_tokens
        self._timeout = timeout_seconds

    @property
    def name(self) -> str:
        return "openrouter"

    async def normalize(self, text: str, mode: str) -> tuple[str, float]:
        start = time.monotonic()
        async with httpx.AsyncClient(timeout=self._timeout) as client:
            resp = await client.post(
                "https://openrouter.ai/api/v1/chat/completions",
                headers={
                    "Authorization": f"Bearer {self._api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": self._model,
                    "messages": [
                        {"role": "system", "content": _SYSTEM_PROMPT},
                        {"role": "user", "content": f"Mode: {mode}\n\n{text}"},
                    ],
                    "temperature": self._temperature,
                    "max_tokens": self._max_tokens,
                },
            )
            resp.raise_for_status()
            normalized = resp.json()["choices"][0]["message"]["content"].strip()
        return normalized, round((time.monotonic() - start) * 1000, 2)
```

- [ ] **Step 7: Write `app/llm/litellm_backend.py`**

```python
from __future__ import annotations
import os
import time
import httpx
from app.llm.base import LLMBackend
from app.llm.openrouter import _SYSTEM_PROMPT


class LiteLLMBackend(LLMBackend):
    def __init__(self, model: str, temperature: float, max_tokens: int, timeout_seconds: int) -> None:
        self._base_url = os.getenv("LITELLM_BASE_URL", "http://localhost:4000")
        self._api_key = os.getenv("LITELLM_API_KEY", "sk-placeholder")
        self._model = os.getenv("LITELLM_MODEL", model)
        self._temperature = temperature
        self._max_tokens = max_tokens
        self._timeout = timeout_seconds

    @property
    def name(self) -> str:
        return "litellm"

    async def normalize(self, text: str, mode: str) -> tuple[str, float]:
        start = time.monotonic()
        async with httpx.AsyncClient(timeout=self._timeout) as client:
            resp = await client.post(
                f"{self._base_url}/chat/completions",
                headers={
                    "Authorization": f"Bearer {self._api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": self._model,
                    "messages": [
                        {"role": "system", "content": _SYSTEM_PROMPT},
                        {"role": "user", "content": f"Mode: {mode}\n\n{text}"},
                    ],
                    "temperature": self._temperature,
                    "max_tokens": self._max_tokens,
                },
            )
            resp.raise_for_status()
            normalized = resp.json()["choices"][0]["message"]["content"].strip()
        return normalized, round((time.monotonic() - start) * 1000, 2)
```

- [ ] **Step 8: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): TTLCache + LLM backends"
```

---

## Task 12: Wire LLM into TTSNormalizer

**Files:**
- Modify: `app/normalizer.py`

- [ ] **Step 1: Write failing test**

Append to `tests/test_normalizer.py`:
```python
@pytest.mark.asyncio
async def test_llm_assist_uses_cache_on_second_call(app_config, monkeypatch):
    """Second identical request hits cache, not LLM."""
    import app.normalizer as norm_mod
    call_count = 0

    class FakeBackend:
        name = "openrouter"
        async def normalize(self, text, mode):
            nonlocal call_count
            call_count += 1
            return f"[LLM]{text}", 50.0

    n = TTSNormalizer(app_config)
    n._backends["openrouter"] = FakeBackend()
    n._config.llm.backend = "openrouter"

    req = NormalizeRequest(text="hello world", llm_assist=True)
    await n.normalize(req)
    await n.normalize(req)   # second identical call

    assert call_count == 1   # LLM called once; second hit cache

@pytest.mark.asyncio
async def test_llm_assist_disabled_by_default(app_config):
    n = TTSNormalizer(app_config)
    req = NormalizeRequest(text="hello")
    result = await n.normalize(req)
    assert result.llm_used is False
```

- [ ] **Step 2: Run — expect FAIL** (LLM wiring not yet in normalizer)

```bash
pytest tests/test_normalizer.py -k "llm" -v
```

Expected: FAIL or AttributeError on `_backends`

- [ ] **Step 3: Update `app/normalizer.py` to add LLM wiring**

Replace the `TTSNormalizer` class with:

```python
from __future__ import annotations
import logging
import time
from app.models import NormalizeRequest, NormalizeResponse
from app.config import AppConfig, resolve_effective_config
from app.cache import TTLCache
from app.llm.base import LLMBackend
from app.llm.openrouter import OpenRouterBackend
from app.llm.litellm_backend import LiteLLMBackend
from app.pipeline.markdown import MarkdownCleaner
from app.pipeline.urls import URLHandler
from app.pipeline.technical import TechnicalDetector
from app.pipeline.numbers import NumberConverter
from app.pipeline.acronyms import AcronymExpander
from app.pipeline.whitespace import WhitespaceCleaner

_log = logging.getLogger(__name__)


class TTSNormalizer:
    def __init__(self, app_config: AppConfig) -> None:
        self._config = app_config
        self._markdown = MarkdownCleaner()
        self._urls = URLHandler()
        self._technical = TechnicalDetector()
        self._numbers = NumberConverter()
        self._acronyms = AcronymExpander()
        self._whitespace = WhitespaceCleaner()
        self._cache = TTLCache(ttl_seconds=app_config.llm.cache_ttl_seconds)
        self._backends: dict[str, LLMBackend] = {
            "openrouter": OpenRouterBackend(
                model=app_config.llm.model,
                temperature=app_config.llm.temperature,
                max_tokens=app_config.llm.max_tokens,
                timeout_seconds=app_config.llm.timeout_seconds,
            ),
            "litellm": LiteLLMBackend(
                model=app_config.llm.model,
                temperature=app_config.llm.temperature,
                max_tokens=app_config.llm.max_tokens,
                timeout_seconds=app_config.llm.timeout_seconds,
            ),
        }

    async def normalize(self, req: NormalizeRequest) -> NormalizeResponse:
        start = time.monotonic()
        effective = resolve_effective_config(
            req.mode, req.agent, req.llm_assist, req.backend, self._config
        )

        rules: list[str] = []
        text = req.text

        for stage in [self._markdown, self._urls, self._technical]:
            r = stage.process(text, effective.pipeline)
            text = r.text
            rules.extend(r.rules_applied)

        if effective.number_conversion:
            r = self._numbers.process(text, effective.pipeline)
            text = r.text
            rules.extend(r.rules_applied)

        if effective.acronym_expansion:
            r = self._acronyms.process(text, effective.pipeline)
            text = r.text
            rules.extend(r.rules_applied)

        # LLM assist (before final whitespace so whitespace runs on LLM output too)
        llm_used = False
        backend_name: str | None = None

        if effective.llm_assist:
            agent_key = req.agent or ""
            cached = self._cache.get(text, effective.mode, agent_key)
            if cached is not None:
                text = cached
                llm_used = True
                backend_name = "cache"
            else:
                backend_key = effective.backend_override or self._config.llm.backend
                backend = self._backends.get(backend_key)
                if backend:
                    try:
                        text, _ = await backend.normalize(text, effective.mode)
                        self._cache.set(text, effective.mode, agent_key, text)
                        llm_used = True
                        backend_name = backend.name
                    except Exception as exc:
                        _log.warning("tts-normalizer: LLM assist failed (%s), using rules output", exc)

        # Whitespace always last
        r = self._whitespace.process(text, effective.pipeline)
        text = r.text
        rules.extend(r.rules_applied)

        elapsed = (time.monotonic() - start) * 1000

        return NormalizeResponse(
            original=req.text,
            normalized=text,
            rules_applied=list(dict.fromkeys(rules)),
            llm_used=llm_used,
            backend=backend_name,
            latency_ms=round(elapsed, 2),
        )
```

- [ ] **Step 4: Run — expect PASS**

```bash
pytest tests/test_normalizer.py -v
```

Expected: all passed

- [ ] **Step 5: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): wire LLM assist + cache into normalizer"
```

---

## Task 13: FastAPI app + endpoint tests

**Files:**
- Create: `app/main.py`
- Create: `tests/test_api.py`

- [ ] **Step 1: Write failing API tests**

Create `tests/test_api.py`:
```python
import pytest
from httpx import AsyncClient, ASGITransport
from app.main import app


@pytest.fixture
async def client():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c


@pytest.mark.asyncio
async def test_health(client):
    r = await client.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"


@pytest.mark.asyncio
async def test_normalize_basic(client):
    r = await client.post("/normalize", json={"text": "Server at 10.0.1.8"})
    assert r.status_code == 200
    body = r.json()
    assert "ten dot zero dot one dot eight" in body["normalized"]
    assert body["llm_used"] is False
    assert body["latency_ms"] >= 0


@pytest.mark.asyncio
async def test_normalize_preserves_original(client):
    r = await client.post("/normalize", json={"text": "hello GPT"})
    assert r.json()["original"] == "hello GPT"


@pytest.mark.asyncio
async def test_normalize_empty_text_returns_400(client):
    r = await client.post("/normalize", json={"text": ""})
    assert r.status_code == 422


@pytest.mark.asyncio
async def test_speak_returns_501(client):
    r = await client.post("/speak")
    assert r.status_code == 501


@pytest.mark.asyncio
async def test_normalize_with_agent(client):
    r = await client.post("/normalize", json={"text": "Check VLAN config", "agent": "Oracle"})
    assert r.status_code == 200
    assert "V LAN" in r.json()["normalized"]
```

- [ ] **Step 2: Run — expect ImportError**

```bash
pytest tests/test_api.py -v
```

Expected: `ImportError: cannot import name 'app'` from `app.main`

- [ ] **Step 3: Write `app/main.py`**

```python
from __future__ import annotations
from contextlib import asynccontextmanager
from typing import AsyncGenerator
from fastapi import FastAPI, HTTPException
from pydantic import field_validator
from app.models import NormalizeRequest, NormalizeResponse, HealthResponse
from app.config import load_config
from app.normalizer import TTSNormalizer

_normalizer: TTSNormalizer | None = None


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    global _normalizer
    _normalizer = TTSNormalizer(load_config())
    yield


app = FastAPI(title="TTS Normalizer", version="1.0.0", lifespan=lifespan)


@app.post("/normalize", response_model=NormalizeResponse)
async def normalize(req: NormalizeRequest) -> NormalizeResponse:
    if not req.text or not req.text.strip():
        raise HTTPException(status_code=422, detail="text must not be empty")
    assert _normalizer is not None
    return await _normalizer.normalize(req)


@app.post("/speak")
async def speak() -> None:
    raise HTTPException(status_code=501, detail="Not implemented — reserved for future TTS passthrough")


@app.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    return HealthResponse(
        status="ok",
        cache_size=_normalizer._cache.size if _normalizer else 0,
    )
```

- [ ] **Step 4: Run — expect PASS**

```bash
pytest tests/test_api.py -v
```

Expected: 7 passed

- [ ] **Step 5: Run full suite**

```bash
pytest -v
```

Expected: all passed

- [ ] **Step 6: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): FastAPI app + endpoint tests"
```

---

## Task 14: Dockerfile + docker-compose + README

**Files:**
- Create: `Dockerfile`
- Create: `docker-compose.yml`
- Create: `README.md`

- [ ] **Step 1: Write `Dockerfile`**

```dockerfile
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app/ ./app/
COPY config/ ./config/

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -sf http://localhost:8080/health || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080"]
```

- [ ] **Step 2: Write `docker-compose.yml`**

```yaml
services:
  tts-normalizer:
    build: .
    container_name: tts-normalizer
    restart: unless-stopped
    ports:
      - "8082:8080"
    environment:
      TTS_LLM_BACKEND: ${TTS_LLM_BACKEND:-openrouter}
      OPENROUTER_API_KEY: ${OPENROUTER_API_KEY:-}
      OPENROUTER_MODEL: ${OPENROUTER_MODEL:-google/gemini-2.0-flash-exp}
      LITELLM_BASE_URL: ${LITELLM_BASE_URL:-}
      LITELLM_API_KEY: ${LITELLM_API_KEY:-sk-placeholder}
      LITELLM_MODEL: ${LITELLM_MODEL:-gemini/gemini-2.0-flash-exp}
    volumes:
      - ./config:/app/config:ro
    healthcheck:
      test: ["CMD", "curl", "-sf", "http://localhost:8080/health"]
      interval: 30s
      timeout: 5s
      retries: 3
```

- [ ] **Step 3: Verify Docker build**

```bash
cd /home/pydantic-compose/tts-normalizer
docker build -t tts-normalizer:test .
```

Expected: `Successfully built ...`

- [ ] **Step 4: Smoke test container**

```bash
docker run --rm -d -p 8083:8080 --name tts-norm-test tts-normalizer:test
sleep 3
curl -s http://localhost:8083/health | python3 -m json.tool
curl -s -X POST http://localhost:8083/normalize \
  -H "Content-Type: application/json" \
  -d '{"text":"Server at 10.0.1.8 with GPU usage."}' | python3 -m json.tool
docker stop tts-norm-test
```

Expected health: `{"status": "ok", "cache_size": 0}`
Expected normalize: `normalized` contains "ten dot zero dot one dot eight" and "G P U"

- [ ] **Step 5: Write `README.md`**

```markdown
# TTS Normalizer

Standalone FastAPI service that transforms AI-generated text into TTS-friendly form before it reaches a speech synthesis engine.

## Quick start

```bash
cp .env.example .env   # fill in OPENROUTER_API_KEY
docker compose up -d
curl http://localhost:8082/health
```

## API

### POST /normalize

```json
{"text": "Server at 10.0.1.8 running RTX 3080 with GPT-5.5.", "mode": "technical"}
```

Response includes `original`, `normalized`, `rules_applied`, `llm_used`, `backend`, `latency_ms`.

### GET /health

Returns `{"status": "ok", "cache_size": N}`.

## Modes

`casual` | `narration` | `technical` | `code` | `roleplay` | `phone` | `mixed`

`mixed` triggers LLM assist via the configured backend (`TTS_LLM_BACKEND`).

## LLM backend comparison

Set `TTS_LLM_BACKEND=openrouter` or `TTS_LLM_BACKEND=litellm`. Both backends log `latency_ms` in every response — send the same requests to both and compare.

## NeuroClaw integration

Set `TTS_NORMALIZER_URL=http://tts-normalizer:8082` in NeuroClaw's `.env`.

## LiteLLM networking

If LiteLLM runs on a different Docker network, add the shared network to this service's compose file or set `LITELLM_BASE_URL=http://host.docker.internal:4000`.
```

- [ ] **Step 6: Commit**

```bash
git -C /home/neuroclaw-v1 add -f /home/pydantic-compose/tts-normalizer
git -C /home/neuroclaw-v1 commit -m "feat(tts-normalizer): Dockerfile + compose + README"
```

---

## Task 15: NeuroClaw integration

**Files:**
- Modify: `src/audio/tts.ts`
- Modify: `src/tools/registry.ts` (line ~712)
- Modify: `src/integrations/discord-voice.ts` (lines ~350, ~378)
- Modify: `src/dashboard/routes.ts` (line ~4816)
- Modify: `src/system/job-worker.ts` (line ~290)
- Modify: `.env.example`

- [ ] **Step 1: Update `TtsRequest` interface and add `maybeNormalize()` in `src/audio/tts.ts`**

In `src/audio/tts.ts`, add `agentName?: string` to the interface (after line 25, the `format?` field):

```typescript
export interface TtsRequest {
  text:       string;
  provider?:  TtsProvider;
  voiceId?:   string;
  model?:     string;
  format?:    'mp3' | 'wav' | 'opus';
  agentName?: string;   // forwarded to TTS normalizer for per-agent profile lookup
}
```

Add `maybeNormalize()` function after the `FORMAT_MIME` const (before `export async function synthesize`):

```typescript
async function maybeNormalize(text: string, agentName?: string): Promise<string> {
  const url = process.env.TTS_NORMALIZER_URL;
  if (!url) return text;
  try {
    const res = await fetch(`${url}/normalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // No `mode` — normalizer resolves from agent profile. Never hardcode 'mixed'
      // here; that would force LLM assist on every call and bypass all per-agent settings.
      body: JSON.stringify({ text, agent: agentName }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return text;
    const data = await res.json() as { normalized?: string };
    return data.normalized ?? text;
  } catch {
    return text;
  }
}
```

Update `synthesize()` to call `maybeNormalize()` after truncation, before provider dispatch:

```typescript
export async function synthesize(req: TtsRequest): Promise<TtsResult> {
  const text = (req.text ?? '').trim();
  if (!text) throw new Error('tts: empty text');

  const max = config.audio.maxTtsChars;
  const truncated = text.length > max ? text.slice(0, max) : text;

  // Normalize text for TTS (no-op if TTS_NORMALIZER_URL is not set)
  const normalized = await maybeNormalize(truncated, req.agentName);

  const provider: TtsProvider = req.provider ?? 'voidai';
  const format = req.format ?? 'mp3';

  if (provider === 'elevenlabs') return synthesizeElevenLabs(normalized, req, format);
  if (provider === 'hermes')     return synthesizeHermes(normalized, req, format);
  if (provider === 'kokoro')     return synthesizeKokoro(normalized, req, format);
  if (provider === 'chatterbox') return synthesizeChatterbox(normalized, req, format);
  return synthesizeVoidAI(normalized, req, format);
}
```

Note: Each `synthesize<Provider>()` function signature takes `text: string` as first arg (not `req.text`). The `normalized` string replaces the old `truncated` variable passed to each.

- [ ] **Step 2: Update `src/tools/registry.ts` line ~712**

Find the `synthesize({` call in the Hermes TTS tool handler (around line 712). Add `agentName: undefined`:

```typescript
ttsResult = await synthesize({
  provider: 'hermes',
  text,
  voiceId: args.voice?.trim() || undefined,
  agentName: undefined,   // ADD: no agent context in tool handler scope
});
```

- [ ] **Step 3: Update `src/integrations/discord-voice.ts` — two call sites**

Import `getAgentById` at the top if not already imported:
```typescript
import { getAgentById, getOrCreateSessionByExternalId, listDiscordRoutes } from '../db';
```
(Already imported per the existing code.)

At line ~350 (inside `onSentence` callback):
```typescript
const ttsResult = await synthesize({
  text: sentence, provider: voice.provider, voiceId: voice.voiceId || undefined, format: 'opus',
  agentName: getAgentById(this.agentId)?.name,   // ADD
})
```

At line ~378 (fallback synthesis):
```typescript
const ttsResult = await synthesize({
  text: reply, provider: voice.provider, voiceId: voice.voiceId || undefined, format: 'opus',
  agentName: getAgentById(this.agentId)?.name,   // ADD
})
```

- [ ] **Step 4: Update `src/dashboard/routes.ts` line ~4816**

Find the `await synthesize({` in the `/api/audio/speak` sync path. The `body` object has a resolved `agentId` in scope (look for `body.agentId` or similar). Add:

```typescript
const out = await synthesize({
  text,
  provider,
  voiceId: voiceId || undefined,
  format:  body.format ?? 'mp3',
  agentName: body.agentId ? getAgentById(body.agentId)?.name : undefined,  // ADD
});
```

If `body.agentId` is not in scope, add `agentId?: string` to the request body type and extract it from `body`.

- [ ] **Step 5: Update `src/system/job-worker.ts` line ~290**

The `agent` variable is already resolved from `payload.agentId` earlier in `_runTtsJob`. Add `agentName`:

```typescript
const out = await synthesize({
  text: payload.text,
  provider: provider as TtsProvider,
  voiceId: voiceId || undefined,
  format: payload.format ?? 'mp3',
  agentName: agent?.name,   // ADD — agent is already resolved above this line
});
```

- [ ] **Step 6: Add `TTS_NORMALIZER_URL` to `.env.example`**

Find the bottom of the TTS section in `.env.example` and append:

```bash
# TTS Normalizer sidecar (optional — set to enable text normalization before synthesis)
# TTS_NORMALIZER_URL=http://localhost:8082
```

- [ ] **Step 7: TypeScript type-check**

```bash
cd /home/neuroclaw-v1
npx tsc --noEmit
```

Expected: 0 errors

- [ ] **Step 8: Commit**

```bash
cd /home/neuroclaw-v1
git add src/audio/tts.ts src/tools/registry.ts src/integrations/discord-voice.ts \
        src/dashboard/routes.ts src/system/job-worker.ts .env.example
git commit -m "feat(tts): wire TTS normalizer sidecar into synthesize() pipeline

- Add agentName to TtsRequest interface
- Add maybeNormalize() with 3s timeout and silent fallback
- Call normalize before provider dispatch (after truncation)
- Pass agentName from all 5 call sites
- Add TTS_NORMALIZER_URL to .env.example"
```

---

## Self-review

**Spec coverage check:**

| Spec requirement | Task |
|---|---|
| TTSNormalizer engine | Tasks 10, 12 |
| Markdown Cleanup stage | Task 5 |
| URL Handling stage | Task 6 |
| Technical Detection (IP, version, hardware) | Task 7 |
| Number Conversion | Task 8 |
| Acronym Expansion + Whitespace | Task 9 |
| Pluggable LLM backends (OpenRouter + LiteLLM) | Tasks 11, 12 |
| TTL cache with resolved-mode key | Task 11 |
| Per-agent profiles (agents.yaml) | Task 3 |
| Mode config + merge order | Task 3 |
| POST /normalize + POST /speak + GET /health | Task 13 |
| GPU suffix handling (Ti, Super, XT) | Task 7 |
| Dockerfile + docker-compose | Task 14 |
| TtsRequest.agentName + all 4 call sites | Task 15 |
| TTS_NORMALIZER_URL env var | Task 15 |
| Unit tests (pipeline) | Tasks 5–9 |
| Integration tests | Task 10 |
| API tests | Task 13 |

All spec requirements covered. ✓

**Type consistency check:**
- `StageResult` defined Task 4, used in Tasks 5–9 ✓
- `PipelineConfig` defined Task 3, used in all stages ✓
- `ResolvedConfig` returned by `resolve_effective_config()`, consumed by `TTSNormalizer.normalize()` ✓
- `TTSNormalizer._backends: dict[str, LLMBackend]` — `LLMBackend` defined Task 11, backends set in Task 12 ✓
- `NormalizeRequest`, `NormalizeResponse` defined Task 2, used throughout ✓
