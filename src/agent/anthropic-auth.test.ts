import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getAnthropicAuthStatus, computeCliAuthStatus } from './anthropic-auth';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = 1_700_000_000_000; // fixed reference

function creds(over: Record<string, unknown> = {}) {
  return {
    accessToken:      'a',
    refreshToken:     'r',
    expiresAt:        NOW + 8 * HOUR,
    refreshTokenExpiresAt: NOW + 28 * DAY,
    scopes:           ['user:inference'],
    subscriptionType: 'max',
    rateLimitTier:    'default',
    ...over,
  } as any;
}

test('getAnthropicAuthStatus returns a status with a known source', () => {
  const status = getAnthropicAuthStatus();
  assert.ok(['api_key', 'cli_oauth', 'none'].includes(status.source));
});

test('fresh creds (refresh 28d away) → not expired, countdown present', () => {
  const s = computeCliAuthStatus(creds(), NOW);
  assert.equal(s.expired, false);
  assert.equal(s.accessTokenStale, false);
  assert.equal(s.daysUntilReauth, 28);
});

test('access token past due but refresh valid → NOT expired, just stale (the bug being fixed)', () => {
  const s = computeCliAuthStatus(creds({ expiresAt: NOW - HOUR }), NOW);
  assert.equal(s.expired, false, 'a stale 8h access token must NOT read as logged out');
  assert.equal(s.accessTokenStale, true);
  assert.equal(s.daysUntilReauth, 28);
});

test('refresh token past due → expired (a real logout)', () => {
  const s = computeCliAuthStatus(creds({ refreshTokenExpiresAt: NOW - DAY }), NOW);
  assert.equal(s.expired, true);
  assert.equal(s.daysUntilReauth, 0);
});

test('creds without refreshTokenExpiresAt → falls back to access-token check (fail loud)', () => {
  // valid access token, no refresh field → not expired via fallback
  const ok = computeCliAuthStatus(creds({ refreshTokenExpiresAt: undefined, expiresAt: NOW + HOUR }), NOW);
  assert.equal(ok.expired, false);
  assert.equal(ok.daysUntilReauth, null);
  // stale access token, no refresh field → expired via fallback (louder signal, old behaviour)
  const stale = computeCliAuthStatus(creds({ refreshTokenExpiresAt: undefined, expiresAt: NOW - HOUR }), NOW);
  assert.equal(stale.expired, true);
  assert.equal(stale.daysUntilReauth, null);
});

test('scopes and subscriptionType surface through', () => {
  const s = computeCliAuthStatus(creds({ scopes: ['user:inference', 'user:profile'] }), NOW);
  assert.deepEqual(s.scopes, ['user:inference', 'user:profile']);
  assert.equal(s.subscriptionType, 'max');
});
