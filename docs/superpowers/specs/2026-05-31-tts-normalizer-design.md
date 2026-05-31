# TTS Normalization Proxy — Design Spec

**Date:** 2026-05-31
**Status:** Approved

---

## Overview

A standalone FastAPI service that sits between NeuroClaw AI agents and TTS providers (Chatterbox, Kokoro, ElevenLabs, VoidAI, etc.). It transforms AI-generated text into speech-friendly form before it reaches the TTS engine.

**Problem:** LLM outputs regularly contain IPs, version numbers, acronyms, URLs, markdown, code snippets, and technical identifiers that TTS systems pronounce poorly.

**Solution:** A two-tier normalization pipeline — fast rules for deterministic patterns, optional Gemini Flash via OpenRouter or LiteLLM for complex/mixed content — with per-agent config profiles and a pluggable LLM backend for empirical latency comparison.

---

## Location

`/home/pydantic-compose/tts-normalizer/`

Follows the existing pydantic-compose service pattern alongside `perplexity-mcp/` and `venice-mcp/`.

---

## Architecture

### Two-Tier Pipeline

**Tier 1 — Rules (always runs, <2ms):**

Six sequential stages, each independently configurable via YAML:

1. **MarkdownCleaner** — strips code blocks, markdown tables, inline code, headers, HTML tags
2. **URLHandler** — `https://example.com/path` → `example dot com`
3. **TechnicalDetector** — IP addresses, version numbers, hardware model names (RTX/GPU)
4. **NumberConverter** — integers, currency, percentages, dates, times, phone numbers
5. **AcronymExpander** — configurable YAML dictionary + per-agent custom dictionaries
6. **WhitespaceCleaner** — normalizes spacing, removes double spaces and stray punctuation

**Tier 2 — LLM Assist (opt-in, ~150–400ms):**

- Triggered when `mode=mixed` or request sets `llm_assist=true`
- Pluggable backend selected by `TTS_LLM_BACKEND` env var: `openrouter` or `litellm`
- Both use `google/gemini-2.0-flash-exp` on OpenRouter / `gemini/gemini-2.0-flash` on LiteLLM (configurable)
- In-process TTL cache (default 1h) — repeated phrases cost zero after the first call
- LLM receives the Tier 1 output plus a system prompt describing remaining ambiguities

### Integration with NeuroClaw

`src/audio/tts.ts` reads `TTS_NORMALIZER_URL`. When set, it calls `POST /normalize` before `synthesize()`. If the normalizer is unreachable or returns an error, TTS falls back to raw text — the normalizer failure is logged but never blocks voice output.

```
NeuroClaw tts.ts
    │
    ├─ POST /normalize { text, mode, agent, backend?, llm_assist? }
    │       │
    │       ▼
    │   TTSNormalizer.normalize()
    │       ├─ Stage 1: MarkdownCleaner
    │       ├─ Stage 2: URLHandler
    │       ├─ Stage 3: TechnicalDetector
    │       ├─ Stage 4: NumberConverter
    │       ├─ Stage 5: AcronymExpander
    │       ├─ Stage 6: WhitespaceCleaner
    │       └─ [if mixed/llm_assist] LLMBackend.normalize()
    │               ├─ OpenRouterBackend  →  google/gemini-flash-2.0
    │               └─ LiteLLMBackend    →  configured proxy
    │
    └─ { original, normalized, rules_applied, llm_used, backend, latency_ms }
         │
         ▼
    synthesize({ text: normalized, ... })
```

---

## Project Structure

