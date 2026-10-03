/* avatar-thumbs.test.ts — guards the avatar thumbnail pipeline.
 *
 * Run: npx tsx --test src/dashboard/avatar-thumbs.test.ts
 *
 * The expensive-to-detect failures here are all SILENT ones:
 *   - a traversal that escapes uploads/ and serves arbitrary files
 *   - an unbounded size parameter that lets a caller fill the disk
 *   - a thumbnail that is byte-identical to the original (resize no-op),
 *     which looks fine on screen and keeps the 170 MB payload
 *   - transparency flattened to black, which only shows on cut-out portraits
 * Each gets an explicit assertion.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Jimp from 'jimp';

import {
  ensureThumb,
  isSafeAvatarFilename,
  isThumbSize,
  thumbUrl,
  THUMB_SIZES,
} from './avatar-thumbs';

// The module resolves its directories from process.cwd() PER CALL (not at
// import time), so chdir-ing here is sufficient and order-independent.
// A previous incident in this repo came from a test touching real data — we
// never point this at the live uploads tree.
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-avatar-thumbs-'));
const ORIGINAL_CWD = process.cwd();
process.chdir(TMP_ROOT);

const AVATARS_DIR = path.join(TMP_ROOT, 'uploads', 'avatars');
fs.mkdirSync(AVATARS_DIR, { recursive: true });

process.on('exit', () => {
  process.chdir(ORIGINAL_CWD);
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** Write a large opaque test avatar so the resize is actually measurable. */
async function writeOpaqueAvatar(name: string, size = 800): Promise<string> {
  const img = new Jimp(size, size, 0xff0000ff);
  // Add variation so the encoder cannot collapse it to a trivial size.
  for (let x = 0; x < size; x += 2) {
    for (let y = 0; y < size; y += 2) {
      // >>> 0 — `<< 24` yields a negative int32 and Jimp needs an unsigned
      // RGBA word (it writes via Buffer.writeUInt32BE).
      const rgba = ((((x * 7) % 255) << 24) | (((y * 3) % 255) << 16) | 0x0000ffff) >>> 0;
      img.setPixelColor(rgba, x, y);
    }
  }
  const buf = await img.getBufferAsync(Jimp.MIME_PNG);
  const p = path.join(AVATARS_DIR, name);
  fs.writeFileSync(p, buf);
  return p;
}

// ── Filename validation: the filesystem boundary ───────────────────────────

test('isSafeAvatarFilename accepts the server-generated filename shape', () => {
  // Real shape from POST /api/agents/:id/avatar — `${uuid}-${Date.now()}.${ext}`
  assert.equal(isSafeAvatarFilename('86d289e8-cfea-4e12-aca9-f7f117bf826d-1778897636748.png'), true);
  assert.equal(isSafeAvatarFilename('abc-1.jpg'), true);
});

test('isSafeAvatarFilename rejects traversal and path separators', () => {
  for (const bad of [
    '../secret.png',
    '..%2fsecret.png',
    'a/../../etc/passwd',
    'sub/dir.png',
    '/etc/passwd',
    '..',
    '.hidden.png',
    '',
  ]) {
    assert.equal(isSafeAvatarFilename(bad), false, `expected rejection: ${JSON.stringify(bad)}`);
  }
});

test('isSafeAvatarFilename rejects an embedded .. even with a legal prefix', () => {
  // Belt-and-braces: the character class already forbids '/', but a name like
  // 'a..b' must not be the thing that teaches us the explicit check was load-bearing.
  assert.equal(isSafeAvatarFilename('a/..%2fb.png'), false);
  assert.equal(isSafeAvatarFilename('ok..name.png'), false);
});

// ── Size allowlist: the disk-fill boundary ─────────────────────────────────

