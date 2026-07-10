# Universal Token Optimization Layer

**Date:** 2026-07-10
**Author:** Oracle
**Status:** ✅ BUILT (Step 0 + Component A + Component B) 2026-07-10 — branch
`feat/token-optimization-layer`, 2 commits (5328d25f + 36467eca), NOT merged.
tsc clean; 13/13 compression unit checks pass. REMAINING: agent-editor UI
toggles (deferred — routes.ts carries unrelated uncommitted changes + needs a
dashboard build). REVISED per ASAGI review 2026-07-10 (v2).
**Branch:** `feat/token-optimization-layer`

---

## 1. Problem & Goal

Three viral repos (`rtk`, `caveman`, `ponytail`) attack LLM token cost at three
different layers. The user wants their *principles* applied **universally** —
across **all 14 provider backends** and **both agent mode and chat mode** — not
adopted as-is.

The naive adoption path fails the requirement: `caveman` and `ponytail` ship as
**Claude Code skills**, which only fire in the Claude plane (claude-interactive /
claude-gateway). That leaves VoidAI, OpenRouter, Grok, MiniMax, Kimi, Venice,
Abacus, Antigravity, etc. uncovered. So we adopt the **techniques at the layers
every provider already passes through**, not the repos.

**Hard non-goals / invariants (must not regress):**
- Memory injection (`buildMemoryContextBlock`) behavior — unchanged.
- Recall/retrieval fidelity — **never** compress memory or knowledge results.
- Orchestration flow (Alfred routing, decomposer, sub-agents, task board) — untouched.
- User-facing agent voice (Oracle, Alfred, Harley, Lisa, etc.) — must read normally,
  no "caveman speak" leaking into Discord replies.

---

## 2. The Three Optimizations → Where They Live

| Repo | Attacks | NeuroClaw universal placement | Mechanism |
|------|---------|-------------------------------|-----------|
| **caveman** | Output tokens (what the agent *says*) | **System-prompt builder** | Behavioral directive text, per-agent toggle |
| **ponytail** | Code volume (what the agent *writes*) | **System-prompt builder** | Behavioral directive text, per-agent toggle |
| **rtk** | Input tokens (tool/command output re-entering context) | **Tool-result boundary in `src/tools/`** | Compression middleware with allowlist exemption |

Rationale: per the `neuroclaw_tool_registry` architecture, `src/tools/` is **one
registry with 3 adapters** (OpenAI, Claude SDK, HTTP MCP). We do not need rtk's
Rust binary — we need its compression *rules* at our boundary.

> **⚠️ ASAGI CORRECTION (load-bearing):** the boundary is NOT a single point today.
> Both "universal layers" this spec relies on are currently *conceptual* single
> points, not *actual* ones in the code. This mandates a **Step 0** (see §7) before
> either component can honestly be called universal:
> - **Tool-result boundary:** there are **4 distinct call sites** where a tool
>   result is serialized back to the model — `claude-sdk.ts` (~L101), `openai.ts`
>   `dispatchOpenAiTool` (~L125), `http-mcp.ts` direct path (~L170), and the shared
>   `meta-tools.ts handleCallTool` (the only genuinely-unified one). Precedent: the
>   existing `logToolCall` tracing was hand-inserted at these sites and **missed at
>   `http-mcp.ts`** — a live gap. If compression is bolted on the same way, the
>   HTTP-MCP plane (Codex CLI / external clients) could silently skip the retrieval
>   exemption — the exact non-negotiable regression. **Fix:** introduce one shared
>   `invokeTool(tool, args, ctx)` helper that all 4 sites call; apply exemption +
>   compression once, there.
> - **System-prompt builder:** there is no single builder either — the composition
>   `activeSystemPrompt = (agentRecord.system_prompt ?? systemPrompt) + buildTeamSection(...)`
>   is duplicated across 6+ per-provider dispatch branches in `alfred.ts` plus again
>   in `claude-interactive.ts` / `antigravity.ts` / `codex-*.ts`. Component A needs
>   the same shared-helper fix or the directive silently reaches some providers and
>   not others.
> Risk class is **call-site multiplicity / duplication drift**, NOT concurrency
> (Node single-threaded; compression is a stateless pure function).

