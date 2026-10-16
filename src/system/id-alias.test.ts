/**
 * id-alias layer — short per-session handles so a model never retypes a UUID.
 *
 * The assertions that carry the whole feature are the SAFETY ones, not the
 * happy path. This layer rewrites tool arguments in flight, so the tests that
 * matter are the ones proving it refuses to rewrite anything it was not
 * explicitly told to:
 *
 *   - a handle-shaped value in a NON-id param (a bash command, a prompt) is
 *     left byte-identical;
 *   - a generic `id` on a non-file tool (manage_task) is never touched;
 *   - an unresolvable handle passes through rather than being guessed at;
 *   - session A's handle never resolves against session B's files.
 *
 * Runs against a throwaway DB. DB_PATH is assigned UNCONDITIONALLY before any
 * import — `.env` points DB_PATH at the production database and every spawned
 * shell inherits it, so a `??` here would run this file against real data.
 */
process.env.DB_PATH = '/tmp/id-alias.test.db';

if (!/^\/tmp\/.*\.test\.db$/.test(process.env.DB_PATH)) {
  throw new Error(
    `id-alias.test: refusing to run — DB_PATH must be a /tmp/*.test.db throwaway, ` +
    `got ${process.env.DB_PATH}. This test unlinks its DB file.`,
  );
}

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

type AliasMod = typeof import('./id-alias');
type ArgsMod  = typeof import('../tools/id-alias-args');

let A: AliasMod;
let G: ArgsMod;

const SES   = 'ses-alpha';
const OTHER = 'ses-beta';
const ATT   = '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2d';
const UPL   = 'a1b2c3d4-e5f6-4a7b-9c8d-0e1f2a3b4c5d';

before(async () => {
  try { unlinkSync(process.env.DB_PATH!); } catch { /* first run */ }
  A = await import('./id-alias');
  G = await import('../tools/id-alias-args');
});

// ─────────────────────────── grammar ───────────────────────────────────────

test('handle grammar accepts @fN and rejects everything that could collide', () => {
  for (const good of ['@f1', '@f12', '@F3', ' @f7 ']) {
    assert.ok(A.isAlias(good), `${good} should be a handle`);
  }
  for (const bad of [
    'f1',            // bare — collides with spreadsheet cells, register names
    'F1',
    '@file1',        // not the grammar
    '@f',            // no number
    '@f12345',       // over 4 digits
    '',
    ATT,             // a real UUID is never a handle
    '@f1 and more',
  ]) {
    assert.equal(A.isAlias(bad), false, `${JSON.stringify(bad)} must NOT be a handle`);
  }
});

// ─────────────────────── mint / resolve round trip ─────────────────────────

test('mint then resolve returns the concrete id', () => {
  const alias = A.ensureAlias({ sessionId: SES, attachmentId: ATT, label: 'report.pdf' });
  assert.equal(alias, '@f1', 'first handle in a session is @f1');
  assert.equal(A.resolveAlias(SES, '@f1', 'attachment'), ATT);
  assert.equal(A.resolveAlias(SES, '@F1', 'attachment'), ATT, 'case-insensitive');
});

test('minting the same id twice reuses the handle instead of allocating a second', () => {
  const again = A.ensureAlias({ sessionId: SES, attachmentId: ATT, label: 'report.pdf' });
  assert.equal(again, '@f1', 'a re-register must not issue @f2 for a file already known as @f1');
});

test('one handle carries BOTH ids for the same file (upload + attachment backfill)', () => {
  // The normal web-upload path persists an upload AND registers an attachment
  // for the same bytes. Two handles for one file is the confusion this layer
  // exists to remove.
  const first = A.ensureAlias({ sessionId: SES, uploadId: UPL, label: 'photo.png' });
  assert.equal(first, '@f2');
  const second = A.ensureAlias({ sessionId: SES, uploadId: UPL, attachmentId: 'att-for-photo', label: 'photo.png' });
  assert.equal(second, '@f2', 'backfill must reuse the row, not allocate @f3');

  assert.equal(A.resolveAlias(SES, '@f2', 'upload'), UPL);
  assert.equal(A.resolveAlias(SES, '@f2', 'attachment'), 'att-for-photo',
    'the same handle serves whichever id the calling tool actually wants');
});

test('a handle lacking the requested kind falls back to the other id', () => {
  // @f1 is attachment-only. Asking for an upload still lands on the right FILE;
  // the tool reports a kind mismatch far more usefully than a bare not-found.
  assert.equal(A.resolveAlias(SES, '@f1', 'upload'), ATT);
});

// ─────────────────────────── safety: isolation ─────────────────────────────

test('SECURITY: a handle never resolves across sessions', () => {
  A.ensureAlias({ sessionId: OTHER, attachmentId: 'beta-doc', label: 'other.pdf' });
  assert.equal(A.resolveAlias(OTHER, '@f1', 'attachment'), 'beta-doc',
    'each session numbers its own handles from 1');
  assert.equal(A.resolveAlias(SES, '@f1', 'attachment'), ATT,
    "session alpha's @f1 is unaffected by session beta minting its own @f1");
});

test('allocation never recycles a handle after a delete', () => {
  const { getDb } = require('../db') as typeof import('../db');
  const before = A.listAliases(SES).length;
  A.ensureAlias({ sessionId: SES, attachmentId: 'doomed', label: 'tmp.txt' });
  const doomed = A.aliasForId(SES, 'doomed', 'attachment');
  assert.ok(doomed, 'precondition: the doomed file got a handle');

  getDb().prepare('DELETE FROM id_aliases WHERE session_id = ? AND alias = ?').run(SES, doomed);
  const next = A.ensureAlias({ sessionId: SES, attachmentId: 'fresh', label: 'fresh.txt' });

  assert.notEqual(next, doomed,
    'reissuing a deleted handle would silently repoint an id the model is still holding at a different file');
  assert.ok(A.listAliases(SES).length >= before, 'sanity: the session still has handles');
});

