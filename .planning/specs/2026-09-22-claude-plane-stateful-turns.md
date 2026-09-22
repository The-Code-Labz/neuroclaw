# Claude plane: stop re-sending the conversation as system-prompt text

Status: SPEC — not gated, not built
Author: Oracle, 2026-09-22
Base: `511fe810` (post window-table merge)

## 0. Why this exists

Measured on this box, 14 days of real runs:

| provider | runs | avg wall-clock | avg output tokens/turn |
|---|---|---|---|
| kimi | 74 | 312s | — |
| anthropic | 665 | **222s** | **9,387** |
| codex | 68 | 183s | — |
| hermes | 21 | 156s | — |
| minimax | 66 | 107s | — |

Input prefills in parallel; **output is generated serially** at ~60–100 tok/s. 9,387
output tokens is ~95–155s of pure emission against a 222s total. So output length is
the dominant term and no transport change will beat it.

The transport is still worth fixing, because it is *pure waste*: every turn re-prefills
the entire conversation from cold, and it cannot be cached by construction.

## 1. Root cause (file:line, verified 2026-09-22)

`prompt-builder.ts:640` already builds correct cache-tiered blocks — stable content
marked `cache_control`, dynamic content unmarked. That work exists and is right.

It is then thrown away:

```ts
// alfred.ts:840-841
const anthropicSystemBlocks = buildAnthropicSystemBlocks(tiers);
const activeSystemPrompt    = flattenAnthropicSystemBlocks(anthropicSystemBlocks);
```

The Claude Agent SDK takes a plain string, so the annotated blocks are collapsed. Not
an oversight — a transport limit.

Then, two lines later:

```ts
// alfred.ts:843-845
const priorHistoryText  = flattenAnthropicHistoryAsText(history);
const finalSystemPrompt = `${activeSystemPrompt}\n\n## Recent conversation\n${priorHistoryText}`;
```

The **whole conversation is concatenated into the system prompt**, which is then passed
to a stateless invocation (`claude-sdk.ts:21` — `input: { systemPrompt, prompt }`).
`claude-cli.ts` passes no `--resume`; its `sessionId` is metadata only.

Consequences, in order of severity:

1. **The stable prefix mutates every single turn.** Even on a transport that *did*
   honour `cache_control`, the cache key changes each turn ⇒ guaranteed 0% hit rate.
2. **Tool calls and tool results are stripped.** `flattenAnthropicHistoryAsText` keeps
   prose only, so what an agent *did* last turn (files read, values computed) is
   invisible next turn. It "remembers" only the final paragraph it typed.
3. **History is delivered on the developer/system channel, not as real turns.** Models
   weight a blob jammed into system instructions less than genuine alternating turns.

This is the same defect already diagnosed on the Codex plane — flattened text instead
of structured turns. It is a shared pattern, not a one-off.

**Scope note:** there are THREE flatten sites, not one — `alfred.ts:845`, `:1141`
(codex/plain path, already conditional), `:1276`. Any fix must cover all three or the
remaining ones silently keep the old behaviour.

## 2. What must NOT change

The re-injection is **load-bearing**, and this is the trap. It exists because the
compactor summarises older turns away; the re-injected text is how the agent keeps any
memory of them at all. Removing re-injection to chase cache hits trades latency for the
exact context loss the operator is complaining about. **Any design that reduces
fidelity is rejected outright.**

## 3. Two candidate mechanisms — both exist in the SDK, neither is used today

Verified absent: `grep -rn "betas|resume|continue:" src/providers/claude-cli.ts` → no hits.

### A. Structured turns — `prompt: AsyncIterable<SDKUserMessage>`
`sdk.d.ts:2226` — `prompt: string | AsyncIterable<SDKUserMessage>`. We pass a plain
string. Feeding prior turns as real user/assistant messages makes the system prefix
stable and append-only, so each turn prefills only the delta.

- ✅ We keep full control of compaction (the summariser still owns what stays).
- ✅ Preserves tool-call structure, fixing defect (2) as a side effect.
- ⚠️ Largest change; needs the ordering right or you get 0 hits and no way to tell.

### B. Native session resume — `resume` / `resumeSession()` / `forkSession`
`sdk.d.ts:621` (`Resumable via resumeSession(sessionId)`), `:1197` (`continue`),
`:1275` (`forkSession`). The SDK maintains the transcript itself.

- ✅ Smallest diff; `claude-interactive.ts` already proves the pattern on this box
  (its own comment: *"persists and resumes… resume, not from us re-sending it"*).
- ❌ **We lose control of compaction.** The SDK's own auto-compact decides what to drop,
  which is precisely the behaviour the operator says loses history at random.
- ❌ Our compactor and the SDK's would both be live, with no coordination.

**Recommendation: A.** B is smaller but cedes the control we need. A is the only option
that satisfies §2.

## 4. 🔴 Prerequisite finding — the 1M window may not be active

`sdk.d.ts:1279` documents:

```ts
betas?: SdkBeta[];   // 'context-1m-2025-08-07' — Enable 1M token context window
```

**We never pass `betas`.** Verified: no hits in `claude-cli.ts` or `alfred.ts`.

This matters immediately, independent of this spec. `511fe810` just declared
`claude-sonnet-5 = 1_000_000`, moving our compaction trigger 140k → 700k. If the 1M
window requires this beta flag and we do not send it, the effective window stays at the
default and Claude Code's own auto-compact fires first — the change is **safe but moot**
(A.S.A.G.I's caveat on that gate, now explained by a concrete mechanism).

Counter-evidence that it may already be native for the 5-generation: zero
`unrecognized_model` notices for `claude-sonnet-5`/`claude-opus-5` in
`logs/neuroclaw.log` (all 138 occurrences are gateway ids — kimi 102, minimax 36), so
the SDK does know these models. And the doc string says the beta is "Sonnet 4/4.5 only",
which may mean the 5-gen needs no flag — or may mean the doc is stale.

**This is cheap to settle empirically and should be done before anything here is built:**
run one `claude-sonnet-5` turn with a >200k prompt, with and without
`betas: ['context-1m-2025-08-07']`, and record which succeeds. Do not guess.

## 5. Deliverables

- **D1 (prerequisite, own unit).** Settle §4 empirically. If the beta is required, pass
  it for models whose table entry exceeds 200k. Must be model-gated — sending an
  unsupported beta is its own failure mode.
- **D2.** Replace the `## Recent conversation` concatenation with structured turns at
  **all three** flatten sites. Stable prefix must be byte-identical across turns.
