/**
 * memory-defense-store.ts — the MemoryStore decorator that puts the Phase 1
 * scanner on the write path. Spec: spec-memory-defense.md v2.1 §1.2, §1.4, §1.6.
 *
 * WHY A STORE DECORATOR AND NOT A SERVICE HOOK: the original plan scanned inside
 * `indexMemory()` in memory-service.ts, on the claim that it was the single
 * chokepoint. It is not. `updateMemory` is a second content-write path — it
 * rewrites `title`/`summary` — and it has no service-level wrapper at all: every
 * caller takes a store and calls the method directly (context-compactor.ts:645,
 * broker/memoryDecorrupt.ts:121, dream-cycle ×3). A service hook could not have
 * reached it. `getMemoryStore()` is the only way to obtain a store (both adapter
 * modules are imported nowhere else outside tests), so decorating there covers
 * both methods, both backends, and every consumer with one insertion.
 */

import type { MemoryStore } from './memory-store';
import type { MemoryIndexInput, MemoryIndexRow } from './memory-service';
import { scanAndRedact, type DefenseHit } from './memory-defense';
import { logHive } from '../system/hive-mind';

/**
 * ENFORCEMENT 1 of 3 — compile-time exhaustiveness (§1.2).
 *
 * Every member of `MemoryStore` is classified here as either a content write
 * (text an agent authored lands in a column) or not. `satisfies` makes this
 * total: add a method to the interface and `tsc` fails until it is classified.
 * A CI job can be skipped; this cannot be forgotten.
 *
 * This deliberately covers reads too. Classifying a new read as 'other' is one
 * line of noise, and it is the price of the check being total rather than
 * relying on someone correctly guessing that their new method mutates text.
 */
const METHOD_CLASS = {
  // ── content writes — MUST be scanned ──
  indexMemory:                'content-write',
  updateMemory:               'content-write',
  // ── mutating, but no agent-authored text ──
  deleteMemory:               'other',
  touchMemoryAccess:          'other',
  detachSession:              'other',
  // Entities/relationships are extracted labels, not free text, and land in
  // sibling tables. Out of Phase 1 scope — named here so the omission is a
  // decision on the record rather than an oversight.
  attachMemoryGraph:          'other',
  // ── vault integrity P0 (2026-10-25) — mutating, no agent-authored text ──
  // `reinforceMemory` writes an integer and a timestamp. `linkSupersede` writes
  // two foreign keys. `markDegraded` writes a type plus a `degraded_reason`
  // string that the weekly audit GENERATES from a failed source check — it is
  // machine-composed from a config key or file path, never agent prose, so
  // there is no credential or PII surface for the scanner to protect. If a
  // future change ever lets a caller supply that reason text, this entry must
  // move up to 'content-write'.
  reinforceMemory:            'other',
  linkSupersede:              'other',
  markDegraded:               'other',
  // Cognition-worker dedup resolution: writes an id JSON array — no prose.
  linkRelatedClaims:          'other',
  // ── reads ──
  getMemoryIndexById:         'other',
  searchMemoryIndex:          'other',
  listEmbeddedMemoryIndex:    'other',
  listMemoryIndex:            'other',
  matchByVector:              'other',
  listSupersededIds:          'other',
  listIntegrityAuditRows:     'other',
  findDuplicateId:            'other',
  getStats:                   'other',
  countByType:                'other',
  findMemoriesByEntity:       'other',
  findRelationshipsForEntity: 'other',
  topEntities:                'other',
} as const satisfies Record<keyof MemoryStore, 'content-write' | 'other'>;

/** The frozen list the other two enforcement points check against. */
export const CONTENT_WRITE_METHODS = Object.freeze(
  (Object.keys(METHOD_CLASS) as Array<keyof MemoryStore>)
    .filter((k) => METHOD_CLASS[k] === 'content-write')
    .sort(),
);

/* ---------------------------------------------------------------- telemetry */

