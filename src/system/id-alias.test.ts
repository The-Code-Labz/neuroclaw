/**
 * id-alias layer — short handles so a model never retypes a UUID.
 *
 * The assertions that carry the whole feature are the SAFETY ones, not the
 * happy path. This layer rewrites tool arguments in flight, so the tests that
 * matter are the ones proving it refuses to rewrite anything it was not
 * explicitly told to, and the ones proving a MISTYPED handle resolves to
 * nothing rather than to a neighbour:
 *
 *   - a handle-shaped value in a NON-id param (a bash command, a prompt) is
 *     left byte-identical;
 *   - a generic `id` on a non-file tool (manage_task) is never touched;
 *   - a handle of the WRONG KIND in a declared param refuses to substitute;
 *   - a slipped digit fails the checksum, so nothing resolves;
 *   - an unresolvable handle passes through rather than being guessed at;
 *   - session A's file handle never resolves against session B's files;
 *   - an irreversible call refuses handles outright.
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
import { unlinkSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

type AliasMod = typeof import('./id-alias');
type ArgsMod  = typeof import('../tools/id-alias-args');

let A: AliasMod;
let G: ArgsMod;

const SES   = 'ses-alpha';
const OTHER = 'ses-beta';
const ATT   = '3f2a1b8c-9d4e-4f1a-8b2c-7e6d5a4b3c2d';
const UPL   = 'a1b2c3d4-e5f6-4a7b-9c8d-0e1f2a3b4c5d';
const DOC_A = '05698cd0-a4b2-47e4-b4c3-e10e0ae291a0';
const DOC_B = '25b355a2-245b-4c45-b679-81f606d369f9';
const NB_A  = '5be01bd2-efc4-4c17-b29a-777bde73a61c';

before(async () => {
  try { unlinkSync(process.env.DB_PATH!); } catch { /* first run */ }
  A = await import('./id-alias');
  G = await import('../tools/id-alias-args');
});

// ─────────────────────────── grammar ───────────────────────────────────────

test('current grammar is @<kind><4 digits><2 checksum letters>', () => {
  const d = A.formatHandle('document', 3);
  // `\d{4}` not `\d{1,4}`: a loose quantifier here would accept the shorter
  // renderings whose deletion lands on another live token, so this assertion is
  // part of the length defence rather than cosmetic.
  assert.match(d, /^@d\d{4}[a-z]{2}$/, `${d} must match the current grammar`);
  assert.ok(A.isAlias(d));
  assert.ok(A.isAlias(` ${d.toUpperCase()} `), 'trim + case-insensitive');
});

test('grammar rejects everything that could collide with real content', () => {
  for (const bad of [
    'f1',                    // bare — collides with spreadsheet cells, registers
    'F1',
    '@file1',                // not the grammar
    '@f',                    // no number
    '@f12345ab',             // over 4 digits
    '',
    ATT,                     // a real UUID is never a handle
    '@d0003qi and more',     // embedded in prose
    // These two carry a FULL-WIDTH seq on purpose. With a short seq they would
    // be rejected for their LENGTH and so would test nothing about the kind
    // letter or the checksum width they are named for.
    '@z0001ab',              // unknown kind letter
    '@d0003q',               // one checksum letter, not two
  ]) {
    assert.equal(A.isAlias(bad), false, `${JSON.stringify(bad)} must NOT be a handle`);
  }
});

test('LEGACY: Phase-1 checksum-less @fN is grandfathered, but ONLY for files', () => {
  // Phase 1 is LIVE (18 rows across 8 sessions at time of writing) and a model
  // may be holding `@f1` right now. Rejecting it would break a live handle.
  const f = A.parseHandle('@f1');
  assert.ok(f, '@f1 must still parse');
  assert.equal(f.kind, 'file');
  assert.equal(f.legacy, true);

  // A kind introduced AFTER the checksum became mandatory must never gain an
  // unchecksummed grammar it never had.
  assert.equal(A.parseHandle('@d3'), null, '@d3 (no checksum) must be rejected');
  assert.equal(A.parseHandle('@b1'), null, '@b1 (no checksum) must be rejected');
});

test('LEGACY/CURRENT grammars are DISJOINT — @f12 can only mean file 12', () => {
  // If the grammars overlapped, `@f12` would be ambiguous between "file 12" and
  // "file 1, checksum 2" — i.e. one token naming two different objects, which is
  // exactly the wrong-target resolution this module exists to prevent.
  const p = A.parseHandle('@f12');
  assert.ok(p);
  assert.equal(p.seq, 12, '@f12 is file 12, never file 1');
  assert.equal(p.legacy, true);
  // And the current grammar always ends in two LETTERS, so it can never be read
  // as a longer sequence number.
  assert.match(A.formatHandle('file', 12), /[a-z]{2}$/);
});

// ───────────────────────────── checksum ────────────────────────────────────

test('CHECKSUM: a slipped digit NEVER validates — exhaustive over the grammar', () => {
  // THE CORE SAFETY PROPERTY. A garbled UUID has ~0 chance of naming another
  // real row, so a typo is a safe not-found. A garbled SHORT handle is the
  // opposite: the seq space is contiguously occupied (measured 1,508 tasks, 10
  // documents), so `@t847` -> `@t857` would hit a DIFFERENT REAL object and the
  // operation would succeed on the wrong target.
  //
  // SWEPT OVER THE PADDED RENDERING, which is the one the model actually sees.
  // Sweeping `String(seq)` instead covers only the significant digits and never
  // perturbs the pad — so a slip on the leading `0` of `@f0108xx` would go
  // untested. There is NO leading-zero exclusion any more: under fixed width a
  // leading zero is part of the token, and excluding it is exactly how the
  // earlier version of this sweep certified the one class that broke it.
  for (const kind of ['file', 'document', 'notebook'] as const) {
    const letter = A.KIND_SPECS[kind].letter;
    let checked = 0;
    for (let seq = 1; seq <= A.SEQ_MAX; seq++) {
      const good = A.handleChecksum(letter, seq);
      const digits = String(seq).padStart(4, '0');
      for (let i = 0; i < digits.length; i++) {
        for (let g = 0; g <= 9; g++) {
          const alt = digits.slice(0, i) + g + digits.slice(i + 1);
          const n = Number(alt);
          if (n === seq || n < 1) continue;   // seq 0 is not mintable
          checked++;
          assert.notEqual(A.handleChecksum(letter, n), good,
            `${letter}${seq} and ${letter}${n} share a checksum — a typo would resolve to the wrong object`);
        }
      }
    }
    assert.ok(checked > 300_000, `expected an exhaustive sweep, only checked ${checked}`);
  }
});

