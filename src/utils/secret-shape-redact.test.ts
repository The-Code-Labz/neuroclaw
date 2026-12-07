/**
 * secret-shape-redact.test.ts — regression corpus for the shared pattern
 * redactor, src/utils/secret-shape-redact.ts.
 *
 * Render-node incident remediation (2026-12-06, Nonaka Yuki). The scrubber's
 * entire job is to redact a vendor-shaped secret without mangling ordinary
 * command text, so every pattern below gets TWO assertions: a true positive
 * (a realistic token of that shape, built with a random-looking but harmless
 * payload — never a live secret) that must be redacted, and a near-miss that
 * must survive byte-for-byte. The near-misses are exactly the kind of string
 * that triggered the calibration warning in the incident report: naive
 * `LIKE '%sk-%'` returned 212 rows, almost all "risk-", "task-", "desk-top"
 * noise with no token-length payload after the prefix.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecretShapes } from './secret-shape-redact';

test('nsapi_ — the confirmed render-node residual (Novel Sanctuary edge-function key)', () => {
  const live = "Authorization: Bearer nsapi_159d53d72cd820139dee9dc0a3f01d992167a430ede6da2570c3b306b0f407e6";
  assert.doesNotMatch(redactSecretShapes(live), /nsapi_159d53d72cd820139dee9dc0a3f01d992167a430ede6da2570c3b306b0f407e6/);
  assert.match(redactSecretShapes(live), /\*\*\*NOVEL_SANCTUARY_KEY_REDACTED\*\*\*/);

  // near-miss: short/no payload must not be mangled (e.g. a key *name*, not a value)
  const nearMiss = "novel_sanctuary.api_keys WHERE name='nsapi_readtest'";
  assert.equal(redactSecretShapes(nearMiss), nearMiss);
});

test('nsapi_ — the underscore-bearing test-key variant found in the same incident row', () => {
  // The companion row (id a72a1888) used a short-lived "readtest" scoped key
  // whose body itself contains an underscore — the original {20,}[A-Za-z0-9]
  // class stopped at that underscore and left 8 of 41 chars matched, which is
  // below the length floor, so the whole token silently survived. Regression
  // guard for that specific miss.
  const live = "K='Authorization: Bearer nsapi_readtest_638656ea66c2c04d201b8ee1d33c7f35'";
  assert.doesNotMatch(redactSecretShapes(live), /nsapi_readtest_638656ea66c2c04d201b8ee1d33c7f35/);
  assert.match(redactSecretShapes(live), /\*\*\*NOVEL_SANCTUARY_KEY_REDACTED\*\*\*/);
});

test('th_ — Translation Hub admin API key (found via full-corpus sweep, not the original grep list)', () => {
  const live = 'KEY=th_cWPnE5LxMGuMkFUO44JUFt2UzKkC2WXQLEcOWYeG; curl -H "x-api-key: $KEY"';
  assert.doesNotMatch(redactSecretShapes(live), /th_cWPnE5LxMGuMkFUO44JUFt2UzKkC2WXQLEcOWYeG/);
  assert.match(redactSecretShapes(live), /\*\*\*TRANSLATION_HUB_KEY_REDACTED\*\*\*/);

  // near-miss: "th_" as the start of an ordinary short identifier, not a token
  const nearMiss = 'echo th_id=5';
  assert.equal(redactSecretShapes(nearMiss), nearMiss);
});

test('hf_ — Hugging Face access token', () => {
  const live = 'curl -H "Authorization: Bearer hf_aBcDeFgHiJkLmNoPqRsTuVwXyZ012345"';
  assert.doesNotMatch(redactSecretShapes(live), /hf_aBcDeFgHiJkLmNoPqRsTuVwXyZ012345/);
  assert.match(redactSecretShapes(live), /\*\*\*HF_TOKEN_REDACTED\*\*\*/);

  // near-miss: "hf_" as a short identifier/filename fragment, not a token
  const nearMiss = 'mv model_hf_v2.bin /models/hf_cache/';
  assert.equal(redactSecretShapes(nearMiss), nearMiss);
});