export interface DefenseEvent {
  summary: string;
  agentId?: string;
  metadata: Record<string, unknown>;
}

/**
 * Build the hive payload for one hit. Split out from the emit so a test can
 * assert the exact payload — specifically that it carries the pattern id and
 * fingerprint and does NOT carry the matched plaintext — without needing a DB.
 *
 * The plaintext is never available here by construction: `DefenseHit` carries
 * only the HMAC fingerprint, length, and offset. That is the invariant, and it
 * is enforced by the type rather than by remembering not to log the span.
 */
export function buildDefenseEvent(
  h: DefenseHit, memoryId: string | null, agentId?: string | null,
): DefenseEvent {
  return {
    summary: `memory-defense: ${h.pattern} (${h.class}/${h.action}) in ${h.field}`,
    agentId: agentId ?? undefined,
    metadata: {
      pattern: h.pattern, class: h.class, action: h.action,
      memory_id: memoryId,
      fingerprint: h.fingerprint,   // HMAC of the span — never the plaintext
      match_len: h.matchLen, field: h.field, offset: h.offset,
      // Present only for patterns with a classifyCapture hook (today:
      // db_uri_with_password). The §1.8 reviewer reads this to measure a
      // rule's placeholder-FP rate — and to spot a classifier suppressing
      // something real — before enforce mode is enabled.
      capture_class: h.captureClass,
    },
  };
}

/**
 * Where defense events go. Injectable for exactly one reason: the test suite.
 *
 * Until this seam existed, every suite run that exercised the scanner wrote its
 * synthetic hits into the LIVE hive via logHive — 534 rows over five weeks
 * (2026-10-21 → 11-29), all one fingerprint (the fixture key under the test
 * salt), which buried the pattern's real signal-to-noise at 0/535 and made a
 * genuine leak indistinguishable from test traffic. Guarding at the recorder
 * (logHive) was rejected: the recorder cannot tell a test hit from a real one,
 * and any heuristic there (env sniffing, pattern blocklists) would sit on the
 * production telemetry path. The seam belongs at the emitter, where the caller
 * knows whether its hits are real.
 *
 * This is the ONLY sink seam — the memory_id plumbing tests capture through it
 * too (a capturing sink replaces the hive sink until the prior sink is restored).
 */
export type DefenseTelemetrySink = (ev: DefenseEvent) => void;

/**
 * Belt-and-braces: refuse to write to the live hive from inside a test process.
 *
 * This is NOT the rejected "guard at the recorder" design — that would have put
 * env sniffing inside logHive, on the production telemetry path for every
 * caller. This guard sits at the *emitter*, so its blast radius is this sink
 * only, and in production `NODE_TEST_CONTEXT` is never set (node:test sets it
 * in every test child process), making it a single env read and a no-op.
 *
 * It exists because sink injection is developer discipline, and discipline
 * failed: a teardown restoring the wrong value silently re-armed this writer
 * mid-file and leaked 234 fixture rows into five weeks of calibration data.
 * The seam is still the primary mechanism; this is the floor under it.
 */
function inTestProcess(): boolean {
  return Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';
}

let warnedTestWrite = false;

function hiveSink(ev: DefenseEvent): void {
  if (inTestProcess()) {
    if (!warnedTestWrite) {
      warnedTestWrite = true;
      console.error(
        'memory-defense: BLOCKED a telemetry write to the live hive from a test ' +
        'process — a test exercised a scan path without injecting a sink. ' +
        'Inject one via setDefenseTelemetrySink and restore the PREVIOUS sink ' +
        '(never null) in teardown.',
      );
    }
    return;
  }
  logHive('memory_redacted', ev.summary, ev.agentId, ev.metadata);
}

let telemetrySink: DefenseTelemetrySink = hiveSink;

/** The sink currently installed. Capture this before overriding it. */
export function getDefenseTelemetrySink(): DefenseTelemetrySink {
  return telemetrySink;
}

