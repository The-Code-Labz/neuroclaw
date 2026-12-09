import dotenv from 'dotenv';
dotenv.config();

// Getters so live dotenv reloads (from config-watcher) propagate immediately
export const config = {
  get voidai() {
    return {
      apiKey:  process.env.VOIDAI_API_KEY  ?? '',
      baseURL: process.env.VOIDAI_BASE_URL ?? 'https://api.voidai.app/v1',
      model:   process.env.VOIDAI_MODEL    ?? 'gpt-5.1',
      // Optional override model for the task decomposer. Falls back to `model`
      // when unset. Useful for routing decomposition to a cheaper / faster model
      // than the main chat completion model.
      bgApiKey:         process.env.VOIDAI_BG_API_KEY?.trim()   || process.env.VOIDAI_API_KEY?.trim()   || '',
      skillForgeApiKey: process.env.SKILL_FORGE_API_KEY?.trim() || '',
      decomposerModel:  process.env.DECOMPOSER_MODEL?.trim()   || undefined,
      skillForgeModel:  process.env.SKILL_FORGE_MODEL?.trim()  || process.env.DECOMPOSER_MODEL?.trim() || 'gpt-4.1-nano',
    };
  },
  get dashboard() {
    const port = parseInt(process.env.DASHBOARD_PORT ?? '3141', 10);
    // Public-facing origin used for OAuth callbacks (Composio, GitHub Apps, etc.)
    // Precedence: explicit DASHBOARD_PUBLIC_URL → local http fallback.
    // Production deployments MUST set DASHBOARD_PUBLIC_URL or external OAuth
    // providers can't reach the callback from the public internet.
    const rawPublic = process.env.DASHBOARD_PUBLIC_URL?.trim();
    const publicUrl = (rawPublic && rawPublic.length > 0)
      ? rawPublic.replace(/\/+$/, '')
      : `http://localhost:${port}`;
    return {
      port,
      // Bind address for the HTTP listener. Defaults to loopback-only
      // (127.0.0.1) for security. Set DASHBOARD_HOST to a NetBird/VPN IP
      // (e.g. 100.x.x.x) to reach the dashboard from another device over the
      // VPN. NEVER bind 0.0.0.0 — that exposes the admin UI on the public IP.
      host: process.env.DASHBOARD_HOST?.trim() || '127.0.0.1',
      token: process.env.DASHBOARD_TOKEN ?? 'change-me',
      publicUrl,
      // Heartbeat staleness threshold for the stale-run sweeper. Runs whose
      // last_heartbeat_at exceeds this many ms get flipped to 'dropped'.
      // Lives on dashboard config because the sweeper is owned by the
      // dashboard server lifecycle (started/stopped with it).
      runStaleMs: parseInt(process.env.AGENT_RUN_STALE_MS ?? '600000', 10),
      // v3.2 dashboard chat reliability — when true (default), a client SSE
      // disconnect detaches the run rather than killing the agent loop. The
      // loop keeps running, partial output accumulates in the DB, and the user
      // can reconnect from any tab. Set false to restore the legacy
      // stopStream-on-disconnect behaviour.
      detachOnDisconnect: (process.env.DASHBOARD_CHAT_DETACH_ON_DISCONNECT ?? 'true').toLowerCase() !== 'false',
      // Second factor for security-posture mutations on ssh_machines (quarantine
      // flips, secret_name swaps, grant changes, deletes). The /api/* guard is a
      // SINGLE shared token, so it cannot tell a human operator from an agent
      // that can read it — this is the credential that can.
      // Deliberately NOT defaulted: tokenMatches() returns false on an empty
      // expected value, so an unset NC_SSH_ADMIN_TOKEN LOCKS those mutations
      // rather than opening them. Must never be registered as a broker secret —
      // the entire point is that no agent is scoped to it.
      sshAdminToken: process.env.NC_SSH_ADMIN_TOKEN?.trim() ?? '',
    };
  },
  get db() {
    return { path: process.env.DB_PATH ?? './neuroclaw.db' };
  },
  get routing() {
    return {
      enabled:       process.env.AUTO_DELEGATION_ENABLED === 'true',
      minConfidence: parseFloat(process.env.AUTO_DELEGATION_MIN_CONFIDENCE ?? '0.65'),
      model:         process.env.ROUTER_MODEL?.trim() || undefined,
    };
  },
  // spec: kev4b-system-one — local Kev-4B "System One" decision model, used as
  // a fast lane in front of the cloud route classifier (src/system/router.ts).
  //
  // Fail-closed on BOTH flag and URL: there is no default host. An unset or
  // partially-set config leaves the cloud classifier as the sole path, which is
  // the pre-existing behaviour. A default URL here would mean a typo in the env
  // silently points routing at nothing and relies on the fallback to hide it.
  get kev4b() {
    return {
      enabled:   process.env.KEV4B_ENABLED === 'true',
      url:       (process.env.KEV4B_URL ?? '').trim(),
      // The box currently runs unauthenticated on the netbird overlay. Wired
      // through so adding a key is a config change, not a code change.
      apiKey:    process.env.KEV4B_API_KEY?.trim() || undefined,
      // Sits in the routing hot path, so the timeout is short by design —
      // measured responses are ~600-750ms. Exceeding it falls through to cloud.
      timeoutMs: parseInt(process.env.KEV4B_TIMEOUT_MS ?? '3000', 10),
    };
  },
  // spec: ssh-machine-connections — agent SSH capability kill-switch.
  // Fail-closed: absent env → disabled. Per-agent ssh_enabled is the second gate.
  get ssh() {
    return {
      enabled: process.env.SSH_TOOLS_ENABLED === 'true',
    };
  },
  get spawning() {
    return {
      enabled:            process.env.SPAWN_AGENTS_ENABLED === 'true',
      autoApprove:        process.env.TEMP_AGENTS_AUTO_APPROVE !== 'false',
      ttlHours:           parseInt(process.env.TEMP_AGENT_TTL_HOURS ?? '6', 10),
      idleTimeoutMinutes: parseInt(process.env.TEMP_AGENT_IDLE_TIMEOUT_MINUTES ?? '30', 10),
      softLimit:          parseInt(process.env.TEMP_AGENT_SOFT_LIMIT ?? '10', 10),
      hardLimit:          parseInt(process.env.TEMP_AGENT_HARD_LIMIT ?? '25', 10),
    };
  },
  get langfuse() {
    return {
      secretKey: process.env.LANGFUSE_SECRET_KEY?.trim() ?? '',
      publicKey:  process.env.LANGFUSE_PUBLIC_KEY?.trim() ?? '',
      host:       process.env.LANGFUSE_HOST?.trim() || 'https://cloud.langfuse.com',
      enabled:    !!(process.env.LANGFUSE_SECRET_KEY?.trim() && process.env.LANGFUSE_PUBLIC_KEY?.trim()),
    };
  },
  get anthropic() {
    return {
      apiKey:  process.env.ANTHROPIC_API_KEY?.trim() ?? '',
      enabled: !!(process.env.ANTHROPIC_API_KEY?.trim()),
    };
  },
  get openai() {
    return {
      apiKey:  process.env.OPENAI_API_KEY?.trim() ?? '',
      enabled: !!(process.env.OPENAI_API_KEY?.trim()),
    };
  },
  get mcp() {
    return {
      enabled:               process.env.MCP_ENABLED === 'true',
      neurovaultUrl:         process.env.NEUROVAULT_MCP_URL?.trim() ?? '',
      neurovaultDefaultVault:process.env.NEUROVAULT_DEFAULT_VAULT?.trim() || 'neuroclaw',
      // Wall-clock cap (ms) on a single agent__<name> MCP delegation call. The
      // MCP client's own 300s ceiling covers slow image gen, but when an agent
      // delegates to another agent mid-turn a wedged server would otherwise
      // freeze the PARENT agent's tool loop for the full 5 min. 120s lets a
      // genuinely slow delegate finish while bailing cleanly on a hang.
      agentDelegationTimeoutMs: parseInt(process.env.MCP_AGENT_DELEGATION_TIMEOUT_MS ?? '120000', 10),
    };
  },
  get messageAgent() {
    return {
      // Wall-clock cap (ms) on message_agent's synchronous await of a peer's
      // full turn. Real hand-offs for heavy-lift work (SSH/API deploys, batch
      // generation, multi-sub-agent orchestration) routinely run 3-6+ min —
      // a short ceiling here silently returns timedOut:true while the peer
      // keeps working server-side, which reads to the caller as "no response"
      // even though the work eventually lands. Default is generous; the peer
      // turn is NEVER cancelled on timeout — only this await gives up, so the
      // caller can recover the result later via get_agent_message_status.
      //
      // Sized off the live corpus, not a guess. Duration of the 166 hand-offs
      // that completed in the 30 days to 2026-09-29:
      //     <1m  42 | 1-3m 49 | 3-5m 21 | 5-10m 34 | 10-15m 14 | 15-20m 3 | 30m+ 3
      // The old 10-minute ceiling sat directly ON the shoulder of that curve:
      // it cut off the top 12%, and 21 of the 24 observed timeouts went on to
      // SUCCEED (answers of 1,053-17,201 chars), mostly landing at 10-14 min.
      // 15 minutes clears the 10-15m band and returns ~96% of hand-offs inline.
      // Raising it is safe precisely because nothing is cancelled on timeout —
      // and past this ceiling handoff-continuation now hands the late answer
      // back instead of dropping it, so the remaining ~4% degrade to a
      // follow-up turn rather than to silence.
      timeoutMs: parseInt(process.env.MESSAGE_AGENT_TIMEOUT_MS ?? '900000', 10),
      // Recipients matched here (case-insensitive, exact name) get the longer
      // heavyTimeoutMs instead — for agents known to run long orchestration
      // turns as their normal mode of operation.
      heavyAgents: (process.env.MESSAGE_AGENT_HEAVY_AGENTS ?? 'Jarvis')
        .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
      heavyTimeoutMs: parseInt(process.env.MESSAGE_AGENT_HEAVY_TIMEOUT_MS ?? '1200000', 10),
    };
  },
  get dream() {
    return {
      enabled:       process.env.DREAM_ENABLED === 'true',
      runTime:       process.env.DREAM_RUN_TIME?.trim() || '03:00',
      lookbackHours: parseInt(process.env.DREAM_LOOKBACK_HOURS ?? '24', 10),
      model:         process.env.DREAM_MODEL?.trim() || undefined,
      // Self-hosted analysis/plan lane. Named with a _LOCAL_ infix rather than
      // reusing DREAM_MODEL, for the same two reasons MEMORY_EXTRACT_LOCAL_MODEL
      // exists next to MEMORY_EXTRACT_MODEL (memory-extractor.ts:530). First,
      // DREAM_MODEL is live-but-INERT in production — it is set to a gpt-4.1-mini
      // id and reaches nothing, because bgChatCompletion ignores args.model on
      // every lane (openai-client.ts:148). Repurposing it would make an existing
      // deployment start routing on a value nobody chose for this purpose, and
      // would route it to a model that is not even registered on the local proxy.
      // Second, a distinct name keeps the dead knob diagnosable as dead instead
      // of quietly acquiring a meaning. Unset (the default) = remote, exactly as
      // today — so this cannot change behaviour on its own.
      localModel:    process.env.DREAM_LOCAL_MODEL?.trim() || undefined,
      // Anti-repetition pressure for the LOCAL lane only, and ONLY because this
      // lane serves small quantized models that are observed to degenerate inside
      // a single completion. 2026-11-18: litellm/bumblebee/qwen3.5-9b emitted
      // 10,216 output tokens over 259s in ONE response — the same half-dozen
      // sentences repeated ~80 times (see openaiAgents.maxTokensLitellm, which
      // added this exact mitigation for the Agents SDK plane). bgChatCompletion's
      // local lane passes `args` through VERBATIM, so it inherited none of that
      // protection, and a dream analysis runs at an 8000-token budget where a
      // degenerate response is both expensive and unparseable.
      //
      // Matches OPENAI_AGENTS_FREQUENCY_PENALTY_LITELLM's measured 0.4 rather
      // than inventing a second value for the same model on the same box.
      // 0 disables (field omitted entirely — a no-op passthrough, not a 0 on the
      // wire, since some upstreams treat an explicit 0 differently from absent).
      localFrequencyPenalty: parseFloat(process.env.DREAM_LOCAL_FREQUENCY_PENALTY ?? '0.4'),
      // Step 3 self-gate, same shape as dedup.enabled/prune.enabled below.
      // DEFAULTS TRUE — transform() already runs today, so this flag must not
      // change current behaviour on its own; it exists so Phase 2 (Rossweisse's
      // exact-title taxonomy merge, procedure→procedural) can flip it off for
      // the DML window without a code change, closing the collision where
      // transform()'s type-rewrite on promotion races the merge.
      transformEnabled: process.env.DREAM_TRANSFORM_ENABLED !== 'false',

      // ── Consolidation scope (see dream-cycle.ts steps 4/5) ────────────────
      // Both dedupe and prune DELETE rows, so every knob here is a bound on
      // destruction, not just on work. Measured on the live corpus 2026-09-28
      // (81,308 rows, 2026-05-01 -> 2026-09-29): the previous hardcoded scopes
      // made both steps structurally unable to fire (dedupe saw a 1.7-DAY
      // window; prune fetched the NEWEST 10k then filtered for >7d old). The
      // per-run caps exist so repairing that scope converges over several
      // nights instead of deleting ~17k rows on the first one.
      dedup: {
        enabled:    process.env.DREAM_DEDUP_ENABLED !== 'false',
        // Rows fetched PER TYPE. Was an implicit 1000 across all types.
        scanLimit:  parseInt(process.env.DREAM_DEDUP_SCAN_LIMIT ?? '20000', 10),
        // All-pairs near-dupe window (O(n^2)) — kept at the historical 1000 so
        // widening the exact-title pass does not also widen a quadratic scan.
        pairWindow: parseInt(process.env.DREAM_DEDUP_PAIR_WINDOW ?? '1000', 10),
        // Pass 3: lossless rare-token prefix blocking over the whole fetched
        // type — the only pass that reaches duplicates whose titles drifted AND
        // which were written weeks apart. Measured 2026-10-06 on 81,689 live
        // rows: passes 1+2 could not reach 43-98% of real duplicate pairs
        // (worst: procedural, 46 of 47 in sample). Defaults ON because it
        // widens REACH, not blast radius — maxMerges still bounds deletions.
        prefixBlocking: process.env.DREAM_DEDUP_PREFIX_BLOCKING !== 'false',
        // Drop prefix blocks larger than this; their cost is quadratic. Inert
        // at current scale (largest observed block 153) — a safety valve, not a
        // tuning knob. Firing is logged, never silent.
        prefixMaxBlock: parseInt(process.env.DREAM_DEDUP_PREFIX_MAX_BLOCK ?? '2000', 10),
        maxMerges:  parseInt(process.env.DREAM_DEDUP_MAX_MERGES ?? '500', 10),
        // Floor on each eligible type's share of maxMerges. The share is
        // proportional to row count, so without a floor the long tail rounds to
        // zero and is starved — the same bug the fair-share split exists to fix,
        // just at small scale. 10 is enough for a small type to converge over a
        // handful of nights; it is not a throughput knob.
        typeMinBudget: parseInt(process.env.DREAM_DEDUP_TYPE_MIN_BUDGET ?? '10', 10),
        // Report what WOULD be merged without deleting. Use for the first run
        // after a scope change, before trusting the caps.
        dryRun:     process.env.DREAM_DEDUP_DRY_RUN === 'true',
      },
      prune: {
        enabled:   process.env.DREAM_PRUNE_ENABLED !== 'false',
        scanLimit: parseInt(process.env.DREAM_PRUNE_SCAN_LIMIT ?? '10000', 10),
        maxPrunes: parseInt(process.env.DREAM_PRUNE_MAX ?? '500', 10),
        // DEFAULTS TRUE (dedupe's defaults false) — asymmetric on purpose.
        // Measured 2026-09-30 on 81,604 live rows: prune's predicate
        // (importance<0.4 AND salience<0.2) matches ZERO rows and always has —
        // the corpus floors are 0.5/0.45, decay is applied at READ time and
        // never written back, and every write path to those columns is
        // monotonically non-decreasing. So the step has never deleted anything.
        // The day someone makes that predicate satisfiable, an opt-OUT default
        // would take it from 0 deletions straight to live on an 81k-row corpus
        // where 73,279 rows (89.8%) already pass the staleness half of the
        // filter. Opt-IN forces one observed dry run first.
        //
        // Dedupe can default false because its deletions carry an invariant
        // prune's do not: a dedupe delete always leaves a near-identical
        // survivor, so information loss is bounded near zero by construction.
        // Prune deletes singletons — there is no survivor.
        dryRun:    process.env.DREAM_PRUNE_DRY_RUN !== 'false',
      },
    };
  },
  get background() {
    return {
      // Split-provider background routing (per user 2026-07-07):
      //  - Default tier  = VoidAI gpt-4.1-nano. Non-reasoning, cheap, on the flat
      //    VoidAI plan we already pay for, accepts temperature:0. Handles the 7
      //    "wash" bg tasks (session-namer, decomposer, dream-cycle,
      //    context-compactor, skill-forge, holdout-reviewer, doc-notebooks).
      //  - Gemini tier   = OpenRouter google/gemini-2.5-flash-lite. Used ONLY by
      //    the nuanced-inference callers that pass { preferGemini: true }
      //    (memory-extractor, user-profiler) where gemini's reasoning edge and
      //    memory-quality compounding actually matter.
      // No cross-provider fallback: each caller has one lane. `provider`/`model`
      // are kept for getBgClient()/embeddings compatibility.
      provider:    process.env.BG_PROVIDER?.trim()      || 'openrouter',
      model:       process.env.BG_MODEL?.trim()         || 'google/gemini-2.5-flash-lite',
      // Default VoidAI model for the "rest" of the background tasks.
      // NOT gpt-4.1-nano: that id exists on openrouter/abacus but NOT on
      // VoidAI, so the default lane returned `404 Model does not exist` for every
      // call (verified live 2026-09-26). Latent only because all 25 bgChatCompletion
      // call sites currently pass preferMinimax/preferGemini — the first consumer to
      // omit a lane flag would have hit a silent 404. gpt-4.1-mini verified working.
      voidaiModel: process.env.BG_VOIDAI_MODEL?.trim()  || 'gpt-4.1-mini',
      // Gemini model for preferGemini callers (extractor, profiler).
      geminiModel: process.env.BG_GEMINI_MODEL?.trim()  || 'google/gemini-2.5-flash-lite',
    };
  },
  get skillForge() {
    return {
      provider:         process.env.SKILL_FORGE_PROVIDER?.trim()          || 'antigravity',
      antigravityModel: process.env.SKILL_FORGE_ANTIGRAVITY_MODEL?.trim() || 'antigravity/gemini-3-8-flash-low',
      // ── Admission gate ──────────────────────────────────────────────────
      // Measured 2026-11-11: 4,392 skills authored all-time, 510 in the last
      // 7 days (73/day), 7,463 on disk, 25 with an executable script. Every
      // one came from the per-turn evaluate() path — skill_promoted_from_memory
      // has fired ZERO times, so the dream-cycle trigger never authored
      // anything and the per-turn trigger is the whole generator.
      //
      // The old gate was `toolCalls >= 3 || chars >= 1600`. The OR plus a
      // ~400-token char floor admitted essentially every substantive turn:
      // reply length measures verbosity, not reusable procedure. Both signals
      // are now required (AND), the tool floor is raised, and write-rate caps
      // bound the worst case the way memory-pipeline bounds the extractor.
      minToolCalls:  parseInt(process.env.SKILL_FORGE_MIN_TOOL_CALLS  ?? '5', 10),
      minChars:      parseInt(process.env.SKILL_FORGE_MIN_CHARS       ?? '1600', 10),
      perSessionMax: parseInt(process.env.SKILL_FORGE_PER_SESSION_MAX ?? '1', 10),
      perHourMax:    parseInt(process.env.SKILL_FORGE_PER_HOUR_MAX    ?? '3', 10),
      // generateFromMemory() is opt-in and OFF by default. Promotion of a
      // memory to the permanent `procedural` tier is not evidence that anyone
      // wants a skill document; coupling the two minted two pieces of
      // permanent debt from one classification.
      fromMemory:    (process.env.SKILL_FORGE_FROM_MEMORY ?? 'false').trim() === 'true',
      // ── Semantic reuse ladder (skill-index.ts) ──────────────────────────
      // The forge used to be CREATE-ONLY: its two exported functions were
      // evaluate() and generateFromMemory(), with no patch path. So even a
      // perfect novelty gate could only ever say "don't create" — never
      // "improve the one we already have". Quality could not accumulate, only
      // quantity, and 7,472 rows is the arithmetic of that.
      //
      // The ladder is now: decline a restatement -> patch the nearest match ->
      // create only when nothing is close.
      //
      // Thresholds are DOCUMENT-to-DOCUMENT cosine, measured on the live index
      // (see skill-index.ts): verified duplicates 0.775-0.901, random-pair max
      // 0.543. 0.80 sits in the empty gap. Do NOT reuse these for query-time
      // retrieval — short-query-vs-document is a different scale.
      //
      // FULL 27.9M-PAIR CENSUS of the live index, 2026-11-11 (245s):
      //   >=0.98 → 0 pairs   >=0.95 → 1   >=0.93 → 15   >=0.90 → 83
      //   >=0.85 → 517       >=0.80 → 2,349 pairs / 1,813 skills (24.3%)
      // So duplicateMin=0.95 is a BACKSTOP, not the dedupe mechanism — it
      // fires on 1 pair in 27.9M. The real "nothing to add" signal is the
      // merge model returning an empty body, which is a better judge of
      // redundancy than a cosine threshold because it has read both documents.
      // Do not lower duplicateMin to make it "do more": that converts genuine
      // patch opportunities into silent discards.
      patchEnabled:  (process.env.SKILL_FORGE_PATCH ?? 'true').trim() !== 'false',
      patchMin:      parseFloat(process.env.SKILL_FORGE_PATCH_MIN     ?? '0.80'),
      duplicateMin:  parseFloat(process.env.SKILL_FORGE_DUPLICATE_MIN ?? '0.95'),
      // Fraction of the ORIGINAL body's tokens a merged body must still
      // contain. The merge is an LLM call against an existing document; the
      // failure that matters is not a bad addition but a silent rewrite that
      // drops what was already there. Deterministic recall check, because a
      // model asked to preserve content cannot be trusted to report whether it
      // did.
      patchMinRecall: parseFloat(process.env.SKILL_FORGE_PATCH_MIN_RECALL ?? '0.80'),
      /** Merged body may not exceed original * this. Catches runaway rewrites. */
      patchMaxGrowth: parseFloat(process.env.SKILL_FORGE_PATCH_MAX_GROWTH ?? '3.0'),
    };
  },
  get memory() {
    return {
      extractMinChars:         parseInt(process.env.MEMORY_EXTRACT_MIN_CHARS ?? '200', 10),
      extractModel:            process.env.MEMORY_EXTRACT_MODEL?.trim() || undefined,
      extractProvider:         process.env.MEMORY_EXTRACT_PROVIDER?.trim()          || 'antigravity',
      extractAntigravityModel: process.env.MEMORY_EXTRACT_ANTIGRAVITY_MODEL?.trim() || 'antigravity/gemini-3-8-flash-low',
      importanceThreshold: parseFloat(process.env.MEMORY_IMPORTANCE_THRESHOLD ?? '0.6'),
      perSessionMax:       parseInt(process.env.MEMORY_PER_SESSION_MAX ?? '50',  10),
      perHourMax:          parseInt(process.env.MEMORY_PER_HOUR_MAX    ?? '200', 10),
      // Auto-inject top relevant memories into the system prompt every turn
      // so all agents (every provider + backend, including Claude CLI which
      // doesn't see custom tools) get baseline memory awareness.
      preinjectEnabled:    (process.env.MEMORY_PREINJECT_ENABLED ?? 'true').toLowerCase() !== 'false',
      preinjectMax:        parseInt(process.env.MEMORY_PREINJECT_MAX ?? '5', 10),
      // Echo guard — drop pre-injected context lines whose normalized form
      // already appears in this turn's recent history. Memory rows (especially
      // session_summary) are distilled FROM conversation content, so a
      // retrieved row can be near-verbatim to text already in the request; the
      // model then sees it twice and re-narrates it. Default ON: the filter
      // removes only near-exact duplicates, so worst case it costs one
      // retrieval and it can never inject a WRONG memory. Flag off =
      // byte-identical passthrough.
      preinjectDedupEnabled:          (process.env.MEMORY_PREINJECT_DEDUP ?? 'true').toLowerCase() !== 'false',
      preinjectDedupLookbackMessages: parseInt(process.env.MEMORY_PREINJECT_DEDUP_LOOKBACK ?? '20', 10),
      // Prompt-cache tiering: place the per-turn context tier AFTER the
      // flattened transcript instead of before it (see composeFlatSystemPrompt
      // in agent/prompt-builder.ts). The memory-recall block is rebuilt from
      // the user's query every turn, so sitting ABOVE the transcript made the
      // entire transcript re-prefill at full price each turn instead of being
      // read from cache at ~1/10th. Default ON. Set
      // MEMORY_PROMPT_TAIL_CONTEXT=false to restore the legacy order
      // byte-for-byte if prompt-ordering behaviour regresses.
      promptTailContext: (process.env.MEMORY_PROMPT_TAIL_CONTEXT ?? 'true').toLowerCase() !== 'false',
      // Composite-score floor for pre-injection. Raised 0.45 -> 0.58 on
      // 2026-10-08 after a 12-query nonsense probe against the live corpus
      // (Jibril, harness-measured) showed 0.45 ADMITS JUNK: gibberish queries
      // ("zqxwv kryptonite flangle") scored up to 0.557 and 32.4% of junk hits
      // landed >= 0.45, injecting unrelated memories into the system prompt.
      // Mechanism: the composite is 0.6*relevance + 0.4*baseline, so the
      // salience/importance/recency baseline of a POPULAR row can lift an
      // irrelevant match over the floor on its own. Observed separation was
      // junk max 0.557 vs real top-1 min 0.600, hence 0.58.
      // This is a STOPGAP with a 0.043 margin on a small sample. The correct
      // fix is flooring the RELEVANCE term (memory-retriever.ts, the floor now
      // below) so popularity can never rescue an irrelevant row — that needed
      // measuring before it shipped, and `relevanceFloor` is that fix.
      // Do not lower this without re-running the junk probe.
      //
      // THIS IS THE RERANKER-DOWN VALUE. It is the floor applied when no
      // cross-encoder second opinion was available for the turn; the tighter
      // `preinjectMinScoreRerankUp` below is used when one was. Re-measured
      // 2026-11-26 (re-synced harness, 100.0% agreement, MAX=8) and KEPT at
      // 0.58 for exactly that reason — see the table under the rerank-up key.
      preinjectMinScore:   parseFloat(process.env.MEMORY_PREINJECT_MIN_SCORE ?? '0.58'),
      // ── Composite floor, RERANKER-LIVE variant ────────────────────────────
      // Applied in place of `preinjectMinScore` when rerankAvailability() is
      // 'live' (src/system/reranker.ts). Any other state — down, disabled,
      // unknown/stale — falls back to `preinjectMinScore`. FAIL-SAFE BY
      // CONSTRUCTION: the looser floor is the default, and the tighter one is
      // only reachable on positive evidence that a second opinion existed.
      //
      // MEASURED — scripts/memory-recall-probe.ts, re-synced harness
      // (harness-vs-production top-5 agreement 100.0%, 133/133 slots),
      // live supabase corpus, 2026-11-26, 27 ground-truth + 14 junk queries,
      // MEMORY_PREINJECT_MAX=8, relevance floor 0, exempt cap 0.
      //
      //   composite  RERANKER LIVE                      RERANKER DOWN
      //   floor      block recall  junk  emptied        block recall  emptied
      //   0.58       81.5% 22/27   34    0/27           66.7% 18/27   1/27 ← fallback
      //   0.65       81.5% 22/27    1    0/27           44.4% 12/27   7/27
      //
      // All four cells measured in this configuration, same corpus, same hour.
      // The diagonal is the whole argument: 0.65-live is strictly better than
      // 0.58-live (same recall, 34 junk lines -> 1), and 0.65-down is strictly
      // worse than 0.58-down (block recall 66.7% -> 44.4%, 7 blocks emptied).
      //
      // Two facts decide this split:
      //
      // 1. With the reranker LIVE the floor is nearly inert on recall and flat
      //    from 0.65 up to 0.95 — because rerank survivors are marked
      //    `reranked` and BYPASS this floor entirely (memory-tools.ts). What
      //    0.65 actually cuts is the ABSTAIN path: when the cross-encoder found
      //    nothing it trusted it declines to splice the pool, and those
      //    composite-only rows are where the junk lives. Abstention is itself a
      //    relevance signal, so tightening on it is free: 34 junk lines -> 1 at
      //    zero recall cost.
      //
      // 2. With the reranker DOWN that same 0.65 is destructive: nothing is
      //    marked `reranked`, so every row faces the floor and 7 of 27 blocks
      //    go EMPTY and block recall falls 66.7% -> 44.4%. Memory would go
      //    blind, silently, on a quarter of all queries — on a remote CPU service
      //    with a 4s timeout and a 60s negative cache. That is why this cannot
      //    be a single flat env value, which is how it was first proposed.
      //
      // KNOWN WINDOW, accepted deliberately: the /health verdict is cached for
      // HEALTH_TTL_MS (60s), so for up to one minute after the reranker dies
      // this floor keeps running at the tight value on a stale 'live'. Bounded,
      // and the failure is a tighter precision filter rather than an empty
      // block — unlike the reverse, where a flat 0.65 would empty blocks for as
      // long as the outage lasted. Shortening the TTL to close the window would
      // reintroduce per-turn /health hammering, which is a worse trade.
      //
      // 0.65 is the knee: no recall cost above it when live, cliff when down.
      // Set MEMORY_PREINJECT_MIN_SCORE_RERANK_UP=0.58 to disable the split (one
      // floor in both states, byte-identical to pre-2026-11-26 behaviour).
      // NO fallback to MEMORY_PREINJECT_MIN_SCORE. That chain was written first
      // and shipped a silent NO-OP: .env sets MEMORY_PREINJECT_MIN_SCORE=0.58
      // explicitly, so "honour an explicit flat override" resolved the rerank-up
      // floor to 0.58 and the whole split did nothing (caught by the probe echo
      // line, which is why it prints BOTH floors). An opt-out must be stated
      // deliberately in its own key, never inherited from the value it exists
      // to diverge from.
      preinjectMinScoreRerankUp: parseFloat(process.env.MEMORY_PREINJECT_MIN_SCORE_RERANK_UP ?? '0.65'),
      // ── Retrieval dilution P0, change 2: relevance-TERM admission floor ────
      // The structural fix the preinjectMinScore comment above has named since
      // 2026-10-08. A candidate whose QUERY-RELEVANCE term is below this floor
      // is skipped in searchStore BEFORE blending, so a popular decay-exempt
      // row's salience/importance baseline can still rank among admitted rows
      // but can never ADMIT an irrelevant one. The composite is
      // 0.6*relevance + 0.4*baseline, so baseline alone contributes up to 0.4
      // and clearing a 0.58 composite floor needed only relevance ~0.30 —
      // barely topical. ~29% of the corpus (22.9k rows, 2026-10-28) is
      // decay-exempt, so that baseline never fades and the population grows
      // ~73 rows/night from the dream cycle.
      //
      // Applies symmetrically to BOTH passes (vector cosine, lexical coverage)
      // because they are deliberately on one 0-1 scale. The lexical
      // baseline-only fallback — blank/stopword-only query, where relevance is
      // UNKNOWABLE rather than zero (memory-scorer.ts:255-259) — is exempt by
      // design: it fails OPEN. Applies to search_memory as well as preinject
      // (spec §10 Q4, A.S.A.G.I ruling): junk surfacing in the tool is the same
      // disease.
      //
      // 0 = disabled, byte-identical to pre-floor behaviour (kill switch).
      //
      // ⚠️ SUPERSEDED — KEEP AT 0. The 2026-10-28 sweep below chose 0.40 on a
      // harness that predated the 2026-11-02 cross-encoder stage. RE-MEASURED
      // 2026-11-26 on the re-synced harness (100.0% agreement, 133/133 slots),
      // reranker live, MEMORY_PREINJECT_MAX=8:
      //
      //   floor  recall@1  recall@5  block recall  junk q  junk lines
      //   0      51.9%     74.1%     70.4%         12/14   27
      //   0.36   51.9%     74.1%     70.4%         12/14   27   ← inert
      //   0.40   51.9%     74.1%     70.4%         12/14   27   ← inert
      //   0.45   51.9%     74.1%     70.4%         12/14   23
      //   0.50   44.4%     66.7%     63.0%          4/14   10
      //
      // 0.36 / 0.40 / 0.45 are now BYTE-INERT on every recall metric — the old
      // "measured default" of 0.40 does literally nothing. Only 0.50 moves junk,
      // and it costs 7.4 points of block recall, 2 ground-truth recall@1 hits,
      // and empties a block that was previously populated.
      //
      // The reason is structural, not tuning: this floor is applied PRE-BLEND at
      // candidate fetch (memory-retriever.ts:608/637), i.e. strictly UPSTREAM of
      // the reranker. It therefore shrinks the pool the cross-encoder gets to
      // judge — which is exactly what RERANK_POOL_MIN=50 exists to prevent. The
      // reranker scores query-document relevance; this floor scores topic
      // similarity. It is the weaker instrument, bolted on upstream of the
      // better one. Arming it can only starve the stage that is working.
      //
      // HISTORIC, pre-rerank, DO NOT act on — scripts/memory-recall-probe.ts,
      // live supabase corpus, 2026-10-28, 27 ground-truth + 14 junk queries,
      // both arms derived from ONE candidate fetch per query,
      // harness-vs-production top-5 agreement 100% (135/135 slots):
      //
      //   relevance terms, junk queries    vector n=399  min 0.300  mean 0.329
      //                                                  max 0.422
      //                                    lexical n=0
      //   relevance terms, ground truth    vector n=1063 min 0.300  mean 0.494
      //                                                  max 0.716
      //                                    lexical n=37  min 0.688
      //   floor sweep, recall@1 / recall@5   0    51.9% / 77.8%
      //                                      0.36 51.9% / 77.8%
      //                                      0.40 51.9% / 77.8%
      //                                      0.45 51.9% / 77.8%
      //                                      0.50 44.4% / 66.7%  <- regresses
      //
      // 0.40 is the measured default: it floors 481 candidates — 397 of 399
      // junk (99.5%) — at zero recall cost, and keeps a >=0.05 margin to the
      // lowest ANSWER-BEARING relevance term (no answer-bearing row sits below
      // 0.45, since 0.45 is still recall-neutral; the first one appears in
      // [0.45,0.50) because 0.50 regresses). 0.45 is equally recall-neutral but
      // has zero measured margin, so it is the ceiling, not the default.
      // Do not exceed 0.45 without re-running the probe.
      //
      // Note the junk mass floor at exactly 0.300: that is matchByVector's own
      // raw-cosine cutoff, so junk arrives pinned at the store's minimum. Junk
      // lexical n=0 because nonsense tokens match no FTS row at all — on this
      // corpus every junk candidate enters through the VECTOR pass, so
      // LEXICAL_MATCH_FLOOR (0.35, memory-scorer.ts) is not the junk vector.
      //
      // HONEST SCOPE: junk admitted ZERO injected lines in EVERY arm, including
      // baseline. The 0.58 composite stopgap is currently holding on this probe
      // set. So this floor is not plugging a hole that is leaking today — it
      // removes the system's dependence on a stopgap with a 0.043 margin, which
      // corpus growth erodes by construction. Do not read the junk rows of the
      // probe report as "the floor fixed junk admission"; read them as "junk no
      // longer needs the stopgap to be excluded".
      relevanceFloor: parseFloat(process.env.MEMORY_RELEVANCE_FLOOR ?? '0'),
      // ── Retrieval dilution P0, change 3: exempt-tier preinject cap ─────────
      // Max decay-exempt lines a single turn's injected memory block may carry.
      // Even with the relevance floor above, exempt rows stay permanently
      // competitive among ADMITTED rows (their baseline never decays), and the
      // block's own "Cite these by title when they apply" instruction amplifies
      // whatever it lists — a block that is two-thirds immortal procedure is
      // the measured failure shape behind "the agent is stuck on one thing".
      // Counted across the whole block, not per group, because user_model/agent
      // rows are exempt but land in `Other`. Lowest-scoring exempt lines drop
      // first; non-exempt lines are never dropped by this cap.
      // 0 = no cap, byte-identical (kill switch).
      //
      // ⚠️ SUPERSEDED — the 2026-10-28 table below was measured on a harness
      // that predated the 2026-11-02 cross-encoder stage and had drifted to
      // 26.7% production agreement. RE-MEASURED 2026-11-26 on the re-synced
      // harness (100.0% agreement, 133/133 slots), reranker live:
      //
      //   MAX=3   cap 0  block recall 70.4%  junk 27 lines
      //           cap 1               66.7%       12
      //           cap 2               70.4%       23   ← free at 3 slots
      //           cap 3               70.4%       27   (no-op)
      //   MAX=8   cap 0  block recall 81.5%  junk 34 lines   ← production now
      //           cap 1               74.1%       12
      //           cap 2               77.8%       23
      //           cap 3               77.8%       27
      //
      // KEEP AT 0. This cap exists to fix exempt-tier domination of the block,
      // and the reranker ALREADY fixed it: exempt share of top-3 is now 34.6%,
      // not the 68% the superseded note below reports. At MAX=8 the cap is no
      // longer free — it costs 3.7-7.4 points of block recall, because the rows
      // it evicts at 8 slots include genuine answers that were being capped out
      // invisibly at 3. A cap discriminates on decay class, which is not
      // relevance; it is the wrong instrument once relevance ranking works.
      //
      // HISTORIC, pre-rerank, DO NOT act on — --cap-sweep, live corpus,
      // 2026-10-28, 27 ground-truth queries, MEMORY_PREINJECT_MAX=3,
      // MEMORY_PREINJECT_MIN_SCORE=0.58, relevance floor 0.40:
      //
      //   cap  block lines  exempt lines  exempt dropped  BLOCK RECALL
      //    0      2.667        1.815            0            66.7%
      //    1      1.704        0.852           26            55.6%
      //    2      2.259        1.407           11            59.3%
      //    3      2.667        1.815            0            66.7%   (no-op at MAX=3)
      //
      // The dilution shape is confirmed: 68% of injected lines (1.815 of 2.667)
      // are decay-exempt, and exempt rows hold 68.8% of top-3 retrieval slots.
      //
      // But the cap has a MEASURED COST the spec did not predict, and it is why
      // this still ships at 0. "Block recall" is whether the right answer
      // survives into the emitted block — the cap's own axis, since recall@1/@5
      // are measured on the retrieve() list the cap cannot touch. Capping at 1
      // costs 11.1 points of it (3 of 27 queries), at 2 costs 7.4 (2 of 27).
      // Cause: for a procedural or preference QUESTION the correct answer IS an
      // exempt row, and the cap cannot tell "immortal noise" from "immortal
      // answer" — it drops by composite score, and score barely discriminates
      // among exempt rows because they carry stock salience/importance pairs
      // (0.75/0.68 and 0.85/0.77 repeat across hundreds of live rows), so
      // "lowest-scoring exempt" is close to "an arbitrary exempt row".
      //
      // Also note the cap does NOT backfill: freed slots stay empty (block mean
      // 2.667 -> 1.704 at cap 1) because the non-exempt rows behind them are
      // below the 0.58 composite floor. It shrinks blocks; it does not rebalance
      // them.
      //
      // The principled ordering is the RELEVANCE term, not the composite — but
      // RetrievalHit does not carry it and spec §8 puts hit-shape changes out of
      // scope. Recommendation on the measurement: 2, not the 1 the spec
      // proposed, and only after the paired reviewer rules on trading 7.4 points
      // of block recall for a 22% cut in exempt volume.
      preinjectExemptMax: parseInt(process.env.MEMORY_PREINJECT_EXEMPT_MAX ?? '0', 10),
      // D5 — blend query relevance into the LEXICAL pass so its scores are on
      // the same scale as the vector pass before the two are merged+sorted.
      // Set false to restore the pre-D5 baseline-only lexical score.
      lexicalRelevanceEnabled: (process.env.MEMORY_LEXICAL_RELEVANCE_ENABLED ?? 'true').toLowerCase() !== 'false',
      // D7 — retrieval DIVERSITY (MMR). Relevance-sort-then-slice gives every
      // restatement of one fact a near-identical score, so N restatements take N
      // consecutive slots and N-1 other facts never reach the agent. Measured on
      // the live corpus over 25 realistic queries: top-20 median 18/20 distinct
      // (worst 9/20, one 7-slot cluster) — survivable; but top-5 worst case was
      // 4 of 5 slots on ONE fact, and small-limit callers are precisely the ones
      // whose results go straight into agent context.
      //
      // lambda sweep {0.5..0.9} on the same corpus: diversity SATURATES at >=0.8,
      // so a lower lambda buys no extra distinct facts and only risks demoting
      // the right answer (at 0.5 the true best hit left the top-20 entirely).
      // Hence 0.9, plus rank-1 pinning in memory-diversity.ts. Set lambda to 1
      // to disable — that path is a plain prefix slice, provably identical to
      // the pre-D7 behaviour.
      mmrLambda: Math.max(0, Math.min(1, parseFloat(process.env.MEMORY_MMR_LAMBDA ?? '0.9'))),
      // MMR can only reorder what it is handed, so a pool equal to the output
      // limit makes it a no-op — the pool MUST be larger than the limit. Latency
      // is flat out to limit=200 (candidate pool saturates ~46), so over-fetching
      // costs nothing. Clamped >=1 so a bad value degrades to "no over-fetch"
      // (MMR inert) rather than to a pool smaller than the limit (truncated
      // results — a correctness bug dressed as a config typo).
      mmrPoolFactor: Math.max(1, parseInt(process.env.MEMORY_MMR_POOL_FACTOR ?? '3', 10)),
      // Max chars of the LEXICAL search query sent to the store. Bounds the
      // SUPABASE path specifically: PostgREST `.textSearch()` is a GET, so the
      // query rides in the URL and an unbounded one 414s ("URI too long") —
      // observed since 2026-09-20 whenever a long paste reached recall. The
      // VECTOR half survives (match_memories is an RPC = POST), so the failure
      // is silent: hybrid search quietly degrades to vector-only on exactly the
      // longest, most context-rich messages. 512 is ~2x the extractor's own
      // 240-char recall cap and, even at worst-case 3x URL-encoding expansion
      // (~1.5KB) plus ~250 bytes of fixed overhead, sits far under any server
      // limit. FTS relevance over more than a few hundred chars is meaningless
      // anyway — this is not a precision loss.
      lexicalQueryMaxChars: Math.max(32, parseInt(process.env.MEMORY_LEXICAL_QUERY_MAX_CHARS ?? '512', 10)),
      // Bulk-import parallelism. The importer fans out N exchanges through the
      // extractor concurrently — each in-flight worker = one outstanding LLM
      // call. Higher = faster imports until VoidAI rate-limits push back. Set
      // to 1 to restore the legacy serial behaviour.
      importConcurrency:   Math.max(1, parseInt(process.env.MEMORY_IMPORT_CONCURRENCY ?? '6', 10)),
      // Storage backend for memory_index/entities/relationships. 'sqlite' (local,
      // default) or 'supabase' (neuroclaw_kb pgvector — same schema/client as the
      // KB). Switching is the migration cutover AND the instant rollback.
      backend:             (process.env.MEMORY_BACKEND ?? 'sqlite').trim().toLowerCase() === 'supabase' ? 'supabase' as const : 'sqlite' as const,
      // Fleet-default memory PROVIDER (a *type* selector, distinct from the
      // storage `backend` above). Per-agent `agents.memory_provider` overrides
      // this. Known providers: 'semantic' (hybrid store), 'none' (no-op).
      provider:            (process.env.MEMORY_PROVIDER ?? 'semantic').trim().toLowerCase(),
      // ── memory-defense (Phase 1): the only content scan on any memory_index
      // write path. See memory/memory-defense.ts. Upstream (Hindsight) ships its
      // equivalent DISABLED by default; we deliberately do not — sixty-plus
      // agents hold broker credentials and write into a permanent,
      // cross-agent-readable store, so off-by-default is the wrong posture.
      defenseEnabled:      (process.env.MEMORY_DEFENSE_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
      // DRY_RUN logs every hit (pattern + HMAC fingerprint, never plaintext) and
      // mutates NOTHING. Default true: the pattern confidences are priors, not
      // measured rates, so the 48h review has to come before anything starts
      // rewriting rows that never decay.
      defenseDryRun:       (process.env.MEMORY_DEFENSE_DRY_RUN ?? 'true').trim().toLowerCase() !== 'false',
      // Promotes the LOG_ONLY tier (all PII + the sub-0.9 credential rows) to
      // REDACT, and enables the aggressiveOnly patterns. Off by default: those
      // rows carry real false-positive rates and REDACT is destructive.
      defenseAggressive:   (process.env.MEMORY_DEFENSE_AGGRESSIVE ?? 'false').trim().toLowerCase() === 'true',
      // HMAC key for hit fingerprints. REQUIRED when defense is enabled, and
      // never a constant — a constant salt turns the audit log into a
      // brute-force oracle against short matches. Store resolution throws if
      // this is missing while enabled.
      defenseSalt:         process.env.MEMORY_DEFENSE_SALT?.trim() || undefined,
      // ── vault integrity P0 (2026-10-25): claim-level dedup + verifiability
      // gate. See docs/specs/2026-10-25-memory-vault-integrity-p0.md and
      // memory/memory-integrity-store.ts.
      //
      // TWO booleans, mirroring the defense module's enabled/dryRun pair rather
      // than inventing a third convention:
      //   dedupEnabled=false  → guard does not run at all (kill switch).
      //   dedupEnforce=false  → SHADOW: the decision is computed and logged but
      //                         every write still inserts. This is how the live
      //                         similarity distribution gets measured, and it is
      //                         the shipping default because the 0.92/0.80
      //                         thresholds are placeholders until calibrated
      //                         against the dream-cycle Jaccard corpus
      //                         (dream-cycle.ts:514, DEDUP_JACCARD = 0.65).
      // Enabling enforcement before that calibration would start SUPPRESSING
      // real writes on numbers nobody has validated.
      dedupEnabled:        (process.env.MEMORY_DEDUP_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
      dedupEnforce:        (process.env.MEMORY_DEDUP_ENFORCE ?? 'false').trim().toLowerCase() === 'true',
      dedupThresholdHigh:  Math.max(0, Math.min(1, parseFloat(process.env.MEMORY_DEDUP_THRESHOLD_HIGH ?? '0.92'))),
      dedupThresholdLink:  Math.max(0, Math.min(1, parseFloat(process.env.MEMORY_DEDUP_THRESHOLD_LINK ?? '0.80'))),
      // Nearest-neighbour fetch width for the dedup probe. 5 per the spec.
      dedupNeighbors:      Math.max(1, parseInt(process.env.MEMORY_DEDUP_NEIGHBORS ?? '5', 10)),
      // The Type Guard has no thresholds to calibrate — it is deterministic
      // lexical logic plus an existence check — so unlike dedup it ships ON.
      // The flag exists for incident rollback, not for a rollout ramp.
      typeGuardEnforce:    (process.env.MEMORY_TYPE_GUARD_ENFORCE ?? 'true').trim().toLowerCase() !== 'false',
      // Exclude superseded rows from default recall (change 3). On by default:
      // a fixed bug resurfacing as an open one is the incident this closes.
      supersedeExclude:    (process.env.MEMORY_SUPERSEDE_EXCLUDE ?? 'true').trim().toLowerCase() !== 'false',
      // Cross-encoder reranker admission floor, LOGIT scale — deliberately its
      // own key, NOT MEMORY_PREINJECT_MIN_SCORE: that one is composite 0-1 and
      // comparing a cosine-scale threshold against a logit silently changes
      // meaning. Calibrated blind on the live corpus 2026-11-02
      // (/shared/rerank-ab/RESULTS.md): -8 covers 13/15 real queries at 85.0%
      // precision (production composite: 11/15, 80.6%) and rejects 9/9
      // gibberish rows (gibberish top-1 -9.46; lowest real top-1 -7.04).
      // Do NOT raise toward 0 chasing the 93.3% that arm scored: logits carry
      // a DOMAIN OFFSET (ms-marco is trained on factual web QA and under-scores
      // creative/3D even when the match is genuine — narrative top-1 -1.92,
      // 3D rigging -7.04, both blind-labelled relevant), so a 0 floor starves
      // exactly the narrative and 3D agents while serving infra. Applies ONLY
      // to pools the reranker actually rescored (reranked=true); on reranker
      // outage the composite path and its 0.58 floor are untouched.
      rerankMinScore: parseFloat(process.env.RAG_RERANK_MEMORY_MINSCORE ?? '-8'),
      // TRUST floor on the best raw logit — a separate instrument from the
      // ADMISSION floor above. Swept over 360 production-sized healthy events:
      // -7 recovers the one-survivor-of-fifty cluster (six turns at
      // -6.94..-7.86 that deleted up to 49 composite-admitted rows to keep a
      // single row the model scored negatively) while costing ZERO turns that
      // were tightening healthily. -2 would abstain on 33.6% of all traffic
      // and bite the narrative/3D agents hardest, because their genuine
      // matches sit near -1.9 — the same domain offset documented above. Full
      // rationale and the sweep table live at the gate in memory-retriever.ts.
      rerankTrustMinTop1: parseFloat(process.env.RAG_RERANK_MEMORY_TRUST_MINTOP1 ?? '-7'),
      // SHADOW BY DEFAULT. Two prior recommendations on this exact surface
      // (min-3 survivors, then a -2 top1 floor) were both wrong against
      // measurement, so this ships log-only: the gate records what it WOULD
      // have done on real traffic and changes nothing until explicitly armed.
      rerankTrustEnforce: (process.env.RAG_RERANK_MEMORY_TRUST_ENFORCE ?? 'false').trim().toLowerCase() === 'true',
    };
  },
  get memoryIntegrity() {
    return {
      // Weekly re-confirmation of decay-exempt rows (change 4). Ships ENABLED
      // but see `auditEnforce` — the first week is log-only by design.
      auditEnabled:      (process.env.MEMORY_INTEGRITY_AUDIT_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
      // Log-only until a dry-run week has been reviewed. When false the audit
      // records pass/fail to memory_integrity_log and downgrades NOTHING, so the
      // 3-strike counter can be inspected before it starts rewriting types.
      auditEnforce:      (process.env.MEMORY_INTEGRITY_AUDIT_ENFORCE ?? 'false').trim().toLowerCase() === 'true',
      // Day of week (0=Sun) + HH:MM. The spec quotes cron "0 3 * * 1"; this
      // runner is a plain setTimeout loop (read-mostly, idempotent, no job_queue
      // row needed), so the schedule is expressed in the two fields it needs
      // rather than by pulling a cron parser onto the path.
      auditDayOfWeek:    Math.max(0, Math.min(6, parseInt(process.env.MEMORY_INTEGRITY_AUDIT_DOW ?? '1', 10))),
      auditRunTime:      process.env.MEMORY_INTEGRITY_AUDIT_TIME?.trim() || '03:00',
      // Consecutive weekly failures before a decay-exempt row is downgraded.
      auditStrikes:      Math.max(1, parseInt(process.env.MEMORY_INTEGRITY_AUDIT_STRIKES ?? '3', 10)),
      // Only re-check rows older than this. Rows flagged
      // unverified_architecture_claim bypass it and are checked from day 1.
      auditMinAgeDays:   Math.max(0, parseInt(process.env.MEMORY_INTEGRITY_AUDIT_MIN_AGE_DAYS ?? '30', 10)),
      // Per-run row cap. A bound, not a target: the audit must never become the
      // reason a deploy is slow, and an unbounded scan over a 28k-row corpus
      // with a growing permanent tier is how that happens.
      auditMaxRows:      Math.max(1, parseInt(process.env.MEMORY_INTEGRITY_AUDIT_MAX_ROWS ?? '2000', 10)),
      // Fraction of checked rows failing in ONE run that counts as a
      // mass-degradation event. A refactor landing looks exactly like this, and
      // the right response is a batch vault update, not silently decaying a few
      // hundred true procedures.
      massDegradationRatio: Math.max(0, Math.min(1, parseFloat(process.env.MEMORY_INTEGRITY_MASS_DEGRADE_RATIO ?? '0.25'))),
      massDegradationMin:   Math.max(1, parseInt(process.env.MEMORY_INTEGRITY_MASS_DEGRADE_MIN ?? '10', 10)),
    };
  },
  // ── memory cognition worker (2026-11-01) — docs/specs/2026-11-01-memory-cognition-worker-p0.md
  // Semantic judgment over the vault via local System One decision models.
  // SECURITY (Nightwing sign-off, conditions C1–C8): this worker is the FIRST
  // component that takes vault prose off-host, and shadow mode is NOT read-only
  // from a security standpoint — a shadow judgment still ships the (scrubbed)
  // claim to the judge host. Everything here ships disabled; the egress
  // controls (C1 scrub, C6 allow-list) are structural, not flag-shaped.
  get memoryCognition() {
    return {
      // Master kill switch. False = worker never polls; enqueue sites no-op.
      enabled:         (process.env.MEMORY_COGNITION_ENABLED ?? 'false').trim().toLowerCase() === 'true',
      pollMs:          Math.max(1000, parseInt(process.env.MEMORY_COGNITION_POLL_MS ?? '30000', 10)),
      maxAttempts:     Math.max(1, parseInt(process.env.MEMORY_COGNITION_MAX_ATTEMPTS ?? '3', 10)),
      // Judge endpoints. Plaintext HTTP is acceptable ONLY because Netbird
      // encrypts mesh transport peer-to-peer; the code enforces (C6) that every
      // configured URL resolves to the mesh CGNAT range (100.64/10) or
      // loopback — non-mesh hosts are refused before any probe or payload.
      judgeUrl:        process.env.MEMORY_COGNITION_JUDGE_URL?.trim() || 'http://100.89.56.47:8099/v1/systemone',
      fallbackUrls:    (process.env.MEMORY_COGNITION_FALLBACK_URLS ?? 'http://100.89.56.47:8091/v1/systemone')
                         .split(',').map((u) => u.trim()).filter(Boolean),
      requestTimeoutMs: Math.max(1000, parseInt(process.env.MEMORY_COGNITION_REQUEST_TIMEOUT_MS ?? '15000', 10)),
      probeNegTtlMs:   Math.max(1000, parseInt(process.env.MEMORY_COGNITION_PROBE_NEG_TTL_MS ?? '300000', 10)),
      reprobeAfterChatFallbacks: Math.max(1, parseInt(process.env.MEMORY_COGNITION_REPROBE_FALLBACKS ?? '3', 10)),
      // Chat-fallback (C6d): OFF by default. A local-judge outage must degrade
      // to NO judgment, never to silently shipping the vault to a hosted
      // provider. If ever enabled it is a FIXED NAMED LANE (explicit
      // provider+model), never the provider router's cheap tier.
      chatFallbackEnabled: (process.env.MEMORY_COGNITION_CHAT_FALLBACK_ENABLED ?? 'false').trim().toLowerCase() === 'true',
      chatFallbackModel:   process.env.MEMORY_COGNITION_CHAT_FALLBACK_MODEL?.trim() || '',
      // Storage discipline (C3/C4/C5): the jobs table holds scrubbed vault
      // prose; it is purged after this many days once terminal. Verdicts in
      // memory_cognition_results are the calibration corpus and never pruned.
      payloadRetentionDays: Math.max(1, parseInt(process.env.MEMORY_COGNITION_PAYLOAD_RETENTION_DAYS ?? '30', 10)),
      // ~2k-token payload budget (§7.3). A CONTEXT-WINDOW control, not a
      // security control — the security controls are C1/C6.
      payloadBudgetTokens: Math.max(256, parseInt(process.env.MEMORY_COGNITION_PAYLOAD_BUDGET_TOKENS ?? '2000', 10)),
      // Verdict probability floor for armed actions (e.g. session_noise@≥0.8).
      confidenceThreshold: Math.max(0.5, Math.min(1, parseFloat(process.env.MEMORY_COGNITION_CONFIDENCE_THRESHOLD ?? '0.8'))),
      // Circuit breaker: consecutive transport/5xx/timeout failures (after a
      // positive dialect cache) before the worker pauses and alerts.
      circuitBreakerFailures: Math.max(1, parseInt(process.env.MEMORY_COGNITION_CIRCUIT_BREAKER_FAILURES ?? '5', 10)),
      circuitBreakerCooldownMs: Math.max(10000, parseInt(process.env.MEMORY_COGNITION_CIRCUIT_BREAKER_COOLDOWN_MS ?? '300000', 10)),
      // Per-job-type arm flags (C7: every flip emits cognition_arm_transition
      // and MEMORY_COGNITION_* is denylisted from PATCH /api/env). Partial arm
      // is safe by design (three job types, three target columns, no shared
      // mutable state — Nightwing §N8).
      armExtraction:   (process.env.MEMORY_COGNITION_ARM_EXTRACTION ?? 'false').trim().toLowerCase() === 'true',
      armDedup:        (process.env.MEMORY_COGNITION_ARM_DEDUP ?? 'false').trim().toLowerCase() === 'true',
      armAudit:        (process.env.MEMORY_COGNITION_ARM_AUDIT ?? 'false').trim().toLowerCase() === 'true',
      // Change 4 (§4.6) — the CONSUMPTION-side arm. Independent of
      // armExtraction on purpose: producer and consumer arm separately, so
      // "shadow-judge while the filter stays off" is the default calibration
      // posture. False = the preinject verdict filter is a provable no-op and
      // the emitted block is byte-identical to today's (test 25).
      armInject:       (process.env.MEMORY_COGNITION_ARM_INJECT ?? 'false').trim().toLowerCase() === 'true',
      // Confidence floor for DROPPING a hit from ambient injection. Clamped to
      // [0.5, 1]: a floor below 0.5 would let a coin-flip verdict silence a
      // memory, and the degradation target here is TODAY'S BEHAVIOR, never
      // silence — this filter fails open by design (§4.6).
      injectMinConfidence: Math.max(0.5, Math.min(1, parseFloat(process.env.MEMORY_COGNITION_INJECT_MIN_CONFIDENCE ?? '0.8'))),
      // Backfill (§4.6): legacy rows have no verdicts and pass by default, so
      // the filter only governs new rows until backfilled. Pure idle-capacity
      // work, strictly optional, off by default.
      backfillEnabled: (process.env.MEMORY_COGNITION_BACKFILL_ENABLED ?? 'false').trim().toLowerCase() === 'true',
      backfillBudget:  Math.max(1, parseInt(process.env.MEMORY_COGNITION_BACKFILL_BUDGET ?? '500', 10)),
      // Per-agent influence cap (§7.2, made concrete by Nightwing §N3): armed
      // cognition-driven mutations per agent per 24h. On trip: hive event +
      // fall back to today's behavior (no queueing of the excess). In-memory
      // counter — a restart resets the window (documented caveat; armed volume
      // is low by design).
      perAgentMutationCap: Math.max(1, parseInt(process.env.MEMORY_COGNITION_PER_AGENT_MUTATION_CAP ?? '50', 10)),
    };
  },
  get curator() {
    return {
      enabled:           (process.env.CURATOR_ENABLED ?? 'true').toLowerCase() !== 'false',
      runTime:           process.env.CURATOR_RUN_TIME?.trim() || '02:00',
      concurrency:       Math.max(1, parseInt(process.env.CURATOR_CONCURRENCY ?? '3', 10)),
      maxSessionsPerRun: Math.max(1, parseInt(process.env.CURATOR_MAX_SESSIONS_PER_RUN ?? '100', 10)),
    };
  },
  get agentInbox() {
    return {
      enabled: (process.env.AGENT_INBOX_ENABLED ?? 'true').toLowerCase() !== 'false',
    };
  },
  get optimize() {
    return {
      // Phase 1 per-agent compression engines. Default OFF so operators opt in
      // after validation; per-agent toggles override these globals.
      engines: {
        lite:     process.env.TOKEN_OPT_LITE_ENABLED     === 'true',
        headroom: process.env.TOKEN_OPT_HEADROOM_ENABLED === 'true',
        // rtk DEFAULTS ON (unlike lite/headroom) — it is the long-standing
        // behaviour and the source of the ~81% tool-output reduction.
        //
        // NOTE: this is the *default a NULL agent inherits*, NOT the kill
        // switch. The master kill switch is tokenOpt.toolCompression, which is
        // checked first and unconditionally in resolveCompressionOptions().
        // Previously rtk aliased the kill switch, which meant an explicit
        // per-agent compress_rtk=1 could survive "compression disabled".
        rtk:      process.env.TOKEN_OPT_RTK_ENABLED      !== 'false',
      },
      // Roll-up telemetry TTL. Buckets older than this many hours are pruned.
      telemetryTtlHours: Math.max(1, parseInt(process.env.TOKEN_OPT_TELEMETRY_TTL_HOURS ?? '168', 10)),
    };
  },
  get autonomous() {
    return {
      // Autonomous Mission Control loop (src/system/autonomous-loop.ts).
      // Default behaviour = drain the WHOLE board: maxTasks/maxMinutes of 0 mean
      // "unlimited", so the loop runs until no todo task remains. The real
      // runaway guard is the consecutive-failure streak (systemic-breakage stop),
      // not a task count. maxTasks/maxMinutes are optional caps for short runs.
      maxTasks:               Math.max(0, parseInt(process.env.AUTONOMOUS_MAX_TASKS ?? '0', 10)),
      maxMinutes:             Math.max(0, parseInt(process.env.AUTONOMOUS_MAX_MINUTES ?? '0', 10)),
      maxConsecutiveFailures: Math.max(1, parseInt(process.env.AUTONOMOUS_MAX_CONSECUTIVE_FAILURES ?? '3', 10)),
      perTaskTimeoutMs:       Math.max(60_000, parseInt(process.env.AUTONOMOUS_PER_TASK_TIMEOUT_MS ?? '1200000', 10)),
      // Stale guard: skip todo tasks created more than N days ago. 0 = no limit.
      maxTaskAgeDays:         Math.max(0, parseInt(process.env.AUTONOMOUS_MAX_TASK_AGE_DAYS ?? '0', 10)),
      defaultAgentName:       process.env.AUTONOMOUS_DEFAULT_AGENT?.trim() || 'Alfred',
    };
  },
  get cleanup() {
    return {
      commsMinHours:    parseInt(process.env.CLEANUP_COMMS_MIN_HOURS ?? '24', 10),
      hardCapHours:     parseInt(process.env.CLEANUP_HARD_CAP_HOURS ?? '54', 10),
      maxExtractPerRun: Math.max(0, parseInt(process.env.CLEANUP_MAX_EXTRACT_PER_RUN ?? '25', 10)),
    };
  },
  get triage() {
    return {
      llmEnabled:   (process.env.TRIAGE_LLM_ENABLED ?? 'true').toLowerCase() !== 'false',
      llmModel:     process.env.TRIAGE_LLM_MODEL?.trim() || undefined,
      borderLow:    parseFloat(process.env.TRIAGE_BORDER_LOW  ?? '0.40'),
      borderHigh:   parseFloat(process.env.TRIAGE_BORDER_HIGH ?? '0.55'),
      budgetSession: parseInt(process.env.BUDGET_SESSION_TOKENS ?? '200000', 10),
      budgetHour:    parseInt(process.env.BUDGET_HOUR_TOKENS    ?? '1000000', 10),
    };
  },
  get review() {
    const parseList = (v: string | undefined, def: string[]): string[] =>
      (v?.trim() ? v.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : def);
    return {
      // Legacy merge-loop (dormant; kept for the flagged consumer / holdout path).
      loopEnabled:   (process.env.REVIEW_LOOP_ENABLED ?? 'false').toLowerCase() === 'true',
      councilUrl:    process.env.REVIEWER_COUNCIL_URL?.trim() || 'http://127.0.0.1:7102/mcp',
      maxIterations: parseInt(process.env.REVIEW_LOOP_MAX_ITERATIONS ?? '3', 10),

      // In-process tiered review service (pre-gate → Tier-1 → Tier-2).
      enabled:            (process.env.REVIEW_ENABLED ?? 'true').toLowerCase() !== 'false',
      // Default to MiniMax-M3 (native lane, off the flaky VoidAI proxy path) — override
      // back to a VoidAI model id via env if needed; runTier1 detects the lane by prefix.
      tier1CodeModel:     process.env.REVIEW_T1_CODE_MODEL?.trim()  || 'MiniMax-M3',
      tier1NonCodeModel:  process.env.REVIEW_T1_PROSE_MODEL?.trim() || 'MiniMax-M3',
      // Primary rides the OpenRouter lane (preferGemini) → needs the provider-prefixed
      // slug (bare 'claude-sonnet-4-6' 400s there). Fallback rides the VoidAI lane →
      // needs a VoidAI-valid id ('kimi-for-coding' 404s there). Both are Sonnet 4.6 on
      // uncorrelated windows (OpenRouter vs VoidAI flat plan); neither is a reasoning
      // model, so temperature:0.1 is accepted.
      tier2Model:         process.env.REVIEW_T2_MODEL?.trim()       || 'anthropic/claude-sonnet-4.6',
      tier2Fallback:      process.env.REVIEW_T2_FALLBACK?.trim()    || 'claude-sonnet-4-6',
      tier2MaxConcurrent: parseInt(process.env.REVIEW_T2_MAX_CONCURRENT ?? '2', 10),
      tier1MaxDiffLines:  parseInt(process.env.REVIEW_T1_MAX_DIFF_LINES ?? '400', 10),
      tierTimeoutMs:      parseInt(process.env.REVIEW_TIER_TIMEOUT_MS ?? '45000', 10),
      riskyGlobs:         parseList(process.env.REVIEW_RISKY_GLOBS,
        ['auth', 'payment', 'migration', 'config.ts', 'registry.ts', 'routes.ts', '.sql', '.env']),
      trivialTaskTypes:   parseList(process.env.REVIEW_TRIVIAL_TYPES,
        ['session_name', 'tagging', 'naming']),
    };
  },
  get loop() {
    // Loop Engineering — adversarial build → verify → loop-until-gate.
    // All bounds are enforced together: whichever trips first ends the loop.
    return {
      enabled:           (process.env.LOOP_ENABLED ?? 'true').toLowerCase() !== 'false',
      maxRounds:         parseInt(process.env.LOOP_MAX_ROUNDS ?? '4', 10),
      // Per-round wall-clock cap (build+verify each get their own timeout below).
      perRoundTimeoutMs: parseInt(process.env.LOOP_PER_ROUND_TIMEOUT_MS ?? '120000', 10),
      // Independent hard verifier timeout so a hung gate can't deadlock the loop.
      verifyTimeoutMs:   parseInt(process.env.LOOP_VERIFY_TIMEOUT_MS ?? '45000', 10),
      // Total time budget across all rounds — checked before each round.
      totalBudgetMs:     parseInt(process.env.LOOP_TOTAL_BUDGET_MS ?? '420000', 10),
      // Consecutive repeat/oscillating critiques before declaring 'stalled'.
      stallLimit:        parseInt(process.env.LOOP_STALL_LIMIT ?? '2', 10),
      // Estimated-token cost gate — projected spend checked BEFORE each round.
      maxTotalTokens:    parseInt(process.env.LOOP_MAX_TOTAL_TOKENS ?? '120000', 10),
      // Builder model (MiniMax-M3 native lane by default; VoidAI id overrides).
      builderModel:      process.env.LOOP_BUILDER_MODEL?.trim() || 'MiniMax-M3',
    };
  },
  get selfHeal() {
    // Master shadow / panic switch. When true it forces BOTH action mechanisms
    // inert, preserving the observe/learn-only posture. When false, two
    // independent sub-gates control the action surface.
    const shadow = (process.env.SELF_HEAL_SHADOW ?? 'true').toLowerCase() !== 'false';
    return {
      // Master switch. When false, no failure observation, no learning, no repair.
      enabled:      (process.env.SELF_HEAL_ENABLED ?? 'true').toLowerCase() !== 'false',
      // SHADOW-MODE default ON: observe + build failure-memory + LOG would-repair
      // decisions, but never actually inject a stored fix or trip a live repair.
      shadowMode:   shadow,
      // Learn stage (Verify-gated). Off ⇒ observe-only, never persists verified fixes.
      learnEnabled: (process.env.SELF_HEAL_LEARN ?? 'true').toLowerCase() !== 'false',
      // Run-level signature-storm breaker: same signature this many times in one
      // autonomous run ⇒ stop repairing it, escalate once, suppress the rest.
      // Default ON when out of shadow; flip SELF_HEAL_STORM_BREAKER=false to disable.
      stormBreakerActive: shadow
        ? false
        : (process.env.SELF_HEAL_STORM_BREAKER ?? 'true').toLowerCase() !== 'false',
      // Verified-fix injection: folds a trusted stored fix into the critique fed
      // back to the agent. Default OFF even out of shadow; must be explicitly
      // armed with SELF_HEAL_FIX_INJECTION=true after human review of candidates.
      fixInjectionActive: shadow
        ? false
        : (process.env.SELF_HEAL_FIX_INJECTION ?? 'false').toLowerCase() === 'true',
      // Per-task bounded repair attempts before escalate. Matches task max_retries intent.
      maxRepairAttempts: parseInt(process.env.SELF_HEAL_MAX_REPAIR ?? '2', 10),
      stormThreshold:    parseInt(process.env.SELF_HEAL_STORM_THRESHOLD ?? '3', 10),
      // rate_limited is a windowed transient the tool boundary already spaced-
      // retried (Retry-After aware). Gate it behind a HIGHER count than the
      // permanent-blocker threshold so a busy-upstream burst doesn't trip the
      // systemic-blocker suppression. Never below stormThreshold.
      rateLimitStormThreshold: Math.max(
        parseInt(process.env.SELF_HEAL_STORM_THRESHOLD ?? '3', 10),
        parseInt(process.env.SELF_HEAL_RATE_LIMIT_STORM_THRESHOLD ?? '8', 10),
      ),
      // Confidence gate: a stored fix is blind-trusted only at/above this hit-count
      // with a clean verify record AND with verify passes from at least this many
      // distinct sessions. Below the bar the fix is fed as a PRIOR, not injected.
      trustHitCount:     parseInt(process.env.SELF_HEAL_TRUST_HITS ?? '2', 10),
      // Phases permanently excluded from Learn (noise / footgun automation).
      // vcs = git-state artifacts; infra = host/liveness timing coincidences.
      neverLearnPhases:  (process.env.SELF_HEAL_NEVER_LEARN ?? 'vcs')
        .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    };
  },
  get compaction() {
    const contextWindow = parseInt(process.env.COMPACT_CONTEXT_WINDOW ?? '200000', 10);
    return {
      enabled:              (process.env.COMPACT_ENABLED ?? 'true').toLowerCase() !== 'false',
      /** Total token budget for this model / backend (default 200k for GPT-5.1 / o3). */
      contextWindow,
      /** Compaction triggers when estimated tokens exceed contextWindow * triggerRatio. */
      triggerRatio:         parseFloat(process.env.COMPACT_TRIGGER_RATIO ?? '0.70'),
      /** After compaction we aim for contextWindow * targetRatio tokens remaining. */
      targetRatio:          parseFloat(process.env.COMPACT_TARGET_RATIO ?? '0.75'),
      /** Hard floor — never keep fewer than this many recent turns regardless of ratios. */
      keepRecentMin:        parseInt(process.env.COMPACT_KEEP_RECENT_MIN ?? '4', 10),
      /** Hard ceiling — never compact more than this many turns in one pass. */
      maxCompactTurns:      parseInt(process.env.COMPACT_MAX_TURNS ?? '60', 10),
      /** Legacy absolute threshold (fallback when contextWindow is 0). */
      tokenThreshold:       parseInt(process.env.COMPACT_TOKEN_THRESHOLD ?? '100000', 10),
      /** Legacy absolute turn threshold (fallback when contextWindow is 0). */
      turnThreshold:        parseInt(process.env.COMPACT_TURN_THRESHOLD  ?? '30',   10),
      /** Deprecated: replaced by keepRecentMin. Kept for backwards compat. */
      keepRecent:           parseInt(process.env.COMPACT_KEEP_RECENT     ?? '6',    10),
      reinjectMemories:     parseInt(process.env.COMPACT_REINJECT_MEMORIES ?? '3',  10),
      model:                process.env.COMPACT_MODEL?.trim() || undefined,
      extractWorkingState:  (process.env.COMPACT_EXTRACT_WORKING_STATE ?? 'true').toLowerCase() !== 'false',
    };
  },
  get heartbeat() {
    return {
      enabled:     (process.env.HEARTBEAT_ENABLED ?? 'true').toLowerCase() !== 'false',
      intervalSec: parseInt(process.env.HEARTBEAT_INTERVAL_SEC ?? '60', 10),
      // Heartbeat model override. When unset, pickCheapModel() selects the
      // first available model from PREFERRED_VOIDAI (catalog-aware). Set
      // HEARTBEAT_MODEL to pin a specific model (e.g. gpt-4o-mini).
      model:       process.env.HEARTBEAT_MODEL?.trim() || undefined,
      // Skip Claude CLI agents — pinging would burn subscription quota every interval.
      skipClaudeCli: (process.env.HEARTBEAT_SKIP_CLAUDE_CLI ?? 'true').toLowerCase() !== 'false',
      // Route OpenRouter-provider heartbeats through the VoidAI (OpenAI-compatible)
      // client instead of OpenRouter. Useful when OpenRouter is flaky for pings.
      openrouterViaVoidai: (process.env.HEARTBEAT_OPENROUTER_VIA_VOIDAI ?? 'false').toLowerCase() === 'true',
      // If true, ALL heartbeat pings route through the custom heartbeat Ollama
      // provider instead of per-provider routing. Overrides HEARTBEAT_MODEL.
      useOllamaProvider: (process.env.HEARTBEAT_USE_OLLAMA_PROVIDER ?? 'false').toLowerCase() === 'true',
    };
  },
  get heartbeatOllama() {
    return {
      apiKey:  process.env.HEARTBEAT_OLLAMA_API_KEY?.trim() ?? '',
      baseURL: process.env.HEARTBEAT_OLLAMA_BASE_URL?.trim() || 'https://ollama.internal.neurolearninglabs.com/v1',
      model:   process.env.HEARTBEAT_OLLAMA_MODEL?.trim()   || 'llama3.2',
      enabled: (process.env.HEARTBEAT_USE_OLLAMA_PROVIDER ?? 'false').toLowerCase() === 'true',
    };
  },
  get exec() {
    const denyRaw = (process.env.EXEC_BASH_DENY ?? '').trim();
    const denyDefaults = [
      'rm -rf /',
      'rm -rf /*',
      'rm -rf ~',
      'rm -rf $HOME',
      ':(){',                         // fork bomb prefix
      'mkfs',
      'dd if=/dev/zero of=/dev/',
      'dd if=/dev/random of=/dev/',
      '> /dev/sda',
      'shutdown',
      'reboot',
      'sudo rm',
      'curl | sh',
      'curl | bash',
      'wget | sh',
      'wget | bash',
    ];
    const customDeny = denyRaw ? denyRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
    return {
      timeoutMs:      parseInt(process.env.EXEC_TIMEOUT_MS ?? '60000', 10),
      outputMaxBytes: parseInt(process.env.EXEC_OUTPUT_MAX_BYTES ?? '200000', 10),
      bashDeny:       [...denyDefaults, ...customDeny],
      root:           process.env.EXEC_ROOT?.trim() || '',  // empty = no fs boundary
      // Comma-separated allow-roots. The workspace root + os.tmpdir() are always
      // permitted on top of these (see checkFsBoundary).
      roots:          (process.env.EXEC_ROOT?.trim() || '')
                        .split(',').map(s => s.trim()).filter(Boolean),
      defaultCwd:     process.env.EXEC_DEFAULT_CWD?.trim() || process.cwd(),
    };
  },
  get workspace() {
    return {
      // Kill switch — false reverts exec tools to the old defaultCwd behavior.
      enabled:             (process.env.WORKSPACE_ENABLED ?? 'true').toLowerCase() !== 'false',
      root:                process.env.WORKSPACE_ROOT?.trim() || './workspaces',
      ttlHours:            parseInt(process.env.WORKSPACE_TTL_HOURS ?? '72', 10),
      sweepMaxPerRun:      parseInt(process.env.WORKSPACE_SWEEP_MAX_PER_RUN ?? '500', 10),
      // Age-based sweep of generated uploads/ media (chat, carbone_renders, docs).
      // Deliverables (agent-files), avatars, and images are never auto-deleted.
      uploadsSweepEnabled: (process.env.UPLOADS_SWEEP_ENABLED ?? 'true').toLowerCase() !== 'false',
      uploadsTtlHours:     parseInt(process.env.UPLOADS_TTL_HOURS ?? '336', 10),  // 14 days; 0 = off
    };
  },
  get uploads() {
    return {
      // Kill switch — false reverts both surfaces to ephemeral (no persistence).
      persistEnabled:  (process.env.UPLOADS_PERSIST_ENABLED ?? 'true').toLowerCase() !== 'false',
      sessionMaxBytes: parseInt(process.env.UPLOADS_SESSION_MAX_MB ?? '256', 10) * 1024 * 1024,
      perFileMaxBytes: parseInt(process.env.UPLOAD_PER_FILE_MAX_MB ?? '50', 10) * 1024 * 1024,
      // How long a manifest row outlives its bytes. The workspace sweep reclaims
      // bytes at WORKSPACE_TTL_HOURS (72h) but now KEEPS the row, so a re-upload
      // of the same file inherits its derived work (vision description /
      // transcript / parsed markdown) instead of paying to re-derive it. Rows are
      // a few hundred bytes; the bytes they described were the expensive part.
      // 0 = prune on the next sweep (restores the old delete-with-bytes behaviour).
      manifestRetentionDays: parseInt(process.env.UPLOADS_MANIFEST_RETENTION_DAYS ?? '90', 10),
      // Allow resolving an upload id / content hash from a DIFFERENT session when
      // the bytes are still on disk. A deliberate widening of a previously
      // session-scoped boundary — it is what makes a reference image reusable
      // across channels. Every crossing is logged. false = strict isolation.
      crossSessionLookup: (process.env.UPLOADS_CROSS_SESSION_LOOKUP ?? 'true').toLowerCase() !== 'false',
    };
  },
  get codex() {
    const raw = (process.env.CODEX_BACKEND ?? 'cli').trim().toLowerCase();
    // 'cli' = legacy `codex exec` (default, safe). 'app-server' = persistent
    // JSON-RPC backend with in-process NeuroClaw tools (opt-in). 'api' reserved.
    const backend: 'cli' | 'api' | 'app-server' =
      raw === 'api' ? 'api' : raw === 'app-server' ? 'app-server' : 'cli';
    return {
      backend,
      cliCommand:       process.env.CODEX_CLI_COMMAND?.trim() || 'codex',
      timeoutMs:        parseInt(process.env.CODEX_TIMEOUT_MS ?? '900000', 10),
      concurrencyLimit: parseInt(process.env.CODEX_CONCURRENCY_LIMIT ?? '1', 10),
      // Codex exec uses sandboxed shell tools by default; for our purposes the
      // safest default is read-only — agents that genuinely need to write files
      // should use Claude CLI exec or our own bash_run path.
      sandboxMode:      (process.env.CODEX_SANDBOX_MODE ?? 'read-only').trim(),
    };
  },
  get openrouter() {
    return {
      apiKey:  process.env.OPENROUTER_API_KEY?.trim() ?? '',
      baseURL: process.env.OPENROUTER_BASE_URL?.trim() || 'https://openrouter.ai/api/v1',
      model:   process.env.OPENROUTER_MODEL?.trim() || 'anthropic/claude-sonnet-4',
      enabled: !!(process.env.OPENROUTER_API_KEY?.trim()),
    };
  },
  get venice() {
    return {
      apiKey:  process.env.VENICE_API_KEY?.trim() ?? '',
      baseURL: process.env.VENICE_BASE_URL?.trim() || 'https://api.venice.ai/api/v1',
      model:   process.env.VENICE_MODEL?.trim()   || 'zai-org-glm-5',
      enabled: !!(process.env.VENICE_API_KEY?.trim()),
    };
  },
  get abacus() {
    return {
      apiKey:  process.env.ABACUS_API_KEY?.trim() ?? '',
      baseURL: process.env.ABACUS_BASE_URL?.trim() || 'https://routellm.abacus.ai/v1',
      model:   process.env.ABACUS_MODEL?.trim()   || 'gpt-5',
      enabled: !!(process.env.ABACUS_API_KEY?.trim()),
    };
  },
  // KIE AI — async media job API (Surface B). Key resolved from the broker
  // (SHARED_KIE_API_KEY → KIE_API_KEY) at boot; never written to .env.
  get kie() {
    return {
      apiKey:      process.env.KIE_API_KEY?.trim() ?? '',
      baseURL:     process.env.KIE_BASE_URL?.trim() || 'https://api.kie.ai/api/v1',
      imageModel:  process.env.KIE_IMAGE_MODEL?.trim() || 'google/nano-banana',
      videoModel:  process.env.KIE_VIDEO_MODEL?.trim() || 'veo3_fast',
      audioModel:  process.env.KIE_AUDIO_MODEL?.trim() || 'suno/v5',
      enabled:     !!(process.env.KIE_API_KEY?.trim()),
    };
  },
  // fal — async media queue (queue.fal.run). Auth is `Key <k>`, not Bearer.
  // Key resolved from the broker (SHARED_FAL_API_KEY → FAL_API_KEY) at boot.
  get fal() {
    return {
      apiKey:      process.env.FAL_API_KEY?.trim() ?? '',
      baseURL:     process.env.FAL_BASE_URL?.trim() || 'https://queue.fal.run',
      imageModel:  process.env.FAL_IMAGE_MODEL?.trim() || 'fal-ai/flux/schnell',
      videoModel:  process.env.FAL_VIDEO_MODEL?.trim() || 'fal-ai/kling-video/v2/master/text-to-video',
      audioModel:  process.env.FAL_AUDIO_MODEL?.trim() || 'cassetteai/music-generator',
      enabled:     !!(process.env.FAL_API_KEY?.trim()),
    };
  },
  // OpenArt — MCP-only media provider (generate + edit), OAuth 2.1 Bearer.
  // ⚠️ Auth is a ROTATING refresh token read LIVE from the broker by the token
  // manager (src/infra/openart-auth.ts) — it MUST NOT be snapshotted into
  // process.env or added to SECRET_REGISTRY, or a stale RT would nuke the token
  // family. `enabled` delegates to openartConfigured() (single source of truth,
  // primed async at boot via primeOpenArtConfigured()).
  get openart() {
    // Lazy import avoids a config↔auth module cycle at load time.
    let enabled = false;
    try { enabled = require('./infra/openart-auth').openartConfigured(); } catch { enabled = false; }
    return {
      clientId: process.env.OPENART_CLIENT_ID?.trim() || '5wUuGDLn4m9MMNwh4FJU',
      mcpUrl:   process.env.OPENART_MCP_URL?.trim()   || 'https://mcp.openart.ai/mcp',
      imageModel: process.env.OPENART_IMAGE_MODEL?.trim() || 'nano-banana-2-lite',
      videoModel: process.env.OPENART_VIDEO_MODEL?.trim() || 'gemini-omni-flash',
      enabled,
    };
  },
  get higgsfield() {
    // Lazy import avoids a config↔auth module cycle at load time.
    let enabled = false;
    try { enabled = require('./infra/higgsfield-auth').higgsfieldConfigured(); } catch { enabled = false; }
    return {
      clientId:   process.env.HIGGSFIELD_CLIENT_ID?.trim() || 'SmaNEDl8PtPUH4Cf',
      mcpUrl:     process.env.HIGGSFIELD_MCP_URL?.trim()   || 'https://mcp.higgsfield.ai/mcp',
      imageModel: process.env.HIGGSFIELD_IMAGE_MODEL?.trim() || 'nano_banana_2',
      videoModel: process.env.HIGGSFIELD_VIDEO_MODEL?.trim() || 'cinematic_studio_3_0',
      enabled,
    };
  },
  get pollinations() {
    return {
      apiKey:  process.env.POLLINATIONS_API_KEY?.trim() || undefined,
      baseURL: process.env.POLLINATIONS_BASE_URL?.trim() || 'https://gen.pollinations.ai',
    };
  },
  get perplexity() {
    return {
      // 2026-12-06: replaced the dead perplexity-web-api-mcp binary (archived
      // upstream, cookie-replay can't survive Perplexity's short-lived rotating
      // session cookies) with perplexity_web_agent — a persistent-browser-session
      // sidecar, same pattern as grok_web_agent/gemini_web_agent. Deployed on
      // "services" (100.89.46.32), not the main box, because perplexity.ai's
      // Cloudflare challenge hard-gates the main box's datacenter IP regardless
      // of cookie freshness or stealth (confirmed live); services' residential
      // egress clears it. Tool names (perplexity_search/_research/_reason) are
      // unchanged, so this is a drop-in URL swap.
      mcpUrl:  process.env.PERPLEXITY_MCP_URL?.trim() || 'http://100.89.46.32:7210/mcp',
      enabled: !!(process.env.PERPLEXITY_SESSION_TOKEN?.trim()),
    };
  },
  get veniceImage() {
    return {
      mcpUrl:  process.env.VENICE_IMAGE_MCP_URL?.trim() || 'http://127.0.0.1:7206/mcp',
      enabled: !!(process.env.VENICE_SESSION_TOKEN?.trim()),
    };
  },
  get canva() {
    const clientId       = process.env.CANVA_CLIENT_ID?.trim()          || '';
    const clientSecret   = process.env.CANVA_CLIENT_SECRET?.trim()      || '';
    const loopbackClient = process.env.CANVA_LOOPBACK_CLIENT_ID?.trim() || '';
    return {
      // Official Canva MCP (remote, Streamable HTTP) — see canva.dev/docs/mcp.
      // Not env-overridable: Canva publishes exactly one production endpoint.
      mcpUrl: 'https://mcp.canva.com/mcp',
      clientId,
      clientSecret,
      // A client_id/client_secret pair means SOME DCR client is configured —
      // does NOT guarantee it was registered against our loopback
      // redirect_uri (a stale public-host client can sit here from an
      // earlier attempt). Use loopbackReady to gate the /authorize step.
      configured: !!(clientId && clientSecret),
      // True only when clientId is the exact client that mcp/canva-oauth.ts
      // registerDcrClient() registered against CANVA_LOOPBACK_REDIRECT_URI.
      // Authorize URLs must never be built when this is false — Canva's
      // /authorize 500s on a client paired with a redirect_uri it never
      // registered. See mcp/canva-oauth.ts isLoopbackClientRegistered().
      loopbackReady: !!(clientId && loopbackClient && clientId === loopbackClient),
      hasToken: !!(process.env.CANVA_ACCESS_TOKEN?.trim()),
    };
  },
  get sonarSmart() {
    return {
      mcpUrl:  process.env.SONAR_SMART_MCP_URL?.trim() || 'http://127.0.0.1:7207/mcp',
      // Enabled when: session token present AND operator explicitly opted in.
      // Default false prevents breaking existing setups that only run perplexity-mcp.
      enabled: (process.env.SONAR_SMART_ENABLED ?? '').toLowerCase() === 'true'
               && !!(process.env.PERPLEXITY_SESSION_TOKEN?.trim()),
    };
  },
  get hermes() {
    return {
      // Local OpenAI-compatible proxy started with: hermes proxy start --provider xai
      proxyUrl: process.env.HERMES_PROXY_URL?.trim() || 'http://127.0.0.1:8645/v1',
      model:    process.env.HERMES_MODEL?.trim()     || 'grok-4.3',
      // ── Request-size guard (src/agent/hermes-guard.ts) ────────────────────
      // The proxy caps request bodies via aiohttp's `client_max_size`. hermes'
      // proxy/server.py sets MAX_REQUEST_BYTES = 10_000_000; a proxy started
      // BEFORE that upstream fix silently inherits aiohttp's 1 MiB default and
      // rejects with:
      //   "413 Maximum request body size 1048576 exceeded, actual body size 1310222"
      // hermes is an editable pip install, so a long-lived daemon can serve
      // stale code for weeks after the source is patched (observed: source
      // fixed 2026-08-04, proxy running since 2026-07-10). If 413s reappear,
      // the proxy is stale — restart it rather than lowering this:
      //   tmux kill-session -t hermes-proxy
      //   tmux new-session -d -s hermes-proxy "hermes proxy start --provider xai"
      // Verified live 2026-08-06: a 1.25 MB body returns 200, not 413.
      bodyCapBytes:  parseInt(process.env.HERMES_BODY_CAP_BYTES ?? '10000000', 10),
      // Fraction of the cap reserved for what the call site can't measure: the
      // Agents-SDK request envelope, the serialized tool schemas (large — the
      // full registry), and the assistant's own tool-call payloads.
      bodyMarginPct: parseFloat(process.env.HERMES_BODY_MARGIN_PCT ?? '0.35'),
      // TRANSPORT-only per-result ceiling: headroom against the proxy BODY cap
      // above, nothing to do with any model's context window. One fat result is
      // enough to push the NEXT request over the body cap and kill the turn
      // right after the tool succeeded — observed live on Maria Naruse as
      // `413 ... {"toolCalls":1}`. 0 disables.
      //
      // The CONTEXT-window half of the same guard lives in config.toolResultCap
      // and applies to every lane; agent/tool-result-cap.ts takes the min of
      // the two. Do NOT lower this to protect a small model — that is what the
      // proportional cap is for, and this value would then over-truncate Grok.
      toolResultCapBytes: parseInt(process.env.HERMES_TOOL_RESULT_CAP_BYTES ?? '120000', 10),
    };
  },
  /**
   * Universal per-tool-result ceiling, derived from the model's declared
   * context window. See agent/tool-result-cap.ts for the full rationale.
   */
  get toolResultCap() {
    return {
      // Share of the context window one tool result may occupy. 0.25 leaves 75%
      // for the system prompt, tool schemas, history and the model's own output
      // even when a single result lands at maximum size. Because it is a
      // FRACTION it is a no-op on large-window models (1M tokens ⇒ ~1 MB cap,
      // which never fires) and only binds where the window is genuinely small.
      // <= 0 disables the context half entirely.
      windowPct: parseFloat(process.env.TOOL_RESULT_CAP_WINDOW_PCT ?? '0.25'),
      // Cap applied when the model's window could NOT be resolved at all.
      // Default 0 = no cap, which preserves today's behaviour rather than
      // inventing a window to truncate against. Set this when running a local
      // model that is absent from model_catalog and the static table.
      fallbackBytes: parseInt(process.env.TOOL_RESULT_CAP_FALLBACK_BYTES ?? '0', 10),
    };
  },
  get openaiAgents() {
    return {
      // Comma-separated resolver.key values routed through the @openai/agents
      // backbone instead of the legacy chatStreamOpenAI loop. Empty = off.
      providers: (process.env.OPENAI_AGENTS_PROVIDERS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      // Per-model gate for the `litellm` provider only. LiteLLM is a multi-upstream
      // proxy, and tool-call capability is a property of the MODEL, not of LiteLLM —
      // so provider-level enablement is necessary but not sufficient. Only models whose
      // name CONTAINS one of these entries route to the backbone.
      //
      // MEASURED 2026-09-25 against the live instance (probeToolCapability, force):
      //   bumblebee/gpt-oss-20b       -> native  (clean tool_calls; backbone-ready)
      //   bumblebee/qwen-abliterated  -> BLIND   (empty response, no tool_calls)
      //   bumblebee/gemma-3-4b        -> BLIND   (fabricated a fake weather report
      //                                  as if it had called the tool — silent
      //                                  corruption, the worst failure mode)
      //
      // DO NOT add a model here to "fix" a failing agent. The gate refusing a model is
      // usually CORRECT. Allowlisting a blind model does not make it work — it routes a
      // model that invents tool results onto the backbone. Probe first, add only on a
      // `native` verdict.
      //
      // NOTE: the old comment cited `literouter/claude-*` as the blind case; that
      // upstream no longer exists on this instance. `MiniMax-M2.7` was likewise stale
      // (not registered on this key). Both removed rather than left as false examples.
      //
      // There is NO fallback below this gate: the legacy text-tool harness was deleted
      // in Phase 4.3, so a refused model hard-fails the turn. Empty list = no litellm
      // model routes to the backbone.
      //
      // THIS LIST IS NO LONGER THE ONLY WAY IN (see agent/backbone-admission.ts).
      // A model absent from here is now PROBED before being refused, so a capable
      // local model no longer needs a hand-edited env var to work at all — which was
      // the single largest barrier to someone installing this and pointing it at
      // their own Ollama/llama.cpp box. The relevant switches:
      //
      //   BACKBONE_CAPABILITY_PROBE        default true. 'false' restores the exact
      //                                    pre-probe behaviour (this list is the only
      //                                    way in, and self-hosted lanes are ungated).
      //   BACKBONE_GATE_CLOSED_PROVIDERS   default 'litellm'. Allowlist-governed; a
      //                                    probe may only OPEN these.
      //   BACKBONE_GATE_LOCAL_PROVIDERS    default 'ollama,localllm'. Ungated before
      //                                    this; a probe may only CLOSE them, and only
      //                                    on a MEASURED drift/blind verdict.
      //   TOOL_CAPABILITY_TTL_MS           default 1h. Re-probe interval.
      //
      // An entry here still short-circuits the probe (operator intent wins), but a
      // cached verdict that CONTRADICTS it is logged loudly — `bumblebee/qwen-abliterated`
      // sits on the live allowlist while the measurement block above records it BLIND,
      // and that is exactly how a fabricating model ships as config rather than as a bug.
      litellmNativeModels: (process.env.OPENAI_AGENTS_LITELLM_NATIVE_MODELS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      // Hard backstop on internal LLM→tool→LLM cycles per user turn — a guard
      // against a model that loops while every tool call SUCCEEDS (the FAIL-based
      // give-up and idle watchdog can't catch that case). It must NOT double as a
      // work limiter: keep it high enough that only pathological loops hit it.
      // 50 was too low — legitimate deep turns (multi-file edits, long tool
      // chains, research) blew through it and reported back unfinished. The
      // FAIL-based give-up below is the primary stop condition for healthy turns.
      // 0 or negative = fully unlimited (SDK accepts maxTurns: null).
      maxTurns: parseInt(process.env.OPENAI_AGENTS_MAX_TURNS ?? '200', 10),
      // Per-provider override for `litellm` ONLY, mirroring streamIdleMsHermes.
      // litellm on this deployment serves SELF-HOSTED models (bumblebee/*,
      // optimus/*) — a step there costs electricity, not tokens, so the
      // token-economy argument for a low cap does not apply here. 0 = unlimited.
      //
      // READ BEFORE CHANGING. maxTurns was never a cost control (see above:
      // "must NOT double as a work limiter") — it is a LOOP backstop. With it
      // unlimited the ONLY bound left on a pathological litellm loop is
      // absoluteMaxMs (25m). That bites harder here than on a cloud provider:
      // the local inference box serves ONE request at a time, so a looping turn
      // holds the single GPU seat and blocks every other local agent for the
      // full 25 minutes. MEASURED 2026-09-26: Kuroka on bumblebee/qwen-abliterated
      // burned 200 steps / 10 tool calls in 6m23s (~1.9s/step) — unlimited would
      // have been ~790 steps before the wall-clock ceiling caught it.
      // Falls back to maxTurns when unset.
      maxTurnsLitellm: parseInt(
        process.env.OPENAI_AGENTS_MAX_TURNS_LITELLM ?? process.env.OPENAI_AGENTS_MAX_TURNS ?? '200',
        10,
      ),
      // 2026-11-18 — demo (litellm/bumblebee/qwen3.5-9b) degenerated INSIDE A
      // SINGLE completion: step_count=1, but 10,216 output tokens over 259s,
      // the text being the same half-dozen "the image should display inline"
      // sentences repeated ~80 times until something upstream finally cut it
      // off. Root cause: modelSettings passed to the Agents SDK for EVERY
      // provider (grep-confirmed) never set maxTokens, frequencyPenalty, or
      // presencePenalty — a response from a small/quantized local model was
      // free to run to whatever ceiling litellm/vLLM itself defaults to, with
      // no anti-repetition pressure at all. This is a SINGLE-RESPONSE sampling
      // failure, not a loop across turns, so maxTurnsLitellm/maxFailedToolCalls
      // above cannot catch it — those only bound the number of steps, not the
      // length or quality of any one step's own text. Cloud providers (Claude/
      // GPT/Gemini) are not given the same cap: their own serving stacks are
      // not observed to degenerate this way, and capping a thinking-heavy
      // cloud turn's tokens risks truncating legitimate long output. Scoped to
      // litellm only, same precedent as every other provider-specific knob
      // above. 0 disables (SDK omits the field).
      maxTokensLitellm: parseInt(process.env.OPENAI_AGENTS_MAX_TOKENS_LITELLM ?? '4000', 10),
      // Paired with maxTokensLitellm — a non-zero frequency penalty makes the
      // sampler progressively avoid tokens it has already used heavily in this
      // response, which directly discourages the "repeat the same sentence
      // verbatim dozens of times" failure mode observed above. Modest default
      // (OpenAI-compat range is -2..2); undefined/0 is a no-op passthrough.
      frequencyPenaltyLitellm: parseFloat(process.env.OPENAI_AGENTS_FREQUENCY_PENALTY_LITELLM ?? '0.4'),
      // Give-up condition (primary), mirroring CLAUDE_MAX_FAILED_TOOL_CALLS on
      // the claude-cli plane: bail early and report back once this many tool
      // calls have FAILED this turn. 0 disables.
      maxFailedToolCalls: parseInt(process.env.OPENAI_AGENTS_MAX_FAILED_TOOL_CALLS ?? '3', 10),
      // Inactivity watchdog: abort a turn that produces NO stream event for this
      // many ms — a stalled upstream (provider hung mid-generation) otherwise
      // leaves the run heartbeating 'thinking' forever, never terminating, so
      // nothing is ever delivered ("she won't reply"). Re-armed on every SDK
      // event, so it only fires on genuine silence. 0 disables.
      streamIdleMs: parseInt(process.env.OPENAI_AGENTS_STREAM_IDLE_MS ?? '120000', 10),
      // Hermes (Grok) is observed to sit silent noticeably longer than other
      // OpenAI-compat providers before it emits its FIRST tool_call token on an
      // image-gen decision — the generic 120s idle watchdog was killing the
      // turn before Grok ever got to call the tool ("says she'll generate,
      // never does" — see project_grok_mcp_idle_timeout_fix for the sibling
      // MCP-tool-layer version of this same class of bug). Give hermes-routed
      // turns (Yui/Serafall/Miyuki/Yui-style image agents) a longer leash
      // without loosening the watchdog for every other provider. Falls back to
      // streamIdleMs when unset.
      streamIdleMsHermes: parseInt(process.env.OPENAI_AGENTS_STREAM_IDLE_MS_HERMES ?? '240000', 10),
      // 2026-10-12 — RAISED 75s -> 300s. The 75s value assumed a local model
      // "owns the GPU seat and emits reasoning_content deltas continuously" once
      // streaming starts, so any total silence past that was dead, not thinking.
      // That held for the models measured at the time, but thinking/reasoning
      // local variants are observed to go genuinely silent for well over 75s
      // between emitted chunks during heavy compute bursts (no token, no
      // reasoning_content delta, nothing on the wire) — not hung, just slow,
      // and local inference is a different speed class than cloud providers
      // across the board. 75s was cutting live, healthy turns. 300s matches
      // CLAUDE_IDLE_ABORT_MS (the claude plane's own genuine-silence bound), so
      // local models now get the same total-silence grace as that plane instead
      // of a tighter one. The old Cloudflare-524 reasoning for the original 75s
      // no longer applies either way — litellm.neurolearninglabs.com resolves
      // via NetBird/Traefik now (see streamFirstEventMsLitellm below), which has
      // no respondingTimeouts ceiling, so nothing external forces this tight.
      // Still bounded above by absoluteMaxMs (25m), so a turn cannot run away —
      // this only widens how long genuine silence is tolerated before that wall.
      // See config.litellm.timeoutMs for the pre-header half of this bound.
      // Falls back to streamIdleMs when unset.
      streamIdleMsLitellm: parseInt(
        process.env.OPENAI_AGENTS_STREAM_IDLE_MS_LITELLM ?? '300000', 10,
      ),
      // PRE-FIRST-EVENT budget for litellm, held SEPARATE from the mid-stream idle
      // above. These are two different waits and one number cannot serve both:
      //
      //   - Mid-stream silence: the box already owns the GPU seat and is emitting
      //     `reasoning_content` deltas continuously (verified on the wire — every
      //     unmapped raw chunk re-arms the watchdog, so a thinking model never goes
      //     idle). 75s of TOTAL silence there means dead, not thinking. Stays tight.
      //   - Pre-first-event: the request is QUEUED for a single-seat local GPU and
      //     may need a cold model swap first. Nothing streams yet, so the watchdog
      //     reads legitimate WAITING as silence. Measured time-to-first-streamed-byte
      //     through litellm, uncontended:
      //         warm                        1.0s
      //         cold swap -> gemma-4-12b   55.3s
      //         cold swap -> qwen-ablit.   16.4s
      //     Queue that behind another agent's turn on the one seat and it exceeds 75s
      //     while the model is perfectly healthy. Every observed abort on this path
      //     logged `chars:0, toolCalls:0` — it fired BEFORE anything arrived, never
      //     mid-reply, confirming the tight bound was cutting the queue wait.
      //
      // 2026-09-29 — WALL LIFTED 95s -> 180s. This was capped at 95s ONLY because
      // LITELLM_BASE_URL resolved through Cloudflare, which 524s after ~100s of
      // origin silence: anything higher lost the race and surfaced an opaque
      // `error code: 524` instead of our own attributable abort. Internal DNS now
      // resolves litellm.neurolearninglabs.com to the services box on NetBird
      // (100.89.46.32, Traefik, valid LE cert) — Cloudflare is OUT of the path and
      // the ~100s ceiling with it. Verified end-to-end, same warm model, same minute:
      //     via Cloudflare  http=524  killed at 125.3s
      //     via NetBird     http=200  completed 189.3s / 4000 tok
      //     via NetBird     http=200  124.1s ttfb==total (fully buffered silence)
      // The ceiling is gone because Traefik has NO `respondingTimeouts` block
      // configured at all (defaults => unlimited response duration).
      //
      // 180s is sized off the MEASURED worst case, not padding: a cold swap to the
      // 20B model plus generation legitimately took 124.1s of TOTAL silence. 95s
      // would have cut that healthy request. 180s covers a cold swap QUEUED behind
      // another agent's turn on the one seat.
      // Do NOT reduce this on the assumption Cloudflare is still in front — check
      // `dig +short litellm.neurolearninglabs.com` first. If it ever resolves back
      // to a Cloudflare IP (104.21.* / 172.67.*), this MUST drop to 95s or the
      // proxy wins the race again.
      //
      // Still bounded above by absoluteMaxMs (25m), so this cannot run away.
      // Resolves to the per-provider idle budget when unset, so NO other provider
      // changes behaviour (notably hermes keeps its 240s first-tool_call leash).
      streamFirstEventMsLitellm: parseInt(
        process.env.OPENAI_AGENTS_STREAM_FIRST_EVENT_MS_LITELLM ?? '180000', 10,
      ),
      // Absolute backstop ceiling (project: Jarvis long-run triage), mirroring the
      // claude plane's timeoutMs. The streamIdleMs watchdog above only catches
      // SILENCE — a runaway loop that keeps streaming tokens or firing fast tools
      // never goes idle and (with maxTurns high) could run unbounded. This fires
      // REGARDLESS of activity at a wall-clock ceiling, so it never cuts legit
      // long work — only a genuinely immortal turn. 0 disables.
      //
      // Wave-2 Item C (ASAGI FATAL): the old default was 45 min (2700000), which
      // sat ABOVE job-worker's 25-min WEDGED_JOB_CAP_MS — so this graceful ceiling
      // was DEAD CODE for any 25–45 min run (the blunt force-fail always won
      // first). Re-derived so the ordering is now correct end-to-end:
      //   absoluteMaxMs (25m) < RUNAWAY_BUDGET_MS (30m) < WEDGED_JOB_CAP_MS (35m)
      // i.e. the backbone's own graceful bail gets first crack, THEN Sentinel's
      // targeted runaway interrupt, THEN the blunt job-worker backstop last.
      // 25m is ASAGI-verified against 746 real backbone turns: the sole legit
      // near-miss was an 18.5m Rossweisse run (33 tool calls / 1.3M input tokens);
      // 25m gives 6.5m headroom while still killing the 88m Akeno-class wedge.
      absoluteMaxMs: parseInt(process.env.OPENAI_AGENTS_ABSOLUTE_MAX_MS ?? '1500000', 10),
      // Fallback truncation cap when a provider 400s on tool count but doesn't
      // say the number (see parseToolLimitError / the generic-400 branch in
      // openai-agents-backbone.ts). Confirmed live against Venice's Gemma family
      // (gemma-4-uncensored, google-gemma-4-31b-it): the SPECIFIC "supports at
      // most N tool definitions" message and a GENERIC "Invalid request
      // parameters" 400 are both observed for the exact same >20-tool overflow —
      // Venice's error shape for this isn't consistent, so a name-only regex
      // match silently stopped firing once it started returning the generic
      // form. 20 is the empirically-verified safe ceiling for this model family.
      providerToolCapFallback: parseInt(process.env.OPENAI_AGENTS_TOOL_CAP_FALLBACK ?? '20', 10),
    };
  },
  get queue() {
    // Session-queue timeout. MUST sit ABOVE both backend ceilings (claude
    // timeoutMs / openaiAgents absoluteMaxMs) so the queue is only ever a
    // last-resort backstop and never rejects a turn the backend is still working
    // — the mismatch that orphaned long Jarvis runs at the old 600s default.
    // Auto-derives from the live backend ceilings (+2 min margin) so raising a
    // backend timeout can't silently leave the queue capping below it; an
    // explicit SESSION_QUEUE_TIMEOUT_MS overrides the derivation.
    const explicit = process.env.SESSION_QUEUE_TIMEOUT_MS;
    if (explicit && explicit.trim()) return { timeoutMs: parseInt(explicit, 10) };
    const ceiling = Math.max(this.claude.timeoutMs, this.openaiAgents.absoluteMaxMs);
    return { timeoutMs: ceiling + 120_000 };
  },
  get decomposer() {
    return {
      // Model for task decomposition. Falls back to the main voidai model when unset.
      model:          process.env.DECOMPOSER_MODEL?.trim() || undefined,
      // Token budget for the plan-generation (Stage 2) LLM call. History: 350 was
      // too tight and caused JSON truncation; 900 still truncated verbose ≤4-step
      // plans mid-`steps`, which demoted a genuine multi-agent task to a single
      // agent. 1500 is the value decomposer.ts has documented as required.
      maxTokens:      parseInt(process.env.DECOMPOSER_MAX_TOKENS ?? '1500', 10),
      // Token budget for yes/no complexity answers (Stage 1 gate and the
      // second-chance retry). MUST cover a hybrid-reasoning model's <think>
      // preamble AND the answer. 32 was structurally unsatisfiable on MiniMax-M3
      // (measured 2026-09-23: the preamble alone consumed the whole budget,
      // finish=length, zero answer emitted — so the gate returned false for EVERY
      // input). Observed completions 24–54 tokens once unconstrained.
      //
      // NOTE: this getter always returns a number, so a `?? fallback` at the call
      // site is DEAD CODE — it can never fire. The effective default lives HERE.
      // That is exactly how the 32 above survived a fix that only changed the
      // call-site fallback.
      retryMaxTokens: parseInt(process.env.DECOMPOSER_RETRY_MAX_TOKENS ?? '256', 10),
    };
  },
  get missionControl() {
    return {
      // Master switch for supervisor auto-dispatch (todo → doing). Default ON:
      // without it every `create_task` cron is a silent no-op — the task is
      // created, the cron reports success, and nothing ever runs it.
      supervisorEnabled:   process.env.MC_SUPERVISOR_ENABLED !== 'false',
      // Global ceiling on concurrently dispatched tasks. MANDATORY, not
      // decorative: the board's accidental safety property today is that
      // nothing auto-dispatches, so enabling dispatch without a cap converts a
      // stalled board into a stampede. Conservative by design.
      maxConcurrentTasks:  parseInt(process.env.MC_MAX_CONCURRENT_TASKS ?? '3', 10),
      tickIntervalMs:      parseInt(process.env.MC_TICK_INTERVAL_MS ?? '30000', 10),
    };
  },
  get subAgent() {
    return {
      preferKimiFrontier: process.env.PREFER_KIMI_FRONTIER === 'true',
      // Parent-supplied context cap (tokens, ~4 chars/token heuristic). 2000
      // (~8KB) silently starved code tasks of the context they were handed;
      // both native sub-agent models carry large windows, so 8000 (~32KB) is
      // still cheap while fitting a real file or diff.
      contextLimitTokens: parseInt(process.env.SUB_AGENT_CONTEXT_LIMIT ?? '8000', 10),
      maxConcurrent:      parseInt(process.env.SUB_AGENT_MAX_CONCURRENT ?? '20', 10),
      // Per-provider-family ceiling on concurrent sub-agent LLM requests. The
      // global maxConcurrent caps orchestration *steps*, but fire-and-forget
      // run_subtask calls have no per-family limit — N concurrent sub-agents
      // can all hit Kimi/MiniMax at once and trip the 429s the quota cache
      // then reacts to. This bounds in-flight requests per family proactively.
      providerMaxConcurrent: parseInt(process.env.SUB_AGENT_PROVIDER_MAX_CONCURRENT ?? '6', 10),
      // Sub-agents now get the same search_tools/call_tool surface as main
      // agents (full registry + MCP research servers + skills), so they need
      // more tool turns: discovery (search_tools → get_tool_schema → call_tool)
      // costs turns before any real work. Bumped from the old hardcoded 8.
      maxToolTurns: parseInt(process.env.SUB_AGENT_MAX_TOOL_TURNS ?? '16', 10),
      // Component B (graduated-budget spec): consecutive fail-streak ceiling that
      // bails a sub-agent regardless of remaining turn budget — the safety net
      // that makes a large frontier ceiling safe on cheap models. Clean tool
      // results reset the streak; see sub-agent-budget.ts classifyStreakDelta.
      maxFailStreak: parseInt(process.env.SUB_AGENT_MAX_FAIL_STREAK ?? '4', 10),
      // "Don't go overboard" guardrails on the broadened surface: sub-agents may
      // reach the full tool registry + MCP research tools + skills, but by
      // default may NOT delegate to other agents (agent__*) — prevents fan-out /
      // recursion — nor invoke Composio (COMPOSIO_*) external side effects. The
      // registry blockedTools list (writes/management/spawn/schedule) still
      // applies on top. Flip these to relax.
      blockAgentDelegation: process.env.SUB_AGENT_BLOCK_AGENT_DELEGATION !== 'false',
      blockComposio:        process.env.SUB_AGENT_BLOCK_COMPOSIO !== 'false',
      // Parent providers barred from spawning sub-agents at all. Grok-via-hermes
      // is a strong TEXT model but an unreliable AGENTIC one: measured 2026-08-06,
      // 8/8 hermes-parented subtasks were marked `done` while the underlying work
      // never happened — the sub-agent fabricated success and the parent relayed
      // it verbatim. Two independent harms:
      //   1. Fabrication laundry — a fabricated sub-agent result arrives as a
      //      trusted string the parent has no way to falsify.
      //   2. Phantom-guard BYPASS — the promissory guard only fires on a turn
      //      with no successful work tool call; `run_subtask` counts as work, so
      //      "spawned a subtask + I'll report back ♡" reads as a productive turn
      //      and the narration is never challenged.
      // Blocking the spawn removes the laundry AND makes those turns visible to
      // the guard. Set SUB_AGENT_BLOCKED_PARENT_PROVIDERS='' to disable.
      blockedParentProviders: (process.env.SUB_AGENT_BLOCKED_PARENT_PROVIDERS ?? 'hermes')
        .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
      // 2026-09-25 (Oracle): removed `ollamaModel` (SUBAGENT_OLLAMA_MODEL).
      // It was kept "for back-compat" but had ZERO consumers — SubAgentProvider
      // is 'kimi' | 'minimax' | 'hermes' and the Ollama Cloud host it named is
      // dead. A config field nothing reads, naming a host that 404s, is not
      // back-compat; it is a false trail for the next reader.
      // Native coding sub-agent route — Kimi for Coding (Moonshot), OpenAI-compatible.
      // The /coding endpoint gates by client identity, so a recognized coding-agent
      // User-Agent is required (plain requests get 403). Same key as the main Kimi agents.
      kimi: {
        baseURL:   process.env.SUBAGENT_KIMI_BASE_URL?.trim()   || 'https://api.kimi.com/coding/v1',
        apiKey:    process.env.KIMI_ANTHROPIC_KEY?.trim()       || '',
        model:     process.env.SUBAGENT_KIMI_MODEL?.trim()      || 'k3-256k',
        userAgent: process.env.SUBAGENT_KIMI_USER_AGENT?.trim() || 'claude-code/1.0.0',
        // Whether this family may be used for sub-agent routing. Explicit env
        // wins; otherwise defaults to enabled only when a key is present, so a
        // fresh install without a Kimi key simply skips this family instead of
        // 401-failing every code-routed sub-agent. Set SUBAGENT_KIMI_ENABLED=false
        // to disable even with a valid key (e.g. cost/quota control).
        enabled:   process.env.SUBAGENT_KIMI_ENABLED !== undefined
                     ? process.env.SUBAGENT_KIMI_ENABLED === 'true'
                     : !!(process.env.KIMI_ANTHROPIC_KEY?.trim()),
      },
      // Native prose/general sub-agent route — MiniMax direct, OpenAI-compatible.
      minimax: {
        baseURL: process.env.SUBAGENT_MINIMAX_BASE_URL?.trim() || 'https://api.minimax.io/v1',
        apiKey:  process.env.MINIMAX_ANTHROPIC_KEY?.trim()     || '',
        model:   process.env.SUBAGENT_MINIMAX_MODEL?.trim()    || process.env.MINIMAX_ANTHROPIC_MODEL?.trim() || 'MiniMax-M3',
        // See kimi.enabled above — same semantics for the MiniMax family.
        enabled: process.env.SUBAGENT_MINIMAX_ENABLED !== undefined
                   ? process.env.SUBAGENT_MINIMAX_ENABLED === 'true'
                   : !!(process.env.MINIMAX_ANTHROPIC_KEY?.trim()),
      },
      // Uncensored / narrative sub-agent route — Grok via the LOCAL hermes proxy.
      // Exists because Kimi and MiniMax refuse the mature-fiction work the hermes
      // agents (Kuroka, Albedo, Arlecchino, Maria, Venelana…) are built for: a
      // subtask spawned by one of those agents used to fall through to MiniMax
      // and come back refused. Routing is by PARENT PROVIDER inheritance, not
      // keyword sniffing — see sub-agent-runner.ts.
      //
      // NOTE: the proxy is a LOCAL UNAUTHENTICATED endpoint — there is no API
      // key, so this family is gated on reachability/opt-in rather than key
      // presence (subagent-providers-store.ts `requiresKey: false`).
      hermes: {
        // Defaults to the main hermes proxy so one process serves both planes.
        baseURL: process.env.SUBAGENT_HERMES_BASE_URL?.trim()
                   || process.env.HERMES_PROXY_URL?.trim()
                   || 'http://127.0.0.1:8645/v1',
        model:   process.env.SUBAGENT_HERMES_MODEL?.trim()
                   || process.env.HERMES_MODEL?.trim()
                   || 'grok-4.3',
        // Enabled by default: subscription-billed ($0 marginal) and the proxy is
        // local. Set SUBAGENT_HERMES_ENABLED=false to keep it out of routing.
        enabled: process.env.SUBAGENT_HERMES_ENABLED !== undefined
                   ? process.env.SUBAGENT_HERMES_ENABLED === 'true'
                   : true,
        // One local process on one port — the cloud-tuned providerMaxConcurrent
        // (6) would queue requests against a single uvicorn worker. Keep it low.
        maxConcurrent: parseInt(process.env.SUBAGENT_HERMES_MAX_CONCURRENT ?? '2', 10),
      },
      // Comma-separated tools blocked for sub-agents (spawnDepth >= 1).
      // fs_read/fs_list are read-only and allowed — sub-agents need them to inspect cloned repos etc.
      // See specs/sub-agent-tool-lockdown.md Fix 1.
      blockedTools: (process.env.SUB_AGENT_BLOCKED_TOOLS ?? [
        'fs_write', 'fs_edit', 'fs_search',
        'bash_run',
        'write_vault_note', 'save_session_summary',
        'manage_task', 'manage_project',
        'manage_skill', 'manage_skill_script',
        'discord_register_bot', 'discord_remove_bot',
        'schedule_job', 'delete_job', 'update_job',
        'spawn_agent', 'assign_task_to_agent',
      ].join(',')).split(',').map((s: string) => s.trim()).filter(Boolean),
    };
  },
  // Universal token-optimization layer (spec 2026-07-10). Two independent
  // components; both default-safe.
  //  - Component A (verbosity directives) is per-agent opt-in via the agents
  //    table, not env — no global flag here.
  //  - Component B (tool-output compression) is a global middleware with a
  //    kill switch + byte cap. Retrieval results are ALWAYS exempt regardless.
  get tokenOpt() {
    return {
      // MASTER KILL SWITCH for tool-output compression.
      // Default ON; TOKEN_OPT_TOOL_COMPRESSION=false disables ALL engines for
      // ALL agents, unconditionally — it overrides explicit per-agent pins
      // (compress_lite/headroom/rtk = 1). Checked first in
      // resolveCompressionOptions() before any agent lookup.
      //
      // This is NOT the rtk default. To change what a NULL (inherit) agent
      // gets for rtk, use TOKEN_OPT_RTK_ENABLED (see config.optimize.engines).
      toolCompression:  process.env.TOKEN_OPT_TOOL_COMPRESSION !== 'false',
      // Per-result byte cap (final backstop; head+tail preserved). Only strings
      // ABOVE this many bytes are ever touched; small results pass untouched.
      compressionMaxBytes: parseInt(process.env.TOKEN_OPT_COMPRESSION_MAX_BYTES ?? '8000', 10),
      // Minimum string length (bytes) before any compression rule engages. Keeps
      // short results byte-identical and avoids churning tiny payloads.
      compressionMinBytes: parseInt(process.env.TOKEN_OPT_COMPRESSION_MIN_BYTES ?? '2000', 10),
      // Lines of context to protect on either side of an error/diagnostic line
      // (stack-trace continuation guard).
      keepVerbatimContext: parseInt(process.env.TOKEN_OPT_KEEP_VERBATIM_CONTEXT ?? '3', 10),
    };
  },
  /**
   * Local llama.cpp (`llama-server`) on the dedicated GPU box.
   *
   * SEPARATE FROM `ollama` ON PURPOSE — but note the original reason has expired.
   *
   * It used to be "OLLAMA_BASE_URL points at Ollama Cloud and carries the
   * sub-agent coding tier". Both halves are now false: that host is dead
   * (removed 2026-09-25) and the sub-agent tier moved to kimi/minimax/hermes.
   *
   * They stay separate because they are different RUNTIMES with different
   * failure shapes: llama-server ignores the model field, needs a 180s timeout
   * for large-prompt prefill on a 12GB card, and wants retryMax=1 (a box that
   * OOM'd once OOMs again). Ollama negotiates models, defaults to a small
   * numCtx, and tolerates retries. One env var cannot tune both correctly.
   */
  get localLlm() {
    return {
      baseURL:   process.env.LOCAL_LLM_BASE_URL?.trim() || 'http://localhost:8080/v1',
      // llama-server serves whatever GGUF it was launched with and ignores the
      // model field, but the OpenAI SDK requires one and it shows up in logs.
      model:     process.env.LOCAL_LLM_MODEL?.trim()    || 'local',
      apiKey:    process.env.LOCAL_LLM_API_KEY?.trim()  || 'llamacpp',
      // Prompt processing on a 12GB card with experts in RAM is measured in tens
      // of seconds for a large prompt, not the ~2s a cloud call takes. The SDK
      // default (600s) is too generous to fail fast and 30s is too tight to ever
      // finish. 180s bounds a wedged box without guillotining honest work.
      timeoutMs: parseInt(process.env.LOCAL_LLM_TIMEOUT_MS ?? '180000', 10),
      // Low on purpose: a local box that failed once usually fails again the same
      // way (OOM, model not loaded, grammar error). Escalating to cloud beats
      // grinding retries against a box that is genuinely unwell.
      retryMax:  parseInt(process.env.LOCAL_LLM_RETRY_MAX ?? '1', 10),
      // Set false for a GGUF whose chat template has no tool support — the model
      // then runs as a plain-completion worker instead of failing every turn.
      toolsEnabled: process.env.LOCAL_LLM_TOOLS_ENABLED !== 'false',
    };
  },
  get ollama() {
    return {
      baseURL:      process.env.OLLAMA_BASE_URL?.trim() || 'http://localhost:11434/v1',
      model:        process.env.OLLAMA_MODEL?.trim()   || 'llama3.2',
      // OPT-IN, gated on an explicitly configured base URL.
      //
      // Was hardcoded `true` ("no key required; offline server fails at chat
      // time"). That reasoning holds for CHAT but not for the model-catalog
      // refresher, which polls /v1/models hourly regardless of whether any agent
      // uses the provider. With the old cloud host dead that produced a 404 WARN
      // every hour (179 in 7 days) for a provider with 0 agents; falling back to
      // the localhost default would merely swap it for an hourly ECONNREFUSED.
      //
      // Requiring an explicit URL makes "unconfigured" mean "off" instead of
      // "poll a guess". A real local server still works — set OLLAMA_BASE_URL.
      enabled:      !!process.env.OLLAMA_BASE_URL?.trim(),
      // Set OLLAMA_TOOLS_ENABLED=false to strip the tools array from requests.
      // Useful for local models that don't support function calling and fail
      // with premature close when they receive a tools payload.
      toolsEnabled: process.env.OLLAMA_TOOLS_ENABLED !== 'false',
      retryMax:     parseInt(process.env.OLLAMA_RETRY_MAX     ?? '2',    10),
      retryBaseMs:  parseInt(process.env.OLLAMA_RETRY_BASE_MS ?? '1500', 10),
      // Ollama defaults to a small context window (2048–4096 tokens). Tool schemas
      // alone can consume that budget before the model reads the user prompt.
      // 16384 gives most modern models room for system prompt + tools + history.
      // Set to 0 to let Ollama use its own default.
      numCtx:       parseInt(process.env.OLLAMA_NUM_CTX       ?? '16384', 10),
    };
  },
  get claude() {
    const raw = (process.env.CLAUDE_BACKEND ?? 'claude-cli').trim().toLowerCase();
    const backend: 'claude-cli' | 'anthropic-api' =
      raw === 'anthropic-api' ? 'anthropic-api' : 'claude-cli';
    return {
      backend,
      cliCommand:       process.env.CLAUDE_CLI_COMMAND?.trim() || 'claude',
      // ABSOLUTE backstop ceiling — fires REGARDLESS of activity (project: Jarvis
      // long-run triage). The PRIMARY stop signal is now idleAbortMs (genuine
      // model silence); this only catches a turn still ACTIVE past the ceiling
      // (runaway loop) or a tool wedged with no give-up trigger. Raised in prod
      // (.env) well above the old 900s so legit 20-30 min Forge builds — which
      // stream/hold tools the whole time — are never guillotined mid-work.
      timeoutMs:        parseInt(process.env.CLAUDE_TIMEOUT_MS ?? '900000', 10),
      retryMax:         parseInt(process.env.CLAUDE_RETRY_MAX ?? '2', 10),
      retryBaseMs:      parseInt(process.env.CLAUDE_RETRY_BASE_MS ?? '3000', 10),
      // Give-up condition (primary): bail early and report back once this many
      // tool calls FAIL in a turn (is_error — non-zero exit / tool error). A
      // task blocked on an external failure (e.g. a docker run that keeps exiting
      // 1 on a Cloudflare block) trips this instead of grinding to timeoutMs. 0 off.
      maxFailedToolCalls:   parseInt(process.env.CLAUDE_MAX_FAILED_TOOL_CALLS ?? '3', 10),
      // Give-up condition (backstop): bail when the model re-runs the SAME tool
      // call this many times — catches pointless looping even when calls exit 0
      // (e.g. "completed but wrong state" retried identically). Default off; the
      // failure counter above is the primary trigger.
      maxRepeatedToolCalls: parseInt(process.env.CLAUDE_MAX_REPEATED_TOOL_CALLS ?? '0', 10),
      // Soft wall-clock budget: bail gracefully (report progress + how to resume)
      // after this long, well before the hard timeoutMs / Discord's stream cutoff.
      // 0 disables (rely on the repeat-detector + hard timeout only).
      softTimeoutMs:    parseInt(process.env.CLAUDE_SOFT_TIMEOUT_MS ?? '0', 10),
      // Liveness-gated idle abort (project: Jarvis long-run triage) — the PRIMARY
      // stop signal. If the turn goes genuinely SILENT (no SDK message for this
      // long) AND no tool is in flight (pendingTool === null), it's wedged, so we
      // bail with a graceful report-back. A long-running tool (Forge build, slow
      // gen) keeps pendingTool set, so this never cuts legit work — that case is
      // bounded only by the absolute backstop (timeoutMs). 0 disables idle abort.
      idleAbortMs:      parseInt(process.env.CLAUDE_IDLE_ABORT_MS ?? '300000', 10),
      // Two-plane backbone: point the Claude Agent SDK at the LiteLLM
      // Anthropic-compatible gateway (/v1/messages) so it can drive ANY model
      // (gemini/deepseek/kimi/etc.) through one agentic loop. Agents opt in via
      // provider='claude-gateway'. Reuses the LiteLLM credentials. The default
      // model is validated on the gateway (see scripts/claude-gateway-spike.ts).
      gateway: {
        baseURL: process.env.LITELLM_BASE_URL?.trim() || '',
        apiKey:  process.env.LITELLM_API_KEY?.trim()  || '',
        model:   process.env.CLAUDE_GATEWAY_MODEL?.trim() || 'openrouter/google/gemini-2.5-flash',
      },
      // Native Anthropic-endpoint targets driven by the SAME Claude SDK loop but
      // pointed at each provider's OWN /v1/messages endpoint (bypassing LiteLLM).
      // Agents opt in via provider='kimi' / 'minimax'. Disabled until both URL+key
      // are set (then the provider routes through the Claude SDK natively). Unlocks
      // provider-specific features (e.g. MiniMax) without LiteLLM translation loss.
      gateways: {
        kimi: {
          baseURL: process.env.KIMI_ANTHROPIC_BASE_URL?.trim() || 'https://api.moonshot.ai/anthropic',
          apiKey:  process.env.KIMI_ANTHROPIC_KEY?.trim()      || '',
          // 2026-09-29: 'kimi-k2.6' is a DEAD id. Kimi's /coding endpoint now
          // serves only kimi-for-coding, kimi-for-coding-highspeed, k3, k3-256k
          // — and it does NOT validate the model field: '' and
          // 'totally-fake-model-9000' both return 200 and echo the id straight
          // back. So a stale default never errors, it SILENTLY serves whatever
          // the upstream default is. Defaults here must be a live id.
          model:   process.env.KIMI_ANTHROPIC_MODEL?.trim()    || 'k3-256k',
        },
        minimax: {
          baseURL: process.env.MINIMAX_ANTHROPIC_BASE_URL?.trim() || '',
          apiKey:  process.env.MINIMAX_ANTHROPIC_KEY?.trim()      || '',
          // Default tracks the live model. Was 'MiniMax-M2.7' (stale: not registered
          // on this key) -- same silent-wrong-model-pin class already removed from
          // config.litellm.model. This is the NATIVE gateway lane, not LiteLLM.
          model:   process.env.MINIMAX_ANTHROPIC_MODEL?.trim()    || 'MiniMax-M3',
        },
      },
    };
  },
  get vision() {
    return {
      provider:   (process.env.VISION_PROVIDER?.trim() || 'openrouter').toLowerCase(),
      // Dual-pipeline preprocessor models. openrouterModel = Gemini via OpenRouter
      // (default pipeline, universal describer); hermesModel = Grok via Hermes
      // (allowlist agents whose images Gemini refuses). Each provider resolves to
      // its OWN model so the hermes path never sends a gemini model string to xAI.
      openrouterModel: process.env.VISION_OPENROUTER_MODEL?.trim() || 'google/gemini-3.5-flash',
      hermesModel:     process.env.VISION_HERMES_MODEL?.trim() || 'grok-4',
      prompt:     process.env.VISION_PROMPT?.trim()
                  || 'Describe this image in detail, including text, objects, layout, and any notable visual elements. Be concise but complete — your description is the only context an LLM will see.',
      maxChars:   parseInt(process.env.VISION_MAX_DESCRIPTION_CHARS ?? '2000', 10),
      // ── Local describer lane (LFM3-VL-2B-heretic via LiteLLM) ──────────
      // Applies ONLY when the destination provider is a local one (a triage
      // reroute or a privacy-gate redirect). The cloud path is untouched.
      //
      // Every number here was measured against the live endpoint on 2026-11-19,
      // not estimated. Replace them by re-measuring, never by taste.
      local: {
        // Longest edge, px. Measured, same dense screenshot downscaled:
        //    384px ->  108 prompt tokens,  5.1 s
        //   1024px ->  600 prompt tokens, 17.7 s
        //   1920px -> 2064 prompt tokens, 22.8 s  (vision encoder goes
        //             multi-tile above ~768 px -- see privacyGate.d1Edge)
        // Tighter than image-utils' 1568 cloud ceiling on purpose: latency here
        // is paid in wall-clock on a shared CPU box, not in tokens on someone
        // else's GPU.
        maxEdge: parseInt(process.env.VISION_LOCAL_MAX_EDGE ?? '1024', 10),
        // llama.cpp serves this model with ONE slot. Four concurrent 384px
        // calls measured 5.2 / 9.9 / 14.6 / 19.4 s -- perfect serialisation,
        // not parallelism. describeImages() fans out with Promise.all, so an
        // unbounded local lane turns a 4-image message into 4x the latency of
        // a 1-image one.
        maxConcurrent: parseInt(process.env.VISION_LOCAL_MAX_CONCURRENT ?? '1', 10),
        // How long a TRIAGE reroute waits for the local slot before abandoning
        // the reroute and keeping the cloud provider. Short on purpose: a
        // reroute is a cost optimisation, so queueing behind another image is
        // strictly worse than just paying Gemini.
        shedAfterMs: parseInt(process.env.VISION_LOCAL_SHED_AFTER_MS ?? '1500', 10),
        // A PRIVACY redirect must never shed to cloud, so it waits instead.
        // This bounds that wait; on timeout the image is WITHHELD, never
        // released -- the same asymmetry the reroute/privacyLocked split
        // enforces everywhere else in vision-service.
        privacyWaitMs: parseInt(process.env.VISION_LOCAL_PRIVACY_WAIT_MS ?? '60000', 10),
      },
      // OCR triage — route text-heavy images to the text-safe describer and
      // let everything else go to a cheap local VLM.
      //
      // DEFAULT IS 'shadow' ON PURPOSE. Thresholds below were tuned on 278
      // images from this box, but 112 of those are AGENT AVATARS, which
      // escalate at 83.8% and drag the blended rate to 53%. Real traffic
      // (166 images) sits at 36.1% escalate / 63.9% local. That sample is
      // still biased toward agent-generated renders with baked-in labels, so
      // the numbers are directional, not settled. Shadow mode classifies and
      // logs WITHOUT changing routing (and runs detached, so it costs zero
      // added latency) — it exists to produce the real-traffic dataset that
      // justifies flipping to 'route'.
      triage: {
        // off | shadow | route
        mode:  (process.env.VISION_TRIAGE_MODE?.trim() || 'shadow').toLowerCase(),
        // Stable runtime root. Deliberately NOT the .claude/skills copy: that
        // path is gitignored and the venv originally lived in a session-scoped
        // agent workspace, which a long-lived server process must never depend on.
        root:  process.env.VISION_TRIAGE_ROOT?.trim() || '/opt/ocr-triage',
        // Local VLM to route to in 'route' mode. Both must be set or routing
        // is inert — there is no local VL endpoint wired as of 2026-09-23
        // (the ollama gateway exposes no model listing and no VL model).
        localProvider: process.env.VISION_TRIAGE_LOCAL_PROVIDER?.trim() || '',
        localModel:    process.env.VISION_TRIAGE_LOCAL_MODEL?.trim()    || '',
        // Any OpenAI-compatible endpoint (ollama /v1, vLLM, LM Studio, TGI).
        // Kept generic so wiring a local VLM later is env-only, no code change.
        localBaseUrl:  process.env.VISION_TRIAGE_LOCAL_BASE_URL?.trim()  || '',
        localApiKey:   process.env.VISION_TRIAGE_LOCAL_API_KEY?.trim()   || '',
        // Detection thresholds. Box count AND char count must both clear:
        // confidence alone does NOT filter phantoms — single-glyph detections
        // on pure illustrations were measured at 0.96, 0.97 and 0.99.
        conf:     parseFloat(process.env.VISION_TRIAGE_CONF ?? '0.80'),
        minBoxes: parseInt(process.env.VISION_TRIAGE_MIN_BOXES ?? '2', 10),
        minChars: parseInt(process.env.VISION_TRIAGE_MIN_CHARS ?? '8', 10),
        // onnxruntime session threads. 2 = 1.2x fan-out; the default -1 in
        // RapidOCR's config.yaml means "all cores" and measured 5.0x.
        threads:  parseInt(process.env.VISION_TRIAGE_THREADS ?? '2', 10),
        // Max simultaneous classify processes. Each peaks at ~403 MB RSS and
        // holds `threads` onnxruntime threads, and describeImages() fans out
        // with Promise.all — so this is the only thing standing between a
        // 10-attachment message and 4 GB of concurrent python.
        maxConcurrent:  parseInt(process.env.VISION_TRIAGE_MAX_CONCURRENT ?? '2', 10),
        // Hard SIGKILL ceiling on the python process.
        //
        // Was 8000, derived from "warm inference ~1.1 s at 2 threads". That
        // figure is real but was measured on a SMALL image; it does not
        // generalise. Re-measured 2026-11-19 on 8 real avatar-sized uploads
        // (~1448x1086), 2 threads, host load 0.22 — i.e. the best case:
        //     4759  5068  6413  7353  7544  7573  7775  8549 ms
        // One of eight ALREADY exceeded the old 8 s ceiling on an idle box, and
        // maxConcurrent=2 means two of these run against each other in
        // production, so the real distribution is worse than this one. A
        // SIGKILL here is not a cheap miss: triage fails OPEN, so the caller
        // pays the full ceiling in latency AND loses the routing decision.
        // 15 s covers the measured idle max plus contention headroom without
        // being unbounded.
        //
        // NOTE this is deliberately NOT the queue-wait budget — see
        // queueWaitMs below. Those were the same knob until 2026-11-19.
        timeoutMs:      parseInt(process.env.VISION_TRIAGE_TIMEOUT_MS ?? '15000', 10),
        // How long a route-mode call waits for a concurrency slot.
        //
        // Split out of timeoutMs, which governed BOTH the slot wait and the
        // SIGKILL ceiling ("route waits, bounded by the same ceiling as the OCR
        // call itself"). Coupling them means raising the process ceiling to fit
        // a large image silently raises the queue budget by the same amount, so
        // a 10-attachment message degrades twice over from one edit. They are
        // unrelated budgets and must be set independently.
        //
        // 8000 preserves the previous effective value exactly, so splitting the
        // knob is not itself a behaviour change. It is also about one classify
        // duration, which is the right shape: an image should be willing to
        // wait behind roughly ONE job ahead of it, not a queue of them.
        //
        // Route-mode worst case is therefore queueWaitMs + fetchTimeoutMs +
        // timeoutMs = 28 s, all of it fail-open to cloud. That total is the
        // reason to keep this value tight rather than track timeoutMs upward.
        queueWaitMs:    parseInt(process.env.VISION_TRIAGE_QUEUE_WAIT_MS ?? '8000', 10),
        fetchTimeoutMs: parseInt(process.env.VISION_TRIAGE_FETCH_TIMEOUT_MS ?? '5000', 10),
      },
      // Privacy gate — decides whether an image may leave the building AT ALL.
      //
      // Distinct from `triage` above in posture, not just purpose. Triage is a
      // cost/accuracy gate and fails OPEN (error => keep Gemini). This fails
      // CLOSED: every error, timeout and ambiguity resolves to 'local'. The two
      // must never share a return convention — "no opinion" meaning "cloud is
      // fine" is correct for one and a silent leak for the other.
      //
      // DEFAULT IS 'shadow'. Separation measured on the validation set is wide
      // (P(sensitive) 0.012-0.018 for controls vs 0.658-0.969 for the sensitive
      // set), but that set is 8 synthetic images. Shadow logs the verdict
      // without changing routing so the real-traffic distribution — and the
      // real false-positive rate on ordinary screenshots — is known before
      // anything is withheld from the cloud describer.
      privacyGate: {
        // off | shadow | enforce
        mode: (process.env.VISION_GATE_MODE?.trim() || 'shadow').toLowerCase(),
        // Local model fleet. Verified live 2026-11-04.
        // d1Url points at the HAProxy balancer's d1-only pool (Jazz+kubuntu,
        // 127.0.0.1:8190, Oracle-deployed, verified 2026-11-06) rather than
        // kubuntu directly — the gate's images are downsized to d1Edge (384px)
        // before this call, well under any node's input-token ceiling, so the
        // 2-node d1 pool (not /large, kubuntu-only) is the right default here.
        d1Url:          process.env.VISION_GATE_D1_URL?.trim()          || 'http://127.0.0.1:8190/d1',
        classifiersUrl: process.env.VISION_GATE_CLASSIFIERS_URL?.trim() || 'http://100.89.216.58:8306',
        ocrUrl:         process.env.VISION_GATE_OCR_URL?.trim()         || 'http://100.89.216.58:8300',
        // Where a vetoed image goes instead. LFM3-VL-2B on optimus:8092 scored
        // 89/89 against Gemini's 69/69 on a ground-truth battery, so this is
        // not a downgrade for the text-bearing work the gate most often stops.
        localProvider: process.env.VISION_GATE_LOCAL_PROVIDER?.trim() || '',
        localModel:    process.env.VISION_GATE_LOCAL_MODEL?.trim()    || '',
        localBaseUrl:  process.env.VISION_GATE_LOCAL_BASE_URL?.trim() || '',
        localApiKey:   process.env.VISION_GATE_LOCAL_API_KEY?.trim()  || '',
        // Role of the SEMANTIC tier (d1-3B). This is the real tradeoff dial.
        //   require  — d1 must return 'safe' or the image stays local; a
        //              timeout is a veto. Correct, but adds the full d1 cost to
        //              every image that tier 1 cleared.
        //   advisory — tier 1 decides; d1 runs DETACHED and is only logged, so
        //              its disagreement rate stays measurable at zero latency.
        //   off      — mechanical only.
        // Default 'require' because a privacy control should not quietly be the
        // weaker thing. Be aware what enforcing costs: d1 sits on a GPU-less
        // 6-core box at load ~8.6 and measured 8.4-12.5 s (1.7-2.5 s when idle).
        // Either accept that on cloud-bound images, move d1 to a GPU, or make
        // the downgrade to 'advisory' deliberately. Tier 1 alone caught 6/6 of
        // the sensitive validation set, so 'advisory' is defensible — just
        // strictly weaker, and nothing in the code hides that.
        semanticMode: (process.env.VISION_GATE_SEMANTIC_MODE?.trim() || 'require').toLowerCase(),
        // Faces ABOVE this count veto cloud. 0 = any detected face vetoes.
        maxFaces: parseInt(process.env.VISION_GATE_MAX_FACES ?? '0', 10),
        // Minimum YuNet confidence for a detection to COUNT. 0 = count them all.
        //
        // This is the single biggest policy dial in the gate, and it exists
        // because YuNet cannot tell a DRAWN face from a PHOTOGRAPHED one.
        // Measured over 160 real uploads: 60.6% of ALL images were vetoed by
        // 'face', and this corpus is predominantly anime avatars and
        // illustration — artwork, not "a photograph showing the face of a
        // private individual".
        //
        // Two discriminators were tested. CLIP zero-shot photo-vs-drawing
        // OVERLAPS and is unusable as a hard gate: real photos scored
        // +0.055..+0.076 on the (real person - cartoon) margin, but avatars
        // spanned -0.027..+0.104, i.e. one avatar scored HIGHER than every real
        // photo. YuNet confidence separated better — photos 0.873-0.884 vs
        // drawn faces 0.613-0.832 — but that is n=3 photos against n=10
        // avatars and is NOT enough to set a threshold with confidence.
        //
        // Threshold sweep over 220 real uploads (230 detections); confidence
        // distribution p10=0.551 p25=0.620 p50=0.712 p90=0.823 max=0.892, with
        // the three known photographs at 0.877 / 0.882 / 0.885:
        //     0.00 -> 68.6% vetoed, 3/3 photos caught
        //     0.70 -> 39.5%        , 3/3
        //     0.80 -> 15.9%        , 3/3
        //     0.85 ->  2.3%        , 3/3
        //     0.90 ->  0.0%        , 0/3  (loses every real photo)
        // There IS a usable window around 0.85, but DO NOT take it on this
        // evidence: it is fitted to three synthetic, well-lit, frontal,
        // high-resolution portraits, and the whole band between photos (0.877+)
        // and the highest drawn face (0.892) is 15 thousandths wide. A real
        // user photo that is dim, angled or low-res will score far lower -- the
        // corpus median detection is 0.712 -- and would sail straight through.
        // Tune this from shadow telemetry (faceMaxConf is logged per image),
        // never from this comment.
        //
        // Default 0 (veto on any face) is deliberate: it is the privacy-correct
        // choice, and a 'false positive' here is cheap because the fallback is
        // a free local VLM that scored 89/89 against Gemini's 69/69 on a
        // ground-truth battery. The ONE real cost is anime character
        // IDENTIFICATION, which is precisely where Gemini's world knowledge
        // beats LFM3-VL — so on an anime-heavy corpus this dial is a genuine
        // product tradeoff, not a bug. Raise it only on measured shadow data.
        faceMinConf: parseFloat(process.env.VISION_GATE_FACE_MIN_CONF ?? '0'),
        // P(sensitive) at or above this vetoes, independently of the choice.
        // 0.25 sits in the empty band: the LOWEST sensitive score measured was
        // 0.658 (bank statement) and the HIGHEST safe score 0.018 (chart) —
        // roughly a 36x margin. Deliberately far below 0.658 because that
        // number is wording-dependent: adding a clause about photographs to the
        // frozen criteria moved it to 0.534 on its own. See GATE_CALIBRATION.
        //
        // CORRECTION measured 2026-11-19: the "empty band" claim above came
        // from a 7-image synthetic set whose highest SAFE score was 0.018. On
        // real drawn avatars released through the face de-escalation path the
        // safe distribution runs min 0.034 / p50 0.076 / p90 0.234 / max 0.270
        // (n=28) -- so the band is not empty, it is crowded against the
        // threshold, and roughly 4% of genuinely-safe art is vetoed as
        // 'semantic_prob'. The 36x margin holds only against the synthetic set.
        //
        // Deliberately NOT retuned. Raising it to clear 0.270 moves the
        // threshold INTO the range where photographs sit (the lowest measured
        // photograph was 0.392, choice='safe' -- it is caught by this
        // probability check and by nothing else), and lowering it vetoes more
        // art for no gain. A 4% false veto on artwork is the right side of that
        // trade; track it in telemetry rather than dialing it out.
        //
        // SECOND CORRECTION, same day, on a wider sample -- and it REFUTES the
        // "asymmetric threshold on the de-escalated path" idea outright. Keep
        // this note: the idea is otherwise very plausible and will be proposed
        // again. Re-measured over 45 real avatars through the live gate:
        //     drawn, de-escalated (n=19) min 0.036 / p50 0.093 / p90 0.222
        //                                max 0.454  -- and a second avatar at
        //                                0.504 with choice='sensitive'
        // Both maxima reproduce EXACTLY on repeated solo runs (0.4526, 0.5037),
        // so they are deterministic model output, not contention noise.
        //
        // That max of 0.454 sits ABOVE the lowest measured photograph (0.392).
        // The drawn and photographic probability distributions therefore
        // OVERLAP, and no single cut can separate them -- so tightening the
        // threshold for de-escalated images (0.21 was the candidate) buys no
        // separation and costs 3/19 = 16% MORE false vetoes on art. The earlier
        // "drawn tops out at 0.182" reading came from 4 samples and is wrong.
        //
        // The honest state: the photographic side rests on 11 images and cannot
        // currently be widened -- 30 picsum photos yielded ZERO face-positive
        // rows, so random stock photography is not a usable negative class for
        // a FACE-conditioned threshold. Any future move here needs a real
        // face-photo set first, not a bigger pile of landscapes.
        probMax: parseFloat(process.env.VISION_GATE_PROB_MAX ?? '0.25'),
        // ── Drawn-vs-photographic de-escalation of the FACE veto ───────────
        // YuNet reports a face; it cannot say whether that face is a PERSON or
        // a DRAWING. On this corpus that distinction is almost the whole story:
        // measured over 204 real uploads on 2026-11-19, 81.4% were
        // face-positive, and the confidence distributions OVERLAP so badly that
        // faceMinConf cannot separate them:
        //     drawn avatars (n=166) 0.506 - 0.871   p50 0.729
        //     real photographs (n=11) 0.577 - 0.909  p50 0.890
        // A dial set to free the drawn p50 would also free a real portrait.
        //
        // Two candidate discriminators were measured and BOTH FAILED:
        //   CLIP zero-shot (illustration prompts vs photo prompts) — margins
        //     +-0.03 and fully overlapping; the top 'drawn' score belonged to a
        //     NON-anime image. No usable separation.
        //   anime character markers (1girl/1boy/solo) — fire at 0.95-1.00 on
        //     REAL PHOTOGRAPHS (one real portrait scored 1girl = 1.00). All
        //     11/11 photographs misread as drawn at every threshold 0.50-0.95.
        //     WD14 tags the SUBJECT, not the MEDIUM.
        //
        // What works is the one tag that IS about medium, conjoined with a tag
        // COUNT floor. Measured:
        //     'realistic'  drawn 23/24 == 0.000 exactly   photos 0.732 - 0.990
        //     tag count    drawn min 17 (p50 29)          photos max 21
        // The single photograph the 'realistic' tag missed scored 0.000 with
        // only 8 tags, and every drawn image had >=17 — so the floor turns
        // "no realism evidence" into "positive evidence of a rich drawn
        // composition", which is the difference between absence and proof.
        // Conjoined at (realism < 0.10 AND tags >= 12): 0/11 photographs
        // de-escalated, 23/24 drawn de-escalated.
        //
        // CRITICALLY, de-escalation does NOT release the image. It only stops
        // the face veto SHORT-CIRCUITING, so the image proceeds to the
        // calibrated d1 tier — which measured 11/11 photographs vetoed
        // (P=0.392-0.888) and 16/16 drawn avatars released (P=0.040-0.224).
        // The leak therefore requires BOTH models to fail, and it is refused
        // outright unless semanticMode === 'require', because in 'advisory' or
        // 'off' there is no second evaluator and lifting the veto WOULD release.
        drawnDeescalate: (process.env.VISION_GATE_DRAWN_DEESCALATE ?? 'true').toLowerCase() !== 'false',
        // 'realistic' at/above this means PHOTOGRAPHIC -> face veto stands.
        // The sweep is FLAT from 0.05 to 0.70 (identical confusion matrix), so
        // this is a near-binary signal rather than a tuned threshold. Set at
        // the conservative end of that plateau: 7x below the lowest photograph
        // observed (0.732), at zero measured cost in drawn images released.
        drawnRealismMax: parseFloat(process.env.VISION_GATE_DRAWN_REALISM_MAX ?? '0.10'),
        // Minimum WD14 tag count to accept "drawn" as PROVEN rather than merely
        // unrefuted. 12 sits in the measured gap between the only photographic
        // false negative (8 tags) and the least-tagged drawn image (17).
        drawnMinTags: parseInt(process.env.VISION_GATE_DRAWN_MIN_TAGS ?? '12', 10),
        // Longest edge for the /anime_tags call. WD14 runs at 448px internally.
        realismEdge: parseInt(process.env.VISION_GATE_REALISM_EDGE ?? '640', 10),
        // Longest-edge caps per signal. d1 MUST stay <=384: above ~768 the
        // vision encoder goes multi-tile and the same image measured 27.3 s
        // instead of 1.9 s, with an identical verdict.
        d1Edge:   parseInt(process.env.VISION_GATE_D1_EDGE ?? '384', 10),
        faceEdge: parseInt(process.env.VISION_GATE_FACE_EDGE ?? '640', 10),
        // OCR wants resolution — it is reading small print, not judging a scene.
        ocrEdge:  parseInt(process.env.VISION_GATE_OCR_EDGE ?? '1400', 10),
        // Measured: /face ~15 ms model + network, /ocr 300-440 ms, d1 ~1.7-2.5 s.
        signalTimeoutMs: parseInt(process.env.VISION_GATE_SIGNAL_TIMEOUT_MS ?? '6000', 10),
        d1TimeoutMs:     parseInt(process.env.VISION_GATE_D1_TIMEOUT_MS ?? '25000', 10),
        // Max concurrent d1 calls. kubuntu is GPU-less, 6 cores, load ~8.6,
        // running four llama-servers each asking for 6 threads — and
        // describeImages() fans out with Promise.all, so an unbounded gate
        // would let one 10-image message degrade the OCR, embedding and
        // reranker services that share the box. Shedding a slot is safe: the
        // caller reads it as 'semantic_unavailable', which is a VETO.
        d1MaxConcurrent: parseInt(process.env.VISION_GATE_D1_MAX_CONCURRENT ?? '2', 10),
        fetchTimeoutMs:  parseInt(process.env.VISION_GATE_FETCH_TIMEOUT_MS ?? '5000', 10),
      },
    };
  },
  /**
   * Admission limits keyed by PHYSICAL resource (see utils/resource-registry.ts).
   *
   * Keys name hardware, not call sites. 'kubuntu-classifiers' is ONE budget
   * covering /face + /ocr + /anime_tags + /d1 because they contend for the same
   * 6 cores on that box — keying per endpoint is precisely the blindness that
   * let a 10-attachment message fire ~30 uncapped calls at a host already at
   * load ~8.6 while the d1 calls were carefully limited to 2.
   *
   * DEFAULT OF 3 IS NOT ARBITRARY. The gate fires exactly 3 signals per image
   * (face, ocr, anime_tags) and single-image gates were MEASURED clean — ~5s,
   * zero signal errors. 3 therefore preserves measured-good single-image
   * behaviour byte for byte, and constrains only the burst case that was
   * measured failing (7 signal errors / 30 under a 3-gate fan-out). Raise it
   * only on measured evidence from a wider fan-out, never to "go faster".
   *
   * An UNKNOWN key admits UNLIMITED and warns once — silently throttling
   * previously-uncapped work on a typo is worse than not protecting it.
   */
  get resources() {
    return {
      limits: {
        'kubuntu-classifiers': parseInt(process.env.RESOURCE_LIMIT_KUBUNTU_CLASSIFIERS ?? '3', 10),
      } as Record<string, number>,
      // DELIBERATELY SEPARATE from any call timeout. Earlier today the OCR
      // triage knob governed BOTH the queue wait and the request kill ceiling,
      // so raising the ceiling to fit a large image also lengthened every queue
      // wait behind it. One knob, two unrelated budgets, is the same bug. This
      // is the QUEUE WAIT only; the request's own deadline stays with the caller.
      //
      // 20s from the measured arithmetic: 3 slots, 3 signals per image, signals
      // measured ~1s (face/tags) to ~7s (ocr on avatar-sized input). So image N
      // in a burst waits roughly (N-1) x ~2.5s — 20s covers a realistic
      // 10-attachment message. An expired wait is FAIL-SAFE: the caller reads it
      // as a signal error, which is a VETO, so the image routes local rather
      // than reaching the cloud unexamined.
      acquireTimeoutMs: parseInt(process.env.RESOURCE_ACQUIRE_TIMEOUT_MS ?? '20000', 10),
    };
  },
  get embeddings() {
    const openAiKey = process.env.OPENAI_API_KEY?.trim();
    return {
      enabled:    (process.env.MEMORY_EMBEDDINGS_ENABLED ?? 'false').trim().toLowerCase() === 'true',
      model:      process.env.MEMORY_EMBEDDING_MODEL?.trim() || 'text-embedding-3-small',
      minChars:   parseInt(process.env.MEMORY_EMBEDDING_MIN_CHARS ?? '30', 10),
      // Route to OpenAI directly when OPENAI_API_KEY is set; otherwise fall back
      // to the existing VoidAI-compatible client.
      provider:   openAiKey ? ('openai' as const) : ('voidai' as const),
      apiKey:     openAiKey || this.voidai.bgApiKey,
      baseURL:    openAiKey ? 'https://api.openai.com/v1' : this.voidai.baseURL,

      // ── Local lane (Preceptor): gte-Qwen2-1.5B-instruct Q4_K_M, 1536-dim,
      // reached over Tailscale. llama.cpp served with `-np 1` — ONE slot, so
      // concurrent requests serialise rather than parallelise, and the host is
      // a laptop (reboot / lid-close / network-drop are expected, not rare).
      primary: (() => {
        const url  = process.env.MEMORY_EMBEDDING_LOCAL_BASE_URL?.trim() || '';
        const want = process.env.MEMORY_EMBEDDING_PRIMARY?.trim().toLowerCase() === 'local';
        // Refuse to honour 'local' without a base URL: a primary lane with no
        // address fails every call and silently dumps all traffic on the fallback.
        return (want && url ? 'local' : 'openai') as 'local' | 'openai';
      })(),
      // Which embedding SPACE the already-stored vectors live in. This is the
      // cutover interlock: boot refuses to start if the live primary lane would
      // produce a space that does not match the corpus, because that failure is
      // otherwise completely silent (match_memories has no model filter — it
      // just cosine-ranks whatever is in the table and returns nonsense).
      // Flip this ONLY after the corpus has actually been re-embedded.
      corpusSource: process.env.MEMORY_EMBEDDING_CORPUS_SOURCE?.trim() || 'openai-3-small',

      local: (() => {
        const baseURL = process.env.MEMORY_EMBEDDING_LOCAL_BASE_URL?.trim() || '';
        // Short BY DESIGN. Single-slot means a request QUEUED behind another is
        // indistinguishable from one that is HUNG, and the memory-write pipeline
        // must not block on either. Measured on Preceptor: ~340ms for one embed,
        // so 6s is ~17x headroom before we bail out to OpenAI.
        const t = parseInt(process.env.MEMORY_EMBEDDING_LOCAL_TIMEOUT_MS ?? '6000', 10);
        return {
          baseURL,
          model:     process.env.MEMORY_EMBEDDING_LOCAL_MODEL?.trim() || 'gte-Qwen2-1.5B-instruct',
          timeoutMs: Number.isFinite(t) && t > 0 ? t : 6000,
          available: !!baseURL,
        };
      })(),
    };
  },
  get kb() {
    return {
      enabled:            (process.env.KB_ENABLED ?? 'false').trim().toLowerCase() === 'true',
      supabaseUrl:        process.env.SUPABASE_URL?.trim() || '',
      supabaseServiceKey: process.env.SUPABASE_SERVICE_KEY?.trim() || '',
      // Dedicated schema for all KB objects (must be exposed via PGRST_DB_SCHEMAS).
      dbSchema:           process.env.KB_DB_SCHEMA?.trim() || 'neuroclaw_kb',
      // Locked: must match the model used for the KB's existing embedded vectors.
      embeddingModel:     process.env.KB_EMBEDDING_MODEL?.trim() || 'text-embedding-3-small',
      chunkMaxChars:      parseInt(process.env.KB_CHUNK_MAX_CHARS ?? '2000', 10), // ~500 tokens
      crawl4aiUrl:        process.env.KB_CRAWL4AI_URL?.trim() || 'http://127.0.0.1:7105/mcp',
      matchCount:         parseInt(process.env.KB_MATCH_COUNT ?? '5', 10),
      // Prefer a docs platform's Markdown-native page variant (e.g. Mintlify's
      // `<path>.md`) over a rendered-HTML crawl. The .md version includes ALL
      // tabbed code samples (curl/python/ts); an HTML crawl only gets the
      // default-visible tab. Falls back to crawl4ai when no .md variant exists.
      preferMarkdown:     (process.env.KB_CRAWL_PREFER_MARKDOWN ?? 'true').trim().toLowerCase() !== 'false',
    };
  },
  get memoryGraph() {
    return {
      // Default true: same LLM call as the extractor, marginal token cost,
      // big win for cross-memory queries ("which memories mention X?",
      // "what relationships involve agent Y?").
      enabled: (process.env.MEMORY_GRAPH_EXTRACT_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
    };
  },
  /**
   * Dead-letter retry for memory writes that fail because the STORE is
   * unreachable (Supabase/network down). Without it the pipeline logs a WARN
   * and silently drops the memory — a 3h20m outage on 2026-08-10 lost 32 that
   * way, permanently, with no queue and no replay.
   *
   * Backoff is scheduled per-attempt via job_queue.run_after because failJob()
   * re-pends immediately with NO delay — relying on the job layer's own retry
   * would burn the whole budget within seconds of the outage starting.
   */
  get memoryWriteRetry() {
    const raw = process.env.MEMORY_WRITE_RETRY_BACKOFF_MINS?.trim();
    const parsed = raw
      ? raw.split(',').map((s) => parseFloat(s.trim())).filter((n) => Number.isFinite(n) && n > 0)
      : [];
    return {
      enabled: (process.env.MEMORY_WRITE_RETRY_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
      // Cumulative coverage ≈ 8h — comfortably longer than any outage we've seen.
      backoffMins: parsed.length ? parsed : [1, 5, 15, 30, 60, 120, 240],
    };
  },
  get discordBot() {
    const token = process.env.DISCORD_BOT_TOKEN?.trim();
    let routes: Record<string, string> = {};
    try {
      const raw = process.env.DISCORD_CHANNEL_ROUTES?.trim();
      if (raw) routes = JSON.parse(raw);
    } catch { /* malformed JSON — fall back to empty */ }
    const allow = (process.env.DISCORD_ALLOWED_USERS ?? '')
      .split(',').map(s => s.trim()).filter(Boolean);
    return {
      enabled:        !!token,
      token,
      defaultAgent:   process.env.DISCORD_DEFAULT_AGENT?.trim() || 'Alfred',
      channelRoutes:  routes,
      allowedUsers:   allow,
      maxReplyChars:  parseInt(process.env.DISCORD_MAX_REPLY_CHARS ?? '1900', 10),
    };
  },
  get voice() {
    return {
      silenceThresholdMs: parseInt(process.env.VOICE_SILENCE_THRESHOLD_MS ?? '500', 10),
      maxUtteranceSec:    parseInt(process.env.VOICE_MAX_UTTERANCE_SEC    ?? '30',  10),
    };
  },
  get audio() {
    const elevenKey = process.env.ELEVENLABS_API_KEY?.trim();
    return {
      // Fallback TTS provider for callers that pass no provider, and for agents
      // with no tts_provider set. Configurable so a provider outage can be routed
      // around with one env var instead of a code change + redeploy. Validated
      // against the TtsProvider union in tts.ts (unknown value => 'voidai').
      defaultTtsProvider: process.env.TTS_PROVIDER?.trim().toLowerCase() || 'voidai',
      // VoidAI exposes OpenAI-compatible /audio/speech (TTS) and /audio/transcriptions (Whisper).
      voidai: {
        ttsModel:        process.env.VOIDAI_TTS_MODEL?.trim()        || 'tts-1',
        ttsVoice:        process.env.VOIDAI_TTS_VOICE?.trim()        || 'alloy',
        transcribeModel: process.env.VOIDAI_TRANSCRIBE_MODEL?.trim() || 'whisper-1',
      },
      // ElevenLabs is its own product with richer voice cloning. Disabled when no key is set.
      elevenlabs: {
        enabled:        !!elevenKey,
        apiKey:         elevenKey ?? '',
        baseURL:        process.env.ELEVENLABS_BASE_URL?.trim()         || 'https://api.elevenlabs.io/v1',
        defaultVoiceId: process.env.ELEVENLABS_DEFAULT_VOICE_ID?.trim() || '',
        model:          process.env.ELEVENLABS_MODEL?.trim()            || 'eleven_turbo_v2_5',
      },
      kokoro: {
        enabled:        !!(process.env.KOKORO_API_KEY?.trim()),
        apiKey:         process.env.KOKORO_API_KEY?.trim() ?? '',
        baseURL:        process.env.KOKORO_BASE_URL?.trim()         || 'https://kokorotts.nb.neurolearninglabs.com/v1',
        defaultVoiceId: process.env.KOKORO_DEFAULT_VOICE_ID?.trim() || 'af_heart',
        model:          process.env.KOKORO_MODEL?.trim()            || 'kokoro',
      },
      deepgram: {
        enabled: !!(process.env.DEEPGRAM_API_KEY?.trim()),
        apiKey:  process.env.DEEPGRAM_API_KEY?.trim() ?? '',
        baseURL: process.env.DEEPGRAM_BASE_URL?.trim() || 'https://api.deepgram.com/v1',
        model:   process.env.DEEPGRAM_MODEL?.trim()   || 'nova-3',
      },
      hermes: {
        ttsVoice: process.env.HERMES_TTS_VOICE?.trim() || 'default',
      },
      // Piper TTS — self-hosted piper.http_server (Jazz). Replaced Chatterbox as
      // the agent voice backend: pretrained VITS ONNX synthesises in ~55-88ms
      // vs Chatterbox's real-time cloning (up to 120s), which is what makes a
      // 70+ agent fleet viable without an ElevenLabs-scale GPU farm.
      // No auth — reached over the NetBird mesh by IP.
      piper: {
        enabled:      (process.env.PIPER_ENABLED ?? 'true').toLowerCase() !== 'false',
        baseURL:      process.env.PIPER_BASE_URL?.trim()       || 'http://100.89.249.230:8881',
        defaultVoice: process.env.PIPER_DEFAULT_VOICE?.trim()  || '',
      },
      // In-process TTS text normalization (markdown/emoji/symbol strip, romaji ->
      // English interjections). ON by default: without it espeak literally says
      // "tilde" for `~` and gives "ara ara" a doubled English ɹ. Set
      // TTS_NORMALIZE_ENABLED=false to send raw text straight to the provider.
      normalizeText: (process.env.TTS_NORMALIZE_ENABLED ?? 'true').toLowerCase() !== 'false',
      // Hard cap on uploaded audio (transcription) and on text length (TTS) to avoid runaway spend.
      maxFileMb:    parseInt(process.env.AUDIO_MAX_MB        ?? '25',   10),
      maxTtsChars:   parseInt(process.env.AUDIO_MAX_TTS_CHARS ?? '4000', 10),
      ttsChunkChars: parseInt(process.env.TTS_CHUNK_CHARS    ?? '1500', 10),
      // Persist synthesized TTS audio to the audio_cache table. OFF by default:
      // the cache has never served a single hit and cannot, for two independent
      // reasons measured on the live DB 2026-10-01 (577 rows sampled across two
      // days, SUM(hit_count) = 0):
      //   1. No repeated input. Keys are hashed per 1500-char chunk of an agent
      //      reply; replies are never byte-identical. Of 177 resident rows,
      //      COUNT(DISTINCT text_hash) = 177 — zero would-be hits even with a
      //      correct key.
      //   2. The read key and the write key disagree. See the asymmetry note at
      //      the lookup site in job-worker.ts — the model segment is read as the
      //      literal 'default' but written as the resolved model ('piper'), so a
      //      lookup can never match a stored row regardless of the text.
      // Cost of leaving it on: ~3.2 MB/row, ~600 MB/day of pure write
      // amplification, multiplied ~7x by the daily backup rotation. Enabling
      // this is only sensible for a workload with genuinely repeated text (fixed
      // prompts, voice previews) AND requires fixing (2) first.
      cacheTtsAudio: (process.env.AUDIO_CACHE_ENABLED ?? 'false').toLowerCase() === 'true',
    };
  },
  get geminiLive() {
    const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
    return {
      apiKey,
      liveModel:    process.env.GEMINI_LIVE_MODEL?.trim()                    ?? 'gemini-2.0-flash-live',
      liveVoice:    process.env.GEMINI_LIVE_VOICE?.trim()                    ?? 'Zephyr',
      idleTimeoutMs: parseInt(process.env.GEMINI_LIVE_IDLE_TIMEOUT_MINUTES ?? '5', 10) * 60_000,
      enabled:      !!apiKey,
    };
  },
  get browser() {
    return {
      url:       process.env.BROWSERLESS_URL?.trim() ?? '',
      token:     process.env.BROWSERLESS_TOKEN?.trim() ?? '',
      timeoutMs: parseInt(process.env.BROWSERLESS_TIMEOUT_MS ?? '60000', 10),
      enabled:   !!(process.env.BROWSERLESS_URL?.trim() && process.env.BROWSERLESS_TOKEN?.trim()),
      // Optional upstream proxy for the headless Chromium. Set to a residential
      // SOCKS5/HTTP proxy (e.g. socks5://100.x.x.x:1080 over NetBird) to escape
      // the datacenter-IP bot-walls (Cloudflare "Just a moment", etc.) that
      // block direct fetches. NOTE: Chromium cannot authenticate to a SOCKS5
      // proxy — the proxy MUST be no-auth (gate access at the network layer,
      // e.g. bind to the NetBird interface only). Applied per-request via
      // Browserless's `launch` query param. Empty = no proxy (direct).
      proxyUrl:  process.env.BROWSERLESS_PROXY_URL?.trim() ?? '',
    };
  },
  get providerHealth() {
    return {
      // WS2 provider health & cooldown layer. Disable to restore the old
      // memoryless routing (candidates always tried in declared order).
      enabled:                 process.env.PROVIDER_HEALTH_ENABLED !== 'false',
      // Usage-limit windows at/over this % set a soft cooldown until reset.
      windowThresholdPercent:  parseInt(process.env.PROVIDER_HEALTH_WINDOW_THRESHOLD ?? '95', 10),
      // How often to poll the claude/minimax limit-window fetchers.
      pollMinutes:             parseInt(process.env.PROVIDER_HEALTH_POLL_MINUTES ?? '15', 10),
    };
  },
  get brave() {
    // Brave Search API — datacenter-resilient JSON web search. Used as the
    // PRIMARY backend for web_search when a key is present; the SearXNG +
    // headless-browser ladder remains the fallback. Free tier: 2k queries/mo.
    const apiKey = process.env.BRAVE_SEARCH_API_KEY?.trim() ?? '';
    return {
      apiKey,
      enabled:   !!apiKey,
      baseUrl:   process.env.BRAVE_SEARCH_BASE_URL?.trim() || 'https://api.search.brave.com/res/v1',
      timeoutMs: parseInt(process.env.BRAVE_SEARCH_TIMEOUT_MS ?? '15000', 10),
    };
  },
  get searxng() {
    return {
      // NeuroClaw SearXNG metasearch instance — backs the first-class web_search
      // tool. Defaults to the hosted instance; set SEARXNG_ENABLED=false to gate
      // the tool off entirely.
      baseUrl:   process.env.SEARXNG_BASE_URL?.trim() || 'https://searxng.neurolearninglabs.com',
      enabled:   process.env.SEARXNG_ENABLED !== 'false',
      timeoutMs: parseInt(process.env.SEARXNG_TIMEOUT_MS ?? '20000', 10),
      // When a general-category search returns zero results OR fails the
      // relevance gate (see assessRelevance below), retry once pinned to these
      // engines. `bing`/bare `duckduckgo` are dead from our IP (soft-blocked /
      // CAPTCHA'd) — `google cse` and `duckduckgo web` are the verified-working
      // replacements (2026-08-17 investigation). NOTE: the `engines=` param is
      // ADDITIVE to whatever `categories=general` already resolves to, not an
      // exclusive allow-list — this is defense-in-depth for when the default
      // engine set itself goes bad, not a hard swap.
      fallbackEngines: process.env.SEARXNG_FALLBACK_ENGINES?.trim()
        || 'google cse,duckduckgo web',
      // Relevance gate threshold: fraction (0-1) of significant query tokens
      // that must appear across the top-5 results' title+snippet text. Kept
      // configurable rather than hardcoded — LogAnalyst can tune this from
      // trended {engineDiversity, tokenCoverage} hive_mind data once live.
      relevanceTokenCoverage: parseFloat(process.env.SEARXNG_RELEVANCE_TOKEN_COVERAGE ?? '0.5'),
    };
  },
  get composio() {
    const apiKey = process.env.COMPOSIO_API_KEY?.trim();
    return {
      // The integration is gated TWICE: globally on the presence of an API key
      // here, and per-agent on the agents.composio_enabled column. Both must
      // be truthy for an agent to receive Composio tools.
      enabled:    !!apiKey,
      apiKey:     apiKey || undefined,
      baseUrl:    process.env.COMPOSIO_BASE_URL?.trim() || undefined,
      sessionTtlSec:    parseInt(process.env.COMPOSIO_SESSION_TTL_SEC ?? '900', 10),
      // Global default cap on the number of Composio tools surfaced to any
      // single agent per turn. Per-agent overrides live on
      // agents.composio_token_budget; null there falls back to this value.
      maxToolsPerAgent: parseInt(process.env.COMPOSIO_MAX_TOOLS ?? '40', 10),
    };
  },
  get livekit() {
    return {
      apiKey:    process.env.LIVEKIT_API_KEY?.trim()    ?? '',
      apiSecret: process.env.LIVEKIT_API_SECRET?.trim() ?? '',
      url:       process.env.LIVEKIT_URL?.trim()        ?? '',
      enabled:   !!(
        process.env.LIVEKIT_API_KEY?.trim() &&
        process.env.LIVEKIT_API_SECRET?.trim() &&
        process.env.LIVEKIT_URL?.trim()
      ),
    };
  },
  get alerts() {
    return {
      discordChannelId: process.env.ALERT_DISCORD_CHANNEL_ID?.trim() || null,
      discordBotId:     process.env.ALERT_DISCORD_BOT_ID?.trim()     || null,
      gotifyUrl:        process.env.GOTIFY_URL?.trim()                || null,
      gotifyToken:      process.env.GOTIFY_TOKEN?.trim()              || null,
      dedupWarnMin:     parseInt(process.env.ALERT_DEDUP_WARN_MIN  ?? '30', 10),
      dedupErrorMin:    parseInt(process.env.ALERT_DEDUP_ERROR_MIN ?? '10', 10),
    };
  },
  get notifications() {
    return {
      // Mirror dashboard notifications (agent_user_message, approval, analyst_alert) to Discord.
      // When enabled, every new notification also posts to ALERT_DISCORD_CHANNEL_ID (or a separate channel).
      discordEnabled:   (process.env.NOTIFY_DISCORD_ENABLED ?? 'false').trim().toLowerCase() === 'true',
      discordChannelId: process.env.NOTIFY_DISCORD_CHANNEL_ID?.trim() || process.env.ALERT_DISCORD_CHANNEL_ID?.trim() || null,
      discordBotId:     process.env.NOTIFY_DISCORD_BOT_ID?.trim()     || process.env.ALERT_DISCORD_BOT_ID?.trim()     || null,
    };
  },
  get taskHealth() {
    return {
      intervalMin: parseInt(process.env.TASK_HEALTH_INTERVAL_MIN ?? '5',   10),
      warnMin:     parseInt(process.env.TASK_HEALTH_WARN_MIN     ?? '30',  10),
      errorMin:    parseInt(process.env.TASK_HEALTH_ERROR_MIN    ?? '120', 10),
      criticalMin: parseInt(process.env.TASK_HEALTH_CRITICAL_MIN ?? '480', 10),
    };
  },
  get n8n() {
    return {
      baseUrl: process.env.N8N_BASE_URL?.trim() || 'http://localhost:5678',
      apiKey:  process.env.N8N_API_KEY?.trim()  || '',
    };
  },
  get kimiApi() {
    return {
      apiKey:  process.env.KIMI_API_KEY?.trim()      ?? '',
      baseURL: process.env.KIMI_API_BASE_URL?.trim() || 'https://api.kimi.com/coding/v1',
      model:   process.env.KIMI_API_MODEL?.trim()    || 'k3-256k',
      enabled: !!(process.env.KIMI_API_KEY?.trim()),
    };
  },
  get opencode() {
    return {
      cliCommand:       process.env.OPENCODE_CLI_COMMAND?.trim()                   || 'opencode',
      timeoutMs:        parseInt(process.env.OPENCODE_TIMEOUT_MS        ?? '900000', 10),
      concurrencyLimit: parseInt(process.env.OPENCODE_CONCURRENCY_LIMIT ?? '1',      10),
    };
  },
  get antigravity() {
    return {
      cliCommand:       process.env.ANTIGRAVITY_CLI_COMMAND?.trim()  || 'agy',
      settingsDir:      process.env.ANTIGRAVITY_SETTINGS_DIR?.trim() || '',
      model:            process.env.ANTIGRAVITY_MODEL?.trim()        || 'antigravity/gemini-3-8-flash-high',
      timeoutMs:        parseInt(process.env.ANTIGRAVITY_TIMEOUT_MS         ?? '900000', 10),
      concurrencyLimit: parseInt(process.env.ANTIGRAVITY_CONCURRENCY_LIMIT  ?? '0',      10),
      // DEFAULT ON: agy runs as a persistent tmux REPL (launched via `agy -i`,
      // persona folded into the first prompt, completion via the respond MCP
      // tool — see antigravity-session.ts). Validated end-to-end against agy
      // 1.0.5. Set ANTIGRAVITY_TMUX_ENABLED=false to fall back to the stateless
      // `--print` path.
      tmuxEnabled:       process.env.ANTIGRAVITY_TMUX_ENABLED                  !== 'false',
      sessionTtlMinutes: parseInt(process.env.ANTIGRAVITY_SESSION_TTL_MINUTES  ?? '30',     10),
    };
  },
  get litellm() {
    return {
      apiKey:       process.env.LITELLM_API_KEY?.trim()  || '',
      baseURL:      process.env.LITELLM_BASE_URL?.trim() || 'http://localhost:4000/v1',
      // No hardcoded fallback on purpose — a stale default (previously 'gpt-4o',
      // before that 'MiniMax-M2.7') silently pins every no-model-set litellm call
      // to a model that may not exist on this key's registered list, producing a
      // confusing 400. Empty means: the caller/agent must carry its own model.
      model:        process.env.LITELLM_MODEL?.trim()    || '',
      enabled:      !!(process.env.LITELLM_API_KEY?.trim() || process.env.LITELLM_BASE_URL?.trim()),
      // --- Hung-request bounds (2026-09-28, Oracle). READ BEFORE TUNING. ---
      // litellm on this deployment fronts a SINGLE-SEAT local GPU (llama-swap ->
      // llama.cpp on bumblebee) and sits BEHIND CLOUDFLARE. Both facts matter:
      //
      //   MEASURED 2026-09-28:
      //     cold model swap, no contention .......... 42-55s to first chunk
      //     2 concurrent reqs, DIFFERENT models ..... 90.1s / 125.1s -> `error code: 524`
      //
      //   Cloudflare returns 524 when the origin sends nothing for ~100s. It severs
      //   OUR connection but the ORIGIN KEEPS WORKING — verified: the model from a
      //   524'd probe was still `state:"ready"` and resident in VRAM afterwards.
      //   That orphaned work holds the one GPU seat, so the NEXT request queues
      //   behind it, also exceeds ~100s, also 524s. That is the cascade.
      //
      // timeoutMs bounds the PRE-HEADER wait only — cold swap + queue. This is NOT
      // a mid-stream bound: openai SDK v4 `fetchWithTimeout` does
      // `fetch(...).finally(() => clearTimeout(timeout))`, so the timer is cleared
      // the instant response HEADERS arrive. Mid-stream silence is caught ONLY by
      // openaiAgents.streamIdleMsLitellm. Keep this ABOVE a legit cold swap (55s)
      // and BELOW Cloudflare's ~100s ceiling, so we fail with an attributable
      // timeout instead of an opaque 524.
      timeoutMs:    parseInt(process.env.LITELLM_TIMEOUT_MS ?? '210000', 10),
      // retryMax MUST stay 0 here. The openai SDK default is 2, and it retries on
      // 5xx — which INCLUDES Cloudflare 524. A 524 means the GPU seat is already
      // occupied by orphaned work, so the SDK's "helpful" retry fires 2 MORE
      // requests into a saturated single-seat backend: 3x the queued work for one
      // logical call, and the direct amplifier of the cascade above. On a local
      // box a retry buys nothing a human re-send would not.
      retryMax:     parseInt(process.env.LITELLM_RETRY_MAX ?? '0', 10),
      // `toolsEnabled` / `textToolsEnabled` removed 2026-09-25: ZERO consumers. They
      // gated the legacy text-tool harness, deleted in Phase 4.3. Keeping them was a
      // trap -- LITELLM_TOOLS_ENABLED=false read as "tools off" while the full tool
      // array was still sent. Per-model routing is OPENAI_AGENTS_LITELLM_NATIVE_MODELS.
    };
  },
  get kestra() {
    return {
      baseUrl: process.env.KESTRA_BASE_URL?.trim() || 'http://localhost:8080',
      apiKey:  process.env.KESTRA_API_KEY?.trim()  || '',
    };
  },
  get approvals() {
    return {
      waitMs:           parseInt(process.env.APPROVAL_WAIT_MS ?? '300000', 10),
      autoAllow:        (process.env.APPROVAL_AUTO_ALLOW ?? '').split(',').map(s => s.trim()).filter(Boolean),
      defaultOnTimeout: (process.env.APPROVAL_DEFAULT_ON_TIMEOUT ?? 'deny') as 'deny' | 'allow',
    };
  },
  get inngest() {
    // Durable job queue (self-hosted Inngest at a public URL — see the plan at
    // docs/superpowers/plans/2026-06-03-inngest-integration.md).
    //   INNGEST_ENABLED: 'false' = legacy SQLite queue | 'dual' = SQLite + Inngest
    //   events (Phase 1 verification) | 'true' = Inngest-only (Phase 2).
    // eventKey/signingKey come from process.env, populated at boot from Infisical
    // (INGEST_EVENT_KEY / INGEST_SIGNING_KEY) via the broker SECRET_REGISTRY; the
    // Inngest SDK reads them lazily at send/serve time.
    const flag = (process.env.INNGEST_ENABLED ?? 'false').trim().toLowerCase();
    return {
      enabled:    flag === 'true',
      dualWrite:  flag === 'dual' || flag === 'true',
      baseUrl:    process.env.INNGEST_BASE_URL?.trim()    || 'https://inngest.neurolearninglabs.com',
      eventKey:   process.env.INNGEST_EVENT_KEY?.trim()   || '',
      signingKey: process.env.INNGEST_SIGNING_KEY?.trim() || '',
      serveUrl:   process.env.INNGEST_SERVE_URL?.trim()   || 'https://neuroclaw.neurolearninglabs.com/api/inngest',
    };
  },
  get claudeInteractive() {
    // Opt-in interactive-REPL path: drives a real `claude` session in tmux so
    // billing draws from the normal subscription pool, not the post-2026-06-15
    // metered Agent SDK credit pool. Additive — the Agent SDK path (claude-cli.ts)
    // is unchanged. See docs/superpowers/specs/2026-06-03-claude-interactive-pty-design.md
    return {
      enabled:        process.env.CLAUDE_INTERACTIVE_ENABLED === 'true',
      runUser:        process.env.CLAUDE_INTERACTIVE_RUN_USER?.trim() || '',
      idleReapMin:    parseInt(process.env.CLAUDE_INTERACTIVE_IDLE_REAP_MIN    ?? '10',      10),
      turnTimeoutMs:  parseInt(process.env.CLAUDE_INTERACTIVE_TURN_TIMEOUT_MS  ?? '600000',  10),
      maxSessionMs:   parseInt(process.env.CLAUDE_INTERACTIVE_MAX_SESSION_MS   ?? '3600000', 10),
    };
  },
  get update() {
    // GitHub self-update (spec 2026-07-15-github-self-update). Ships DORMANT:
    // UPDATE_ENABLED defaults false. remote/branch are trust-pinned from env —
    // request bodies can never redirect the update at an arbitrary repo (C8).
    return {
      enabled:           process.env.UPDATE_ENABLED === 'true',
      remote:            process.env.UPDATE_REMOTE?.trim() || 'origin',
      branch:            process.env.UPDATE_BRANCH?.trim() || 'main',
      canaryMaxAttempts: parseInt(process.env.UPDATE_CANARY_MAX_ATTEMPTS ?? '2', 10),
      rollbackKeep:      parseInt(process.env.UPDATE_ROLLBACK_KEEP ?? '5', 10),
    };
  },
  get ncGit() {
    // Main-checkout coordination lock (spec 2026-07-16-main-checkout-coordination-lock).
    // Shadow-first: NC_GIT_ENFORCE defaults to 0 (log-only) so real worktree
    // traffic can bake before flipping to hard-block.
    return {
      repoRoot:       process.env.NC_GIT_REPO_ROOT?.trim() || '/home/neuroclaw-v1',
      enforce:        process.env.NC_GIT_ENFORCE === '1' || process.env.NC_GIT_ENFORCE?.toLowerCase() === 'true',
      lockDisabled:   process.env.NC_GIT_LOCK_DISABLED === '1' || process.env.NC_GIT_LOCK_DISABLED?.toLowerCase() === 'true',
      unsafe:         process.env.NC_GIT_UNSAFE === '1' || process.env.NC_GIT_UNSAFE?.toLowerCase() === 'true',
      lockWaitSeconds: parseInt(process.env.LOCK_WAIT_S ?? '60', 10),
    };
  },
  get studio() {
    // Studio Gen tab cost estimation + server-side spend circuit breaker.
    // Grayfia's thresholds (per-user burst 6 calls / 5 min, concurrency 2,
    // daily $8 USD-equivalent, global daily $40 USD-equivalent).
    const costMap: Record<string, number> = {
      // VoidAI image models (per-image USD estimate).
      'voidai_image':                        0.018,
      'voidai_image/gemini-3.1-flash-image': 0.018,
      'voidai_image/gemini-3-pro-image':     0.20,
      'voidai_gpt_image':                    0.15,
      'voidai_gpt_image/gpt-image-2':        0.15,
      // Abacus image models (gated out of launch providers, but priced for cap math).
      'abacus_image':                        0.03,
      'abacus_image/flux_pro':               0.03,
      'abacus_image/flux_pro_ultra':         0.06,
      // Pollinations is free-tier / ad-supported; nominal cost for cap math.
      'pollinations':                        0.00,
      // OpenArt is subscription-credit (no per-call USD); rough flat estimate so
      // the org/session USD ledger + call-count throttle still engage.
      'openart_image':                       0.02,
      // Notebook verbatim re-parse (DocuFlow + signed URL) — priced to throttle
      // the expensive exact tier without blocking the cheap parsed tier.
      'notebook_get_source_text':            0.05,
    };
    // Allow operator overrides as JSON: STUDIO_COST_MAP='{"voidai_image":0.04}'
    try {
      const override = process.env.STUDIO_COST_MAP?.trim();
      if (override) {
        const parsed = JSON.parse(override);
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number') costMap[k] = v;
        }
      }
    } catch { /* ignore malformed env */ }
    return {
      costMap,
      spendBreaker: {
        enabled:        (process.env.STUDIO_BREAKER_ENABLED ?? 'true').toLowerCase() !== 'false',
        // Grayfia: 5 minute rolling burst window.
        burstWindowMs:  parseInt(process.env.STUDIO_BREAKER_BURST_WINDOW_MS ?? '300000', 10),
        // Max concurrent in-flight image generations per user/session.
        maxConcurrent:  parseInt(process.env.STUDIO_BREAKER_MAX_CONCURRENT ?? '2', 10),
        // Grayfia: 6 calls per 5 minutes.
        burstMaxCalls:  parseInt(process.env.STUDIO_BREAKER_BURST_MAX_CALLS ?? '6', 10),
        // Secondary hard cap: max calls per calendar day per user/session.
        dailyMaxCalls:  parseInt(process.env.STUDIO_BREAKER_DAILY_MAX_CALLS ?? '200', 10),
        // Grayfia: $25 USD-equivalent per user per day.
        dailyMaxUsd:    parseFloat(process.env.STUDIO_BREAKER_DAILY_MAX_USD ?? '25.00'),
        // Grayfia: $20 USD-equivalent org-wide daily ceiling.
        globalDailyMaxUsd: parseFloat(process.env.STUDIO_BREAKER_GLOBAL_DAILY_MAX_USD ?? '20.00'),
        // Soft-warning threshold (internal alert) before org ceiling is hit.
        orgWarnUsd:     parseFloat(process.env.STUDIO_BREAKER_ORG_WARN_USD ?? '32.00'),
      },
    };
  },
};