```
tts-normalizer/
├── app/
│   ├── main.py                  # FastAPI app: /normalize, /speak stub, /health
│   ├── normalizer.py            # TTSNormalizer — orchestrates pipeline + LLM
│   ├── pipeline/
│   │   ├── __init__.py
│   │   ├── markdown.py          # Stage 1
│   │   ├── urls.py              # Stage 2
│   │   ├── technical.py         # Stage 3 (IPs, versions, hardware)
│   │   ├── numbers.py           # Stage 4
│   │   ├── acronyms.py          # Stage 5
│   │   └── whitespace.py        # Stage 6
│   ├── llm/
│   │   ├── base.py              # Abstract LLMBackend
│   │   ├── openrouter.py        # OpenRouter implementation
│   │   └── litellm_backend.py   # LiteLLM implementation
│   ├── cache.py                 # TTL in-memory cache (key = hash of text+mode+agent)
│   ├── config.py                # YAML + env config loader with merge logic
│   └── models.py                # Pydantic request/response schemas
├── config/
│   ├── default.yaml             # Global pipeline settings, modes, acronym dict
│   └── agents.yaml              # Per-agent profile overrides
├── tests/
│   ├── test_pipeline.py         # Unit tests per stage
│   ├── test_normalizer.py       # Integration tests (full pipeline)
│   └── test_api.py              # FastAPI endpoint tests
├── Dockerfile
├── docker-compose.yml
└── README.md
```

---

## API

### `POST /normalize`

**Request:**
```json
{
  "text": "Server at 10.0.1.8 running RTX 3080 with GPT-5.5.",
  "mode": "technical",
  "agent": "Oracle",
  "llm_assist": false,
  "backend": "openrouter"
}
```

Fields: `mode` defaults to `casual`; `agent`, `llm_assist`, `backend` are optional.

**Response:**
```json
{
  "original": "Server at 10.0.1.8 running RTX 3080 with GPT-5.5.",
  "normalized": "Server at ten dot zero dot one dot eight, running R T X thirty eighty with G P T five point five.",
  "rules_applied": ["ip_address", "hardware_name", "acronym"],
  "llm_used": false,
  "backend": null,
  "latency_ms": 1.8
}
```

### `POST /speak`

Stub endpoint — reserved for future direct TTS passthrough. Returns `501 Not Implemented` until wired.

### `GET /health`

Returns `{ "status": "ok", "cache_size": N }`.

---

## Normalization Rules

### IP Addresses
- `10.0.1.8` → `ten dot zero dot one dot eight` (style: `dot_words`)
- Configurable alternative style `digit_words`: `one zero dot zero dot one dot eight`

### Version Numbers
- `3.5.17` → `three point five point seventeen`
- `v2.0` → `version two point zero`

### Hardware Names
- `RTX 3080` → `R T X thirty eighty`
- `RTX 4090` → `R T X forty ninety`
- Pattern-driven: 4-digit GPU number split into two 2-digit chunks, each spoken as a number (`3080` → `thirty eighty`, `4090` → `forty ninety`)

### Acronyms
Default dictionary (extensible via YAML):
`GPT`, `CPU`, `GPU`, `API`, `DNS`, `SQL`, `LLM`, `RTX`, `URL`, `SSH`, `TTS`, `RAM`, `SSD`, `VPN`, `CDN`, `JWT`, `HTTP`, `HTTPS`

Each letter space-separated: `GPT` → `G P T`

### URLs
- `https://auth.neurolabz.com/login` → `auth dot neurolabz dot com`
- Strip protocol and path by default; configurable

### Numbers
- `111` → `one hundred eleven`
- `12345` → `twelve thousand three hundred forty-five`
- `$1,247.50` → `one thousand two hundred forty-seven dollars and fifty cents`
- `9.9%` → `nine point nine percent`
- `01/15/2026` → `January fifteenth, twenty twenty-six`
- `3:45 PM` → `three forty-five P M`
- `7025551234` → `seven zero two five five five one two three four`

### Markdown
Removed/replaced: fenced code blocks, inline code, tables, `#` headings, `**bold**`, `*italic*`, `[link](url)`, HTML tags.

---

## Configuration