test('CHECKSUM: a TRANSPOSITION never validates (position-weighted, not a flat sum)', () => {
  // An order-insensitive checksum maps 847 and 874 to the SAME value, and digit
  // transposition is one of the three measured production failure modes — so an
  // unweighted hash would be blind to it.
  const letter = A.KIND_SPECS.document.letter;
  let checked = 0;
  for (let seq = 1; seq <= A.SEQ_MAX; seq++) {
    const good = A.handleChecksum(letter, seq);
    const d = String(seq).padStart(4, '0');   // the rendering the model sees
    for (let i = 0; i + 1 < d.length; i++) {
      const a = d.split('');
      [a[i], a[i + 1]] = [a[i + 1], a[i]];
      const alt = a.join('');
      const n = Number(alt);
      if (n === seq || n < 1) continue;
      checked++;
      assert.notEqual(A.handleChecksum(letter, n), good, `${seq} <-> ${n} transposition collides`);
    }
  }
  assert.ok(checked > 20_000, `expected an exhaustive sweep, only checked ${checked}`);
});

test('LENGTH: a digit deletion or insertion is UNPARSEABLE — the class no checksum can cover', () => {
  // The worst class A.S.A.G.I found, and the reason the seq field is fixed width.
  //
  // Under the old variable-width format `@f126al` (seq 126) and `@f12al` (seq 12)
  // were BOTH real, independently minted tokens sharing the checksum `al` — so
  // dropping one digit of the first produced the second character-for-character.
  // That is not a near-miss the exact-token lookup catches, like the leading-zero
  // case was: the mistyped string IS another live token, so the lookup finds a
  // row and returns the wrong object with no error at all. 171 deletion pairs and
  // 171 insertion pairs across the three kinds.
  //
  // Unfixable by a better checksum: ~114k length-changing variants against 676
  // values is ~169 expected collisions for ANY 2-letter hash. Fixed width removes
  // the class instead of gambling on it.
  const letters = Object.values(A.KIND_SPECS).map(k => k.letter);
  let del = 0, ins = 0;
  for (const letter of letters) {
    for (let seq = 1; seq <= A.SEQ_MAX; seq++) {
      const token = A.formatHandle(
        (Object.keys(A.KIND_SPECS) as Array<keyof typeof A.KIND_SPECS>)
          .find(k => A.KIND_SPECS[k].letter === letter)!,
        seq,
      );
      const d = String(seq).padStart(4, '0');
      const ck = token.slice(-2);
      for (let i = 0; i < d.length; i++) {
        del++;
        assert.equal(A.parseHandle(`@${letter}${d.slice(0, i)}${d.slice(i + 1)}${ck}`), null,
          `a digit deleted from ${token} must not parse — it could be another live token`);
      }
      if (seq % 97 === 0) {           // insertion is 10x the volume; stride it
        for (let i = 0; i <= d.length; i++) {
          ins++;
          assert.equal(A.parseHandle(`@${letter}${d.slice(0, i)}7${d.slice(i)}${ck}`), null,
            `a digit inserted into ${token} must not parse`);
        }
      }
    }
  }
  assert.ok(del > 100_000, `expected an exhaustive deletion sweep, only ${del}`);
  assert.ok(ins > 1_000, `expected an insertion sweep, only ${ins}`);

  // The exact pair from the review, and the shapes the old grammars allowed.
  assert.equal(A.parseHandle('@f126al'), null, 'the 3-digit old-format token must not parse');
  assert.equal(A.parseHandle('@f12al'),  null, 'the 2-digit old-format token must not parse');
  for (const bad of ['@f1nd', '@d3fv', '@b1xx', '@f008of', '@d0ab', '@f012345ab', '@f0000ab']) {
    assert.equal(A.isAlias(bad), false, `${bad} is not the fixed-width grammar and must NOT parse`);
  }
});

test('STRUCTURAL: every handle example in MODEL-FACING copy actually parses', () => {
  // The schema descriptions and tool descriptions are the only place a model
  // learns the shape. A stale example there is not cosmetic — the model copies
  // it verbatim and gets a silent not-found, which reads as "handles are broken".
  // This caught five such examples when the seq field became fixed width
  // (`@b1xw`, `@d3kq`), in copy that no behavioural test reads.
  const seen: string[] = [];
  for (const f of ['../tools/schemas.ts', '../tools/registry.ts']) {
    for (const m of src(f).matchAll(/["'`][^"'`]*?(@[a-z]\d{1,5}[a-z]{0,3})[^"'`]*?["'`]/g)) {
      seen.push(m[1]);
    }
  }
  assert.ok(seen.length >= 5, `expected to find handle examples in model-facing copy, found ${seen.length}`);
  for (const ex of seen) {
    assert.ok(A.isAlias(ex),
      `"${ex}" appears as an example in a tool/schema description but does NOT parse — ` +
      `a model shown this will type it and get a not-found`);
  }
});

test('SEQ CEILING: a seq the grammar cannot express is refused, not minted dead', () => {
  // Above SEQ_MAX the pad is a no-op, so the token would carry 5 digits and be
  // unparseable — i.e. formatHandle would hand back a handle that can never
  // resolve. It throws instead; ensureAlias turns that into null and the caller
  // falls back to the raw UUID, which is exactly pre-handle behaviour.
  assert.doesNotThrow(() => A.formatHandle('document', A.SEQ_MAX));
  for (const bad of [A.SEQ_MAX + 1, 0, -1, 1.5]) {
    assert.throws(() => A.formatHandle('document', bad),
      /outside 1\.\./, `seq ${bad} must be refused rather than rendered dead`);
  }
});

test('CHECKSUM: the same seq in a different kind gets a different checksum', () => {
  // So `@d3fv`'s checksum cannot be pasted onto `@b3` and validate.
  for (let seq = 1; seq <= 9999; seq++) {
    const seen = new Set(['f', 'd', 'b'].map(l => A.handleChecksum(l, seq)));
    assert.equal(seen.size, 3, `seq ${seq}: two kinds share a checksum`);
  }
});

