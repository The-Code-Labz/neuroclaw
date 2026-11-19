/**
 * Remote-image localization for generated images.
 *
 * WHY THIS EXISTS. send_image_to_user has two source branches. The bytes branch
 * writes /uploads/chat/<session>/<uuid>.<ext> and is durable. The url branch is
 * a deliberate passthrough — it keeps the provider's url verbatim and writes NO
 * local bytes ("passthrough url" log line). Passthrough is correct for a one-off
 * re-display and is a tested real delivery shape (promissory.test.ts), but it is
 * the wrong terminal state for a GENERATION, because the markdown tag that
 * reaches the transcript is the dashboard's reload path — verbatim, from
 * v2/src/page-chat.jsx: "the markdown tag the LLM will emit afterwards is the
 * persistence path on reload". xAI returns `imgen.x.ai/.../xai-tmp-imgen-*`,
 * explicitly temporary, so every generated image rendered once and was a dead
 * link on every later read (observed 2026-11-18, demo / litellm -> qwen3.5-9b).
 *
 * The tests below are deliberately BEHAVIOURAL against a real loopback HTTP
 * server rather than a mocked fetch. A source guard cannot see fail-open: the
 * whole safety claim is about what the payload looks like after a fetch that
 * went wrong, and only an actual failed fetch produces that state. (Same lesson
 * as the `failure_marked` incident — correctly-written code that a later
 * migration silently killed, with the source guard still green.)
 *
 * Runs against a throwaway DB — unconditional DB_PATH + hard refusal, the
 * run-steps.test.ts pattern (2026-09-25 data-loss incident). A conditional
 * assignment would let an inherited .env DB_PATH point this at production.
 */
process.env.DB_PATH = '/tmp/image-localize.test.db';
if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(`image-localize.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, got ${process.env.DB_PATH}.`);
}
// Scoped to THIS process only (`tsx --test <file>` forks per file), so it cannot
// leak into another suite. Needed because the SSRF guard blocks loopback by
// design, and loopback is the only way to serve real bytes through the real
// fetchRemoteBytes() path. Test 12 pins that production code still goes through
// the guarded helper, so disabling it here cannot hide a bare-fetch regression.
process.env.NOTEBOOK_URL_SSRF_GUARD = 'false';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';

type RegMod = typeof import('./registry');

let localizeRemoteImage: RegMod['localizeRemoteImage'];
let server: http.Server;
let base = '';
let hits = 0;

/** Minimal PNG: signature + body + IEND inside the 32-byte tail window. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(20),
  Buffer.from('IEND', 'ascii'),
  Buffer.from([0xae, 0x42, 0x60, 0x82]),
]);
/** Minimal JPEG: SOI ffd8ff + body + EOI ffd9 in the tail window. */
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff]),
  Buffer.alloc(20),
  Buffer.from([0xff, 0xd9]),
]);
/** PNG signature with NO IEND — the truncated-container case. */
const PNG_TRUNC = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(40),
]);
const HTML = Buffer.from('<html><body>rate limited</body></html>', 'utf8');

const META = { source: 'generate_image' };

