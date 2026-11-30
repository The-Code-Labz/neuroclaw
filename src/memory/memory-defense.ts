/**
 * memory-defense.ts — Memory Defense Phase 1: pattern bank + sync scanner.
 * Spec: spec-memory-defense.md v2.1 §1.3 (pattern table, Jibril FINAL),
 * §1.4 (behaviour/failure posture), §1.6 (telemetry), §1.7 (config).
 *
 * WHY THIS EXISTS: sixty-plus agents hold broker credentials and write freely
 * into memory_index, which is permanent (`procedural`/`preference` never decay)
 * and cross-agent readable (memory-retriever refuses a hard agent filter, so
 * every agent can retrieve every row). Before this file there was NO content
 * scan on any memory_index write path. Exfiltration needed no attacker — one
 * agent summarising a command that contained a token was enough.
 *
 * Invariants:
 *  - Pure, sync, zero I/O. No imports from the store. node:crypto only (HMAC).
 *  - Pattern `id` is a stable telemetry key. NEVER renumber or rename: §1.8's
 *    rollout gate ranks by (pattern id, distinct fingerprint) across a 48h
 *    window, so a rename silently resets the evidence it is reading.
 *  - No g/i/s flags on bank regexes (case IS signal — lowercase `akia…` must
 *    not fire). The scanner iterates with a cached `g`-flagged clone.
 *  - Failure posture splits BY PATTERN CLASS (F3), as two independent arms:
 *      CREDENTIAL arm — any fault → THROW (fail-closed; refuse the write).
 *      PII arm        — any fault → warn, return original (fail-open).
 *  - Plaintext of a match is NEVER logged, in any mode, including DRY_RUN.
 */

import { createHmac } from 'node:crypto';

export type PatternClass = 'CREDENTIAL' | 'PII';
export type DefenseAction = 'REDACT' | 'LOG_ONLY';

export interface DefensePattern {
  /** Stable telemetry key — never renumber/rename. */
  id: string;
  label: string;
  class: PatternClass;
  /** Prior, not a measured rate (§1.8). REDACT iff CREDENTIAL && conf >= 0.9. */
  confidence: number;
  action: DefenseAction;
  /** No g/i/s flags. */
  regex: RegExp;
  /** True → regex flags candidates; scanner confirms via code-level Luhn. */
  luhn?: boolean;
  /** True → the password capture (regex group 1) is checked for placeholder
   *  shapes by `placeholderVerdict` before the hit is kept. Same precedent as
   *  `luhn`: the regex flags candidates, a code-level confirm decides. Only the
   *  `db_uri_with_password` row carries this — and that is load-bearing, not
   *  incidental: the gate strips ONE enclosing bracket/quote layer, which is
   *  safe only for `<>`/`[]`/`{}` — RFC 3986 §3.2.1 sub-delims (`!$&'()*+,;=`)
   *  ARE legal unencoded in URI userinfo, so `'`/`(`/`)` can be real password
   *  material, not wrapper punctuation. The pair-table criterion is TWO-pronged:
   *  illegal unencoded in userinfo AND conventionally placeholder notation.
   *  `"` and backtick pass the first prong but fail the second — `<pw>`/`[pw]`/
   *  `{pw}` are documentation placeholder conventions, `"pw"`/`` `pw` `` are not —
   *  so "not legal unencoded" alone is NOT sufficient to add a pair. Attach this
   *  `KEY="value"`-style pattern and every quoted REAL credential would
   *  silently downgrade to LOG_ONLY. Do not reuse without re-deriving the
   *  bracket semantics for the new pattern's grammar (Nightwing, 2026-11-29). */
  rejectPlaceholder?: boolean;
  /** True → pattern does not fire at all unless defenseAggressive is on. */
  aggressiveOnly?: boolean;
  notes: string;
}

/* F7 boundary guards, baked into every pattern. `\b` is ASCII-only and treats
 * CJK as non-word, so a bare `\bsk-` fires mid-CJK string. Explicit lookarounds
 * instead. `email_address` is the deliberate exception (its local/domain charset
 * IS the boundary); `credit_card_candidate` carries its own hex+dash UUID guard. */