---

## 3. Component A — Verbosity Directives (caveman + ponytail)

### 3.1 Design
Two opt-in prompt directives injected by the existing system-prompt builder:

- **`terse` (caveman-derived):** "Answer with minimum prose. No preamble, no
  restatement of the question, no filler. Keep code, commands, file paths, and
  identifiers **byte-exact** — never abbreviate or paraphrase them."
- **`lean_code` (ponytail-derived):** "Write the minimum code that satisfies the
  requirement (YAGNI). No speculative abstractions, no unrequested features.
  Preserve error handling and safety guards."

### 3.2 Wiring
- New per-agent config flags: `optimize.terse: boolean`, `optimize.leanCode: boolean`.
- System-prompt builder appends the corresponding directive block **only when the
  flag is set for the resolved agent.**
- Both flags are **opt-in per agent** (default OFF), with **code/infra agents**
  flipped ON by default via a seed list.
- **User-facing / prose agents stay OFF** (Oracle, Alfred, Harley, Lisa, Kuroka,
  companions, writers) — enforced by a default-OFF baseline, not an override.

**Seed list — ASAGI corrections (rebuild against live `agents` table, do NOT guess):**
- **Drop `Coder`** — not a real agent; only a `run_subtask` routing-hint string.
  A seed `UPDATE … WHERE name IN (…)` matches zero rows for it (fails safe, but wrong).
- Confirmed real: `Jarvis`, `A.S.A.G.I`, `F.R.I.D.A.Y`. Precedent: `db.ts:1348`
  `workload_profile='heavy'` seed already lists `Jarvis`/`A.S.A.G.I`/`Lucius`/`Da Vinci`
  — mirror that literal-string approach.
- **Resolve explicitly (was parked in §8):** `Lucius` (Chief Engineering Architect)
  → `lean_code` YES. Infra-as-code agents that emit YAML/compose/migrations —
  `Angelina`, `Raphtalia`, `Shorekeeper`, `Mayumi`, `Rossweisse`, `Yukina Himeragi`,
  `Felicity` → candidate for `lean_code`; needs a deliberate roster pass, not four
  names from memory. Build step queries the `agents` table and proposes the final set.

### 3.3 Universality
Directives are plain text in the system prompt → provider-agnostic by definition.
Works identically on all 14 backends and both modes with zero per-provider code.

---

## 4. Component B — Tool-Output Compression Middleware (rtk)

### 4.1 Placement
A single middleware at the tool-result return boundary in `src/tools/` — applied
after a tool executes, before its result string re-enters model context. Because
all 3 adapters funnel results through this registry, one implementation covers
OpenAI plane, Claude SDK plane, and HTTP MCP.

### 4.2 Compression rules (rtk-derived, provider-agnostic)
Applied to **noisy command/tool output** only:
- Collapse repeated/duplicate lines (build spinners, progress bars, dep trees).
- Truncate long homogeneous blocks (npm/cargo/pip install logs) to head+tail with
  an elision marker (`… <N lines omitted> …`).
- Strip ANSI escape codes and carriage-return redraw noise.
- Enforce a per-result byte cap with head+tail preservation as the final backstop.

**Keep-verbatim predicate (ASAGI — prose replaced with concrete spec):**
- Match is **case-insensitive, substring** (over-protection is the safe direction).
- Keyword set (expanded): `error`, `warn`, `fail`, `panic`, `exception`, `fatal`,
  `traceback`, `assert`/`assertionerror`, `abort`/`aborted`, `denied`, `refused`,
  `enoent`/`eacces`/`econn`, HTTP `4xx`/`5xx` status lines, and non-zero exit-code
  annotations.
- **Context window:** protect **±N lines** (default N=3) around any matched line, so
  multi-line stack-trace continuation lines (`at Object.<anonymous> (…)`,
  `File "x.py", line N, in …`) that carry no keyword themselves are not truncated by
  the homogeneous-block rule.