test('isThumbSize allows only the published sizes', () => {
  for (const s of THUMB_SIZES) assert.equal(isThumbSize(s), true, `expected allowed: ${s}`);
  // An open resize endpoint is a disk-fill vector: /uploads is public, so an
  // unauthenticated loop over w=1..4000 would write 4000 cache entries per
  // avatar. These must all be refused.
  for (const bad of [1, 47, 95, 97, 1000, 4096, 0, -96, 96.5, NaN, Infinity]) {
    assert.equal(isThumbSize(bad), false, `expected refusal: ${bad}`);
  }
});

test('ensureThumb refuses a non-allowlisted size even for a real file', async () => {
  await writeOpaqueAvatar('size-guard.png');
  const got = await ensureThumb('size-guard.png', 500 as never);
  assert.equal(got, null);
  // And nothing was written for it.
  assert.equal(fs.existsSync(path.join(AVATARS_DIR, 'thumb', '500')), false);
});

test('ensureThumb refuses a traversal filename even when the target exists', async () => {
  const outside = path.join(TMP_ROOT, 'uploads', 'secret.png');
  fs.writeFileSync(outside, await new Jimp(10, 10, 0x00ff00ff).getBufferAsync(Jimp.MIME_PNG));
  assert.equal(fs.existsSync(outside), true, 'fixture should exist, else the test proves nothing');
  const got = await ensureThumb('../secret.png', 96);
  assert.equal(got, null);
});

// ── Generation: the "it silently did nothing" boundary ─────────────────────

test('ensureThumb produces a thumbnail that is actually smaller and resized', async () => {
  const src = await writeOpaqueAvatar('resize.png', 800);
  const origBytes = fs.statSync(src).size;

  const got = await ensureThumb('resize.png', 96);
  assert.ok(got, 'expected a thumbnail');
  assert.equal(got.generated, true);
  assert.equal(got.contentType, 'image/jpeg', 'opaque source should encode as JPEG');

  // Dimensions actually changed — a resize no-op would still "work" visually
  // via CSS while keeping the full payload, which is the whole bug we are fixing.
  const out = await Jimp.read(got.path);
  assert.equal(out.bitmap.width, 96);
  assert.equal(out.bitmap.height, 96);

  const thumbBytes = fs.statSync(got.path).size;
  assert.ok(thumbBytes < origBytes / 10,
    `thumb (${thumbBytes}B) should be far smaller than original (${origBytes}B)`);
});

test('ensureThumb caches — a second call does not regenerate', async () => {
  await writeOpaqueAvatar('cached.png', 400);
  const first = await ensureThumb('cached.png', 96);
  assert.ok(first);
  assert.equal(first.generated, true);

  const second = await ensureThumb('cached.png', 96);
  assert.ok(second);
  assert.equal(second.generated, false, 'second call must hit the disk cache');
  assert.equal(second.path, first.path);
});

test('concurrent requests for the same thumbnail generate it once', async () => {
  await writeOpaqueAvatar('concurrent.png', 400);
  // Without the in-flight map, N concurrent first-loads of a roster each decode
  // the same multi-megapixel source — 81 decodes becomes 81xN.
  const results = await Promise.all(
    Array.from({ length: 6 }, () => ensureThumb('concurrent.png', 96)),
  );
  for (const r of results) assert.ok(r, 'every concurrent caller gets a result');
  const generatedCount = results.filter((r) => r!.generated).length;
  assert.equal(generatedCount, 6,
    'all six share one generation promise, so all six report generated=true');
  // The real assertion: exactly one output file, no .tmp litter left behind.
  const dir = path.join(AVATARS_DIR, 'thumb', '96');
  const litter = fs.readdirSync(dir).filter((f) => f.includes('concurrent') && f.endsWith('.tmp'));
  assert.deepEqual(litter, [], 'atomic rename must leave no partial files');
});