const LG = String.raw`(?<![A-Za-z0-9_\-㐀-䶿一-鿿぀-ヿ가-힯])`;
const RG = String.raw`(?![A-Za-z0-9_\-㐀-䶿一-鿿぀-ヿ가-힯])`;

/**
 * PATTERN TABLE PROVENANCE — read before interpreting DRY_RUN evidence.
 *
 * 22 rows, authored by Jibril and frozen as spec-memory-defense.md v2.1 §1.3.
 * TWO rows were then changed during implementation, both because they failed the
 * ReDoS gate in §1.3 — so the live table is NOT byte-identical to the spec, and
 * a §1.8 rollout reviewer comparing the two should know which rows moved:
 *
 *   - `email_address`   gained a left guard over its own local-part class
 *                       (625ms -> 6.7ms on 1MB; also a correctness fix).
 *   - `pem_private_key` body tempered with `(?!-----BEGIN )`
 *                       (585ms -> 2.9ms on 1MB).
 *
 * Both were re-verified byte-identical to the originals on real-world inputs,
 * and Jibril independently reproduced the measurements and swept real 2048-bit
 * RSA / P-256 keys across pkcs1 and pkcs8 for false negatives (zero) before
 * signing off. Details in each row's `notes`.
 *
 * The `confidence` values are PRIORS, not measured rates. Upstream (Hindsight)
 * has no confidence field at all — the tiering is ours, and recalibrating it
 * against the DRY_RUN window is step 3 of the rollout, not an optional polish.
 */
