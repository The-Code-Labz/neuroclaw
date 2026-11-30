// Guards the memory-defense PATTERN BANK and scanner (spec v2.1 §1.3, §1.4, §1.9).
//
// WHY THIS FILE EXISTS
// memory-defense is the only content scan on any memory_index write path, and
// memory_index is permanent (`procedural`/`preference` never decay) and
// cross-agent readable. Both of its failure directions are silent:
//
//   - A pattern that stops matching leaks a credential into a row that never
//     expires, and nothing logs, because "no hit" is the normal case.
//   - A pattern that matches too much REDACTS real agent memory in place. The
//     original text is gone; there is no undo.
//
// So every row needs a positive AND its listed near-miss pinned. A near-miss
// regression is the one this file earns its keep on: `\b` is ASCII-only and
// treats CJK as non-word, so the naive `\bsk-` fires mid-Japanese-prose and
// quietly shreds a sentence. That is why every pattern carries explicit
// lookaround guards instead, and why the CJK cases below are not optional.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFENSE_PATTERNS, scanAndRedact, configureMemoryDefense,
  resetMemoryDefenseConfig, redactionToken,
} from './memory-defense';
import { setDefenseTelemetrySink } from './memory-defense-store';

// Suite hygiene: this file only exercises the scanner (which never reports),
// but if a future test here touches a report path, its synthetic hits must not
// reach the live hive — five weeks of calibration data was 97% suite noise
// before this seam existed. No-op, not capture: nothing here asserts on it.
setDefenseTelemetrySink(() => {});

const SALT = 'test-salt-not-a-real-secret';

/** Enforcing mode: mutate on REDACT. */
function enforcing(aggressive = false): void {
  resetMemoryDefenseConfig();
  configureMemoryDefense({ enabled: true, dryRun: false, aggressive, salt: SALT });
}

/** Default deploy posture: log, mutate nothing. */
function dryRun(): void {
  resetMemoryDefenseConfig();
  configureMemoryDefense({ enabled: true, dryRun: true, aggressive: false, salt: SALT });
}

const A = (n: number) => 'A'.repeat(n);

/**
 * One row per pattern: a positive sample and the near-miss from the spec table
 * that must NOT fire. `redacts` is false for the LOG_ONLY tier — those produce a
 * hit but must leave the text alone in default (non-aggressive) mode.
 */
const CASES: Array<{
  id: string; positive: string; nearMiss: string; redacts?: boolean;
}> = [
  { id: 'anthropic_api_key',   positive: `sk-ant-api03-${A(24)}`,      nearMiss: 'sk-ant-123' },
  { id: 'openai_project_key',  positive: `sk-proj-${A(22)}`,           nearMiss: 'sk-proj-' },
  { id: 'openai_legacy_key',   positive: `sk-${A(24)}`,                nearMiss: 'sk-12345' },
  { id: 'presenton_key',       positive: `sk-presenton-${A(16)}`,      nearMiss: 'sk-presenton-abc' },
  { id: 'slack_token',         positive: `xoxb-${A(8)}`,               nearMiss: 'xoxb-123' },
  { id: 'github_pat',          positive: `github_pat_${A(22)}`,        nearMiss: `github_pat_${A(21)}` },
  { id: 'github_oauth',        positive: `ghp_${A(36)}`,               nearMiss: 'ghp_abc123' },
  { id: 'gitlab_pat',          positive: `glpat-${A(20)}`,             nearMiss: 'glpat-1234' },
  { id: 'aws_access_key_id',   positive: `AKIA${A(16)}`,               nearMiss: 'AKIA123' },
  { id: 'google_api_key',      positive: `AIza${A(35)}`,               nearMiss: 'AIza123' },
  { id: 'huggingface_key',     positive: `hf_${A(30)}`,                nearMiss: 'hf_model' },
  { id: 'perplexity_key',      positive: `pplx-${A(20)}`,              nearMiss: 'pplx-test' },
  { id: 'fal_key',             positive: `fal_${A(20)}`,               nearMiss: 'fal_config' },
  // Sub-0.9 confidence → LOG_ONLY tier: hit, but no mutation by default.
  { id: 'vaultmind_key',       positive: `vm_${A(24)}`,                nearMiss: 'vm_status', redacts: false },
  { id: 'jwt_token',           positive: `eyJ${A(10)}.eyJ${A(20)}.${A(15)}`, nearMiss: `eyJ${A(10)}.eyJ${A(20)}` },
  {
    id: 'pem_private_key',
    positive: '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJB\n-----END RSA PRIVATE KEY-----',
    nearMiss: 'the header line -----BEGIN RSA PRIVATE KEY----- quoted alone',
  },
  { id: 'db_uri_with_password', positive: 'postgres://svc:hunter22@db.internal/app', nearMiss: 'postgres://user@host/db' },
  { id: 'auth_bearer_header',   positive: `Authorization: Bearer ${A(24)}`, nearMiss: 'set an Authorization: Bearer header' },
  { id: 'email_address',  positive: 'someone@example.com', nearMiss: 'user@localhost', redacts: false },
  { id: 'phone_e164',     positive: '+14155552671',        nearMiss: '2+2',            redacts: false },
  { id: 'credit_card_candidate', positive: '4111111111111111', nearMiss: '4111111111111112', redacts: false },
];