test('glpat- — GitLab personal/project access token', () => {
  const live = 'git clone https://oauth2:glpat-aBcDeFgHiJkLmNoPqRsT@gitlab.com/org/repo.git';
  assert.doesNotMatch(redactSecretShapes(live), /glpat-aBcDeFgHiJkLmNoPqRsT\b/);
  assert.match(redactSecretShapes(live), /\*\*\*GITLAB_TOKEN_REDACTED\*\*\*/);

  // near-miss: too short to be a real token body
  const nearMiss = 'echo glpat-test';
  assert.equal(redactSecretShapes(nearMiss), nearMiss);
});

test('github_pat_ — GitHub fine-grained PAT (sibling of ghp_/gho_)', () => {
  const live = 'git -c http.extraHeader="Authorization: Bearer github_pat_11AAAABBBBccccddddEEEEffffGGGGhhhhIIIIjjjjKKKKllll"';
  assert.doesNotMatch(redactSecretShapes(live), /github_pat_11AAAABBBBccccddddEEEEffffGGGGhhhhIIIIjjjjKKKKllll/);
  assert.match(redactSecretShapes(live), /\*\*\*GH_TOKEN_REDACTED\*\*\*/);

  // near-miss: a doc/variable reference to the concept, not a value
  const nearMiss = 'use a github_pat_ style token for fine-grained scopes';
  assert.equal(redactSecretShapes(nearMiss), nearMiss);
});

test('ghp_/gho_ — classic GitHub tokens still redact (no regression from new patterns)', () => {
  const ghp = 'ghp_abcdefghijklmnopqrstuvwxyzABCD1234';
  const gho = 'gho_abcdefghijklmnopqrstuvwxyzABCD1234';
  assert.doesNotMatch(redactSecretShapes(ghp), /ghp_abcdefghijklmnopqrstuvwxyzABCD1234/);
  assert.doesNotMatch(redactSecretShapes(gho), /gho_abcdefghijklmnopqrstuvwxyzABCD1234/);
});

test('sk-/rk- — provider API keys, including underscore-bearing LiteLLM shape', () => {
  // The exact shape of the 2026-09-19 legacy residual row (pre-dates this
  // shared module; confirms the CURRENT pattern already covers it so only a
  // backfill — not a new pattern — was needed for that specific row).
  const live = "Authorization: Bearer sk-ICvFF6kzVffHJpUk7_EbKA";
  assert.doesNotMatch(redactSecretShapes(live), /sk-ICvFF6kzVffHJpUk7_EbKA/);
  assert.match(redactSecretShapes(live), /\*\*\*API_KEY_REDACTED\*\*\*/);

  // near-miss: the exact false-positive class the calibration warning named —
  // "risk-", "task-", "desk-top" all contain the literal substring "sk-" but
  // must NOT match because there is no word boundary before "sk-".
  const nearMiss = 'this is a high-risk-tolerance desk-top task-queue';
  assert.equal(redactSecretShapes(nearMiss), nearMiss);
});

test('AKIA / PEM / JWT / Slack / Google shapes are unaffected by the new additions', () => {
  assert.doesNotMatch(redactSecretShapes('AKIAABCDEFGHIJKLMNOP'), /AKIAABCDEFGHIJKLMNOP/);
  assert.doesNotMatch(
    redactSecretShapes('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    /eyJhbGciOiJIUzI1NiJ9\.eyJzdWIiOiIxMjM0NTY3ODkwIn0\.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk/,
  );
  assert.doesNotMatch(redactSecretShapes('xoxb-1234567890-abcdefghij'), /xoxb-1234567890-abcdefghij/);
  assert.doesNotMatch(redactSecretShapes('AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123'), /AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz0123/);
});

test('generic key=value and Bearer fallbacks still catch opaque, no-prefix secrets', () => {
  assert.doesNotMatch(redactSecretShapes('api_key=abcdef0123456789oops'), /abcdef0123456789oops/);
  assert.doesNotMatch(redactSecretShapes('Authorization: Bearer abcdefghij0123456789'), /abcdefghij0123456789/);
});

test('empty/undefined-ish input never throws', () => {
  assert.equal(redactSecretShapes(''), '');
  // @ts-expect-error — defends the `if (!text) return text` guard against a loose caller
  assert.equal(redactSecretShapes(null), null);
});