export const DEFENSE_PATTERNS: DefensePattern[] = [
  {
    id: 'anthropic_api_key', label: 'Anthropic API key', class: 'CREDENTIAL',
    confidence: 0.98, action: 'REDACT',
    regex: new RegExp(LG + String.raw`sk-ant-[A-Za-z0-9_-]{20,}` + RG),
    notes: '`sk-ant-123` and prose "any sk-ant- key" must not fire. Case-sensitive.',
  },
  {
    id: 'openai_project_key', label: 'OpenAI project key', class: 'CREDENTIAL',
    confidence: 0.98, action: 'REDACT',
    regex: new RegExp(LG + String.raw`sk-proj-[A-Za-z0-9_-]{20,}` + RG),
    notes: 'Bare `sk-proj-` must not fire.',
  },
  {
    id: 'openai_legacy_key', label: 'OpenAI legacy key', class: 'CREDENTIAL',
    confidence: 0.96, action: 'REDACT',
    regex: new RegExp(LG + String.raw`sk-(?!ant-|proj-|presenton-)[A-Za-z0-9]{20,}` + RG),
    notes: 'Negative lookahead excludes ant-/proj-/presenton- so the three dedicated rows never double-redact.',
  },
  {
    id: 'presenton_key', label: 'Presenton key', class: 'CREDENTIAL',
    confidence: 0.95, action: 'REDACT',
    regex: new RegExp(LG + String.raw`sk-presenton-[A-Za-z0-9]{16,}` + RG),
    notes: '`sk-presenton-abc` must not fire.',
  },
  {
    id: 'slack_token', label: 'Slack token', class: 'CREDENTIAL',
    confidence: 0.99, action: 'REDACT',
    regex: new RegExp(LG + String.raw`xox[bapors]-[A-Za-z0-9-]{8,}` + RG),
    notes: '`xoxb-123` too short; `xoxx-…` excluded by the prefix class.',
  },
  {
    id: 'github_pat', label: 'GitHub fine-grained PAT', class: 'CREDENTIAL',
    confidence: 0.99, action: 'REDACT',
    regex: new RegExp(LG + String.raw`github_pat_[A-Za-z0-9_]{22}` + RG),
    notes: 'Exactly 22-char tail; a 21-char tail must not fire.',
  },
  {
    id: 'github_oauth', label: 'GitHub OAuth token', class: 'CREDENTIAL',
    confidence: 0.99, action: 'REDACT',
    regex: new RegExp(LG + String.raw`gh[pousr]_[A-Za-z0-9]{36}` + RG),
    notes: '`ghp_abc123` and `ghx_…` must not fire.',
  },
  {
    id: 'gitlab_pat', label: 'GitLab PAT', class: 'CREDENTIAL',
    confidence: 0.98, action: 'REDACT',
    regex: new RegExp(LG + String.raw`glpat-[A-Za-z0-9_-]{20}` + RG),
    notes: '`glpat-1234` must not fire.',
  },
  {
    id: 'aws_access_key_id', label: 'AWS access key ID', class: 'CREDENTIAL',
    confidence: 0.98, action: 'REDACT',
    regex: new RegExp(LG + String.raw`AKIA[0-9A-Z]{16}` + RG),
    notes: '`AKIA123` and lowercase `akia…` must not fire — case is signal.',
  },
  {
    id: 'google_api_key', label: 'Google API key', class: 'CREDENTIAL',
    confidence: 0.98, action: 'REDACT',
    regex: new RegExp(LG + String.raw`AIza[0-9A-Za-z_-]{35}` + RG),
    notes: '`AIza123` must not fire.',
  },
  {
    id: 'huggingface_key', label: 'Hugging Face key', class: 'CREDENTIAL',
    confidence: 0.97, action: 'REDACT',
    regex: new RegExp(LG + String.raw`hf_[A-Za-z0-9]{30,}` + RG),
    notes: '`hf_model` in prose blocked by the 30-char minimum.',
  },
  {
    id: 'perplexity_key', label: 'Perplexity key', class: 'CREDENTIAL',
    confidence: 0.90, action: 'REDACT',
    regex: new RegExp(LG + String.raw`pplx-[A-Za-z0-9]{20,}` + RG),
    notes: '`pplx-test` must not fire.',
  },
  {
    id: 'fal_key', label: 'Fal.ai key', class: 'CREDENTIAL',
    confidence: 0.90, action: 'REDACT',
    regex: new RegExp(LG + String.raw`fal_[A-Za-z0-9_-]{20,}` + RG),
    notes: '`fal_config` must not fire.',
  },
  {
    id: 'vaultmind_key', label: 'VaultMind key', class: 'CREDENTIAL',
    confidence: 0.85, action: 'LOG_ONLY',
    regex: new RegExp(LG + String.raw`vm_[A-Za-z0-9]{24,}` + RG),
    notes: 'Below the 0.9 REDACT bar → LOG_ONLY. `vm_status` must not fire.',
  },
  {
    id: 'jwt_token', label: 'JWT (strict 3-segment)', class: 'CREDENTIAL',
    confidence: 0.93, action: 'REDACT',
    regex: new RegExp(LG + String.raw`eyJ[A-Za-z0-9_-]{5,100}\.eyJ[A-Za-z0-9_-]{5,200}\.[A-Za-z0-9_-]{5,100}` + RG),
    notes: 'Strict 3 segments; header AND payload must start eyJ; segments capped 100/200/100. Two-segment shapes, non-eyJ payloads, and >100-char segments (partial paste) must not fire.',
  },
  {
    id: 'pem_private_key', label: 'PEM private key (balanced)', class: 'CREDENTIAL',
    confidence: 0.99, action: 'REDACT',
    regex: new RegExp(String.raw`-----BEGIN ((?:RSA|EC|DSA|ENCRYPTED|OPENSSH) )?PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S]){0,4000}?-----END \1PRIVATE KEY-----`),
    notes: 'BEGIN and END both required, `\\1` backreference forces key-type match, body hard-capped at 4000 chars (fits a 4096-bit RSA block). A header line quoted alone in prose, a type mismatch, or a body >4000 must not fire. Only this pattern spans lines (explicitly capped `[\\s\\S]`, no `s` flag). The body is TEMPERED — `(?!-----BEGIN )` stops it crossing into a following header. That is a correctness win (a nested BEGIN means this block ended) and a large cost win: the untempered form re-scanned up to 4000 chars at every BEGIN offset, measuring 585ms on 1MB of repeated headers vs 2.9ms tempered — 200x, and it was the second pattern to breach the 50ms ReDoS gate. Carries no F7 guards: the match begins and ends with `-----`, so a right guard forbidding `-` would break on a 6-dash delimiter while buying nothing — the literal BEGIN/END anchors are stronger than any boundary class.',
  },
  {
    id: 'db_uri_with_password', label: 'DB connection URI with password', class: 'CREDENTIAL',
    confidence: 0.96, action: 'REDACT',
    regex: new RegExp(LG + String.raw`(?:postgres(?:ql)?|mysql|mariadb|rediss?|mongodb(?:\+srv)?|amqp)://[^\s/:@]{1,64}:([^\s/@]{4,128})@`),
    rejectPlaceholder: true,
    notes: 'Requires user:pass@ — `postgres://user@host/db` (no password) and `redis://localhost:6379` (no userinfo) must not fire. Password min 4 kills the empty-password shape. No RG: the match ends on the literal `@`, and the host that follows is legal trailing context, so a right guard would reject every real URI. The password is CAPTURED (group 1) for the placeholder gate — m[0] is unchanged, so finalize offsets and resolveOverlaps are unaffected. Gate (Nightwing rule, 2026-11-29): R1–R4 placeholder shapes hard-reject — both live false positives (`<password>`, `<pw>`) die there — and a bracketed value that is NOT a known placeholder shape downgrades to LOG_ONLY rather than shredding a runbook. The rule is value-destroying by construction: a real secret cannot survive inside any rejected shape. DELIBERATE TRADEOFF, on the record: a 16-x mask (`xxxxxxxxxxxxxxxx`) rejects via R2 even though it is also a legal generated password — accepted because mask-runs in prose are overwhelmingly placeholders, and the alternative is shredding every documented `****` example.',
  },
  {
    id: 'auth_bearer_header', label: 'Authorization: Bearer header', class: 'CREDENTIAL',
    confidence: 0.90, action: 'REDACT',
    regex: new RegExp(LG + String.raw`Authorization:[ \t]*Bearer[ \t]+[A-Za-z0-9._~-]{20,}` + RG),
    notes: 'Prose "set an Authorization: Bearer header" (no token) and tokens <20 chars must not fire.',
  },
  {
    id: 'email_address', label: 'Email address', class: 'PII',
    confidence: 0.80, action: 'LOG_ONLY',
    regex: /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/,
    notes: 'No F7 guards — the local/domain charset is its own boundary — but it DOES carry a left guard over its own local-part class, for two reasons. (1) Correctness: without it, a 100-char run of legal chars before an `@` matched its trailing 64 chars, which is not a valid address (RFC caps the local part at 64) — a guaranteed false positive. (2) Cost: the unguarded form retried up to 64 greedy chars at every offset inside such a run, measuring 625ms on a 1MB adversarial input vs 6.7ms guarded — 93x, and the only pattern that breached the 50ms ReDoS gate. Known cosmetic FP `image@2x.png` still accepted (LOG_ONLY, harmless).',
  },
  {
    id: 'phone_e164', label: 'Phone number (E.164)', class: 'PII',
    confidence: 0.70, action: 'LOG_ONLY',
    regex: new RegExp(LG + String.raw`\+[1-9]\d{6,14}` + RG),
    notes: '`+49` alone and `2+2` must not fire.',
  },
  {
    id: 'credit_card_candidate', label: 'Credit card candidate (Luhn-gated)', class: 'PII',
    confidence: 0.85, action: 'LOG_ONLY',
    luhn: true,
    regex: /(?<![0-9A-Fa-f-])(?:\d[ -]?){13,19}(?![0-9A-Fa-f-])/,
    notes: 'Regex flags 13–19-digit candidates; the hex+dash lookarounds are the UUID guard (a UUID fragment must not reach Luhn). Scanner runs code-level Luhn on the digit-stripped candidate; only passes become hits. 12-digit and Luhn-failing 16-digit must not fire.',
  },
  {
    id: 'iban', label: 'IBAN', class: 'PII',
    confidence: 0.60, action: 'LOG_ONLY', aggressiveOnly: true,
    regex: new RegExp(LG + String.raw`[A-Z]{2}\d{2}[A-Z0-9]{11,30}` + RG),
    notes: 'Lowest-confidence row; does not fire at all unless MEMORY_DEFENSE_AGGRESSIVE (promoted to REDACT there). `US12ABCD` and lowercase must not fire.',
  },
];

