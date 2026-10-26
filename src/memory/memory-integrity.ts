/**
 * memory-integrity.ts — the pure decision logic behind the Memory Vault
 * Integrity P0 guards. Spec: docs/specs/2026-10-25-memory-vault-integrity-p0.md
 *
 * This module is deliberately side-effect-free except for two cached filesystem
 * reads (`.env` parse, repo-root resolution). Everything here is a pure function
 * of its arguments so the thresholds and heuristics can be unit-tested and
 * CALIBRATED without a database, an embedding provider, or a store.
 *
 * The store-level wiring lives in memory-integrity-store.ts. Keeping the two
 * apart is what makes threshold calibration possible at all: the calibration
 * harness replays the dream-cycle Jaccard corpus through `claimCore` +
 * `classifySimilarity` with zero I/O.
 *
 * WHY `summary` AND NOT `content`: `memory_index` has no `content` column on
 * either backend (sqlite src/db.ts:369-383, supabase sql/mem-schema.sql:26-41).
 * `ExtractedMemory.content` exists only in memory for the duration of one
 * extraction and is never persisted, so a claim identity derived from it could
 * never be recomputed for an existing row — which is precisely what dedup needs
 * to do. `summary` is what is persisted AND what is embedded
 * (memory-store-sqlite.ts:47, memory-store-supabase.ts:131), so it is the only
 * honest claim identity available.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, normalize, isAbsolute } from 'node:path';

/* ------------------------------------------------------------- claim identity */

/**
 * Reduce a summary to its CLAIM CORE — the part that carries the assertion,
 * with the incidental specifics that vary between retellings of the same
 * confabulation flattened out.
 *
 * Numbers and dates are replaced rather than deleted. Deleting them would make
 * "retry 3 times" and "retry times" collapse to the same token stream as
 * "retry"; replacing them with a placeholder keeps the SHAPE of the claim
 * ("retry N times") distinct from a claim that never had a number at all, while
 * still letting "retry 3 times" and "retry 5 times" match as one claim — which
 * is the behaviour we want, because a confabulation fleet mutates exactly those
 * digits as it replicates. The 18 slider rows differed mostly in their numbers.
 *
 * Order matters: dates MUST be matched before bare numbers, or `\b\d+\b` eats
 * `2026` out of `2026-10-25` first and the date pattern can never fire.
 */
export function claimCore(summary: string): string {
  return (summary ?? '')
    .toLowerCase()
    .replace(/\b(19|20)\d{2}-\d{2}-\d{2}\b/g, ' D ')     // dates FIRST (see above)
    .replace(/\b\d+(?:\.\d+)?\b/g, ' N ')                // then bare numbers
    .replace(/\s+/g, ' ')
    .trim();
}

/* ------------------------------------------------------- similarity decisions */

export interface DedupThresholds {
  /** >= this → the claim already exists; reinforce instead of inserting. */
  high: number;
  /** >= this (and < high) → related but distinct; insert WITH a claim link. */
  link: number;
}

export const DEFAULT_DEDUP_THRESHOLDS: DedupThresholds = { high: 0.92, link: 0.80 };

export type SimilarityClass = 'replication' | 'related' | 'distinct';

/**
 * Bucket one cosine similarity. Split out from the guard so the calibration
 * pass can sweep thresholds over a labelled corpus without touching a store.
 *
 * NaN-safe: an unparseable similarity classifies as 'distinct' (insert), never
 * as 'replication'. A guard that silently SUPPRESSES writes when its input is
 * malformed would present as memory capture going dark — the exact failure mode
 * this codebase has already paid for once (see memory-defense-store.ts:236).
 * Fail-open is the correct posture for a dedup guard; fail-closed is not.
 */
export function classifySimilarity(
  similarity: number,
  thresholds: DedupThresholds = DEFAULT_DEDUP_THRESHOLDS,
): SimilarityClass {
  if (!Number.isFinite(similarity)) return 'distinct';
  if (similarity >= thresholds.high) return 'replication';
  if (similarity >= thresholds.link) return 'related';
  return 'distinct';
}

/* ------------------------------------------------------- novelty (3-gram) */

function tokens(text: string): string[] {
  return claimCore(text).split(' ').filter(Boolean);
}

