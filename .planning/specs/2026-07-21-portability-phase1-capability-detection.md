# Portability Phase 1 — Boot Capability Detection + Fail-Graceful Registry

**Author:** Oracle  **Date:** 2026-07-21  **Status:** SPEC — awaiting A.S.A.G.I gate
**Principle:** *Detect, degrade, disclose.* The system must run cleanly for a user with only Claude Code + an OpenRouter key — no VoidAI, no Abacus, no Inngest, no sidecars, no TTS, no Infisical.

---

## §0 — BINDING MANDATE (folded after gate; overrides body on conflict)
*(reserved for A.S.A.G.I corrections)*

---

## 1. Problem (grounded in audit, HEAD d946752b)

NeuroClaw was built **stack-first**: defaults and surfaces assume the maintainer's rich environment exists. A thin-stack user doesn't get a reduced product — they get features that error, hang, or show dead switches, because the system **asserts** capabilities instead of **observing** them.

### What the audit found is ALREADY portable (do NOT touch — verify only)
- `MEMORY_BACKEND` defaults to **sqlite** (`config.ts:170`); supabase is opt-in.
- `NC_BROKER_STORAGE` defaults to **env-manager / plain `.env`** (`broker/bootstrap.ts:49-51`); Infisical only mounts when explicitly requested (the only Infisical `throw` is behind that opt-in).
- `KB_ENABLED` defaults to **false** (`config.ts:899`).
- **15 providers** already use `enabled: !!(process.env.X_API_KEY)` auto-detect (anthropic:90, openrouter:460, etc.).
- OpenRouter is a **first-class** config entry (`config.ts:457-460`), and `embedText` already **falls back to OpenRouter** then returns `null` (never throws) on total failure (`memory/embeddings.ts:79-94`).

### The real gaps (Phase 1 scope)
1. **No unified capability object.** `/api/boot`, `/api/status`, `buildStatusPayload` (`routes.ts:881`) exist but report a **VoidAI-centric** view — e.g. `model: config.voidai.model` is hardcoded as *the* model even for a user with no VoidAI key.
2. **Tools register unconditionally.** The registry has **no secret-gating** (audit found zero throws AND zero soft-disables keyed on secret presence). A no-VoidAI user still sees `voidai_image` in the Generate dropdown; it just errors. This is the "200 broken switches" problem, confirmed.
3. **Inconsistent provider `enabled` gating.** Image/media providers (voidai/venice/abacus/kie/fal) don't uniformly gate on key presence, and nothing downstream reads `enabled` to hide their tools.
4. **`.env.example` is 899 lines / 52 KB** — a wall, not a minimal quickstart.

---

## 2. Phase 1 scope (correctness spine only — NOT the UI or profiles)

Phase 1 delivers the **capability object** + **fail-graceful registry**. UI disclosure (Phase 2) and config profiles/onboarding (Phase 3) hang off this but are OUT of scope here.

### D1 — Central `capabilities` object (single source of truth)
- New `src/system/capabilities.ts`: one boot-time pass that produces a typed, cached `Capabilities` object.
- **Detect, do not assert.** For each capability, record `{ available: boolean, reason?: string, detail?: string }`:
  - **model providers** — per provider, `available` iff its key/enabled-gate is truthy (reuse the existing `config.*.enabled` where present; derive it where missing). MUST include `anthropic` (Claude Code / API), `openrouter`, `voidai`, `openai`, `venice`, `abacus`, `kie`, `fal`, `omniroute`, `pollinations`.
  - **memory** — `sqlite` always true; `supabase` iff `MEMORY_BACKEND=supabase` AND reachable (best-effort, non-blocking probe with timeout).
  - **kb** — `KB_ENABLED` truthy.
  - **embeddings** — true iff at least one embedding path (primary or OpenRouter) has a key.
  - **tts** — per configured TTS provider key presence.
  - **broker** — `env-manager` | `infisical` (which mounted).
  - **sidecars/MCP** — best-effort reachability, non-blocking, with a hard per-probe timeout; unreachable ⇒ `available:false, reason:'unreachable'` (NEVER block boot).
  - **composio** — key presence.