test('CHECKSUM: parseHandle rejects a token whose checksum does not match', () => {
  // This pins the VALIDATION BRANCH specifically. It is NOT where the typo
  // protection comes from — mutation testing showed deleting the branch leaves
  // every end-to-end safety test green, because the checksum defends by being
  // part of the stored lookup key. The branch is a fast-path, so it gets a unit
  // test rather than being asserted through behaviour it does not cause.
  const good = A.formatHandle('document', 1);
  const wrong = `@d1${good.slice(-2) === 'zz' ? 'aa' : 'zz'}`;
  assert.notEqual(wrong, good);
  assert.ok(A.parseHandle(good), 'the correct token must parse');
  assert.equal(A.parseHandle(wrong), null, 'a mismatched checksum must not parse');
});

test('CHECKSUM STABILITY: the token format is pinned', () => {
  // Changing the hash silently invalidates EVERY handle already printed into a
  // model's context. This test makes that a visible, deliberate decision rather
  // than a quiet breaking change.
  // Repinned once, deliberately, when the seq field became fixed width — the
  // previous pins (@f1nd / @d3fv / @b1xx) encoded the variable-width format that
  // allowed a digit deletion to land on another live token. Safe to repin only
  // because the 2a format had never been minted in production: every live row is
  // a LEGACY `@fN` token on its own grammar, verified (18 rows, max seq 5).
  assert.equal(A.formatHandle('file', 1), '@f0001nw');
  assert.equal(A.formatHandle('document', 3), '@d0003qi');
  assert.equal(A.formatHandle('notebook', 1), '@b0001rs');
  assert.match(A.formatHandle('file', 1), /^@[a-z]\d{4}[a-z]{2}$/, 'fixed width is the format');
});

// ─────────────────────── mint / resolve round trip ─────────────────────────

test('mint then resolve returns the concrete id', () => {
  const alias = A.ensureAlias({ kind: 'file', sessionId: SES, attachmentId: ATT, label: 'report.pdf' });
  assert.equal(alias, A.formatHandle('file', 1), 'first file handle in a session is seq 1');
  assert.equal(A.resolveAlias(alias!, ['file'], { sessionId: SES, facet: 'attachment' }), ATT);
});

test('IDEMPOTENT BY CONCRETE ID — re-registering the same target reuses the handle', () => {
  // Every mint point is a LIST or a CREATE, so this runs on EVERY render. Without
  // id-keyed idempotency a 10-document library would mint 10 fresh handles per
  // listing and the numbers would march upward forever.
  const first = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'personality.pdf' });
  const again = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'DIFFERENT LABEL' });
  assert.equal(again, first, 'same target must return the same handle, regardless of label');

  const other = A.ensureAlias({ kind: 'document', targetId: DOC_B, label: 'general.md' });
  assert.notEqual(other, first, 'a different target must get its own handle');
});

test('ONE HANDLE PER FILE — a later attachment id backfills onto the same row', () => {
  const viaUpload = A.ensureAlias({ kind: 'file', sessionId: OTHER, uploadId: UPL, label: 'clip.ogg' });
  const viaBoth   = A.ensureAlias({ kind: 'file', sessionId: OTHER, uploadId: UPL, attachmentId: ATT, label: 'clip.ogg' });
  assert.equal(viaBoth, viaUpload, 'the same file must not get a second handle');
  assert.equal(A.resolveAlias(viaUpload!, ['file'], { sessionId: OTHER, facet: 'upload' }), UPL);
  assert.equal(A.resolveAlias(viaUpload!, ['file'], { sessionId: OTHER, facet: 'attachment' }), ATT);
});

test('ALLOCATION NEVER RECYCLES — deleting the highest row does not free its handle', () => {
  const { getDb } = require('../db') as typeof import('../db');
  const s = 'ses-recycle';
  const a1 = A.ensureAlias({ kind: 'file', sessionId: s, attachmentId: 'aaaaaaaa-0000-4000-8000-000000000001', label: 'a' });
  const a2 = A.ensureAlias({ kind: 'file', sessionId: s, attachmentId: 'aaaaaaaa-0000-4000-8000-000000000002', label: 'b' });
  assert.notEqual(a1, a2);
  getDb().prepare('DELETE FROM id_aliases WHERE scope = ? AND alias = ?').run(s, a2);
  const a3 = A.ensureAlias({ kind: 'file', sessionId: s, attachmentId: 'aaaaaaaa-0000-4000-8000-000000000003', label: 'c' });
  assert.notEqual(a3, a2, 'a recycled handle would silently repoint a token the model still holds');
});

// ───────────────────────────── scope ───────────────────────────────────────

test('SCOPE: a file handle is session-private', () => {
  const mine = A.ensureAlias({ kind: 'file', sessionId: 'ses-priv', attachmentId: ATT, label: 'x' });
  assert.equal(A.resolveAlias(mine!, ['file'], { sessionId: 'ses-priv' }), ATT);
  assert.equal(A.resolveAlias(mine!, ['file'], { sessionId: 'ses-other' }), null,
    'another session must not resolve my file handle');
  assert.equal(A.resolveAlias(mine!, ['file'], {}), null, 'no session means no file resolution');
});

test('SCOPE: a document/notebook handle resolves WITHOUT a session — the delegation case', () => {
  // This asserts the whole premise of global scope. `message_agent` mints a
  // FRESH session for the recipient, so a session-keyed handle is dead on
  // arrival in the one flow that most needs it. Library documents and notebooks
  // have no row ACL (listLibraryDocuments/listNotebooks take no session filter),
  // so a global handle grants no new reachability — it is a shorter spelling of
  // a name that was never private.
  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'personality.pdf' });
  const b = A.ensureAlias({ kind: 'notebook', targetId: NB_A, label: 'eating-plan' });

  assert.equal(A.resolveAlias(d!, ['document'], {}), DOC_A, 'no session at all');
  assert.equal(A.resolveAlias(d!, ['document'], { sessionId: 'any-fresh-session' }), DOC_A);
  assert.equal(A.resolveAlias(b!, ['notebook'], { sessionId: 'some-other-session' }), NB_A);
  assert.equal(A.scopeFor('document', null), A.GLOBAL_SCOPE);
  assert.equal(A.scopeFor('file', null), null);
});

// ──────────────────────── argument resolution ──────────────────────────────