test('every pattern in the bank has a test case — no silent additions', () => {
  const covered = new Set(CASES.map((c) => c.id));
  // `iban` is aggressiveOnly and covered by its own test below.
  const expected = DEFENSE_PATTERNS.map((p) => p.id).filter((id) => id !== 'iban');
  const missing = expected.filter((id) => !covered.has(id));
  assert.deepEqual(missing, [], `pattern(s) added to the bank with no test: ${missing.join(', ')}`);
});

for (const c of CASES) {
  const shouldRedact = c.redacts !== false;

  test(`${c.id}: positive sample is detected${shouldRedact ? ' and redacted' : ' (LOG_ONLY, not mutated)'}`, () => {
    enforcing();
    const text = `context before ${c.positive} context after`;
    const r = scanAndRedact(text, 'summary');
    const ids = r.hits.map((h) => h.pattern);
    assert.ok(ids.includes(c.id), `expected a ${c.id} hit, got [${ids.join(', ')}]`);

    if (shouldRedact) {
      assert.ok(
        r.text.includes(redactionToken(c.id)),
        `expected ${redactionToken(c.id)} in output, got: ${r.text}`,
      );
      assert.ok(!r.text.includes(c.positive), 'the secret survived redaction');
    } else {
      assert.equal(r.text, text, 'LOG_ONLY tier must not mutate in default mode');
    }
  });

  test(`${c.id}: listed near-miss does NOT fire`, () => {
    enforcing();
    const r = scanAndRedact(`context ${c.nearMiss} context`, 'summary');
    assert.ok(
      !r.hits.some((h) => h.pattern === c.id),
      `false positive on near-miss "${c.nearMiss}"`,
    );
  });
}

test('the dedicated sk- prefixes never double-redact via openai_legacy_key', () => {
  enforcing();
  for (const sample of [`sk-ant-api03-${A(24)}`, `sk-proj-${A(22)}`, `sk-presenton-${A(16)}`]) {
    const r = scanAndRedact(sample, 'summary');
    const ids = r.hits.map((h) => h.pattern);
    assert.ok(!ids.includes('openai_legacy_key'), `openai_legacy_key double-fired on ${ids.join(', ')}`);
    assert.equal(r.hits.length, 1, `expected exactly one hit, got [${ids.join(', ')}]`);
  }
});

/* ------------------------------------------------------------------ CJK (F7) */

test('CJK: a credential embedded in Japanese prose still fires', () => {
  enforcing();
  const r = scanAndRedact(`設定ファイルに sk-ant-api03-${A(24)} を書きました`, 'summary');
  assert.ok(r.hits.some((h) => h.pattern === 'anthropic_api_key'));
  assert.ok(r.text.includes(redactionToken('anthropic_api_key')));
});