/** Token 3-grams. Returns a set; short inputs degrade to their own token set. */
export function trigrams(text: string): Set<string> {
  const t = tokens(text);
  if (t.length < 3) return new Set(t);
  const out = new Set<string>();
  for (let i = 0; i <= t.length - 3; i++) out.add(`${t[i]} ${t[i + 1]} ${t[i + 2]}`);
  return out;
}

/**
 * Fraction of `candidate`'s 3-grams that do NOT appear in `existing`.
 *
 * Used for the `insight`/`semantic` branch of the replication guard: an
 * already-decaying row is a weaker reason to suppress a write than an immortal
 * `procedural` one, so a near-duplicate that genuinely adds information is
 * allowed through. Empty candidate → 0 (nothing novel), which routes to
 * reinforcement rather than to an insert of nothing.
 */
export function novelTrigramRatio(candidate: string, existing: string): number {
  const c = trigrams(candidate);
  if (c.size === 0) return 0;
  const e = trigrams(existing);
  let novel = 0;
  for (const g of c) if (!e.has(g)) novel++;
  return novel / c.size;
}

export const NOVEL_TRIGRAM_MIN = 0.40;

/* ------------------------------------------------- verifiability (Type Guard) */

/**
 * Heuristic 1 — lexical. Does this claim talk about system
 * architecture/config/tuning at all? Only claims that DO are subject to the
 * verifiable-source requirement; a claim like "the user prefers concise
 * answers" is a legitimate immortal `preference` and must pass untouched.
 *
 * Word-boundary matched, so "flagship" does not trip "flag" and "scheming"
 * does not trip "schema".
 */
export const ARCHITECTURE_TERMS = Object.freeze([
  'slider', 'setting', 'config', 'flag', 'env', 'table', 'column', 'route',
  'endpoint', 'branch', 'module', 'worker', 'schema', 'migration',
] as const);

const ARCH_RE = new RegExp(`\\b(?:${ARCHITECTURE_TERMS.join('|')})s?\\b`, 'i');

export function mentionsArchitecture(text: string): boolean {
  return ARCH_RE.test(text ?? '');
}

/**
 * Heuristic 2 (negative identifier grep) is DROPPED from v1 — review finding 5.
 * Recorded here as a named constant rather than a comment so the follow-up is
 * greppable and the omission stays a decision on the record.
 *
 * Shipping it requires ripgrep scoped to `git ls-files` (src/, docs/specs/,
 * .env) plus a 24h identifier->result cache, MEASURED. Unscoped recursive grep
 * over a 1,445-file checkout, up to 20 times per candidate, on the write hot
 * path, is not "cheap" without those guarantees.
 */
export const HEURISTIC_2_ENABLED = false as const;

export type SourceKind = 'config_key' | 'code_path' | 'commit_sha';

export interface SourceRef { kind: SourceKind; value: string }

/**
 * Hard cap on extractions per candidate (spec efficiency bound: "<=20 regex
 * extractions per candidate, zero subprocess spawns").
 */
export const MAX_SOURCE_REFS = 20;

/** Bound the scan window so a pathological summary cannot burn CPU on regex. */
const MAX_SCAN_CHARS = 8_000;

/**
 * Only these prefixes are accepted as repo-relative code paths. An allow-list,
 * not a deny-list: a claim is attacker-influenced text, and `existsSync` on an
 * arbitrary string would happily "verify" `/etc/passwd` or `../../../secrets`
 * and stamp a confabulated claim as sourced — turning the Type Guard into a
 * laundering mechanism for exactly what it exists to catch.
 */
const PATH_PREFIXES = Object.freeze(['src/', 'docs/', 'scripts/', 'sql/', 'tests/', 'migrations/', 'bin/']);

const CONFIG_KEY_RE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+){1,})\s*=/g;
const CODE_PATH_RE  = /\b((?:src|docs|scripts|sql|tests|migrations|bin)\/[A-Za-z0-9_./-]+)/g;
const COMMIT_SHA_RE = /\b([0-9a-f]{7,40})\b/g;

/**
 * Pull candidate source references out of a claim. Extraction only — nothing
 * here touches the filesystem; `verifySource` does that separately so the
 * parsing half stays pure and testable.
 */
