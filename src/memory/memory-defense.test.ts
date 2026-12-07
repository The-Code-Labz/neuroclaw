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
  isPlaceholderSecret, classifyDbUriPassword, scrubForEgress,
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

/* ------------------------- placeholder capture guard (2026-11-29, Nightwing) */

/**
 * REGRESSION FIXTURES — the 8 live neuroclaw_kb.memory_index rows Nightwing
 * verified as false positives on 2026-11-29 (the rule was 8/8 FP on this
 * corpus; row 05e2f224 was escalated as a live credential at rest and was a
 * template), plus 2 more his PR #10 review surfaced. Spans are the exact
 * stored match text — all confirmed template placeholders, so committing them
 * leaks nothing. Row ids stay in the test names so a future failure names the
 * memory row it would have destroyed.
 *
 * `firesRule` marks the rows the CURRENT scheme class reaches (postgres /
 * postgresql). The other six are https/socks5h shapes the bank does not match
 * today — they are pinned anyway so that any future scheme-class expansion
 * lands on an already-guarded classifier instead of reintroducing the FP.
 */
const PLACEHOLDER_ROWS: Array<{ row: string; span: string; firesRule: boolean }> = [
  { row: '05e2f224', span: 'postgres://memory_ro.5811:<pw>@',                firesRule: true },
  { row: 'a0dc665e', span: 'postgresql://postgres:<password>@',              firesRule: true },
  { row: '9fad523f', span: 'socks5h://<username>:<password>@',               firesRule: false },
  { row: 'b574026f', span: 'https://x-access-token:<SHARED_GITHUB_PAT>@',    firesRule: false },
  { row: 'd0766692', span: 'https://x-access-token:${SHARED_GITHUB_PAT}@',   firesRule: false },
  { row: 'd30937f9', span: 'https://oauth2:${TOKEN}@',                       firesRule: false },
  { row: 'e51f6ac1', span: 'https://x-access-token:${TOKEN}@',               firesRule: false },
  { row: 'e7fa61de', span: 'https://oauth2:<pat>@',                          firesRule: false },
  // Added on Nightwing's PR #10 review — the rows a scheme-class widening
  // would actually hit first. 16da9eea's `pass` forced PLACEHOLDER_EXACT to
  // grow; 0858a615 was the 7th unpinned https row his sweep found.
  { row: '16da9eea', span: 'socks5://user:pass@',                           firesRule: false },
  { row: '0858a615', span: 'https://oauth2:<token>@',                       firesRule: false },
];

for (const { row, span, firesRule } of PLACEHOLDER_ROWS) {
  test(`db_uri placeholder guard: live FP row ${row} is never redacted and never refuses the write`, () => {
    enforcing();
    const text = `operational note ${span} trailing context`;
    const r = scanAndRedact(text, 'summary');
    assert.equal(r.text, text, `row ${row}: enforce mode mutated a template placeholder`);
    const uriHits = r.hits.filter((h) => h.pattern === 'db_uri_with_password');
    if (firesRule) {
      assert.equal(uriHits.length, 1, `row ${row}: expected one suppressed telemetry hit`);
      assert.equal(uriHits[0].action, 'LOG_ONLY', `row ${row}: placeholder hit must be demoted to LOG_ONLY`);
      assert.equal(uriHits[0].captureClass, 'placeholder');
    } else {
      assert.equal(uriHits.length, 0,
        `row ${row}: scheme is outside the current bank — a hit means the scheme class grew; the guard must already cover it`);
    }
  });

  test(`db_uri placeholder guard: classifier covers row ${row}'s password shape`, () => {
    assert.equal(classifyDbUriPassword(span), 'placeholder',
      `row ${row}: classifier lost coverage of a verified placeholder — a scheme expansion would now FP on it`);
  });
}

test('db_uri placeholder guard: a REAL password is still classified credential and redacted', () => {
  enforcing();
  for (const uri of [
    'postgres://svc:hunter22@db.internal/app',
    'postgresql://svc:X9vk2mN8pQ4wTz@db.internal:5432/app',
    'mysql://root:a1b2c3d4e5f60718293a4b5c6d7e8f90@10.0.0.2/shop',
  ]) {
    const r = scanAndRedact(`uri ${uri} tail`, 'summary');
    const hit = r.hits.find((h) => h.pattern === 'db_uri_with_password');
    assert.ok(hit, `real credential produced no hit: ${uri}`);
    assert.equal(hit!.action, 'REDACT');
    assert.equal(hit!.captureClass, 'credential');
    assert.ok(r.text.includes(redactionToken('db_uri_with_password')), `not redacted: ${uri}`);
  }
});