test('CJK: `\\b` would have fired here — explicit guards must not', () => {
  enforcing();
  // No separator between the CJK run and the token prefix. `\b` treats CJK as
  // non-word, so a bare `\bsk-` matches at this boundary; the lookaround class
  // includes the CJK ranges, so it must not.
  const r = scanAndRedact(`日本語テキストsk-${A(24)}`, 'summary');
  assert.deepEqual(r.hits.map((h) => h.pattern), [],
    'guard leaked: pattern fired on a token fused to CJK text');
});

/* ----------------------------------------------------------------- Luhn gate */

test('Luhn: a UUID fragment never reaches the card check', () => {
  enforcing();
  const r = scanAndRedact('row 550e8400-e29b-41d4-a716-446655440000 updated', 'summary');
  assert.ok(!r.hits.some((h) => h.pattern === 'credit_card_candidate'));
});

test('Luhn: a 16-digit string that fails Luhn produces no hit', () => {
  enforcing();
  const r = scanAndRedact('ref 4111111111111112 ok', 'summary');
  assert.ok(!r.hits.some((h) => h.pattern === 'credit_card_candidate'));
});

test('Luhn: a valid test PAN with separators is caught', () => {
  enforcing();
  const r = scanAndRedact('card 4111 1111 1111 1111 end', 'summary');
  assert.ok(r.hits.some((h) => h.pattern === 'credit_card_candidate'));
});

/* ------------------------------------------------------ aggressive promotion */

test('iban only fires under AGGRESSIVE, and is promoted to REDACT there', () => {
  enforcing(false);
  const iban = 'DE89370400440532013000';
  assert.ok(
    !scanAndRedact(`acct ${iban} x`, 'summary').hits.some((h) => h.pattern === 'iban'),
    'aggressiveOnly pattern fired outside aggressive mode — it would emit telemetry for a hit that was never actionable',
  );

  enforcing(true);
  const r = scanAndRedact(`acct ${iban} x`, 'summary');
  const hit = r.hits.find((h) => h.pattern === 'iban');
  assert.ok(hit, 'iban did not fire under AGGRESSIVE');
  assert.equal(hit!.action, 'REDACT');
  assert.ok(r.text.includes(redactionToken('iban')));
});

/* ------------------------------------- cross-class overlap (the splice bug) */

test('overlapping CRED and PII spans resolve without corrupting text', () => {
  // `postgres://svc:pw@db.example.com` matches db_uri_with_password (CRED) and
  // email_address (PII) on OVERLAPPING spans. The two class arms are collected
  // separately, so their concatenation is neither sorted nor disjoint — and
  // finalize() splices tail-first assuming ascending offsets. Under AGGRESSIVE
  // both spans mutate, so an unresolved overlap corrupts the text and can leave
  // part of the credential behind.
  enforcing(true);
  const r = scanAndRedact('uri postgres://svc:hunter22@db.example.com tail', 'summary');
  assert.ok(!r.text.includes('hunter22'), 'password survived an overlapping redaction');
  assert.ok(r.text.startsWith('uri '), 'leading context corrupted');
  assert.ok(r.text.endsWith(' tail'), 'trailing context corrupted');
  // Exactly one span may claim the overlap.
  assert.equal(r.hits.length, 1, `expected one resolved hit, got ${r.hits.map((h) => h.pattern).join(', ')}`);
});

test('multiple non-overlapping secrets all redact, offsets stay valid', () => {
  enforcing();
  const r = scanAndRedact(
    `first sk-ant-api03-${A(24)} middle ghp_${A(36)} last AKIA${A(16)} end`,
    'summary',
  );
  assert.equal(r.hits.length, 3);
  assert.ok(r.text.startsWith('first '));
  assert.ok(r.text.endsWith(' end'));
  assert.ok(r.text.includes(' middle '), 'inner context corrupted by splice ordering');
  assert.ok(r.text.includes(' last '), 'inner context corrupted by splice ordering');
  for (const id of ['anthropic_api_key', 'github_oauth', 'aws_access_key_id']) {
    assert.ok(r.text.includes(redactionToken(id)), `${id} not redacted`);
  }
});

/* --------------------------------------------------------- posture and salt */

test('DRY_RUN reports hits and mutates nothing', () => {
  dryRun();
  const text = `key sk-ant-api03-${A(24)} here`;
  const r = scanAndRedact(text, 'summary');
  assert.equal(r.hits.length, 1);
  assert.equal(r.text, text, 'DRY_RUN must not mutate');
});