export function extractSourceRefs(text: string): SourceRef[] {
  const scan = (text ?? '').slice(0, MAX_SCAN_CHARS);
  const refs: SourceRef[] = [];
  const seen = new Set<string>();

  const push = (kind: SourceKind, value: string): void => {
    const key = `${kind}:${value}`;
    if (seen.has(key) || refs.length >= MAX_SOURCE_REFS) return;
    seen.add(key);
    refs.push({ kind, value });
  };

  for (const m of scan.matchAll(CONFIG_KEY_RE)) push('config_key', m[1]);
  for (const m of scan.matchAll(CODE_PATH_RE))  push('code_path', m[1]);
  // A bare hex run is the weakest signal of the three and the most likely to
  // collide with a hash, an id, or a colour — extracted last so that when the
  // MAX_SOURCE_REFS cap bites, it is the SHAs that get dropped and never a
  // config key or a path.
  for (const m of scan.matchAll(COMMIT_SHA_RE)) push('commit_sha', m[1]);

  return refs;
}

/* ---- repo + .env resolution (cached; the only I/O in this module) ---- */

let _repoRoot: string | null = null;

/**
 * Repo root. `__dirname` is `<root>/src/memory` under tsx and
 * `<root>/dist/memory` after a build, so `../..` resolves correctly in both.
 */
export function repoRoot(): string {
  if (_repoRoot === null) _repoRoot = join(__dirname, '..', '..');
  return _repoRoot;
}

let _envKeys: Set<string> | null = null;

/**
 * Keys present in the process environment OR declared in `.env`.
 *
 * `.env` is read, not just `process.env`, because a claim about a config key is
 * verifiable when the key EXISTS as a knob — whether or not this particular
 * process has it set. Parsed once and cached: this runs on the memory write
 * path, and re-reading the file per write would be a real cost for a file that
 * changes at deploy time.
 */
export function knownConfigKeys(): Set<string> {
  if (_envKeys) return _envKeys;
  const keys = new Set<string>(Object.keys(process.env));
  for (const file of ['.env', '.env.example']) {
    try {
      const raw = readFileSync(join(repoRoot(), file), 'utf8');
      for (const line of raw.split('\n')) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
        if (m) keys.add(m[1]);
      }
    } catch { /* absent .env is normal (CI, fresh clone) — process.env still counts */ }
  }
  _envKeys = keys;
  return keys;
}

/** Test seam: drop the cached `.env`/root resolution. */
export function resetIntegrityCaches(): void { _repoRoot = null; _envKeys = null; }

/**
 * Is a repo-relative path safe to probe? Rejects absolute paths, anything that
 * normalises outside the repo, and anything not under an allow-listed prefix.
 */
export function isSafeRepoPath(p: string): boolean {
  if (!p || isAbsolute(p) || p.includes('\0')) return false;
  const norm = normalize(p);
  if (norm.startsWith('..') || norm.includes(`..${'/'}`)) return false;
  return PATH_PREFIXES.some((pre) => norm.startsWith(pre));
}

/**
 * Does this reference actually resolve against the live system?
 *
 * ZERO SUBPROCESS SPAWNS, per the spec's efficiency bound. That bound is what
 * rules commit-SHA verification out of v1: confirming a SHA requires
 * `git cat-file`, and route/RPC-name verification requires a grep. Both are
 * deferred to the same follow-up that carries Heuristic 2 (ripgrep scoped to
 * `git ls-files` + a 24h cache). A SHA is therefore EXTRACTED and recorded but
 * does not by itself satisfy the gate — stated explicitly rather than left as a
 * silently-always-false branch someone later reads as a bug.
 */
export function verifySource(ref: SourceRef): boolean {
  switch (ref.kind) {
    case 'config_key': return knownConfigKeys().has(ref.value);
    case 'code_path':  return isSafeRepoPath(ref.value) && existsSync(join(repoRoot(), ref.value));
    case 'commit_sha': return false;   // v1: needs a git spawn — see doc comment
  }
}

export interface VerifiabilityVerdict {
  /** Did the claim reference anything architectural at all? */
  architectural: boolean;
  /** The first reference that resolved, if any. */
  verifiedSource: SourceRef | null;
  /** Everything extracted, verified or not — useful for the audit log. */
  refs: SourceRef[];
}