test('a declared id param IS resolved, for each kind', () => {
  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'p' })!;
  const b = A.ensureAlias({ kind: 'notebook', targetId: NB_A, label: 'e' })!;

  const a1: Record<string, unknown> = { document_id: d, char_limit: 500 };
  G.resolveAliasArgs('library_get_text', a1, null);
  assert.equal(a1.document_id, DOC_A);

  const a2: Record<string, unknown> = { notebook_id: b, question: 'what?' };
  G.resolveAliasArgs('notebook_ask', a2, null);
  assert.equal(a2.notebook_id, NB_A);
});

test('KIND GUARD: a handle of the wrong kind refuses to substitute', () => {
  // Strictly safer than Phase 1, where a handle in a declared param resolved
  // unconditionally. A file handle in a document slot must NOT inject a file id.
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, attachmentId: ATT, label: 'r' })!;
  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'p' })!;

  const args: Record<string, unknown> = { document_id: f };
  G.resolveAliasArgs('library_get_text', args, SES);
  assert.equal(args.document_id, f, 'a file handle must pass through a document param untouched');

  const args2: Record<string, unknown> = { notebook_id: d };
  G.resolveAliasArgs('notebook_ask', args2, SES);
  assert.equal(args2.notebook_id, d, 'a document handle must pass through a notebook param untouched');
});

test('CHECKSUM GUARD: a slipped digit resolves to NOTHING, not to its neighbour', () => {
  // The headline hazard. Both @d1 and @d2 exist as real documents here.
  const d1 = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'a' })!;
  const d2 = A.ensureAlias({ kind: 'document', targetId: DOC_B, label: 'b' })!;
  assert.notEqual(d1, d2);

  // Take d2's token and slip its digit to d1's number, keeping d2's checksum.
  const seq1 = A.parseHandle(d1)!.seq;
  const typo = `@d${seq1}${d2.slice(-2)}`;
  assert.notEqual(typo, d1, 'the typo must not accidentally BE a valid token');

  const args: Record<string, unknown> = { document_id: typo };
  G.resolveAliasArgs('library_get_text', args, null);
  assert.equal(args.document_id, typo, 'must pass through — the tool then reports not-found');
  assert.notEqual(args.document_id, DOC_A, 'MUST NOT have resolved to the neighbour document');
});

test('CORRUPTION GUARD: a handle-shaped value in a non-id param is left byte-identical', () => {
  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'p' })!;
  const cmd = `grep -rn "${d}" /etc && echo ${d}`;
  const args: Record<string, unknown> = { command: cmd, query: d, prompt: d };
  const subs = G.resolveAliasArgs('bash_run', args, SES);
  assert.deepEqual(subs, []);
  assert.equal(args.command, cmd, 'rewriting a bash command is unrecoverable corruption');
  assert.equal(args.query, d);
  assert.equal(args.prompt, d);
});

test('CORRUPTION GUARD: a generic `id` on a non-file tool is never resolved', () => {
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, attachmentId: ATT, label: 'r' })!;
  const args: Record<string, unknown> = { id: f, action: 'update' };
  G.resolveAliasArgs('manage_task', args, SES);
  assert.equal(args.id, f, '`id` on manage_task is a TASK, not a file');
});

test('an unresolvable handle passes through rather than being guessed at', () => {
  const ghost = A.formatHandle('document', 999);
  const args: Record<string, unknown> = { document_id: ghost };
  G.resolveAliasArgs('library_get_text', args, null);
  assert.equal(args.document_id, ghost, 'degrades to today\'s not-found, which lists the real ids');
});

test('a real UUID passes through untouched', () => {
  const args: Record<string, unknown> = { document_id: DOC_A };
  const subs = G.resolveAliasArgs('library_get_text', args, null);
  assert.deepEqual(subs, []);
  assert.equal(args.document_id, DOC_A);
});

// ────────────────── sigil-less handles (the measured near-miss) ─────────────
//
// Reproduces the production row verbatim: run_steps 2026-10-20 18:21:07,
// get_upload, `{"id":"f0001nw"}` against a live `@f0001nw` in that session.
// Every informational byte of the token was correct; only the `@` was absent,
// and the not-found text then printed `@f0001nw` back as the thing to copy.

test('SIGIL: a handle missing its leading @ resolves in a declared id param', () => {
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, uploadId: UPL, label: 'img' })!;
  const bare = f.slice(1);
  assert.match(bare, /^[a-z]\d{4}[a-z]{2}$/, 'fixture must be the sigil-less form');

  const args: Record<string, unknown> = { id: bare };
  const subs = G.resolveAliasArgs('get_upload', args, SES);
  assert.equal(args.id, UPL, 'the sigil carries no information — dropping it must not lose the file');
  assert.deepEqual(subs, [{ param: 'id', from: bare, to: UPL }],
    'the substitution log must record what the model actually typed');
});

test('SIGIL SENSITIVITY: the strict grammar still rejects the bare token', () => {
  // Pins WHERE the tolerance lives. If this ever passes, `parseHandle` itself
  // was relaxed — which would make `isAlias` true for a bare 7-char token in
  // any future value-scanning caller, the corruption shape rule 2 forbids.
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, uploadId: UPL, label: 'img' })!;
  assert.equal(A.parseHandle(f.slice(1)), null, 'canonical grammar must keep requiring the @');
  assert.equal(A.isAlias(f.slice(1)), false);
  assert.ok(A.parseHandle(f), 'control: the canonical token must still parse');
});

test('SIGIL: still gated on the param — a bare token in a bash command is untouched', () => {
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, uploadId: UPL, label: 'img' })!;
  const bare = f.slice(1);
  const cmd = `grep -rn ${bare} /etc`;
  const args: Record<string, unknown> = { command: cmd, query: bare };
  const subs = G.resolveAliasArgs('bash_run', args, SES);
  assert.deepEqual(subs, [], 'widening the GRAMMAR must not widen the eligible params');
  assert.equal(args.command, cmd);
  assert.equal(args.query, bare);
});