// ──────────────── safety: argument resolution is additive only ─────────────

test('a declared file-id param IS resolved', () => {
  const args = { id: '@f1' };
  const subs = G.resolveAliasArgs('get_attachment', args, SES);
  assert.equal(args.id, ATT, 'the handle is replaced with the concrete id');
  assert.equal(subs.length, 1);
  assert.deepEqual({ param: subs[0].param, to: subs[0].to }, { param: 'id', to: ATT });
});

test('CORRUPTION GUARD: a handle-shaped value in a non-id param is left byte-identical', () => {
  // The dangerous version of this feature scans every string for the grammar.
  // `@f1` is a legal thing to type in a shell, a prompt, or a search query.
  const args = { command: 'echo "@f1"', query: '@f1', prompt: 'summarise @f1 for me' };
  const subs = G.resolveAliasArgs('bash_run', args, SES);
  assert.equal(subs.length, 0);
  assert.deepEqual(args, { command: 'echo "@f1"', query: '@f1', prompt: 'summarise @f1 for me' });
});

test('CORRUPTION GUARD: a generic `id` on a non-file tool is never resolved', () => {
  // manage_task({ id }) is a task id. Resolving it against the FILE table would
  // point a task update at a document.
  const args = { id: '@f1', status: 'done' };
  const subs = G.resolveAliasArgs('manage_task', args, SES);
  assert.equal(subs.length, 0);
  assert.equal(args.id, '@f1', 'untouched');
});

test('an unresolvable handle passes through rather than being guessed at', () => {
  const args = { id: '@f99' };
  const subs = G.resolveAliasArgs('get_attachment', args, SES);
  assert.equal(subs.length, 0);
  assert.equal(args.id, '@f99',
    'the tool then reports its normal not-found, which already lists the real ids');
});

test('a real UUID passes through untouched', () => {
  const args = { id: ATT };
  G.resolveAliasArgs('get_attachment', args, SES);
  assert.equal(args.id, ATT, 'frontier models that can copy the id keep working');
});

test('no sessionId means no resolution at all', () => {
  const args = { id: '@f1' };
  assert.equal(G.resolveAliasArgs('get_attachment', args, null).length, 0);
  assert.equal(args.id, '@f1');
});

test('kind is chosen per tool, not per value', () => {
  const asAttachment = { id: '@f2' };
  G.resolveAliasArgs('get_attachment', asAttachment, SES);
  assert.equal(asAttachment.id, 'att-for-photo');

  const asUpload = { id: '@f2' };
  G.resolveAliasArgs('analyze_image', asUpload, SES);
  assert.equal(asUpload.id, UPL, 'the same handle resolves to the UPLOAD id for an upload tool');
});

test('notebook_add_source resolves a handle but leaves a URL alone', () => {
  const asHandle = { source: '@f1' };
  G.resolveAliasArgs('notebook_add_source', asHandle, SES);
  assert.equal(asHandle.source, ATT);

  const asUrl = { source: 'https://example.com/paper.pdf' };
  G.resolveAliasArgs('notebook_add_source', asUrl, SES);
  assert.equal(asUrl.source, 'https://example.com/paper.pdf', 'the URL branch is untouched');
});

test('MUTATION IS IN PLACE — the caller\'s object reference is what changes', () => {
  // Load-bearing: both adapters pass the SAME object as `invokeTool({ args })`
  // and as the captured `run: () => handler(args)` closure. If this function
  // ever returned a clone instead of mutating, the handler would receive the
  // unresolved handle and the whole layer would silently no-op.
  const args: Record<string, unknown> = { id: '@f1' };
  const sameRef = args;
  G.resolveAliasArgs('get_attachment', args, SES);
  assert.equal(sameRef.id, ATT, 'the original reference observes the substitution');
});

// ───────────────────────── structural wiring guards ────────────────────────

function sourceOf(rel: string): string {
  return readFileSync(path.join(__dirname, rel), 'utf8');
}

test('STRUCTURAL: invokeTool calls the resolver, and does so before the trace', () => {
  const src = sourceOf('../tools/tool-middleware.ts');
  const callIdx  = src.indexOf('resolveAliasArgs(');
  const traceIdx = src.indexOf('logToolCall(params.name');
  assert.ok(callIdx > 0, 'invokeTool must call resolveAliasArgs — without it the whole layer is dead code');
  assert.ok(traceIdx > 0, 'precondition: the trace call is still here');
  assert.ok(callIdx < traceIdx,
    'resolution must precede the trace so run_steps records the id actually executed');
});

test('STRUCTURAL: the resolver is keyed on param names, never on a bare value scan', () => {
  const src = sourceOf('../tools/id-alias-args.ts');
  assert.ok(/BY_PARAM_NAME\[param\]/.test(src), 'param-name lookup must drive resolution');
  assert.ok(!/JSON\.stringify\(args\)[\s\S]{0,80}replace\(/.test(src),
    'a whole-args string replace would rewrite content and is forbidden');
});

test('STRUCTURAL: both context blocks surface the handle', () => {
  assert.ok(/\$\{d\.alias\}/.test(sourceOf('./attachment-registry.ts')),
    'the attachment block must print the handle, or the model never learns it exists');
  assert.ok(/\$\{u\.alias\}/.test(sourceOf('./session-uploads.ts')),
    'the uploads block must print the handle');
});