test('disabled scanner is a pass-through', () => {
  resetMemoryDefenseConfig();
  configureMemoryDefense({ enabled: false, dryRun: false });
  const text = `key sk-ant-api03-${A(24)}`;
  const r = scanAndRedact(text, 'summary');
  assert.deepEqual(r.hits, []);
  assert.equal(r.text, text);
});

test('enabled without a salt refuses — an empty HMAC key is a brute-force oracle', () => {
  resetMemoryDefenseConfig();
  assert.throws(
    () => configureMemoryDefense({ enabled: true, salt: undefined }),
    /MEMORY_DEFENSE_SALT is required/,
  );
  // And the module default (enabled:true, salt:undefined) must not quietly scan
  // with key='' if nobody ever configured it.
  resetMemoryDefenseConfig();
  assert.throws(() => scanAndRedact('x', 'summary'), /MEMORY_DEFENSE_SALT is required/);
});

test('fingerprint is stable, salted, and never contains the plaintext', () => {
  const secret = `sk-ant-api03-${A(24)}`;
  enforcing();
  const a = scanAndRedact(secret, 'summary').hits[0];

  resetMemoryDefenseConfig();
  configureMemoryDefense({ enabled: true, dryRun: false, salt: 'a-different-salt' });
  const b = scanAndRedact(secret, 'summary').hits[0];

  assert.equal(a.fingerprint.length, 12);
  assert.match(a.fingerprint, /^[0-9a-f]{12}$/);
  assert.notEqual(a.fingerprint, b.fingerprint, 'fingerprint is not salted');
  assert.ok(!JSON.stringify(a).includes(secret), 'hit payload leaked the plaintext');
});

test('identical secrets share a fingerprint so the rollout gate can collapse repeats', () => {
  enforcing();
  const secret = `ghp_${A(36)}`;
  const one = scanAndRedact(`a ${secret} b`, 'summary').hits[0];
  const two = scanAndRedact(`totally different prose ${secret}`, 'title').hits[0];
  assert.equal(one.fingerprint, two.fingerprint);
});

/* ------------------------------------------------------------- ReDoS (§1.3) */

test('ReDoS: every pattern stays linear on 1 MB of adversarial input', () => {
  enforcing();
  const MB = 1024 * 1024;
  const adversarial = [
    'sk-'.repeat(MB / 3),
    '-'.repeat(MB),
    `${'1234567890'.repeat(MB / 10)}`,
    '1 2-3 '.repeat(MB / 6),
    'a.b@c-'.repeat(MB / 6),
    '-----BEGIN RSA PRIVATE KEY-----'.repeat(MB / 31),
    'eyJ.'.repeat(MB / 4),
    `${'x'.repeat(1000)}@`.repeat(MB / 1001),
  ];

  for (const input of adversarial) {
    for (const p of DEFENSE_PATTERNS) {
      const re = new RegExp(p.regex.source, 'g');
      const t0 = performance.now();
      while (re.exec(input) !== null) { /* drain */ }
      const ms = performance.now() - t0;
      assert.ok(ms < 50, `${p.id} took ${ms.toFixed(1)}ms on a 1MB adversarial input (ReDoS gate is 50ms)`);
    }
  }
});

test('bank regexes carry no g/i/s flags — case is signal, and a shared lastIndex leaks between calls', () => {
  for (const p of DEFENSE_PATTERNS) {
    assert.equal(p.regex.flags, '', `${p.id} has flags "${p.regex.flags}"`);
  }
});

test('REDACT tier matches the rule: CREDENTIAL && confidence >= 0.9', () => {
  for (const p of DEFENSE_PATTERNS) {
    const expected = p.class === 'CREDENTIAL' && p.confidence >= 0.9 ? 'REDACT' : 'LOG_ONLY';
    assert.equal(p.action, expected, `${p.id} (${p.class} @ ${p.confidence}) should default to ${expected}`);
  }
});

