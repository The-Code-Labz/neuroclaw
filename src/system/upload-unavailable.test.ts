/**
 * Upload failure text — the error must STOP a guess loop, not start one.
 *
 * THE BUG THIS LOCKS DOWN: `get_upload` on a null-path row replied
 *   `upload was not stored: ${JSON.stringify(u.processed)}`
 * which interpolated the row's provenance blob, including a raw 36-char
 * `attachment_id`. A local model (qwen) read that UUID out of the FAILURE and
 * retyped it into get_attachment_parsed, corrupting it every time — production
 * holds six consecutive garbled attempts at one id, two with non-hex letters
 * and one with markdown emphasis inside the hex. Measured reproduction of a
 * 36-char id on that model class is 0/5; an 8-char handle is 5/5.
 *
 * So the load-bearing assertions here are NEGATIVE:
 *   - no branch of either builder may emit a raw UUID, ever;
 *   - the attachment route is advertised only when the attachment is LIVE
 *     (5 of 6 evicted rows in production point at an attachment that is
 *     already gone, so the old text named a pointer that fails even when
 *     copied perfectly);
 *   - every terminal branch says do-not-retry, because "try another id" is
 *     the only move the model has left otherwise;
 *   - `parsed: true` is a boolean, not content, and must never be served as
 *     derived work.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import — `.env` points DB_PATH at the production database and every spawned
 * shell inherits it, so a `??` here would run this file against real data.
 */