- **Precedence vs byte-cap (ASAGI — resolve the contradiction):** the byte-cap
  backstop **overrides** keep-verbatim when a protected block still exceeds
  `TOKEN_OPT_COMPRESSION_MAX_BYTES`. In that case, preserve the **tail** of the
  protected region (errors surface last) + a truncation marker. Keep-verbatim is
  "best-effort within the cap," not an absolute guarantee — stated explicitly to
  remove the §4.2↔§4.4 contradiction.

### 4.3 THE CRITICAL GUARD — Memory/Retrieval Exemption
> **Compression MUST be skipped entirely for retrieval-class tool results.**

The middleware operates on an **allowlist of compressible tools** OR a **denylist
of exempt tools** — spec mandates a **denylist (exempt-set)** so a newly added
retrieval tool is never accidentally compressed by default. Exempt tools (results
pass through **untouched**):

- `search_memory`
- `write_vault_note` (returns confirmation/content)
- `search_knowledge_base`
- `list_knowledge_sources` *(ASAGI: added for consistency)*
- `search_document`
- `get_attachment_parsed` / `get_attachment` / `list_attachments`
- `list_uploads` / `get_upload`
- `analyze_image` (vision descriptions are signal)
- `notebook_ask` / `notebook_add_source` / `notebook_create` *(ASAGI: `notebook_ask`
  returns `{ok, answer, citations, retrieved_chunks}` — RAG output, was missing)*

**`category: retrieval` hook — does NOT exist yet (ASAGI correction).** `ToolDef`
(registry.ts:100-116) has `externalSurface?` and `core?` but **no `category` field**.
This is unbuilt, not forward-compatible. §7 Step 0 must add `category?: 'retrieval' | …`
to `ToolDef`, thread it through all 3 adapters' tool-listing, and the exemption checks
it in addition to the static name set.

**Dynamic tool classes (ASAGI — the real argument against a pure denylist).** A
static name denylist cannot enumerate `agent__<name>` (MCP-backed agents, e.g.
`agent__Jibril` = RAG specialist), `mcp__<server>__<tool>`, or `COMPOSIO_*` (hundreds
of dynamic actions — a Composio Notion/Drive search is retrieval-shaped). These are
unknown at spec-time. **Posture: exempt-by-default** — dynamic-class results are NOT
compressed until a specific server/agent pattern is vetted and opted IN. See §8.

Additionally: **pre-injected memory context** (`buildMemoryContextBlock`) is NOT a
tool result and never touches this middleware — documented here to close the loop.

Rationale: when an agent calls `search_memory` mid-turn, that result returns
through the exact boundary this middleware sits on. Blind compression would
truncate recalled memories — the precise "why did it forget what I just told it"
failure. The exempt-set is the difference between "this helped" and a regression.

### 4.4 Config & kill switch
- `TOKEN_OPT_TOOL_COMPRESSION=true|false` (env, default ON once validated).
- `TOKEN_OPT_COMPRESSION_MAX_BYTES` (per-result cap, default e.g. 8000).
- Per-agent override optional; global default is safe because retrieval is exempt.
- Middleware emits a lightweight telemetry counter (bytes-in / bytes-out) so we can
  measure real savings and confirm attribution (see §6 caveat).

---

## 5. Impact Analysis (answers the user's core concern)

| Concern | Impact | Why |
|---------|--------|-----|
| Work output quality | **Neutral-to-better** | Optimizations touch verbosity, not reasoning; sharper context; safer/leaner code |
| Memory injection | **Untouched** | Directives act post-model (output); rtk exempts retrieval results; pre-injection isn't a tool result |
| Overall flow | **Unchanged** | Transparent edge middleware — no orchestration change |
| Speed / cost | **Better** | Less generated text + less garbage re-entering context; compounds on long sessions, pushes `compact_context` wall later |

---

## 6. Known Caveats / Risks (Oracle flags)

1. **Attribution honesty (from RayCodes demo):** the source demo's "compression %"
   was inflated by column-dropping, not the AI compressor. Our middleware must
   report *true* bytes-in/bytes-out telemetry so we never claim savings we didn't
   make.