/**
 * Replace the telemetry sink and return the one it displaced, so callers can
 * restore exactly what they found:
 *
 *   const prev = setDefenseTelemetrySink(capture);
 *   try { ... } finally { setDefenseTelemetrySink(prev); }
 *
 * Passing `null` restores the LIVE hive sink — it does not disable telemetry.
 * That is almost never what a test wants: in a file with a module-level
 * capturing sink, `null` in one teardown re-arms the live writer for every
 * test that follows it. Restore the captured sink instead.
 * Production code must never call this.
 */
export function setDefenseTelemetrySink(
  sink: DefenseTelemetrySink | null,
): DefenseTelemetrySink {
  const prev = telemetrySink;
  telemetrySink = sink ?? hiveSink;
  return prev;
}

function reportHits(hits: DefenseHit[], memoryId: string | null, agentId?: string | null): void {
  // One event per hit: §1.8's rollout gate ranks by (pattern, distinct
  // fingerprint), so collapsing hits into one row would destroy the count it
  // reads to tell a recurring false positive from a real leak.
  for (const h of hits) {
    const ev = buildDefenseEvent(h, memoryId, agentId);
    try {
      telemetrySink(ev);
    } catch (err) {
      // Telemetry must never be the reason a redaction does not happen — the
      // redaction has already been applied to the text we are returning.
      console.warn(`memory-defense: hive log failed for ${h.pattern}: ${String(err)}`);
    }
  }
}

/* ------------------------------------------------------------------ scanners */

/**
 * Scans `title`, `summary`, and each `tags[]` entry (§1.4). `type` and the
 * numeric/id fields are never scanned.
 */
export interface IndexScan {
  out: MemoryIndexInput;
  hits: DefenseHit[];
}

/**
 * Scan WITHOUT reporting. The decorator reports post-insert so the event can
 * carry the real row id — with enforcement live, an event that cannot name its
 * row is unauditable (Nightwing, 2026-11-29: every logged event had
 * memory_id NULL because the insert path reported pre-insert).
 */
export function scanIndexInputDetailed(input: MemoryIndexInput): IndexScan {
  const hits: DefenseHit[] = [];
  const out: MemoryIndexInput = { ...input };

  const title = scanAndRedact(input.title ?? '', 'title');
  out.title = title.text;
  hits.push(...title.hits);

  if (input.summary !== undefined) {
    const summary = scanAndRedact(input.summary, 'summary');
    out.summary = summary.text;
    hits.push(...summary.hits);
  }

  if (input.tags !== undefined) {
    out.tags = input.tags.map((t, i) => {
      const r = scanAndRedact(t, `tags[${i}]`);
      hits.push(...r.hits);
      return r.text;
    });
  }

  return { out, hits };
}


type UpdatePatch = Parameters<MemoryStore['updateMemory']>[1];

/**
 * ABSENT-FIELD SEMANTICS (§1.4, Jibril). The patch is a `Partial<…>`, and an
 * absent key means "do not touch that column". Scan `title`/`summary` ONLY when
 * the key is present — never synthesise one, never default to `''`. Writing
 * `summary: ''` back for an absent key would blank the column on every
 * `{ type }`-only patch from dream-cycle.
 *
 * There is no `tags` field on this path; do not scan for one.
 */
export function scanUpdatePatch(id: string, patch: UpdatePatch): UpdatePatch {
  const hits: DefenseHit[] = [];
  const out: UpdatePatch = { ...patch };

  // `typeof === 'string'` rather than `!== undefined`: `summary` is
  // `string | null` on the row, and an explicit `null` means "clear this
  // column". There is nothing to scan in a clear, and passing null to the
  // scanner would coerce it into the text path.
  if ('title' in patch && typeof patch.title === 'string') {
    const r = scanAndRedact(patch.title, 'title');
    out.title = r.text;
    hits.push(...r.hits);
  }
  if ('summary' in patch && typeof patch.summary === 'string') {
    const r = scanAndRedact(patch.summary, 'summary');
    out.summary = r.text;
    hits.push(...r.hits);
  }

  reportHits(hits, id);
  return out;
}