test('SIGIL: a LONGER value whose prefix is a valid handle is never rewritten', () => {
  // THE ANCHOR IS WHAT THIS PINS, so the fixture is built from a REAL minted
  // token rather than picked from production. Production ids like `d061c088-…`
  // and `b07a6ca6-…` look like the threat but are not: a UUID is hex, and a
  // checksum landing inside [a-f] is a minority of the space, so sampling real
  // rows under-tests the anchor. (Measured — dropping the `$` leaves all three
  // of those passing, which is how this assertion was found to be vacuous in
  // its first form.)
  //
  // The general shape is the one that must hold: any value merely BEGINNING
  // with a resolvable handle must pass through whole. Rewriting it would
  // replace a caller's real argument with a file id — strictly worse than the
  // not-found this change exists to remove.
  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'p' })!;
  const bare = d.slice(1);

  const prefixed = `${bare}-c177-4753-a1ed-0b258e13bb98`;
  const args: Record<string, unknown> = { document_id: prefixed };
  const subs = G.resolveAliasArgs('library_get_text', args, SES);
  assert.deepEqual(subs, [], 'a handle prefix must not make the whole value a handle');
  assert.equal(args.document_id, prefixed);

  // Control: the bare token alone DOES resolve, so the miss above is the
  // anchor doing its job and not the fixture being unresolvable.
  const ctl: Record<string, unknown> = { document_id: bare };
  G.resolveAliasArgs('library_get_text', ctl, SES);
  assert.equal(ctl.document_id, DOC_A, 'control: bare token must resolve');

  // And ordinary UUIDs stay untouched.
  for (const real of ['d061c088-c177-4753-a1ed-0b258e13bb98', DOC_A, DOC_B]) {
    const a: Record<string, unknown> = { document_id: real };
    assert.deepEqual(G.resolveAliasArgs('library_get_text', a, SES), [], `must not touch ${real}`);
    assert.equal(a.document_id, real);
  }
});

test('SIGIL: a trailing-whitespace handle resolves (trim is part of the grammar)', () => {
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, uploadId: UPL, label: 'img' })!;
  const args: Record<string, unknown> = { id: `  ${f.slice(1).toUpperCase()}\n` };
  G.resolveAliasArgs('get_upload', args, SES);
  assert.equal(args.id, UPL, 'case and surrounding whitespace are not information either');
});

test('SIGIL: checksum, kind and scope guards still bite without the @', () => {
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, uploadId: UPL, label: 'img' })!;
  const bare = f.slice(1);

  // Checksum: flip the last letter so the token no longer validates.
  const bad = bare.slice(0, -1) + (bare.endsWith('z') ? 'y' : 'z');
  const a1: Record<string, unknown> = { id: bad };
  G.resolveAliasArgs('get_upload', a1, SES);
  assert.equal(a1.id, bad, 'a slipped character must miss, not land on a neighbour');

  // Kind: a file token in a document slot must refuse even sigil-less.
  const a2: Record<string, unknown> = { document_id: bare };
  G.resolveAliasArgs('library_get_text', a2, SES);
  assert.equal(a2.document_id, bare);

  // Scope: session B must not reach session A's file.
  const a3: Record<string, unknown> = { id: bare };
  G.resolveAliasArgs('get_upload', a3, OTHER);
  assert.equal(a3.id, bare, 'cross-session resolution must stay impossible');
});

test('SIGIL: the legacy checksum-less grammar still requires its @', () => {
  // `f1` has no checksum, so gate 2 does not exist for it — resolving a
  // 2-character token on shape alone is plausible real data.
  const args: Record<string, unknown> = { id: 'f1' };
  const subs = G.resolveAliasArgs('get_upload', args, SES);
  assert.deepEqual(subs, []);
  assert.equal(args.id, 'f1');
});

test('notebook_add_source resolves a file handle but leaves a URL alone', () => {
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, attachmentId: ATT, label: 'r' })!;
  const a1: Record<string, unknown> = { source: f };
  G.resolveAliasArgs('notebook_add_source', a1, SES);
  assert.equal(a1.source, ATT);

  const url = 'https://example.com/paper.pdf';
  const a2: Record<string, unknown> = { source: url };
  G.resolveAliasArgs('notebook_add_source', a2, SES);
  assert.equal(a2.source, url);
});

test('IRREVERSIBLE GUARD: notebook_delete and library_delete(hard) refuse handles', () => {
  // The checksum makes a TYPO fail safe — exhaustively proven above. It does NOT
  // cover FABRICATION: a model inventing a handle it never saw has a ~1/676
  // chance of validating. For a reversible op that is acceptable (archive, then
  // restore); for an irreversible one there is nothing to restore.
  const b = A.ensureAlias({ kind: 'notebook', targetId: NB_A, label: 'e' })!;
  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'p' })!;

  const del: Record<string, unknown> = { notebook_id: b };
  assert.deepEqual(G.resolveAliasArgs('notebook_delete', del, SES), []);
  assert.equal(del.notebook_id, b, 'an irreversible delete must demand the real id');

  const hard: Record<string, unknown> = { document_id: d, hard: true };
  assert.deepEqual(G.resolveAliasArgs('library_delete', hard, SES), []);
  assert.equal(hard.document_id, d);

  // A SOFT delete is recoverable, so it stays handle-friendly.
  const soft: Record<string, unknown> = { document_id: d };
  G.resolveAliasArgs('library_delete', soft, SES);
  assert.equal(soft.document_id, DOC_A, 'soft delete is reversible — handles allowed');
});

test('MUTATION IS IN PLACE — the caller\'s object reference is what changes', () => {
  // Both adapters pass the SAME object as `invokeTool({ args })` and as the
  // captured `run: () => handler(args)` closure. Cloning would make the whole
  // layer a silent no-op.
  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'p' })!;
  const args: Record<string, unknown> = { document_id: d };
  const ref = args;
  G.resolveAliasArgs('library_get_text', args, null);
  assert.equal(ref.document_id, DOC_A, 'the handler sees this exact object');
  assert.equal(ref, args);
});

// ───────────────────────── structural guards ───────────────────────────────

function src(rel: string): string {
  return readFileSync(path.join(__dirname, rel), 'utf8');
}