### `config/default.yaml`
```yaml
service:
  host: "0.0.0.0"
  port: 8080
  log_level: "info"

llm:
  backend: "openrouter"
  model: "google/gemini-2.0-flash-exp"   # OpenRouter slug; LiteLLM uses gemini/gemini-2.0-flash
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
      # ... full list in file
  hardware:
    enabled: true
  markdown:
    enabled: true
    code_block_replacement: ""
  whitespace:
    enabled: true

modes:
  casual:    { llm_assist: false, acronym_expansion: true,  number_conversion: true }
  narration: { llm_assist: false, acronym_expansion: true,  number_conversion: true }
  technical: { llm_assist: false, acronym_expansion: true,  number_conversion: true }
  code:      { llm_assist: false, acronym_expansion: true,  number_conversion: false }
  roleplay:  { llm_assist: false, acronym_expansion: false, number_conversion: true }
  phone:     { llm_assist: false, acronym_expansion: false, number_conversion: true }
  mixed:     { llm_assist: true,  acronym_expansion: true,  number_conversion: true }
```

### `config/agents.yaml`
```yaml
agents:
  Oracle:
    mode: technical
    extra_acronyms:
      VLAN: "V LAN"
      BGP: "B G P"
  Alfred:
    mode: narration
    llm_assist: true
  Batman:
    mode: casual
    acronym_expansion: false
    llm_assist: false
  Rias:
    mode: casual
    llm_assist: false
```

**Merge order (lowest → highest priority):** global defaults → mode defaults → agent profile → request params.

---

## LLM Backend Comparison

Both backends expose the same `LLMBackend` interface:

```python
class LLMBackend(ABC):
    async def normalize(self, text: str, context: NormalizeContext) -> tuple[str, float]:
        ...  # returns (normalized_text, latency_ms)
```

`OpenRouterBackend` hits `https://openrouter.ai/api/v1/chat/completions` directly with `OPENROUTER_API_KEY`.

`LiteLLMBackend` hits the configured `LITELLM_BASE_URL` proxy.

Both log `backend` name and `latency_ms` in the response — run the same set of requests against each to compare empirically.

---

## Environment Variables

| Variable | Default | Notes |
|---|---|---|
| `TTS_NORMALIZER_PORT` | `8080` | Service port |
| `TTS_LLM_BACKEND` | `openrouter` | `openrouter` or `litellm` |
| `OPENROUTER_API_KEY` | — | Required for OpenRouter backend |
| `OPENROUTER_MODEL` | `google/gemini-2.0-flash-exp` | Model override |
| `LITELLM_BASE_URL` | — | Required for LiteLLM backend |
| `LITELLM_API_KEY` | `sk-placeholder` | LiteLLM proxy key |
| `LITELLM_MODEL` | `gemini/gemini-2.0-flash-exp` | LiteLLM model name |
| `TTS_NORMALIZER_URL` | — | Set in NeuroClaw `.env` to enable |

---

## NeuroClaw Integration

Add to `src/audio/tts.ts` — normalize text before calling any TTS provider:

```typescript
async function maybeNormalize(text: string, agentName?: string): Promise<string> {
  const url = process.env.TTS_NORMALIZER_URL;
  if (!url) return text;
  try {
    const res = await fetch(`${url}/normalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, mode: 'mixed', agent: agentName }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return text;
    const data = await res.json();
    return data.normalized ?? text;
  } catch {
    return text;
  }
}
```

Call `maybeNormalize()` at the top of `synthesize()` before the provider dispatch.

---

## Testing

`tests/test_pipeline.py` — unit tests per stage:
- IP address detection (IPv4, embedded in sentences)
- URL normalization (with/without path, subdomain)
- Version numbers (semantic, v-prefixed)
- Hardware names (RTX variants)
- Acronym expansion (known dict, unknown passthrough)
- Number conversion (integers, currency, dates, times, phone)
- Markdown stripping (code blocks, tables, inline code)
- Mixed content

`tests/test_normalizer.py` — full pipeline integration tests with the spec examples from the requirements.

`tests/test_api.py` — FastAPI test client covering `/normalize`, `/health`, error cases.

Target: >90% line coverage on pipeline modules.

---

## Docker

Service exposed on port `8080`. Added to `pydantic-compose/docker-compose.yml` as `tts-normalizer`. Health check hits `GET /health`.