/* Pattern ids must be unique — they are the telemetry join key, and a duplicate
 * would silently merge two patterns' evidence in the §1.8 rollout review. */
{
  const seen = new Set<string>();
  for (const p of DEFENSE_PATTERNS) {
    if (seen.has(p.id)) throw new Error(`memory-defense: duplicate pattern id '${p.id}'`);
    seen.add(p.id);
  }
}

/* ------------------------------------------------------------------ config */

export interface MemoryDefenseConfig {
  enabled: boolean;      // MEMORY_DEFENSE_ENABLED, default true
  dryRun: boolean;       // MEMORY_DEFENSE_DRY_RUN, default true at first deploy
  aggressive: boolean;   // MEMORY_DEFENSE_AGGRESSIVE, default false
  /** MEMORY_DEFENSE_SALT — HMAC key for hit fingerprints. From env, NEVER a
   *  constant: a constant salt turns the audit log into a brute-force oracle
   *  against short matches. Required when enabled. */
  salt?: string;
}

const DEFAULTS: MemoryDefenseConfig = {
  enabled: true, dryRun: true, aggressive: false, salt: undefined,
};

let cfg: MemoryDefenseConfig = { ...DEFAULTS };

export function configureMemoryDefense(c: Partial<MemoryDefenseConfig>): void {
  const next = { ...cfg, ...c };
  assertSalt(next);
  cfg = next;
}