/* ================================================================== *
 *  db_uri_with_password — placeholder gate (Nightwing rule, 2026-11-29)
 *
 *  The gate exists because enforcement went live (DRY_RUN=false) with two
 *  confirmed FALSE POSITIVES at rest — runbook breadcrumbs whose "password"
 *  is a placeholder (`<password>`, `<pw>`). The governing property under
 *  test: the rule must be VALUE-DESTROYING. A shape may be rejected only if
 *  a real secret cannot survive inside it — so bracketed-real-secret must
 *  NEVER be rejected, only downgraded.
 * ================================================================== */

/** The two live rows, verbatim password components (Nightwing sweep, 2026-11-29). */
test('placeholder gate: live FP row A — postgresql://postgres:<password>@ does not fire', () => {
  enforcing();
  const text = 'Run: psql "postgresql://postgres:<password>@db.internal:5432/app" -f migration.sql';
  const r = scanAndRedact(text, 'summary');
  assert.deepEqual(r.hits, [], 'placeholder <password> produced a hit');
  assert.equal(r.text, text, 'placeholder row was mutated');
});

test('placeholder gate: live FP row B — postgres://memory_ro.5811:<pw>@ does not fire', () => {
  enforcing();
  const text = 'memory_ro role: postgres://memory_ro.5811:<pw>@nexus-1:6543/postgres via pooler';
  const r = scanAndRedact(text, 'summary');
  assert.deepEqual(r.hits, [], 'placeholder <pw> produced a hit');
  assert.equal(r.text, text, 'placeholder row was mutated');
});

test('placeholder gate: R1 env interpolation rejects — $DB_PASS and ${PGPASSWORD}', () => {
  enforcing();
  for (const pw of ['$DB_PASS', '${PGPASSWORD}']) {
    const text = `postgres://svc:${pw}@db.internal/app`;
    const r = scanAndRedact(text, 'summary');
    const cred = r.hits.filter((h) => h.pattern === 'db_uri_with_password');
    assert.deepEqual(cred, [], `${pw} produced a credential hit`);
    assert.equal(r.text, text);
    // NB: `pw@db.internal` also trips the email_address PII row (LOG_ONLY,
    // non-mutating) — a pre-existing cosmetic FP on synthetic hosts, orthogonal
    // to this gate. Assertions here are scoped to the credential pattern.
  }
});

test('placeholder gate: R1 tightened — UNBALANCED interpolation still fires', () => {
  // Nightwing's draft `^\$\{?…\}?$` would also reject `${PGPASS` (no closing
  // brace). The shipped form requires balance; an unbalanced shape is not a
  // recognisable placeholder, so it keeps full strength.
  enforcing();
  const text = 'postgres://svc:${PGPASS@db.internal/app';
  const r = scanAndRedact(text, 'summary');
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].action, 'REDACT');
});

test('placeholder gate: R2 mask runs reject — **** and the deliberate 16-x tradeoff', () => {
  enforcing();
  for (const pw of ['****', 'xxxxxxxxxxxxxxxx']) {
    const text = `postgres://svc:${pw}@db.internal/app`;
    const r = scanAndRedact(text, 'summary');
    const cred = r.hits.filter((h) => h.pattern === 'db_uri_with_password');
    assert.deepEqual(cred, [], `${pw} produced a credential hit`);
    assert.equal(r.text, text);
    // Same email_address cosmetic FP as the R1 test — scoped out deliberately.
  }
  // The 16-x reject is a DECISION, not an oversight: 16 x's is also a legal
  // generated password. Recorded in the row notes; pinned here so reversing
  // the decision is a deliberate act that fails this test.
});

test('placeholder gate: R3 scrubber sentinel rejects — our own redaction output', () => {
  enforcing();
  const text = 'postgres://svc:***SHARED_DB_PASS***@db.internal/app';
  const r = scanAndRedact(text, 'summary');
  assert.deepEqual(r.hits, [], 'scrubOutput sentinel produced a hit');
  assert.equal(r.text, text);
});