test('db_uri placeholder guard: dry-run records capture_class on every hit, so FP rate is measurable pre-enforce', () => {
  dryRun();
  const ph = scanAndRedact('note postgres://memory_ro.5811:<pw>@ tail', 'summary');
  assert.equal(ph.hits[0].action, 'LOG_ONLY');
  assert.equal(ph.hits[0].captureClass, 'placeholder');

  const real = scanAndRedact('note postgres://svc:hunter22@db.internal/app tail', 'summary');
  assert.equal(real.hits[0].action, 'REDACT'); // dry-run reports the effective action, mutates nothing
  assert.equal(real.hits[0].captureClass, 'credential');
});

test('isPlaceholderSecret pins the verified taxonomy — and only that taxonomy', () => {
  // Placeholders (Nightwing's 2026-11-29 taxonomy + the live-row shapes).
  for (const s of [
    '<pw>', '<password>', '<pat>', '<SHARED_GITHUB_PAT>', '<username>',
    '${SHARED_GITHUB_PAT}', '${TOKEN}', '{{token}}', '[token]',
    'changeme', 'CHANGEME', 'yourpass', 'yourpassword', 'example',
    'REDACTED', 'placeholder', 'password', 'PASSWORD', 'pass', 'pw',
  ]) {
    assert.equal(isPlaceholderSecret(s), true, `placeholder not recognised: ${s}`);
  }
  // Real-shaped secrets must NEVER be suppressed by the guard.
  for (const s of [
    'hunter22', 'X9vk2mN8pQ4wTz', 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    'p@ssw0rd!', 'Passw0rd123', 'correct-horse-battery-staple',
    // A bare $ / { is NOT the ${ / {{ tell — `$ecretValue9` is a plausible
    // real password, and no verified FP in the corpus used the braceless form.
    '$ecretValue9', '$DB_PASS', '{brace}pass1',
  ]) {
    assert.equal(isPlaceholderSecret(s), false, `real-shaped secret suppressed: ${s}`);
  }
});

/* --------- placeholder taxonomy is value-destroying (2026-11-29 regression) */

/**
 * Nightwing's probe (/tmp/nw-gate-probe.mjs) against the ORIGINAL unanchored
 * taxonomy found 5 of 10 vectors where a real secret misclassified as
 * 'placeholder' -> LOG_ONLY -> stored unredacted. Pinned verbatim so the
 * anchor can never silently regress back to a leading-tell / substring match.
 */
const TAXONOMY_PROBE: Array<{ secret: string; isPlaceholder: boolean; note: string }> = [
  { secret: '${DB_PASS}',            isPlaceholder: true,  note: 'full env interpolation — value-destroying' },
  { secret: '${w00t}Kf9!zQ2xLm',     isPlaceholder: false, note: 'REGRESSION: old LEAD fired on the ${ prefix alone' },
  { secret: '$uperS3cret!',          isPlaceholder: false, note: 'control: bare $, not the ${ tell' },
  { secret: '<pw>',                  isPlaceholder: true,  note: 'full bracket stand-in' },
  { secret: '<Kf9!zQ2xLm>',          isPlaceholder: false, note: 'REGRESSION: old LEAD fired on the < prefix alone' },
  { secret: 'Tr0ub4dor&example99',   isPlaceholder: false, note: 'REGRESSION: old WORD fired on "example" substring' },
  { secret: 'myRedactedP4ss!x',      isPlaceholder: false, note: 'REGRESSION: old WORD fired on "redact" substring' },
  { secret: 'xchangeme99Kf!z',       isPlaceholder: false, note: 'REGRESSION: old WORD fired on "changeme" substring' },
  { secret: 'password',              isPlaceholder: true,  note: 'exact literal' },
  { secret: 'Passw0rd!LongReal',     isPlaceholder: false, note: 'control: real secret, not the exact literal' },
];

for (const { secret, isPlaceholder, note } of TAXONOMY_PROBE) {
  test(`isPlaceholderSecret taxonomy probe: ${JSON.stringify(secret)} — ${note}`, () => {
    assert.equal(isPlaceholderSecret(secret), isPlaceholder);
  });
}