/** Run Heuristic 1 + source resolution over a candidate's text. */
export function assessVerifiability(text: string): VerifiabilityVerdict {
  const refs = extractSourceRefs(text);
  let verified: SourceRef | null = null;
  for (const r of refs) {
    if (verifySource(r)) { verified = r; break; }
  }

  // Architectural if the PROSE says so (Heuristic 1) **or** if the claim names
  // a config key or a code path at all.
  //
  // The second clause closes a hole the lexical heuristic alone leaves wide
  // open. "Set LITEROUTER_SLIDER_WEIGHT=5 for best throughput" contains no
  // architecture TERM — `\bslider\b` does not match inside the identifier
  // `LITEROUTER_SLIDER_WEIGHT` — so Heuristic 1 scores it non-architectural,
  // the gate never engages, and a fabricated config key walks straight into the
  // decay-exempt tier. A claim that names a `KEY=value` or a `src/...` path IS
  // a config/architecture claim by definition; whether it SURVIVES the gate
  // still depends entirely on whether that reference resolves.
  //
  // Commit SHAs are excluded from this clause: a bare hex run is the weakest
  // signal and collides with hashes, ids and colours, so letting one flip a
  // claim into the gate would downgrade rows on a coincidence.
  const namesSystemObject = refs.some((r) => r.kind === 'config_key' || r.kind === 'code_path');

  return {
    architectural: mentionsArchitecture(text) || namesSystemObject,
    verifiedSource: verified,
    refs,
  };
}

/* ----------------------------------------------------------- the Type Guard */

/** Types that never decay, and therefore carry the burden of verifiability. */
export const IMMORTAL_TYPES = Object.freeze(['procedural', 'preference'] as const);

export function isImmortalType(type: string): boolean {
  return (IMMORTAL_TYPES as readonly string[]).includes(type);
}

export interface TypeGuardResult {
  type: string;
  verifiedSource: string | null;
  unverifiedArchitectureClaim: boolean;
  /** Non-null when the type was changed, for logging. */
  downgradedFrom: string | null;
}

/**
 * Gate decay-exemption on VERIFIABILITY, not on truth (Design Decision 1).
 *
 * We cannot mechanically prove a claim true. We can prove it checkable. An
 * unverifiable architecture claim is typed `insight` and begins decaying, so an
 * error can no longer hide inside the decay exemption forever. A claim that
 * names nothing architectural is untouched — "the user prefers short answers"
 * is a legitimate immortal `preference` and must stay one.
 */
export function applyTypeGuard(type: string, title: string, summary: string): TypeGuardResult {
  const text = `${title ?? ''}\n${summary ?? ''}`;
  const v = assessVerifiability(text);

  // Stamp a resolved source whenever we found one — INDEPENDENT of the gate and
  // of the row's type. The stamp and the gate answer different questions: the
  // gate asks "may this claim be immortal", the stamp records "here is what
  // this claim can be re-checked against". Only rows carrying a stamp are
  // re-confirmable by the weekly audit (change 4), so discarding a source we
  // already resolved — which an earlier version of this function did on the
  // non-architectural branch — would quietly make those rows permanently
  // un-auditable while looking entirely correct.
  const stamp = v.verifiedSource ? `${v.verifiedSource.kind}:${v.verifiedSource.value}` : null;

  // The gate protects ONE thing: entry into the decay-exempt tier. Types that
  // already decay need no protection, and a claim that references nothing
  // architectural is not what this guard is for — "the user prefers concise
  // answers" is a legitimate immortal preference.
  const gated = isImmortalType(type) && v.architectural && !v.verifiedSource;
  if (!gated) {
    return { type, verifiedSource: stamp, unverifiedArchitectureClaim: false, downgradedFrom: null };
  }

  return {
    type: 'insight',
    verifiedSource: null,
    unverifiedArchitectureClaim: true,
    downgradedFrom: type,
  };
}

/* --------------------------------------------------- tolerant row field reads */

/**
 * `related_claim_ids` is `text[]` on supabase and a JSON string on sqlite (no
 * array type). Normalising at every read site would mean mapping every sqlite
 * row, which today are returned straight from `SELECT *`. One tolerant reader
 * here is a far smaller blast radius than a row-mapper on the sqlite adapter.
 */
export function normalizeClaimIds(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  if (typeof v === 'string' && v.trim()) {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; }
  }
  return [];
}

/** sqlite has no boolean: 0/1 INTEGER. supabase returns a real boolean. */
export function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

/**
 * Is this row superseded? Centralised so the retriever, the dedup guard and the
 * audit job cannot drift on the predicate.
 */
export function isSuperseded(row: { superseded_by_id?: unknown }): boolean {
  const v = row?.superseded_by_id;
  return typeof v === 'string' && v.trim().length > 0;
}
