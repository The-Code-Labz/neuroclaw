/**
 * SSRF unit 8 — chat attachment fetch (routes.ts, /api/chat).
 *
 * `att.url` arrives straight off the /api/chat request body and was handed to a
 * bare `fetch()` at two sites with no address validation, no AbortSignal and no
 * size cap. The second site base64s the response INTO the model context, which
 * makes this a READ SSRF — the body of an internal service is described back to
 * the caller — not a blind one.
 *
 * TEST SCOPE — read this before trusting a green run.
 * The egress lives in a non-exported closure inside the /api/chat handler, so
 * unlike units 5c/6/7 these tests CANNOT drive the real call site with a canary.
 * They prove the two things the fix actually depends on:
 *   (a) fetchRemoteBytes refuses loopback and throws a SafeFetchError — i.e. the
 *       helper the call sites now use really does block, and really does
 *       throw the error `name` the new drop-vs-fallback branch keys on;
 *   (b) a structural assertion that the chat attachment block contains no bare
 *       `fetch(att.url)` and does route through fetchRemoteBytes.
 * (b) alone would be weak; the ssrf-wire suite is explicit that a helper-only
 * test "proves nothing about the wiring". (a)+(b) together are the honest
 * ceiling without extracting the closure, which is logged as a follow-up.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { fetchRemoteBytes } from './safe-fetch.js';

// tsx transpiles this to CJS, where import.meta.dirname is undefined — resolve
// from __dirname when present, else from cwd, and FAIL LOUDLY if neither hits.
// A structural test that silently reads nothing would pass on a broken tree.
const ROUTES = (() => {
  const candidates = [
    typeof __dirname === 'string' ? path.join(__dirname, '../dashboard/routes.ts') : null,
    path.join(process.cwd(), 'src/dashboard/routes.ts'),
  ].filter((p): p is string => !!p);
  const hit = candidates.find((p) => fs.existsSync(p));
  if (!hit) throw new Error(`cannot locate routes.ts (tried: ${candidates.join(', ')})`);
  return hit;
})();

function listen(server: http.Server, host: string): Promise<number> {
  return new Promise((r) => server.listen(0, host, () => r((server.address() as AddressInfo).port)));
}
function close(server: http.Server): Promise<void> {
  return new Promise((r) => server.close(() => r()));
}

test('1. loopback attachment URL is refused AND never contacted', async () => {
  let contacted = 0;
  const canary = http.createServer((_req, res) => {
    contacted++;
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end('INTERNAL-ONLY-PIXEL');
  });
  const port = await listen(canary, '127.0.0.1');
  try {
    let err: Error | null = null;
    try {
      await fetchRemoteBytes(`http://127.0.0.1:${port}/secret.png`, {
        timeoutMs: 2000, maxBytes: 1024 * 1024, label: 'chat attachment', defaultMime: 'image/png',
      });
    } catch (e) { err = e as Error; }
    assert.ok(err, 'expected a rejection for a loopback attachment URL');
    // The drop-vs-fallback branch in toDataUri keys on this exact `name`. If a
    // refactor changes it, blocked URLs would silently fall back to handing the
    // raw internal URL to the model backend again.
    assert.equal(err!.name, 'SafeFetchError', `expected SafeFetchError, got ${err!.name}`);
    assert.equal(contacted, 0, 'canary was CONTACTED — a guard that fires after contact is not a guard');
  } finally {
    await close(canary);
  }
});

test('2. oversized attachment is capped (context sink cannot be flooded)', async () => {
  // Bind on a non-loopback local address so safeFetch permits the connection and
  // the SIZE cap is what rejects, not the address policy.
  const os = await import('node:os');
  let host: string | null = null;
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const o = a.address.split('.').map(Number);
      if (o[0] === 10 || o[0] === 127 || o[0] === 169) continue;
      if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) continue;
      if (o[0] === 192 && o[1] === 168) continue;
      if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) continue;
      host = a.address;
    }
  }
  if (!host) { console.log('# skip: no public-range local address'); return; }

  const chunk = Buffer.alloc(64 * 1024, 0x41);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    for (let i = 0; i < 64; i++) res.write(chunk); // 4 MB
    res.end();
  });
  const port = await listen(server, host);
  try {
    let err: Error | null = null;
    try {
      await fetchRemoteBytes(`http://${host}:${port}/big.png`, {
        timeoutMs: 5000, maxBytes: 256 * 1024, label: 'chat attachment', defaultMime: 'image/png',
      });
    } catch (e) { err = e as Error; }
    assert.ok(err, 'expected rejection: 4 MB body against a 256 KB cap');
    assert.match(err!.message, /too large/, `expected a size rejection, got: ${err!.message}`);
  } finally {
    await close(server);
  }
});

test('3. chat attachment block has no bare fetch(att.url)', () => {
  const src = fs.readFileSync(ROUTES, 'utf8');
  assert.equal(
    /[^.\w]fetch\(att\.url\)/.test(src), false,
    'a bare fetch(att.url) is back in routes.ts — unit 8 regressed',
  );
});

test('4. chat attachment block routes through fetchRemoteBytes', () => {
  const src = fs.readFileSync(ROUTES, 'utf8');
  const i = src.indexOf('Persist images into the session workspace');
  assert.ok(i > 0, 'anchor comment moved — update this test rather than deleting it');
  const block = src.slice(Math.max(0, i - 2000), i + 6000);
  assert.ok(block.includes('fetchRemoteBytes'), 'attachment block no longer uses fetchRemoteBytes');
  assert.ok(
    block.includes("'SafeFetchError'"),
    'the policy-rejection branch is gone — blocked URLs would fall back to passing the raw URL downstream',
  );
});