2. **Over-terseness risk:** `terse` on a user-facing agent produces broken-reading
   Discord replies. Mitigated by default-OFF baseline + explicit prose-agent
   exclusion. Reviewer should confirm the seed list is correct.
3. **Exempt-set completeness:** any retrieval tool missing from the denylist gets
   compressed. Reviewer should stress-test the list against the full registry and
   confirm the `category: retrieval` forward-compat hook.
4. **Error-line preservation:** compression rules must never elide diagnostic lines
   (errors/stack traces) — those are exactly what the agent needs. Reviewer should
   verify the keep-verbatim predicate.
5. **byte-exact guarantee under `terse`:** the directive claims code/paths stay
   byte-exact, but it's a *prompt* instruction, not a hard guarantee. Acceptable for
   output prose; NOT relied upon for anything correctness-critical.

---

## 7. Build Plan (revised per ASAGI — Step 0 added)

**0. Introduce the two shared choke points FIRST (mandatory prerequisite):**
   - `invokeTool(tool, args, ctx)` helper in/near `registry.ts`; route all **4**
     tool-result sites through it (claude-sdk, openai, http-mcp, meta-tools) — also
     closes the existing `logToolCall`-missing-at-`http-mcp` gap.
   - Shared system-prompt helper wrapping the `+ buildTeamSection(...)` composition;
     swap it into all 6+ sites in `alfred.ts` + the CLI dispatchers.
   - Add `category?: 'retrieval' | …` to `ToolDef`; thread through the 3 adapters.
1. System-prompt directive blocks + per-agent `optimize.*` flags + seed list
   (rebuilt from live `agents` table per §3.2).
2. Update agent editor UI to expose the two toggles (dashboard `.jsx` → needs build).
3. Tool-output compression middleware behind `invokeTool` with **hybrid exemption**
   (static denylist + `category:retrieval` + dynamic-class exempt-by-default) + telemetry.
4. Env knobs + kill switches.
5. Tests: (a) directive present only for flagged agents, **at every composition site**;
   (b) retrieval results pass through byte-identical **at all 4 tool-call sites**;
   (c) noisy build log compressed with error/stack lines + ±3 context preserved;
   (d) telemetry schema `{tool, exempt, bytesIn, bytesOut}` accurate; (e) dynamic-class
   result (`agent__*`/`COMPOSIO_*`) not compressed by default.
6. `tsc --noEmit` clean; commit on `feat/token-optimization-layer`; no push.

Does **not** conflict with parked `feat/chat-mode-tools` branch — this layer sits
below the mode split and applies to both.

---

## 8. Exemption Model — RESOLVED (hybrid, per ASAGI)

Pure denylist is unsound: it gives false confidence for dynamic tool classes whose
names aren't known at spec-time. Final model is **hybrid**:
- **Static registry tools** (enumerable): name denylist (§4.3) + `category:retrieval`.
- **Dynamic classes** (`agent__*`, `mcp__*`, `COMPOSIO_*`): **exempt-by-default** —
  compress only after a specific server/agent pattern is vetted and opted IN
  (e.g. a Composio CI-log fetch is legit-noisy; a Composio Notion search is retrieval).

## 8b. Telemetry — SPLIT (per ASAGI, attribution honesty)

Never report one blended "% saved":
- **Component A** (`terse`/`lean_code`): measured via existing provider usage-tracking
  (`project_provider_usage_tracking`) — output-token deltas on flagged vs unflagged
  agents. The tool-middleware counter can't see this.
- **Component B** (compression): per-call `{tool, exempt:bool, bytesIn, bytesOut}`.
  Aggregate % computed **only over non-exempt calls that actually fired**.
- Bytes ≠ tokens (14 tokenizers) — telemetry labels this a **byte proxy**, not a
  token claim. Same inflation trap as the RayCodes demo, one layer removed.

## 8c. Remaining Open Decisions
- Default `TOKEN_OPT_COMPRESSION_MAX_BYTES` value (proposed 8000).
- Final `lean_code` seed set incl. infra agents (build step proposes from live table).
- Whether to expose `terse`/`lean_code` as a runtime `/optimize` slash toggle.