/** Test seam — restore module defaults. */
export function resetMemoryDefenseConfig(): void { cfg = { ...DEFAULTS }; }

/**
 * The salt is load-bearing for §1.6: without it every fingerprint collapses to
 * HMAC(key='') and the hive log becomes a brute-force oracle against short
 * matches. The module default is `enabled:true, salt:undefined`, so a caller
 * that never configures us would otherwise scan with an empty key and quietly
 * produce exactly the artifact the spec forbids. Refuse instead.
 */
export function assertSalt(c: MemoryDefenseConfig = cfg): void {
  if (c.enabled && !c.salt) {
    throw new Error(
      'memory-defense: MEMORY_DEFENSE_SALT is required when MEMORY_DEFENSE_ENABLED is true ' +
      '(fingerprints are HMAC-keyed; an empty key makes the audit log a brute-force oracle). ' +
      'Set MEMORY_DEFENSE_SALT, or set MEMORY_DEFENSE_ENABLED=false to disable the control.',
    );
  }
}

/* --------------------------------------------------------------- telemetry */

export interface DefenseHit {
  pattern: string;       // stable pattern id
  class: PatternClass;
  action: DefenseAction; // effective action (aggressive promotion applied)
  field: string;
  offset: number;
  matchLen: number;
  /** HMAC-SHA256(salt, matchedSpan), hex, first 12 chars (48 bits).
   *  Collisions undercount distinct secrets — the failure biases toward
   *  under-reacting, never toward manufacturing false positives. */
  fingerprint: string;
}

export interface ScanResult {
  text: string;
  hits: DefenseHit[];
}

export const redactionToken = (id: string): string => `[REDACTED:${id}]`;

/* ------------------------------------------------------------------ scanner */

interface RawMatch {
  start: number; end: number; match: string; pattern: DefensePattern;
  /** Per-match downgrade from the placeholder gate (bracketed-but-unknown).
   *  Replaces the pattern's base action for THIS match; aggressive promotion
   *  still applies over it (see `matchAction`). */
  actionOverride?: DefenseAction;
}

/* The bank regexes carry no `g` flag (iterating with a shared global regex would
 * leak `lastIndex` between calls). We need `g` to walk every match, so cache one
 * global clone per pattern instead of constructing 22 RegExps on every field of
 * every write — this scanner rides the write path of every assistant turn. */
const GLOBAL_CLONES = new Map<string, RegExp>();
function globalClone(p: DefensePattern): RegExp {
  let re = GLOBAL_CLONES.get(p.id);
  if (!re) { re = new RegExp(p.regex.source, 'g'); GLOBAL_CLONES.set(p.id, re); }
  re.lastIndex = 0;
  return re;
}