/* ------------------- db_uri IPv6 @-boundary pin (Nightwing, 2026-11-29) ---
 * classifyDbUriPassword() locates the password capture by arithmetic, not a
 * URI parser: userinfo = match.slice(indexOf('://') + 3, -1), then everything
 * after the FIRST ':'. That is only correct because the password class
 * [^\s/@]{4,128} cannot cross the '@'. An IPv6 literal host is bracketed
 * ([::1]) — the SAME bracket shape the placeholder taxonomy treats as a
 * stand-in — so if the '@' boundary ever slipped, a host's '[' could reach
 * the capture and either rescue a real credential into 'placeholder' or
 * wrongly feed a real password into the classifier. These pin the boundary.
 * All pass today — regression pins, not bug fixes. */

test('IPv6 @-boundary: bracketed v6 host never enters the capture — real pw still REDACTs', () => {
  enforcing();
  for (const uri of [
    'postgres://u:Tr0ub4dor3xK@[::1]:5432/db',
    'postgres://u:Tr0ub4dor3xK@[2001:db8::1]:5432/db',
    'postgres://u:Tr0ub4dor3xK@[::ffff:127.0.0.1]:5432/db', // v4-mapped v6
  ]) {
    const r = scanAndRedact(uri, 'summary');
    const cred = r.hits.filter((h) => h.pattern === 'db_uri_with_password');
    assert.equal(cred.length, 1, `${uri} must produce exactly one hit`);
    assert.equal(cred[0].action, 'REDACT',
      `${uri}: v6 host leaked into the capture and got swept into a placeholder downgrade`);
    assert.equal(cred[0].captureClass, 'credential');
  }
});

test('IPv6 @-boundary: placeholder pw with a v6 host still demotes to LOG_ONLY, stays telemetry-visible', () => {
  enforcing();
  const r = scanAndRedact('postgres://u:<password>@[2001:db8::1]:5432/db', 'summary');
  const cred = r.hits.filter((h) => h.pattern === 'db_uri_with_password');
  assert.equal(cred.length, 1, 'placeholder hits must stay visible in telemetry, never silently dropped');
  assert.equal(cred[0].action, 'LOG_ONLY');
  assert.equal(cred[0].captureClass, 'placeholder');
});

test('IPv6 @-boundary: v6 host with NO userinfo must not fire', () => {
  enforcing();
  const r = scanAndRedact('postgres://[2001:db8::1]:5432/db', 'summary');
  assert.equal(r.hits.filter((h) => h.pattern === 'db_uri_with_password').length, 0,
    'host-colons must not be read as a user:pass delimiter');
});

test('IPv6 @-boundary: a v6 literal used AS the password is not identifier-shaped — stays credential, REDACTs', () => {
  // `[::1]` is bracket-WRAPPED like a placeholder stand-in, but its body
  // (`::1`) is not the identifier charset the taxonomy requires — so it must
  // NOT be swept into 'placeholder'. This is the value-destroying property
  // exercised at exactly the bracket shape an IPv6 host also uses.
  enforcing();
  const r = scanAndRedact('redis://default:[::1]@cache.local:6379', 'summary');
  const cred = r.hits.filter((h) => h.pattern === 'db_uri_with_password');
  assert.equal(cred.length, 1);
  assert.equal(cred[0].action, 'REDACT');
  assert.equal(cred[0].captureClass, 'credential');
});

test('egress scrub is NOT weakened by the placeholder guard', () => {
  // Suppression is a stored-memory policy. Off-host, a template span still
  // redacts — the classifier must never become an exfiltration channel by
  // mislabelling a real secret 'placeholder'.
  enforcing();
  const out = scrubForEgress('connect via postgres://memory_ro.5811:<pw>@nexus-1', 'egress');
  assert.ok(out.includes(redactionToken('db_uri_with_password')), 'egress let a matched span through');
  assert.ok(!out.includes('<pw>'), 'egress payload kept the matched span');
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


test('db_uri_with_password: no-password and no-userinfo near-misses still do not fire', () => {
  enforcing();
  for (const text of ['postgres://user@host/db', 'redis://localhost:6379']) {
    const r = scanAndRedact(text, 'summary');
    assert.deepEqual(r.hits, [], `${text} produced a hit`);
    assert.equal(r.text, text);
  }
});