process.env.DB_PATH = '/tmp/upload-unavailable.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `upload-unavailable.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, ` +
    `got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

type SuMod = typeof import('./session-uploads');

let SU: SuMod;

const SES = 'ses-upload-err';

/** Any canonical UUID. The whole point of these builders is that this pattern
 *  never appears in their output, whatever branch is taken. */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** The real attachment_id carried by the evicted fixture. Dead by default —
 *  that is the production-dominant case (1 of 6 evicted rows has a live one). */
const DEAD_ATT = randomUUID();

let idEvicted = '';
let idVision  = '';
let idStub    = '';
let idOrphan  = '';

function seedUpload(opts: {
  name: string;
  processed: Record<string, unknown>;
  evicted: boolean;
  relPath: string | null;
}): string {
  const { getDb } = require('../db') as typeof import('../db');
  const { ensureAlias } = require('./id-alias') as typeof import('./id-alias');
  const db = getDb();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO session_uploads
       (id, session_id, agent_id, source, name, mime, size, kind,
        rel_path, content_hash, processed, created_at, bytes_evicted_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id, SES, null, 'discord', opts.name, 'application/pdf', 1234, 'document',
    opts.relPath, null, JSON.stringify(opts.processed), Date.now(),
    opts.evicted ? Date.now() : null,
  );
  ensureAlias({ kind: 'file', sessionId: SES, uploadId: id, label: opts.name });
  return id;
}

before(async () => {
  try { unlinkSync(process.env.DB_PATH!); } catch { /* first run */ }
  SU = await import('./session-uploads');
  const { getDb } = await import('../db');
  getDb().prepare(`INSERT OR IGNORE INTO sessions (id, created_at) VALUES (?, ?)`)
    .run(SES, Date.now());

  // Evicted + parsed, attachment dead: the exact production row behind the bug.
  idEvicted = seedUpload({
    name: 'promissory.pdf',
    processed: { attachment_id: DEAD_ATT, parsed: true },
    evicted: true, relPath: null,
  });
  // Evicted but carrying a cached vision description: 20 of 177 evicted rows.
  idVision = seedUpload({
    name: 'photo.png',
    processed: { vision_desc: 'A red mug on a beige table.' },
    evicted: true, relPath: null,
  });
  // Never stored: oversized stub. Null path, but NOT evicted.
  idStub = seedUpload({
    name: 'huge.zip',
    processed: { skipped: 'too large to store/parse — 90 MB (limit 25 MB)' },
    evicted: false, relPath: null,
  });
  // Null path with no recorded reason — the defensive third state.
  idOrphan = seedUpload({ name: 'mystery.bin', processed: {}, evicted: false, relPath: null });
});

const rec = (id: string) => {
  const r = SU.getUpload(SES, id);
  assert.ok(r, `fixture ${id} must be readable`);
  return r!;
};

// ───────────────────── no raw ids, on any branch ───────────────────────────

test('the OLD text leaked a UUID — this is the bug, asserted so it cannot return', () => {
  const r = rec(idEvicted);
  const old = `upload was not stored: ${JSON.stringify(r.processed)}`;
  assert.match(old, UUID_RE, 'fixture must reproduce the original leak, else this suite proves nothing');
});

test('every uploadUnavailableError branch emits NO raw UUID', () => {
  const branches: Array<[string, string]> = [
    ['evicted, attachment dead',  SU.uploadUnavailableError(rec(idEvicted), { liveAttachmentIds: new Set() })],
    ['evicted, attachment live',  SU.uploadUnavailableError(rec(idEvicted), { liveAttachmentIds: new Set([DEAD_ATT]) })],
    ['evicted, derived work',     SU.uploadUnavailableError(rec(idVision))],
    ['oversized stub',            SU.uploadUnavailableError(rec(idStub))],
    ['no recorded reason',        SU.uploadUnavailableError(rec(idOrphan))],
    ['no liveness set supplied',  SU.uploadUnavailableError(rec(idEvicted))],
  ];
  for (const [label, text] of branches) {
    assert.doesNotMatch(text, UUID_RE, `${label}: must not print a raw id — that IS the failure mode`);
  }
});

test('uploadMissError lists handles, never the raw ids it is replacing', async () => {
  // A well-formed-but-wrong id: getUpload's self-heal is gated on
  // !isWellFormedId, so substitution garbling like this reaches the error.
  const text = await SU.uploadMissError('ffc522f7-aee1-15fa-b909-69228e72eac5', SES);
  assert.match(text, /@f\d{4}[a-z]{2}/, 'must offer handles the model can actually reproduce');
  const listed = text.split('\n').filter(l => l.trim().startsWith('- '));
  assert.ok(listed.length >= 3, 'must enumerate what DOES exist');
  for (const line of listed) {
    assert.doesNotMatch(line, UUID_RE, `listing must not hand back a 36-char id: ${line}`);
  }
});

// ───────── liveness, not optimism: the dead-pointer advertisement ──────────

test('a DEAD attachment is never advertised as a route', () => {
  const text = SU.uploadUnavailableError(rec(idEvicted), { liveAttachmentIds: new Set() });
  assert.doesNotMatch(text, /get_attachment_parsed/,
    'pointing at an aged-out attachment sends the model after a target that fails even when copied perfectly');
  assert.match(text, /aged out/, 'and it should say the parsed copy is gone, since processed.parsed is true');
});

test('a LIVE attachment is advertised by a handle that ACTUALLY RESOLVES to it', async () => {
  // This test previously asserted only that the output LOOKED like a handle
  // (`/@f\d{4}[a-z]{2}/`) and passed while the advertised handle resolved to
  // the WRONG id. A.S.A.G.I caught it. The shape of a token says nothing about
  // where it points, so the assertion has to go through resolveAlias.
  const { ensureAlias, aliasForTarget, resolveAlias } = await import('./id-alias');

  // Reproduce the REAL path: two independent ensureAlias calls with two
  // different uuids for the same bytes (session-uploads:166 + att-reg:514).
  // seedUpload already minted the upload-facet row; this adds the other one.
  const attHandle = ensureAlias({ kind: 'file', sessionId: SES, attachmentId: DEAD_ATT, label: 'promissory.pdf' });
  assert.ok(attHandle, 'attachment-facet handle must mint');

  const r = rec(idEvicted);
  assert.notEqual(attHandle, r.alias,
    'the two facets land on SEPARATE alias rows — that is the whole trap');

  // The upload handle must NOT be trusted as an attachment handle.
  assert.equal(
    resolveAlias(r.alias!, ['file'], { sessionId: SES, facet: 'attachment' }),
    r.id,
    'resolveAlias falls back to the other facet, so the upload handle yields the UPLOAD id — '
    + 'advertising it for get_attachment_parsed would send the model at a target that misses',
  );

  const correct = aliasForTarget('file', DEAD_ATT, { sessionId: SES, facet: 'attachment' });
  assert.equal(resolveAlias(correct!, ['file'], { sessionId: SES, facet: 'attachment' }), DEAD_ATT,
    'the attachment handle must resolve to the attachment id');

  const text = SU.uploadUnavailableError(rec(idEvicted), {
    liveAttachmentIds: new Set([DEAD_ATT]),
    attachmentHandle: correct,
  });
  assert.match(text, /get_attachment_parsed/, 'the one case where a second route genuinely exists');
  const advertised = text.match(/@f\d{4}[a-z]{2}/)?.[0];
  assert.ok(advertised, 'must advertise a handle');
  assert.equal(
    resolveAlias(advertised, ['file'], { sessionId: SES, facet: 'attachment' }),
    DEAD_ATT,
    'the handle printed in the error must resolve to the LIVE ATTACHMENT, not the upload',
  );
});

test('a live attachment with no handle falls back to list_attachments, never a raw id', () => {
  const text = SU.uploadUnavailableError(rec(idEvicted), {
    liveAttachmentIds: new Set([DEAD_ATT]), attachmentHandle: null,
  });
  assert.match(text, /list_attachments/, 'the escape route when no handle exists');
  assert.doesNotMatch(text, UUID_RE, 'and still never a 36-char id');
});

test('an absent liveness set advertises nothing — failure is the safe default', () => {
  // The registry wraps the lookup in try/catch; if the registry import throws,
  // `liveAttachmentIds` is undefined. That must not become "assume it's live".
  const text = SU.uploadUnavailableError(rec(idEvicted));
  assert.doesNotMatch(text, /get_attachment_parsed/, 'unknown liveness must not be optimistic');
  // Asserting the ABSENCE of one tool name is too narrow: the no-handle branch
  // makes the same optimistic claim ("the parsed text is still available")
  // without naming that tool, so a liveness regression could slip past a
  // name-only check. Assert the property instead — unknown liveness must take
  // the TERMINAL branch.
  assert.doesNotMatch(text, /still available/,
    'unknown liveness must not claim the parsed text survives, in any wording');
  assert.match(text, /no id can work/, 'it must take the terminal branch');
  assert.match(text, /re-send the file/, 'and name the only real recovery');
});

// ─────────────────── every terminal branch must say stop ──────────────────

test('terminal branches tell the model to stop rather than try another id', () => {
  for (const [label, text] of [
    ['evicted', SU.uploadUnavailableError(rec(idEvicted), { liveAttachmentIds: new Set() })],
    ['stub',    SU.uploadUnavailableError(rec(idStub))],
    ['orphan',  SU.uploadUnavailableError(rec(idOrphan))],
  ] as Array<[string, string]>) {
    assert.match(text, /Do NOT retry/, `${label}: must forbid the retry`);
    assert.match(text, /no id can work/, `${label}: must kill the "try a different id" move specifically`);
  }
});

test('the evicted branch names the only real recovery: re-send the file', () => {
  const text = SU.uploadUnavailableError(rec(idEvicted), { liveAttachmentIds: new Set() });
  assert.match(text, /re-send the file/, 'a re-upload restores the row and its derived work (persistUpload)');
});

test('the stub branch surfaces the recorded reason verbatim', () => {
  const text = SU.uploadUnavailableError(rec(idStub));
  assert.match(text, /too large to store\/parse/, 'the note already explains it — do not paraphrase it away');
  assert.doesNotMatch(text, /expired/, 'a never-stored stub did not expire; conflating them misleads the user');
});

test('uploadMissError stops dead when the session has no uploads at all', async () => {
  const text = await SU.uploadMissError('whatever', 'ses-with-nothing');
  assert.match(text, /NO uploads at all/);
  assert.match(text, /Do NOT retry/, 'there is no id that could ever work, so say so');
});

// ──────────────── derived work: content vs. mere pointers ─────────────────

test('derivedWorkOf returns real content and refuses pointers/flags', () => {
  assert.equal(SU.derivedWorkOf(rec(idVision))?.vision_desc, 'A red mug on a beige table.');
  assert.equal(SU.derivedWorkOf(rec(idEvicted)), null,
    '`parsed: true` is a boolean and `attachment_id` is a pointer — neither is readable content');
  assert.equal(SU.derivedWorkOf(rec(idStub)), null);
});

test('derivedWorkOf ignores blank and non-string values', () => {
  const r = rec(idVision);
  assert.equal(SU.derivedWorkOf({ ...r, processed: { vision_desc: '   ' } }), null, 'whitespace is not content');
  assert.equal(SU.derivedWorkOf({ ...r, processed: { vision_desc: 42 } }), null, 'a number is not a description');
  assert.equal(SU.derivedWorkOf({ ...r, processed: { transcript: 'spoken words' } })?.transcript, 'spoken words');
});

// ───────────────────────── structural guards ──────────────────────────────

const SRC = (p: string) => readFileSync(path.join(__dirname, p), 'utf8');

/** Code lines only — a claim satisfied by a comment proves nothing. */
const codeLines = (src: string) =>
  src.split('\n')
     .filter(l => { const t = l.trim(); return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*'); })
     .join('\n');

test('registry no longer stringifies `processed` into a failure message', () => {
  const code = codeLines(SRC('../tools/registry.ts'));
  assert.doesNotMatch(
    code, /upload was not stored: \$\{JSON\.stringify/,
    'that single interpolation is the entire defect — it put a raw attachment_id in front of a local model',
  );
});

test('both upload tools route misses through uploadMissError', () => {
  const code = codeLines(SRC('../tools/registry.ts'));
  const bare = code.match(/error: `no upload with id \$\{args\.id\}`/g) ?? [];
  assert.equal(bare.length, 0, 'a bare miss gives the model nothing to correct against, so it guesses again');
  const routed = code.match(/uploadMissError\(args\.id, ctx\.sessionId\)/g) ?? [];
  assert.equal(routed.length, 2, 'get_upload AND analyze_image — guarding one door leaves the other open');
});

// ───────── cross-registry misses: the right id, the wrong tool ────────────

test('attachmentMissError recognizes a well-formed UPLOAD id and redirects to get_upload', async () => {
  const AR = await import('./attachment-registry') as typeof import('./attachment-registry');
  const uploadId = seedUpload({
    name: 'cross-reg-upload.pdf', processed: {}, evicted: false, relPath: 'x/cross-reg-upload.pdf',
  });
  const text = await AR.attachmentMissError(uploadId, SES);
  assert.match(text, /IS a valid id, it's just an UPLOAD id/, 'must tell the model the id is real, just wrong tool');
  assert.match(text, /get_upload/, 'must name the correct tool to call instead');
  assert.doesNotMatch(text, /Do NOT retry with a different id/, 'this is not a dead end — a fix exists');
});

test('uploadMissError recognizes a well-formed ATTACHMENT id and redirects to get_attachment_parsed', async () => {
  const AR = await import('./attachment-registry') as typeof import('./attachment-registry');
  const reg = AR.registerAttachment({
    sessionId: SES, name: 'cross-reg-attachment.txt', data: Buffer.from('hello').toString('base64'),
  });
  assert.ok(reg.ok, 'fixture setup: registerAttachment must succeed');
  if (!reg.ok) return;
  const text = await SU.uploadMissError(reg.descriptor.id, SES);
  assert.match(text, /IS a valid id, it's just an ATTACHMENT id/, 'must tell the model the id is real, just wrong tool');
  assert.match(text, /get_attachment_parsed/, 'must name the correct tool to call instead');
});

test('attachmentMissError with a genuinely unknown id still falls through to the normal listing', async () => {
  const AR = await import('./attachment-registry') as typeof import('./attachment-registry');
  const text = await AR.attachmentMissError(randomUUID(), SES);
  assert.doesNotMatch(text, /UPLOAD id/, 'an id that matches nothing in either registry must not claim cross-registry hit');
});

test('the advertised attachment handle is looked up by facet, never taken from u.alias', () => {
  const code = codeLines(SRC('../tools/registry.ts'));
  assert.match(
    code, /aliasForTarget\('file', attId, \{\s*sessionId: ctx\.sessionId, facet: 'attachment',/,
    'the handle must come from the ATTACHMENT id with facet attachment',
  );
  assert.doesNotMatch(
    code, /attachmentHandle\s*[:=]\s*u\.alias/,
    'u.alias is the UPLOAD-facet handle; as an attachment handle it resolves to the upload id '
    + '(id-alias.ts:492-494 other-facet fallback) and getAttachment misses it',
  );
  const su = codeLines(SRC('./session-uploads.ts'));
  assert.doesNotMatch(
    su, /get_attachment_parsed\(\{ id: "\$\{u\.alias\}"/,
    'the builder must not reach for the upload handle either',
  );
});

test('list_uploads flags rows the agent cannot open', () => {
  const code = codeLines(SRC('../tools/registry.ts'));
  // Without these, list_uploads is the second half of the loop: the agent calls
  // it to recover from a get_upload failure, sees the file plainly listed, and
  // reissues the identical failing call. That is Horikita's 4-step trace.
  assert.match(code, /bytes_available: !!u\.path/, 'a dead row must not look live');
  assert.match(code, /unavailable_reason/,         'and must say why');
  assert.match(code, /handle: u\.alias/,           'and must offer the token the model can reproduce');
});

test('the uploads context block scopes "do not claim unavailable" to live files', () => {
  const src = SRC('./session-uploads.ts');
  assert.match(src, /For any file NOT marked expired: do NOT claim it is unavailable/,
    'unscoped, that instruction told the agent to keep hunting for bytes that no longer exist — '
    + 'and 177 of 203 upload rows are expired');
});