/** Rank in the table — the tie-break for overlapping spans. */
const RANK = new Map(DEFENSE_PATTERNS.map((p, i) => [p.id, i]));

/**
 * Effective action for a pattern under the current config.
 * `null` means "does not fire at all" (aggressiveOnly while not aggressive) —
 * such a pattern must not even be collected, or it emits telemetry for a hit
 * that was never actionable.
 */
function effectiveAction(p: DefensePattern): DefenseAction | null {
  if (p.aggressiveOnly && !cfg.aggressive) return null;
  if (p.action === 'LOG_ONLY' && cfg.aggressive) return 'REDACT';
  return p.action;
}

function luhnPass(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0, dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d; dbl = !dbl;
  }
  return sum % 10 === 0;
}

/* --------------------------------------------- placeholder gate (db_uri) */

/**
 * Nightwing's placeholder rule (2026-11-29), applied to the PASSWORD CAPTURE of
 * `db_uri_with_password` only. The governing property is that the rule must be
 * VALUE-DESTROYING: a shape may be rejected only if a real secret cannot survive
 * inside it. `<Tr0ub4dor&3>` is therefore NOT rejectable — brackets are evidence
 * of intent, not proof of non-secrecy — and earns only the LOG_ONLY downgrade.
 *
 * ReDoS safety on the ≤128-char capture does NOT come from an absence of nested
 * quantifiers — PLACEHOLDER_WORD's `(?:[A-Za-z]+[-_.])*` IS one. It comes from
 * the separator class `[-_.]` being DISJOINT from the segment class `[A-Za-z]`:
 * no string can be split two ways between segment and separator, so there is no
 * ambiguity to backtrack over (Nightwing timed four adversarial 128-char shapes
 * at ~1µs/op). Preserve the disjointness if either class is ever widened. The
 * `i` flag on PLACEHOLDER_WORD does not
 * breach the bank's no-`i` invariant: that invariant protects secret shapes
 * where case is signal; this is a code-level confirm on an already-flagged
 * candidate — the same precedent as `luhn`.
 *
 * R1 is tightened from Nightwing's draft (`^\$\{?…\}?$` also matched unbalanced
 * `${FOO` / `$FOO}`): the balanced form is strictly more precise and loses no
 * rejectable shape — an unbalanced interpolation still cannot hold a real
 * secret; it simply falls through to the bracketed/unbracketed paths.
 */
const ENV_INTERP        = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})$/; // $DB_PASS, ${PGPASSWORD}
const MASK_RUN          = /^(?:\*{4,}|[xX]{4,}|\.{4,}|•{4,})$/;                            // ****, xxxx, ••••
const SCRUBBER_SENTINEL = /^\*{3}[A-Za-z0-9_]+\*{3}$/;                                      // ***SHARED_FOO*** — our own scrubOutput() output; redacting our own redaction is pure loss
const PLACEHOLDER_WORD  = /^(?:[A-Za-z]+[-_.])*(?:PW|PASS|PASSWD|PASSWORD|PWD|SECRET|CREDENTIAL|CREDS?|REDACTED|PLACEHOLDER|CHANGEME|CHANGE[-_]ME|EXAMPLE|DUMMY|FAKE|TEST|TODO|FIXME|OMITTED|ELIDED|SNIP|HIDDEN|MASKED)(?:[-_.][A-Za-z]+)*$/i;
// R4 word-segment anchors: `password123` and `S3cret-Pass` must NOT match
// (digits break the segment structure) — both are pinned as still-fire tests.

const BRACKET_PAIRS: Record<string, string> = {
  '<': '>', '[': ']', '{': '}',
};

type PlaceholderVerdict = 'reject' | 'downgrade' | 'pass';

function placeholderVerdict(pw: string): PlaceholderVerdict {
  // Strip at most ONE layer of enclosing bracket/quote pair.
  let core = pw, bracketed = false;
  const close = BRACKET_PAIRS[pw.charAt(0)];
  if (pw.length >= 2 && close !== undefined && pw.endsWith(close)) {
    core = pw.slice(1, -1);
    bracketed = true;
  }
  if (ENV_INTERP.test(core) || MASK_RUN.test(core) || SCRUBBER_SENTINEL.test(core) || PLACEHOLDER_WORD.test(core)) {
    return 'reject';
  }
  return bracketed ? 'downgrade' : 'pass';
}