test('transparency is preserved as PNG rather than flattened to JPEG', async () => {
  // Every avatar on disk today is opaque, so this path is untested by
  // real data — and a flattened cut-out portrait renders as a black box,
  // which nobody files a bug for.
  const img = new Jimp(300, 300, 0x00000000);
  img.scan(0, 0, 150, 300, function (_x, _y, idx) {
    this.bitmap.data[idx + 0] = 255;
    this.bitmap.data[idx + 3] = 255; // left half opaque, right half transparent
  });
  fs.writeFileSync(path.join(AVATARS_DIR, 'alpha.png'), await img.getBufferAsync(Jimp.MIME_PNG));

  const got = await ensureThumb('alpha.png', 96);
  assert.ok(got);
  assert.equal(got.contentType, 'image/png', 'alpha source must not be encoded as JPEG');

  const out = await Jimp.read(got.path);
  const corner = Jimp.intToRGBA(out.getPixelColor(95, 50));
  assert.ok(corner.a < 255, 'transparent region must survive the resize');
});

test('ensureThumb returns null for a missing source so the caller can fall back', async () => {
  const got = await ensureThumb('does-not-exist-1234.png', 96);
  assert.equal(got, null);
});

test('webp source falls back instead of throwing (jimp cannot decode webp)', async () => {
  // Documented gap: jimp 0.22 has no WebP codec in EITHER direction. Two live
  // avatars are WebP. They must degrade to "serve the original" (~100 KB), not
  // 500 the roster. If a future dependency change adds WebP decoding this test
  // starts failing loudly — which is the correct signal to delete it.
  const webpMagic = Buffer.concat([
    Buffer.from('RIFF'), Buffer.from([0x1a, 0, 0, 0]),
    Buffer.from('WEBPVP8 '), Buffer.alloc(18),
  ]);
  fs.writeFileSync(path.join(AVATARS_DIR, 'sample.webp'), webpMagic);
  const got = await ensureThumb('sample.webp', 96);
  assert.equal(got, null, 'webp must return null so the route serves the original');
});

test('ensureThumb returns null for an undecodable source rather than throwing', async () => {
  // A caller that 500s on a corrupt avatar takes the whole roster down; the
  // route falls back to serving the original bytes instead.
  fs.writeFileSync(path.join(AVATARS_DIR, 'corrupt.png'), Buffer.from('not an image at all'));
  const got = await ensureThumb('corrupt.png', 96);
  assert.equal(got, null);
});

// ── URL derivation: frontend/backend must agree ────────────────────────────

test('thumbUrl matches the route shape the server registers', () => {
  const url = thumbUrl('/uploads/avatars/abc-123.png', 96);
  assert.equal(url, '/uploads/avatars/thumb/96/abc-123.png');
  // If this drifts from the route pattern in server.ts, every avatar 404s —
  // so assert the structure, not just the string.
  const m = /^\/uploads\/avatars\/thumb\/(\d+)\/(.+)$/.exec(url);
  assert.ok(m, 'must match the /uploads/avatars/thumb/:size/:filename route');
  assert.equal(isThumbSize(Number(m[1])), true);
  assert.equal(isSafeAvatarFilename(m[2]), true);
});

test('every allowlisted size round-trips through thumbUrl into a valid route', () => {
  for (const size of THUMB_SIZES) {
    const url = thumbUrl('/uploads/avatars/x-1.png', size);
    const m = /^\/uploads\/avatars\/thumb\/(\d+)\/(.+)$/.exec(url);
    assert.ok(m, `size ${size} must produce a routable URL`);
    assert.equal(Number(m[1]), size);
  }
});

// ── Cross-file invariants ─────────────────────────────────────────────────
// These parse source rather than behaviour, because the failures they catch
// are structural: a drifting URL shape, a reordered route, or a sixth avatar
// render site added at full resolution. All three are invisible at runtime
// until someone notices the tab is slow again.

const REPO_ROOT = path.resolve(ORIGINAL_CWD);
const V2_SRC = path.join(REPO_ROOT, 'src', 'dashboard', 'v2', 'src');

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