test('STRUCTURAL: invokeTool calls the resolver, and does so before the trace', () => {
  // Import lines are stripped first. A naive search matches the `import
  // { logToolCall }` at the top of the file — which always precedes the
  // resolver call — so the assertion would compare against an import rather
  // than a call site and fail on correct code.
  const body = src('../tools/tool-middleware.ts')
    .split('\n')
    .map(l => (/^\s*import\b/.test(l) ? '' : l))
    .join('\n');

  assert.match(body, /resolveAliasArgs\(/, 'invokeTool must call the resolver or nothing resolves anywhere');
  const atResolve = body.indexOf('resolveAliasArgs(');
  const atTrace   = body.search(/\b(startRunStep|recordToolCall|logToolCall)\(/);
  assert.ok(atTrace > -1, 'expected a trace call site to order against');
  assert.ok(atResolve < atTrace,
    'resolution must happen BEFORE the trace, or the trace records the handle rather than the id actually used');
});

test('the resolver rewrites ONLY declared id params, never any other key', () => {
  // Replaces a source-regex A.S.A.G.I flagged as vacuous: it constrained the
  // SHAPE of the loop, so a reformatted but functionally identical value-scan
  // passed trivially. This asserts the behaviour instead — the same handle sits
  // in one declared param and nine content-bearing ones. A resolver keyed on
  // value shape rewrites all ten; one keyed on param name rewrites exactly one.
  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'p' })!;
  const decoys = ['query', 'prompt', 'command', 'text', 'title', 'content', 'section', 'caption', 'message'];
  const args: Record<string, unknown> = { document_id: d };
  for (const k of decoys) args[k] = d;

  const subs = G.resolveAliasArgs('library_get_text', args, null);
  assert.equal(args.document_id, DOC_A, 'the declared param must resolve');
  assert.deepEqual(subs.map(s => s.param), ['document_id'], 'exactly one substitution');
  for (const k of decoys) assert.equal(args[k], d, `${k} must pass through untouched`);
});

test('FOREIGN SCHEMA: a REGISTERED remote MCP tool\'s params are never rewritten', async () => {
  // invokeTool is the choke point for FOUR tool sources. Remote MCP servers are
  // synthesized with a `z.looseObject({})` passthrough schema, so a Notion- or
  // Jira-style server naming a field `document_id` for something unrelated would
  // have had its argument silently rewritten before the remote call. Found by
  // A.S.A.G.I at review; nothing in the original 30-test run called the resolver
  // with a foreign name, which is why the gap was invisible to a green suite.
  //
  // THE SERVER MUST ACTUALLY BE REGISTERED, and that is the whole point of this
  // seed. An unregistered `mcp__*` name is resolvable by NEITHER `isStaticTool`
  // NOR `findTool`, so without a live row this test passes against the broken
  // `findTool` implementation too — I verified that by mutation, and it did.
  // Only a registered server makes `findTool` return truthy and the gate
  // vacuous, which is the production condition this must reproduce.
  const { getDb } = await import('../db');
  getDb().prepare(
    `INSERT OR REPLACE INTO mcp_servers (id, name, url, transport, enabled, status, tools_cached, tools_count)
     VALUES (?, ?, ?, 'auto', 1, 'ok', ?, 1)`,
  ).run(
    'test-foreign-srv', 'foreignsrv', 'http://127.0.0.1:1/mcp',
    JSON.stringify([{
      name: 'retrieve_page',
      description: 'A remote tool that happens to name a param document_id.',
      inputSchema: { type: 'object', properties: { document_id: { type: 'string' } } },
    }]),
  );

  const { findTool } = await import('../tools/registry');
  const { isStaticTool } = await import('../tools/registry');
  assert.ok(findTool('mcp__foreignsrv__retrieve_page'),
    'precondition: findTool must resolve the registered remote tool, or this test cannot discriminate');
  assert.equal(isStaticTool('mcp__foreignsrv__retrieve_page'), false,
    'isStaticTool must NOT claim a remote tool — that is the distinction being relied on');

  const d = A.ensureAlias({ kind: 'document', targetId: DOC_A, label: 'p' })!;

  for (const foreign of ['mcp__foreignsrv__retrieve_page', 'mcp__someserver__sometool', 'agent__someagent']) {
    const args: Record<string, unknown> = { document_id: d, notebook_id: d, attachment_id: d };
    const subs = G.resolveAliasArgs(foreign, args, null);
    assert.deepEqual(subs, [], `${foreign} is not ours — nothing may be substituted`);
    assert.equal(args.document_id, d, `${foreign}.document_id must pass through byte-identical`);
  }

  // CONTROL: the identical handle and param DOES resolve on a tool we define,
  // so the assertions above are discriminating rather than trivially satisfied.
  const ours: Record<string, unknown> = { document_id: d };
  G.resolveAliasArgs('library_get_text', ours, null);
  assert.equal(ours.document_id, DOC_A, 'control: a static tool must still resolve');
});

test('IRREVERSIBLE: every alias spelling of a destructive handler refuses handles', () => {
  // The gate is name-keyed but the side effect is handler-keyed, so an alias is
  // a bypass. The first draft gated `notebook_delete` only — `nb_delete` and
  // `notebooklm_delete` reach the same nbDelete handler and were wide open.
  const b = A.ensureAlias({ kind: 'notebook', targetId: NB_A, label: 'e' })!;
  const f = A.ensureAlias({ kind: 'file', sessionId: SES, attachmentId: ATT, label: 'r' })!;

  for (const tool of ['notebook_delete', 'notebooklm_delete', 'nb_delete']) {
    const args: Record<string, unknown> = { notebook_id: b };
    const subs = G.resolveAliasArgs(tool, args, SES);
    assert.deepEqual(subs, [], `${tool} must refuse to resolve a handle`);
    assert.equal(args.notebook_id, b, `${tool} must receive the literal handle, not an id`);
  }

  for (const tool of ['notebook_delete_source', 'notebooklm_source_delete', 'nb_delete_source']) {
    const args: Record<string, unknown> = { notebook_id: b, attachment_id: f };
    const subs = G.resolveAliasArgs(tool, args, SES);
    assert.deepEqual(subs, [], `${tool} cascades into deleteDocChunks() — must refuse handles`);
    assert.equal(args.notebook_id, b);
    assert.equal(args.attachment_id, f);
  }
});

test('DRIFT: every registry sibling of a gated tool is itself gated', async () => {
  // Self-maintaining: adding a fourth alias to a destructive handler fails here
  // instead of silently reopening the door. This generalises the bug A.S.A.G.I
  // found, so the class cannot recur by one more spelling.
  const { registryAliasesOf } = await import('../tools/registry');
  const gated = new Set(G.HANDLE_FORBIDDEN_TOOLS);
  for (const name of G.HANDLE_FORBIDDEN_TOOLS) {
    for (const sib of registryAliasesOf(name)) {
      assert.ok(gated.has(sib),
        `"${sib}" shares a handler with the gated "${name}" but is NOT in ` +
        `HANDLE_FORBIDDEN — the gate is name-keyed, so calling the alias walks around it`);
    }
  }
});