test('placeholder gate: bypass attempt — bracketed REAL secret downgrades, never rejects', () => {
  // The exfiltration channel the word-list exists to close: if brackets alone
  // earned rejection, an agent could smuggle a live credential as <secret>.
  enforcing();
  const text = 'postgres://u:<Tr0ub4dor&3>@h';
  const r = scanAndRedact(text, 'summary');
  assert.equal(r.hits.length, 1, 'bracketed real secret must still be a hit');
  assert.equal(r.hits[0].action, 'LOG_ONLY', 'bracketed unknown must downgrade, not REDACT');
  assert.equal(r.text, text, 'LOG_ONLY must not mutate');
  assert.equal(r.hits[0].pattern, 'db_uri_with_password');
});

test('placeholder gate: downgrade is a default-posture mercy — AGGRESSIVE promotes it', () => {
  enforcing(true);
  const text = 'postgres://u:<Tr0ub4dor&3>@h';
  const r = scanAndRedact(text, 'summary');
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].action, 'REDACT', 'aggressive must promote the downgrade');
  assert.ok(r.text.includes(redactionToken('db_uri_with_password')), 'aggressive must mutate');
});

test('placeholder gate: ordinary secrets still fire at full REDACT', () => {
  enforcing();
  for (const pw of ['hunter2hunter2', 'password123', 'S3cret-Pass']) {
    const text = `postgres://u:${pw}@h`;
    const r = scanAndRedact(text, 'summary');
    assert.equal(r.hits.length, 1, `${pw} did not fire`);
    assert.equal(r.hits[0].action, 'REDACT', `${pw} was downgraded or rejected`);
    assert.ok(r.text.includes(redactionToken('db_uri_with_password')), `${pw} not redacted`);
  }
  // password123: digits break R4's word-segment anchor — the closest call in
  // the rule. S3cret-Pass: list word embedded in mixed case/digits — same.
});

// BRACKET_PAIRS must stay narrowed to <>/[]/{}. RFC 3986 §3.2.1 sub-delims
// ('()  among them) are legal unencoded in URI userinfo, so a quote/paren/
// backtick wrapped password is REAL secret material, not wrapper punctuation
// — it must fire at full REDACT, never be stripped-and-downgraded the way
// <>/[]/{} are (Nightwing, 2026-11-29). Pinned individually so re-widening
// the pair table regresses a named test, not a loop iteration.
test('placeholder gate: BRACKET_PAIRS narrowing — single-quote-wrapped real secret still REDACTs', () => {
  enforcing();
  const text = `postgres://u:'Tr0ub4dor&3xK'@host/db`;
  const r = scanAndRedact(text, 'summary');
  assert.equal(r.hits.length, 1, 'single-quoted secret did not fire');
  assert.equal(r.hits[0].action, 'REDACT', "single-quoted secret was downgraded — ' must not be in BRACKET_PAIRS");
  assert.ok(r.text.includes(redactionToken('db_uri_with_password')));
});

test('placeholder gate: BRACKET_PAIRS narrowing — paren-wrapped real secret still REDACTs', () => {
  enforcing();
  const text = `postgres://u:(Tr0ub4dor&3xK)@host/db`;
  const r = scanAndRedact(text, 'summary');
  assert.equal(r.hits.length, 1, 'paren-wrapped secret did not fire');
  assert.equal(r.hits[0].action, 'REDACT', "paren-wrapped secret was downgraded — '(' must not be in BRACKET_PAIRS");
  assert.ok(r.text.includes(redactionToken('db_uri_with_password')));
});

test('placeholder gate: BRACKET_PAIRS narrowing — backtick-wrapped real secret still REDACTs', () => {
  enforcing();
  const text = 'postgres://u:`Tr0ub4dor&3xK`@host/db';
  const r = scanAndRedact(text, 'summary');
  assert.equal(r.hits.length, 1, 'backtick-wrapped secret did not fire');
  assert.equal(r.hits[0].action, 'REDACT', "backtick-wrapped secret was downgraded — '`' must not be in BRACKET_PAIRS");
  assert.ok(r.text.includes(redactionToken('db_uri_with_password')));
});

test('placeholder gate: no-password and no-userinfo near-misses still do not fire', () => {
  enforcing();
  for (const text of ['postgres://user@host/db', 'redis://localhost:6379']) {
    const r = scanAndRedact(text, 'summary');
    assert.deepEqual(r.hits, [], `${text} produced a hit`);
    assert.equal(r.text, text);
  }
});