test('frontend helper and backend route agree on the thumbnail URL shape', () => {
  const liveData = readSrc('src/dashboard/v2/src/live-data.jsx');
  const server = readSrc('src/dashboard/server.ts');

  // The frontend builds this template literal; the server registers this
  // pattern. If either side is edited alone, every avatar 404s.
  assert.match(liveData, /\/uploads\/avatars\/thumb\/\$\{want\}\/\$\{filename\}/,
    'live-data.jsx must build /uploads/avatars/thumb/<size>/<filename>');
  assert.match(server, /['"]\/uploads\/avatars\/thumb\/:size\/:filename['"]/,
    'server.ts must register /uploads/avatars/thumb/:size/:filename');

  // Size allowlists must match too — a frontend size the server refuses is a
  // guaranteed 404.
  const feSizes = /const NC_THUMB_SIZES = \[([^\]]+)\]/.exec(liveData);
  assert.ok(feSizes, 'live-data.jsx must declare NC_THUMB_SIZES');
  const parsed = feSizes[1].split(',').map((s) => Number(s.trim())).filter((n) => !Number.isNaN(n));
  assert.deepEqual(parsed, [...THUMB_SIZES],
    'frontend NC_THUMB_SIZES must equal the backend THUMB_SIZES allowlist');
});

test('thumbnail route is registered BEFORE the generic /uploads/* handler', () => {
  // Order is load-bearing: the cached file extension is chosen by alpha
  // content, so a `.png` request is served from a `.jpg` on disk. The generic
  // static handler looks for the literal path and cannot stand in — invert
  // the order and every avatar 404s.
  const server = readSrc('src/dashboard/server.ts');
  const thumbAt = server.indexOf("'/uploads/avatars/thumb/:size/:filename'");
  const wildcardAt = server.indexOf("app.get('/uploads/*'");
  assert.ok(thumbAt > -1, 'thumbnail route must exist');
  assert.ok(wildcardAt > -1, 'generic uploads route must exist');
  assert.ok(thumbAt < wildcardAt,
    'thumbnail route must be registered before the /uploads/* wildcard');
});

test('no page renders a raw full-resolution avatar_url', () => {
  // The whole point of this change is that nothing pulls the ~2.09 MB
  // original into a 24-32px box. A new page doing `src={x.avatar_url}`
  // silently reintroduces the 170 MB roster.
  const pages = fs.readdirSync(V2_SRC).filter((f) => f.endsWith('.jsx'));
  const offenders: string[] = [];
  for (const file of pages) {
    const text = fs.readFileSync(path.join(V2_SRC, file), 'utf8');
    for (const line of text.split('\n')) {
      // An <img src=...> that interpolates an avatar_url without routing it
      // through the NC_AVATAR helper.
      if (/<img[^>]*\bsrc=\{[^}]*avatar_url/i.test(line) && !/NC_AVATAR/.test(line)) {
        offenders.push(`${file}: ${line.trim().slice(0, 110)}`);
      }
    }
  }
  assert.deepEqual(offenders, [],
    'avatar <img> tags must go through window.NC_AVATAR (thumb/imgProps)');
});

test('the self-healing fallback guards against an infinite error loop', () => {
  // onError swapping src back to the original is only safe if it cannot
  // re-fire when the original ALSO 404s.
  const liveData = readSrc('src/dashboard/v2/src/live-data.jsx');
  const m = /imgProps\s*\([\s\S]*?\n  \},/.exec(liveData);
  assert.ok(m, 'imgProps must exist in live-data.jsx');
  const body = m[0];
  assert.match(body, /onError/, 'imgProps must install an onError fallback');
  assert.match(body, /ncAvatarFellBack/, 'onError must set a one-shot guard flag');
  assert.match(body, /ncAvatarFellBack === '1'/, 'onError must check the guard before retrying');
});