/* ----------------------------------------------------------------- decorator */

/**
 * Wrap a raw store so both content-write methods run through the scanner.
 *
 * ENFORCEMENT 2 of 3 — wrap-time assertion (§1.2). Throws at construction if the
 * set of methods this decorator actually overrides diverges from the frozen
 * list. Catches implementation drift that the type check cannot see: a method
 * classified as 'content-write' above but never wired in here would otherwise
 * pass `tsc` and silently write unscanned text.
 */
export function withMemoryDefense(
  base: MemoryStore,
  /**
   * The frozen list the wired key set is checked against. Injectable ONLY so a
   * test can force a divergence and assert the throw. Without this seam the
   * enforcement-2 test cannot construct the failure it claims to guard, and
   * stays green even when the assertion below is deleted outright — A.S.A.G.I
   * proved exactly that by removing the throw and watching the old test pass.
   * Production callers must never pass this.
   */
  expectedMethods: readonly string[] = CONTENT_WRITE_METHODS,
): MemoryStore {
  // `async` deliberately, even though the scanner is synchronous. The scanner
  // THROWS on a credential-arm fault (fail-closed), and a method whose declared
  // type is `Promise<T>` must never throw synchronously — a caller using
  // `.catch()` instead of `try/catch` around `await` would get an uncaught
  // exception rather than a handled rejection. No current caller does that, but
  // this is a security control refusing a write: the refusal has to be
  // catchable the way the signature says it is.
  const overrides = {
    indexMemory:  async (input: MemoryIndexInput): Promise<MemoryIndexRow> => {
      const { out, hits } = scanIndexInputDetailed(input);
      const row = await base.indexMemory(out);
      // Report AFTER the insert so the event carries the real row id. A failed
      // insert reports nothing — correct: no redacted content landed. Telemetry
      // still cannot block anything; reportHits swallows sink faults.
      reportHits(hits, row?.id ?? null, input.agent_id);
      return row;
    },
    updateMemory: async (id: string, patch: UpdatePatch): Promise<void> =>
      base.updateMemory(id, scanUpdatePatch(id, patch)),
  };

  const wired = Object.keys(overrides).sort();
  const expected = [...expectedMethods].sort();
  if (wired.length !== expected.length || wired.some((k, i) => k !== expected[i])) {
    throw new Error(
      'memory-defense: decorator key set diverged from CONTENT_WRITE_METHODS — ' +
      `wired [${wired.join(', ')}], expected [${expected.join(', ')}]. ` +
      'A content-write method is classified but not scanned.',
    );
  }

  return { ...base, ...overrides };
}

/**
 * Validate memory-defense config at STARTUP rather than at first write.
 *
 * `getMemoryStore()` already refuses to build a guarded store without a salt,
 * but it is lazy — on a quiet instance the first memory write can be hours
 * after boot, and A.S.A.G.I traced what a persistent credential-arm fault
 * actually looks like downstream: not an outage. Every consumer catches and
 * degrades (session-archiver stops advancing its watermark, memory-pipeline
 * routes to the DLQ, dream-cycle's writes stop counting), so a bad salt deploy
 * presents as memory capture silently going dark, with warn-level logs as the
 * only trace. No 500s, no crash loop, nothing anyone would notice for a day.
 *
 * Hence: fail at boot, where a human is watching. Called from both entry
 * points AFTER broker secret resolution, so a broker-held salt still counts.
 */
export async function assertMemoryDefenseStartup(): Promise<void> {
  const { config } = await import('../config');
  const { assertSalt } = await import('./memory-defense');
  assertSalt({
    enabled:    config.memory.defenseEnabled,
    dryRun:     config.memory.defenseDryRun,
    aggressive: config.memory.defenseAggressive,
    salt:       config.memory.defenseSalt,
  });
}