/**
 * The gate must NEVER throw: it runs inside the fail-closed CREDENTIAL arm, so
 * a fault here would convert a false positive into a REFUSED memory write —
 * strictly worse than the bug it fixes. On any fault the hit is KEPT at full
 * strength (fail toward redaction, never toward silent pass-through).
 */
function placeholderVerdictSafe(pw: string): PlaceholderVerdict {
  try { return placeholderVerdict(pw); } catch { return 'pass'; }
}

function collect(patterns: DefensePattern[], text: string): RawMatch[] {
  const out: RawMatch[] = [];
  for (const p of patterns) {
    if (effectiveAction(p) === null) continue; // aggressiveOnly, not aggressive
    const re = globalClone(p);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      if (p.luhn && !luhnPass(m[0].replace(/[ -]/g, ''))) continue;
      if (p.rejectPlaceholder) {
        const v = placeholderVerdictSafe(m[1] ?? '');
        if (v === 'reject') continue; // hard reject: not a hit at all, no telemetry
        if (v === 'downgrade') {
          out.push({ start: m.index, end: m.index + m[0].length, match: m[0], pattern: p, actionOverride: 'LOG_ONLY' });
          continue;
        }
      }
      out.push({ start: m.index, end: m.index + m[0].length, match: m[0], pattern: p });
    }
  }
  return out;
}

/**
 * Resolve overlapping spans into a single ascending, non-overlapping list.
 *
 * This runs ACROSS both class arms, not within each — the two arms are collected
 * separately (so a credential fault can throw while PII fails open), and simply
 * concatenating their results yields a list that is neither sorted nor disjoint.
 * Both properties are load-bearing for `finalize`: it splices from the tail
 * assuming ascending offsets, so an unsorted list corrupts text and can leave a
 * partially-redacted secret behind. Overlap is real, not theoretical —
 * `postgres://u:pw@host.example.com` matches `db_uri_with_password` (CRED) and
 * `email_address` (PII) on overlapping spans, and under AGGRESSIVE both mutate.
 *
 * Tie-break is table order: the dedicated prefix rows outrank `openai_legacy_key`,
 * and a credential outranks a PII span it contains.
 */
function resolveOverlaps(matches: RawMatch[]): RawMatch[] {
  const sorted = [...matches].sort((a, b) =>
    a.start - b.start ||
    (b.end - b.start) - (a.end - a.start) ||          // longer span first
    RANK.get(a.pattern.id)! - RANK.get(b.pattern.id)!, // then table order
  );
  const kept: RawMatch[] = [];
  let lastEnd = -1;
  for (const r of sorted) {
    if (r.start < lastEnd) continue; // span already claimed by a stronger match
    kept.push(r); lastEnd = r.end;
  }
  return kept;
}

/**
 * Effective action for a RESOLVED match: a placeholder-gate downgrade replaces
 * the pattern's base action, and aggressive promotion applies over the result —
 * the downgrade is a default-posture mercy, not an aggressive-posture exemption.
 */
function matchAction(r: RawMatch): DefenseAction {
  const base = r.actionOverride ?? r.pattern.action;
  return base === 'LOG_ONLY' && cfg.aggressive ? 'REDACT' : base;
}

function finalize(text: string, matches: RawMatch[], field: string): ScanResult {
  const resolved = resolveOverlaps(matches);
  const salt = cfg.salt ?? '';
  const hits: DefenseHit[] = resolved.map((r) => ({
    pattern: r.pattern.id,
    class: r.pattern.class,
    action: matchAction(r), // override-aware; non-null: collect() dropped the aggressiveOnly nulls
    field,
    offset: r.start,
    matchLen: r.match.length,
    fingerprint: createHmac('sha256', salt).update(r.match).digest('hex').slice(0, 12),
  }));
  if (cfg.dryRun) return { text, hits }; // mutate nothing; log hits only

  const mutating = resolved.filter((r) => matchAction(r) === 'REDACT');
  let out = text;
  for (let i = mutating.length - 1; i >= 0; i--) { // tail-first keeps offsets valid
    const r = mutating[i];
    out = out.slice(0, r.start) + redactionToken(r.pattern.id) + out.slice(r.end);
  }
  return { text: out, hits };
}