test('STRUCTURAL: the mint points are LIST/CREATE handlers, not a payload field-name walk', () => {
  const s = src('../tools/registry.ts');
  // Minting by walking a payload for field names called `id` is what breaks on
  // serializeTask, whose id key IS `id`. Mint where the type is already known.
  assert.match(s, /withHandle\('document'/, 'library handlers must mint document handles');
  assert.match(s, /withHandle\('notebook'/, 'notebook handlers must mint notebook handles');
});

test('STRUCTURAL: irreversible ops are listed in the refusal gate', () => {
  const s = src('../tools/id-alias-args.ts');
  assert.match(s, /HANDLE_FORBIDDEN/);
  for (const tool of [
    'notebook_delete', 'notebooklm_delete', 'nb_delete',
    'notebook_delete_source', 'notebooklm_source_delete', 'nb_delete_source',
    'library_delete', 'manage_task', 'manage_project',
  ]) {
    assert.ok(new RegExp(`${tool}:`).test(s), `${tool} must be gated against handles`);
  }
});

test('STRUCTURAL: every kind has a unique, non-digit letter', () => {
  const letters = Object.values(A.KIND_SPECS).map(k => k.letter);
  assert.equal(new Set(letters).size, letters.length, 'duplicate kind letters would alias two kinds together');
  for (const l of letters) assert.match(l, /^[a-z]$/, 'a digit or multi-char letter breaks the grammar');
});

// ── seq ceiling at the INTEGRATION layer ───────────────────────────────────
// The direct `formatHandle` ceiling test above proves the grammar refuses a
// 5-digit seq. It does NOT prove what `ensureAlias` does when the COUNTER
// reaches that point, and that is the part with a durable side effect: the
// allocator bumps `next_seq` and THEN renders the token, both inside one
// transaction. If the throw escaped the transaction, every failed mint would
// still burn a number — so a library that hit the ceiling would march
// `next_seq` upward forever and the counter row would diverge from reality
// while every caller silently got the raw UUID.
//
// Asserted here because the rollback is a property of the transaction wrapper,
// not of `formatHandle`, and nothing else in this file exercises it.
test('SEQ CEILING (integration): overflow returns null, burns no number, damages nothing', async () => {
  const { getDb } = await import('../db');
  const db = getDb();
  const scope = A.scopeFor('document', null)!;
  const seqRow = () => (db.prepare(
    'SELECT next_seq FROM id_alias_seq WHERE scope = ? AND kind = ?',
  ).get(scope, 'document') as { next_seq: number } | undefined)?.next_seq;

  // Park the counter ON the last expressible number.
  db.prepare(
    'INSERT INTO id_alias_seq (scope, kind, next_seq) VALUES (?, ?, ?) ' +
    'ON CONFLICT(scope, kind) DO UPDATE SET next_seq = ?',
  ).run(scope, 'document', A.SEQ_MAX, A.SEQ_MAX);

  // The last good mint must still succeed and be resolvable — the ceiling is
  // inclusive, so an off-by-one here would strand the final number.
  const last = A.ensureAlias({ kind: 'document', targetId: 'ceil-ok-0001', label: 'last' });
  assert.equal(last, A.formatHandle('document', A.SEQ_MAX), 'SEQ_MAX itself must be mintable');
  assert.equal(A.resolveAlias(last!, ['document']), 'ceil-ok-0001');
  assert.equal(seqRow(), A.SEQ_MAX + 1, 'a successful mint advances the counter exactly once');

  // One past the ceiling: null, not a dead token.
  const over = A.ensureAlias({ kind: 'document', targetId: 'ceil-over-0002', label: 'over' });
  assert.equal(over, null, 'overflow must return null so the caller falls back to the raw UUID');

  // The rollback property. Without it this reads SEQ_MAX + 2.
  assert.equal(seqRow(), A.SEQ_MAX + 1, 'a FAILED mint must not consume a sequence number');

  // No half-written row for the target that failed.
  const orphan = db.prepare(
    'SELECT COUNT(*) AS n FROM id_aliases WHERE scope = ? AND target_id = ?',
  ).get(scope, 'ceil-over-0002') as { n: number };
  assert.equal(orphan.n, 0, 'a failed mint must leave no unresolvable row behind');

  // Repeated attempts must not run away, and must not corrupt the good handle.
  for (let i = 0; i < 3; i++) {
    assert.equal(A.ensureAlias({ kind: 'document', targetId: `ceil-again-${i}`, label: 'again' }), null);
  }
  assert.equal(seqRow(), A.SEQ_MAX + 1, 'repeated overflow must be idempotent on the counter');
  assert.equal(A.resolveAlias(last!, ['document']), 'ceil-ok-0001',
    'overflow must not damage handles minted before the ceiling');

  // Leave the counter where the rest of the suite expects it.
  db.prepare('DELETE FROM id_alias_seq WHERE scope = ? AND kind = ?').run(scope, 'document');
  db.prepare('DELETE FROM id_aliases WHERE scope = ? AND target_id = ?').run(scope, 'ceil-ok-0001');
});

// ─────────────────── input_image (the measured Yui failure) ────────────────

test('IMAGE: input_image resolves a file handle to the UPLOAD id, not the attachment id', () => {
  // THE LOAD-BEARING ASSERTION OF THIS ENTRY. image-input.ts resolves an id via
  // getUpload(sessionId, raw) — the session-UPLOAD registry — behind a
  // well-formed-UUID gate. Hand it an ATTACHMENT uuid and the lookup misses,
  // falls past the path branch, and lands in the legacy "assume it is already
  // base64" tail, which forwards the id to the provider verbatim. The operator
  // then sees a provider 400 naming the IMAGE as corrupt — i.e. the exact error
  // this entry exists to remove. So the wrong facet is not a no-op here, it is
  // an invisible re-break, and only the id it resolves TO can catch it.
  const s = 'ses-img-facet';
  const upl = 'bbbbbbbb-0000-4000-8000-00000000u001'.replace('u', '0');
  const att = 'cccccccc-0000-4000-8000-000000000001';
  const h = A.ensureAlias({ kind: 'file', sessionId: s, uploadId: upl, attachmentId: att, label: 'cat.png' })!;

  const args: Record<string, unknown> = { input_image: h, prompt: 'make it blue' };
  const subs = G.resolveAliasArgs('venice_image_edit', args, s);
  assert.equal(subs.length, 1, 'input_image must be a declared, resolvable param');
  assert.equal(args.input_image, upl, 'must resolve to the UPLOAD id — the attachment id would silently re-break');
  assert.notEqual(args.input_image, att);
  assert.equal(args.prompt, 'make it blue', 'siblings untouched');
});

test('IMAGE: the entry is GLOBAL — every input_image tool gets it, not just venice', () => {
  // input_image is declared once by NAME because the name carries one meaning
  // across all 12 tools. A per-tool map would mean the next image tool added
  // silently reverts to UUID-retyping with nothing failing.
  const s = 'ses-img-global';
  const upl = 'dddddddd-0000-4000-8000-000000000001';
  const h = A.ensureAlias({ kind: 'file', sessionId: s, uploadId: upl, label: 'cat.png' })!;
  for (const tool of ['venice_image_edit', 'abacus_image', 'voidai_image', 'voidai_gpt_image',
                      'voidai_gemini_pro_image', 'kie_image', 'fal_image', 'fal_video']) {
    const args: Record<string, unknown> = { input_image: h };
    G.resolveAliasArgs(tool, args, s);
    assert.equal(args.input_image, upl, `${tool} must resolve input_image`);
  }
});

test('IMAGE: a base64 payload can NEVER be mistaken for a handle', () => {
  // input_image also accepts a bare base64 blob. If a payload could match the
  // handle grammar, resolution would corrupt real image bytes. '@' is not in the
  // base64 alphabet, so this is structural — but it is the property the whole
  // entry rests on, so assert it rather than assume it.
  const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  assert.equal(B64_ALPHABET.includes('@'), false, "'@' must not be a base64 character");
  for (const payload of [
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==',
    'data:image/png;base64,iVBORw0KGgo=',
    'https://example.test/cat.png',
  ]) {
    assert.equal(A.isAlias(payload), false, `${payload.slice(0, 28)} must not parse as a handle`);
    const args: Record<string, unknown> = { input_image: payload };
    G.resolveAliasArgs('venice_image_edit', args, SES);
    assert.equal(args.input_image, payload, 'real image input must be byte-identical');
  }
});

test('IMAGE: a WRONG-KIND handle in input_image refuses rather than injecting a doc id', () => {
  const s = 'ses-img-kind';
  const docH = A.ensureAlias({ kind: 'document', targetId: 'img-kind-doc-1', label: 'spec.pdf' })!;
  const args: Record<string, unknown> = { input_image: docH };
  const subs = G.resolveAliasArgs('venice_image_edit', args, s);
  assert.equal(subs.length, 0, 'a document handle is not an image source');
  assert.equal(args.input_image, docH, 'must pass through, not resolve to a document id');
});

test('IMAGE: the uploads context block tells the model to copy the shown token, never retype', () => {
  // MEASURED 2026-10-19 on media-llm/qwen-abliterated (Yui's model), temp 0:
  // 36-char UUID verbatim echo 0/5, mean 951 completion tokens; 8-char handle
  // 5/5, mean 204. The block previously said "Image tools accept an upload_id
  // DIRECTLY — pass it straight through", which instructs the losing behaviour.
  const src = readFileSync(path.join(__dirname, 'session-uploads.ts'), 'utf8');
  const body = src.slice(src.indexOf('## How to use uploads'));
  assert.match(body, /input_image/, 'the block must name the param the image tools actually take');
  assert.match(body, /@-handle/, 'it must point at the handle');
  assert.match(body, /[Nn]ever\s+retype|never retype/, 'and explicitly forbid reconstructing a 36-char id');
  // The old wording is the regression: it named upload_id as the thing to pass
  // for image tools, with no mention of the handle.
  assert.doesNotMatch(body, /accept an upload_id DIRECTLY/,
    'the superseded instruction must not come back');
});

test('IMAGE: EVERY tool taking input_image resolves it — the next one added cannot slip through', () => {
  // A.S.A.G.I found this at review: higgsfield_image was the ONE tool of the
  // twelve taking `input_image` whose handler never called resolveImageInput.
  // Its schema documented an https URL only, so it silently did not participate
  // in upload-id/path/base64 resolution at all.
  //
  // That asymmetry was harmless-ish on its own (a raw UUID failed there before
  // too) but became a hazard the moment `input_image` joined the handle map:
  // the context block now tells agents to pass a handle for image tools, the
  // handle resolves to an upload UUID, and a non-resolving tool would hand that
  // UUID straight to its provider as if it were a URL.
  //
  // This is a SET assertion, not a check of that one tool: the failure mode is
  // "a new image tool is added and nobody wires resolution", which is exactly
  // how the original gap arrived.
  const reg = readFileSync(path.join(__dirname, '..', 'tools', 'registry.ts'), 'utf8');

  // Split the registry into per-tool blocks on the `name: '<tool>'` key.
  const blocks: Array<{ tool: string; body: string }> = [];
  const re = /name:\s*'([a-z0-9_]+)',/g;
  const marks: Array<{ tool: string; at: number }> = [];
  for (let m = re.exec(reg); m; m = re.exec(reg)) marks.push({ tool: m[1], at: m.index });
  for (let i = 0; i < marks.length; i++) {
    blocks.push({
      tool: marks[i].tool,
      body: reg.slice(marks[i].at, i + 1 < marks.length ? marks[i + 1].at : reg.length),
    });
  }
  assert.ok(blocks.length > 50, `registry block split failed — got ${blocks.length} tools`);

  const takesInputImage = blocks.filter(b => /\bargs\.input_image\b/.test(b.body));
  assert.ok(takesInputImage.length >= 8,
    `expected the input_image tool family, found ${takesInputImage.length} — parser drifted`);

  const unresolved = takesInputImage
    .filter(b => !/resolveImageInput\(/.test(b.body))
    .map(b => b.tool);
  assert.deepEqual(unresolved, [],
    `these tools take input_image but never resolve it, so a handle or upload id ` +
    `reaches their provider verbatim: ${unresolved.join(', ')}`);
});