- **D3.** Keep `buildAnthropicSystemBlocks`' tiering intact and stop flattening it where
  the transport allows blocks (the kimi/minimax gateway lanes hit a real `/v1/messages`
  endpoint where `cache_control` is honoured — 11 agents, and kimi is the slowest lane).
- **D4.** Instrumentation, and this gates acceptance: today `runs.total_input_tokens`
  averages **1,323** for anthropic against a prompt known to be far larger, i.e. the SDK
  does not report prefill back and our input accounting on this lane is unreliable.
  Without a cache-hit/miss metric there is no way to prove D2 worked. **Ship the metric
  before or with D2, never after.**

## 6. Risks

- **R1 — fidelity regression.** Any drop in what the agent recalls is a failure, not a
  tradeoff. Acceptance requires a same-agent before/after on a long session.
- **R2 — silent no-op.** If the prefix still mutates (a timestamp, a memory block, a
  tool-schema reorder), hit rate stays 0 and everything still *works*, so nothing alerts.
  D4 is the only defence.
- **R3 — partial application.** Three flatten sites; fixing one and reporting success is
  the exact "registered in one place, absent from the surface that matters" class that
  has bitten repeatedly (`send_document` core flag, the PAGES/NAV split).
- **R4 — double compaction.** If any path ends up with both our compactor and the SDK's
  auto-compact live, they will fight. Must be explicitly reasoned about per lane.

## 7. Out of scope

- Reducing output length. It is the larger latency term and deserves its own spec; it is
  a behavioural/prompting change, not a transport one.
- `model_tier` routing: all 75 agents are `pinned`, 7 on `claude-opus-5`; the
  auto/low/mid/high machinery exists and nothing uses it. Separate track.
- The Codex plane's identical `_onMeta`/flatten defect.