before(async () => {
  ({ localizeRemoteImage } = await import('./registry') as RegMod);

  server = http.createServer((req, res) => {
    hits++;
    const url = req.url ?? '/';
    if (url.startsWith('/png')) {
      res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); return;
    }
    if (url.startsWith('/jpeg-mislabeled')) {
      // Server CLAIMS png, bytes are jpeg — proves we sniff the container.
      res.writeHead(200, { 'content-type': 'image/png' }); res.end(JPEG); return;
    }
    if (url.startsWith('/html-as-png')) {
      // The dangerous one: an error page wearing an image Content-Type.
      res.writeHead(200, { 'content-type': 'image/png' }); res.end(HTML); return;
    }
    if (url.startsWith('/truncated')) {
      res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG_TRUNC); return;
    }
    if (url.startsWith('/missing')) {
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('nope'); return;
    }
    res.writeHead(500); res.end('x');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('test server did not bind');
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

// ── 1-2. The fix itself ─────────────────────────────────────────────────────

test('1. a remote http url is replaced with local bytes', async () => {
  const payload: Record<string, unknown> = { url: `${base}/png`, alt: 'a cat' };
  await localizeRemoteImage(payload, META);
  assert.equal(typeof payload.base64, 'string', 'bytes must be attached');
  assert.equal(payload.base64, PNG.toString('base64'), 'bytes must be the ones served');
  assert.equal(payload.mime_type, 'image/png');
  assert.equal(payload.alt, 'a cat', 'unrelated fields must survive');
});

test('2. the url is REMOVED, not supplemented (exactly-one contract)', async () => {
  // send_image_to_user hard-rejects `provided !== 1`. Leaving both set would
  // turn every generation into "Provide exactly one of path, base64, or url
  // (got 2)" — a total outage of image generation, not a partial regression.
  const payload: Record<string, unknown> = { url: `${base}/png`, alt: 'x' };
  await localizeRemoteImage(payload, META);
  const provided = ['path', 'base64', 'url'].filter(k => {
    const v = payload[k];
    return typeof v === 'string' && v.length > 0;
  });
  assert.deepEqual(provided, ['base64'], 'exactly base64 must remain');
  assert.equal('url' in payload, false, 'url key must be deleted outright');
});

// ── 3. Container is sniffed, not trusted ────────────────────────────────────

test('3. mime comes from the bytes, not the Content-Type header', async () => {
  const payload: Record<string, unknown> = { url: `${base}/jpeg-mislabeled` };
  await localizeRemoteImage(payload, META);
  assert.equal(payload.mime_type, 'image/jpeg',
    'a provider mislabeling a JPEG as image/png must not poison the extension');
});

// ── 4-6. Fail-open: the payload must survive every failure unchanged ────────

test('4. a non-image body wearing an image Content-Type declines the swap', async () => {
  // This is the case that makes validate-BEFORE-swap load-bearing. The bytes
  // branch only accepts PNG/JPEG/GIF/WEBP, so committing to this body would
  // convert a (bad but working) passthrough into a hard delivery failure.
  const url = `${base}/html-as-png`;
  const payload: Record<string, unknown> = { url, alt: 'x' };
  await localizeRemoteImage(payload, META);
  assert.equal(payload.url, url, 'url must be left exactly as it arrived');
  assert.equal('base64' in payload, false, 'no bytes may be attached');
  assert.equal('mime_type' in payload, false, 'no mime may be invented');
});

test('5. a truncated container declines the swap', async () => {
  const url = `${base}/truncated`;
  const payload: Record<string, unknown> = { url };
  await localizeRemoteImage(payload, META);
  assert.equal(payload.url, url);
  assert.equal('base64' in payload, false);
});

test('6. a non-2xx response leaves the payload untouched', async () => {
  const url = `${base}/missing`;
  const payload: Record<string, unknown> = { url, alt: 'x' };
  await localizeRemoteImage(payload, META);
  assert.equal(payload.url, url, 'HTTP 404 must degrade to passthrough, not throw');
  assert.equal('base64' in payload, false);
});

test('7. an unreachable host leaves the payload untouched and does not throw', async () => {
  // Port 1 on loopback: nothing listens, so this is a real connect failure
  // rather than a simulated one.
  const url = 'http://127.0.0.1:1/unreachable.png';
  const payload: Record<string, unknown> = { url };
  await assert.doesNotReject(() => localizeRemoteImage(payload, META));
  assert.equal(payload.url, url);
  assert.equal('base64' in payload, false);
});

// ── 8-11. Skip conditions: no fetch at all ──────────────────────────────────

test('8. bytes already in hand are never re-fetched', async () => {
  // venice/kie/fal/openart already pass base64. A fetch here would be a
  // pointless second transfer of an image we already hold.
  const before = hits;
  const payload: Record<string, unknown> = { base64: 'AAAA', mime_type: 'image/png', url: `${base}/png` };
  await localizeRemoteImage(payload, META);
  assert.equal(hits, before, 'no HTTP request may be made');
  assert.equal(payload.base64, 'AAAA', 'existing bytes must not be overwritten');
  assert.equal(payload.url, `${base}/png`, 'payload must be untouched');
});

test('9. a local path is never re-fetched', async () => {
  const before = hits;
  const payload: Record<string, unknown> = { path: '/tmp/x.png', url: `${base}/png` };
  await localizeRemoteImage(payload, META);
  assert.equal(hits, before);
  assert.equal(payload.path, '/tmp/x.png');
});

test('10. a relative /uploads url is already durable and is left alone', async () => {
  // send_image_to_user re-routes these to its local-file read; they are our own
  // artifacts and have nothing remote to pull.
  const before = hits;
  const payload: Record<string, unknown> = { url: '/uploads/chat/sess/123.png' };
  await localizeRemoteImage(payload, META);
  assert.equal(hits, before);
  assert.equal(payload.url, '/uploads/chat/sess/123.png');
  assert.equal('base64' in payload, false);
});

test('11. non-http schemes are left alone — no fetch is even attempted', async () => {
  // The data: case is the DISCRIMINATING one, and it has to carry a VALID png
  // body to discriminate at all. Node's fetch() resolves data: URLs natively,
  // so with the scheme check removed this payload localizes successfully and
  // this test is the only thing that notices. An invalid/short body (the first
  // version of this test) decoded to 3 bytes, got declined by the sniffer, and
  // left the payload untouched either way — so it passed against the mutated
  // code and the check looked like dead defense-in-depth when it is not.
  const validDataUrl = `data:image/png;base64,${PNG.toString('base64')}`;
  for (const url of [validDataUrl, 'file:///tmp/x.png', 'ftp://h/x.png']) {
    const before = hits;
    const payload: Record<string, unknown> = { url };
    await localizeRemoteImage(payload, META);
    assert.equal(payload.url, url, `${url.slice(0, 40)} must be untouched`);
    assert.equal('base64' in payload, false, `${url.slice(0, 40)} must not be localized`);
    assert.equal(hits, before, 'no outbound request may be made for a non-http scheme');
  }
});

// ── 12-14. Source guards for the claims behaviour cannot reach ──────────────

const REG_SRC = readFileSync(path.join(__dirname, 'registry.ts'), 'utf8');

/** The body of localizeRemoteImage, for order-sensitive assertions. */
function localizeBody(): string {
  const start = REG_SRC.indexOf('export async function localizeRemoteImage');
  assert.ok(start > 0, 'localizeRemoteImage must exist — rename requires updating these guards');
  const end = REG_SRC.indexOf('\nasync function deliverAndArchive', start);
  assert.ok(end > start, 'deliverAndArchive must follow localizeRemoteImage');
  return REG_SRC.slice(start, end);
}

test('12. the fetch goes through the SSRF-guarded helper, never a bare fetch', async () => {
  const body = localizeBody();
  assert.match(body, /fetchRemoteBytes\(/,
    'must use the guarded helper — a provider url is caller-influenced data');
  assert.doesNotMatch(body, /[^.\w]fetch\(/,
    'a bare fetch() here would bypass the blocked-range table and the connect-time IP pin');
  assert.match(body, /maxBytes:\s*LOCALIZE_MAX_BYTES/, 'the size cap must be wired');
  assert.match(body, /timeoutMs:\s*LOCALIZE_TIMEOUT_MS/, 'the timeout must be wired');
});

test('13. validation happens BEFORE the payload is mutated', async () => {
  // Order is the entire fail-open guarantee. Validating after assigning
  // base64/deleting url would leave a half-swapped payload on a bad body —
  // which is strictly worse than passthrough, and is exactly the shape test 4
  // asserts against. Behaviour catches it only while the sniffer rejects that
  // body; this pins the ordering itself.
  const body = localizeBody();
  const validateAt = body.indexOf('validateImageIntegrity(');
  // Must match the ASSIGNMENT, not the early-return skip check on the line
  // `if (typeof payload.base64 === 'string' ...) return;` — that read occurs
  // before validation by design, and a bare indexOf('payload.base64') finds it
  // first, which made this guard fail against correct code.
  const assignAt   = body.search(/payload\.base64\s*=\s*buf/);
  const deleteAt   = body.indexOf('delete payload.url');
  assert.ok(validateAt > 0, 'must sniff the container');
  assert.ok(assignAt   > 0, 'must assign bytes from the fetched buffer');
  assert.ok(deleteAt   > 0, 'must drop the url');
  assert.ok(validateAt < assignAt, 'validate must precede the base64 assignment');
  assert.ok(validateAt < deleteAt, 'validate must precede the url deletion');
  assert.match(body, /if\s*\(\s*!verdict\.ok\s*\)[\s\S]{0,400}?return;/,
    'a failed verdict must RETURN, leaving the payload untouched');
});

test('14. the delivery instructions keep the echo mandate and name the terminal state', async () => {
  const i = REG_SRC.indexOf("instructions: 'Image is ALREADY delivered");
  assert.ok(i > 0, 'send_image_to_user success instructions must exist');
  const instr = REG_SRC.slice(i, i + 900);
  // The echo is the dashboard's persistence path — removing it would make every
  // image vanish on refresh. Guarded so a future "stop telling the model to
  // paste markdown" change cannot land silently.
  assert.match(instr, /markdown/, 'the markdown echo mandate must survive');
  assert.match(instr, /verbatim/, 'the echo must still be mandated verbatim');
  assert.match(instr, /persists across reload/, 'the reason for the echo must stay stated');
  // The addition: a terminal state, and no invented path.
  assert.match(instr, /delivery is complete/i, 'must state delivery is finished');
  assert.match(instr, /Do NOT call another tool/, 'must forbid a second delivery attempt');
  assert.match(instr, /path/, 'must address the fabricated-path failure mode');
});

// ── 15. Cross-file premise ──────────────────────────────────────────────────

test('15. the dashboard still re-renders images from the markdown tag on reload', async () => {
  // The ENTIRE reason this fix localizes the url instead of suppressing the
  // echo. If the dashboard ever persists images structurally (e.g. storing
  // agentImages on the message row), the echo mandate becomes dead weight and
  // this fix should be revisited rather than carried forward on stale grounds.
  const chat = readFileSync(
    path.join(__dirname, '..', 'dashboard', 'v2', 'src', 'page-chat.jsx'), 'utf8');
  assert.match(chat, /agent_image/, 'the live SSE render path must still exist');
  assert.match(chat, /persistence path on reload/,
    'page-chat.jsx must still document the markdown tag as the reload path — '
    + 'if this changed, re-evaluate whether the echo mandate is still needed');
});

// ── 16. Wiring ──────────────────────────────────────────────────────────────

test('16. deliverAndArchive calls localizeRemoteImage before delegating', async () => {
  // A correctly-written helper that nothing calls is the `if (false)` lesson:
  // every presence and shape assertion stays green while the feature is dead.
  const start = REG_SRC.indexOf('\nasync function deliverAndArchive');
  const end   = REG_SRC.indexOf('\n/** Failure payload', start);
  assert.ok(start > 0 && end > start, 'deliverAndArchive must exist');
  const body = REG_SRC.slice(start, end);
  const callAt = body.indexOf('await localizeRemoteImage(payload, meta)');
  const sendAt = body.indexOf('sendTool.handler(payload, ctx)');
  assert.ok(callAt > 0, 'localizeRemoteImage must actually be called');
  assert.ok(sendAt > 0, 'the delegation must exist');
  assert.ok(callAt < sendAt, 'localization must happen before delivery');
  assert.doesNotMatch(body.slice(0, callAt), /if\s*\(\s*(?:false|0)\s*\)/,
    'the call must not be gated behind a dead predicate');
});
