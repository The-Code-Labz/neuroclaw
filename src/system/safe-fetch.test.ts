import test, { beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';

process.env.NOTEBOOK_URL_SSRF_GUARD = 'true';
process.env.NOTEBOOK_URL_MAX_REDIRECTS = '3';

import {
  safeFetch,
  SafeFetchError,
  SAFE_FETCH_GENERIC_ERROR,
} from './safe-fetch.js';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = originalFetch;
  mock.method(dns.promises, 'lookup', async (host: string) => {
    if (host === 'localhost') return [{ address: '127.0.0.1', family: 4 }];
    if (host === 'private.test') return [{ address: '192.168.1.1', family: 4 }];
    if (host === 'public.test') return [{ address: '203.0.113.10', family: 4 }];
    if (host === 'redirect-target.test') return [{ address: '127.0.0.1', family: 4 }];
    // Default: pretend any other hostname is public
    return [{ address: '203.0.113.20', family: 4 }];
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restoreAll();
});

async function assertBlocked(url: string, message?: string) {
  await assert.rejects(
    () => safeFetch(url),
    (err: Error) => {
      assert.ok(err instanceof SafeFetchError, `${message ?? url}: expected SafeFetchError, got ${err.constructor.name}`);
      assert.strictEqual(
        err.message,
        SAFE_FETCH_GENERIC_ERROR,
        `${message ?? url}: error must be generic`,
      );
      return true;
    },
  );
}

async function assertAllowed(url: string, message?: string) {
  let called = false;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    called = true;
    const fetched = input.toString();
    assert.ok(fetched === url, `${message ?? url}: expected fetch to ${url}, got ${fetched}`);
    return new Response('ok', { status: 200 });
  };

  const res = await safeFetch(url);
  assert.strictEqual(res.status, 200, `${message ?? url}: expected 200`);
  assert.ok(called, `${message ?? url}: fetch should have been invoked`);
}

test('blocks literal loopback IPv4 with port', () => assertBlocked('http://127.0.0.1:3141'));

test('blocks cloud metadata link-local address', () => assertBlocked('http://169.254.169.254'));

test('blocks IPv4-mapped loopback form', () =>
  assertBlocked('http://[::ffff:127.0.0.1]'));

test('blocks CGNAT / NetBird mesh address', () =>
  assertBlocked('http://100.89.249.230:8001'));

test('blocks file scheme explicitly', () => assertBlocked('file:///etc/passwd'));

test('blocks hostname that resolves to a private IP', () =>
  assertBlocked('http://private.test/some.pdf'));

test('blocks localhost', () => assertBlocked('http://localhost:8000'));

test('blocks redirect chain that hops to loopback', async () => {
  let calls = 0;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    calls++;
    const url = input.toString();
    if (url === 'http://public.test/start') {
      return new Response(null, {
        status: 302,
        headers: { location: 'http://redirect-target.test/internal' },
      });
    }
    return new Response('internal');
  };

  await assertBlocked('http://public.test/start');
  assert.strictEqual(calls, 1, 'must not fetch the loopback redirect target');
});

test('enforces redirect hop limit', async () => {
  let calls = 0;
  globalThis.fetch = async (input: RequestInfo | URL) => {
    calls++;
    const index = calls;
    // Chain of 4 public redirects; guard should stop at the 4th hop.
    return new Response(null, {
      status: 302,
      headers: { location: `http://public.test/step${index}` },
    });
  };

  await assertBlocked('http://public.test/loop');
  assert.strictEqual(calls, 4, 'should stop after exhausting 3 allowed redirects');
});

test('allows a normal public https URL', () =>
  assertAllowed('https://example.com/document.pdf', 'public https URL'));

test('allows public http URL', () =>
  assertAllowed('http://public.test/document.pdf', 'public http URL'));