- **NON-BLOCKING:** capability detection MUST NOT delay or fail boot. Any probe that times out ⇒ `available:false`. Boot proceeds regardless.
- **Fail-toward-minimal:** unknown/unprobeable ⇒ `available:false` (a disabled feature is safe; a falsely-enabled one errors in the user's face).

### D2 — Fail-graceful registry (tools self-disable, never crash)
- A tool declares its capability dependency (e.g. `requiresCapability: 'provider:voidai'` or `'kb'`). Extend `ToolDef` with an OPTIONAL `requiresCapability?: string | string[]` — absent ⇒ always available (backward-compatible; zero existing tools change behavior unless annotated).
- The registry filters tools whose declared capability is unavailable **out of the agent's upfront list** AND makes an invocation return a clean structured "capability unavailable: connect X" error — NEVER a crash, NEVER a hang, NEVER a raw upstream 4xx/5xx.
- **A missing secret disables a tool; it MUST NOT crash the registry or the boot path.**
- Annotate the obvious clusters this phase: image/media tools → their provider capability; KB tools → `kb`; TTS tools → `tts`. Leave everything else unannotated (= always-on, unchanged).

### D3 — De-VoidAI the status surface
- `buildStatusPayload` MUST report the **resolved default model of whatever provider is actually available**, not a hardcoded `config.voidai.model`. If no chat provider is configured, report `model: null` + a clear `reason`, not a phantom.
- Add the `capabilities` object to `/api/boot` and `/api/status` output (read-only surface for Phase 2 to consume).

### D4 — Minimal `.env.example.minimal`
- Add a **short** (`≤ ~40 line`) `.env.example.minimal` containing ONLY what a Claude-Code-+-OpenRouter user needs to boot: the two keys, `MEMORY_BACKEND=sqlite`, `NC_BROKER_STORAGE=env-manager`, and pointers. Leave the full 899-line `.env.example` as the "everything" reference. **Do NOT delete or shrink the existing file.**

---

## 3. Hard invariants (must hold)
1. **Boot never blocks or crashes on a missing/unreachable dependency.** Every probe is time-bounded and fail-open-to-`available:false`.
2. **Zero behavior change for the maintainer's full stack.** With all keys present, every capability reads `available:true`, every tool stays visible, nothing is filtered. This is verified by a full-stack snapshot test.
3. **Backward-compatible `ToolDef`.** `requiresCapability` is optional; unannotated tools are unchanged.
4. **Fail-toward-minimal, not toward-crash.** Detection ambiguity ⇒ disable the feature, surface a connect hint — never error in the user's face, never hard-fail the process.
5. **No new hard dependency introduced.** capabilities.ts must have no import that itself assumes the rich stack.

## 4. Explicitly OUT of scope (later phases)
- UI capability panel / dead-button hiding (Phase 2).
- Provider-dropdown auto-population from capabilities (Phase 2).
- Minimal/Standard/Full config profiles + first-run wizard (Phase 3).
- Any change to the default provider *selection* logic beyond D3's status reporting.

## 5. Open questions for A.S.A.G.I
- **Q1:** Should the supabase/sidecar reachability probes run at boot (adding a bounded delay) or lazily on first `/api/boot` hit + cache? Boot-blocking risk vs staleness.
- **Q2:** For D2, is filtering unavailable tools out of the **upfront core list** sufficient, or must they also be stripped from `search_tools` results (so an agent can't discover-then-call a dead tool and get the structured error)? Trade-off: discoverability of "what you could unlock" vs cleanliness.
- **Q3:** `requiresCapability` on a tool whose provider is present-but-*degraded* (e.g. VoidAI key present but Gemini route 500ing, per the flag we just removed) — does capability = "key present" (static) or "last call succeeded" (dynamic health)? Recommend **static key-presence for Phase 1**, dynamic health deferred to a later health-probe phase, to avoid re-introducing the hardcoded-degraded anti-pattern.
- **Q4:** Any capability that MUST block boot if absent (i.e. a genuine hard-minimum beyond "one model provider")? Recommend: **none** — even zero providers should boot into a "connect a provider" state rather than crash.