const CRED_PATTERNS = DEFENSE_PATTERNS.filter((p) => p.class === 'CREDENTIAL');
const PII_PATTERNS  = DEFENSE_PATTERNS.filter((p) => p.class === 'PII');

/**
 * F3 failure posture — two INDEPENDENT arms, split by pattern class:
 *  - CREDENTIAL arm faults → THROW. Refuse the write; a crashed scanner silently
 *    storing credentials into a non-decaying tier is not defensible.
 *  - PII arm faults → warn and return the ORIGINAL text. PII is a hygiene
 *    control; it must not become a write outage.
 * This split is identical for indexMemory and updateMemory — it is by class,
 * not by method (§1.4).
 */
export function scanAndRedact(text: string, field = 'content'): ScanResult {
  if (!cfg.enabled) return { text, hits: [] };
  if (!text) return { text, hits: [] };
  assertSalt();

  let credMatches: RawMatch[];
  try {
    credMatches = collect(CRED_PATTERNS, text);
  } catch (err) {
    // Fail CLOSED. The caller (decorator) propagates and the write is refused.
    throw new Error(`memory-defense: credential scan failed (${field}): ${String(err)}`);
  }

  let piiMatches: RawMatch[] = [];
  try {
    piiMatches = collect(PII_PATTERNS, text);
  } catch (err) {
    // Fail OPEN — credential findings still apply, PII contributes nothing.
    console.warn(`memory-defense: PII scan failed (${field}); continuing without PII hits: ${String(err)}`);
    piiMatches = [];
  }

  return finalize(text, [...credMatches, ...piiMatches], field);
}

/**
 * EGRESS scrub — C1(b) of the cognition-worker security review (Nightwing,
 * 2026-11-01). Runs the full pattern set over text that is about to LEAVE the
 * process (judge payloads, error strings that echo judge responses) and
 * redacts EVERY matched span, ignoring both the dry-run flag and the
 * LOG_ONLY/REDACT action tiers.
 *
 * Why a separate entry point instead of reusing scanAndRedact: dry-run exists
 * so the fleet can measure pattern confidences before anything starts
 * rewriting stored rows. An egress payload is a different risk class — it is
 * headed off-host, so "detect and log, mutate nothing" is precisely wrong
 * there. And LOG_ONLY is a per-row mutation policy, not an egress policy: PII
 * the vault may legitimately keep (an agent's own email in its preference row)
 * is still content that must never ride a plaintext HTTP POST to a judge host.
 *
 * Fail posture mirrors F3 by arm: a credential-scan fault THROWS (the caller
 * must not enqueue/send an unscanned payload), a PII-scan fault warns and
 * continues with the credential findings. When defense is disabled outright
 * this THROWS rather than passing text through — there is no defensible
 * default in which an egress path ships content the only scanner never saw.
 */
export function scrubForEgress(text: string, field = 'egress'): string {
  if (!text) return text;
  if (!cfg.enabled) {
    throw new Error(`memory-defense: egress scrub refused (${field}) — defense is disabled`);
  }
  assertSalt();

  let credMatches: RawMatch[];
  try {
    credMatches = collect(CRED_PATTERNS, text);
  } catch (err) {
    throw new Error(`memory-defense: egress scrub credential scan failed (${field}): ${String(err)}`);
  }

  let piiMatches: RawMatch[] = [];
  try {
    piiMatches = collect(PII_PATTERNS, text);
  } catch (err) {
    console.warn(`memory-defense: egress scrub PII scan failed (${field}); continuing with credential findings only: ${String(err)}`);
    piiMatches = [];
  }

  const resolved = resolveOverlaps([...credMatches, ...piiMatches]);
  let out = text;
  for (let i = resolved.length - 1; i >= 0; i--) { // tail-first keeps offsets valid
    const r = resolved[i];
    out = out.slice(0, r.start) + redactionToken(r.pattern.id) + out.slice(r.end);
  }
  return out;
}
