import assert from 'node:assert';
import { registry } from '../src/tools/registry';
import { registerAttachment } from '../src/system/attachment-registry';
import type { ToolContext } from '../src/tools/context';

const DURABLE_SESSION = 'dashboard-notebooks';

function findTool(name: string) {
  const t = registry.find(x => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
}

function b64(text: string) {
  return Buffer.from(text).toString('base64');
}

function ctx(sessionId?: string | null): ToolContext {
  return { sessionId: sessionId ?? null };
}

function assertAuthDenied(result: { ok: boolean; error?: string }, label: string) {
  assert.strictEqual(result.ok, false, `${label}: expected denial`);
  assert.match(result.error ?? '', /attachment belongs to a different session/, `${label}: expected auth error`);
}

async function main() {
  const get = findTool('get_attachment');
  const getParsed = findTool('get_attachment_parsed');
  const search = findTool('search_document');

  const foreign = registerAttachment({
    sessionId: 'sess-foreign',
    name: 'foreign.txt',
    data: b64('hello foreign'),
  });
  assert.strictEqual(foreign.ok, true);

  const durable = registerAttachment({
    sessionId: DURABLE_SESSION,
    name: 'durable.txt',
    data: b64('hello durable'),
  });
  assert.strictEqual(durable.ok, true);

  // D6.1 — P0 fail-open proof: absent sessionId on a foreign attachment must DENY.
  // Against 144a8f27 this assertion FAILS because the leading `ctx.sessionId &&`
  // short-circuits and admits the caller.
  const absentForeignGet = await get.handler({ id: foreign.descriptor.id }, ctx());
  assertAuthDenied(absentForeignGet, 'absent-session foreign get_attachment');

  // Tightening: real sessionId + foreign non-durable attachment → DENY.
  const realForeignGet = await get.handler({ id: foreign.descriptor.id }, ctx('sess-caller'));
  assertAuthDenied(realForeignGet, 'real-session foreign get_attachment');

  const realForeignParsed = await getParsed.handler({ id: foreign.descriptor.id }, ctx('sess-caller'));
  assertAuthDenied(realForeignParsed, 'real-session foreign get_attachment_parsed');

  const realForeignSearch = await search.handler({ id: foreign.descriptor.id, query: 'test' }, ctx('sess-caller'));
  assertAuthDenied(realForeignSearch, 'real-session foreign search_document');

  // Widening: real sessionId + dashboard-notebooks-owned attachment → ALLOW
  // (Akeno reading a stored textbook in a later session).
  const realDurableGet = await get.handler({ id: durable.descriptor.id }, ctx('sess-caller'));
  assert.strictEqual(realDurableGet.ok, true, 'real-session durable get_attachment should be allowed');

  const realDurableParsed = await getParsed.handler({ id: durable.descriptor.id }, ctx('sess-caller'));
  if (!realDurableParsed.ok) {
    assert.doesNotMatch(
      (realDurableParsed as { error?: string }).error ?? '',
      /attachment belongs to a different session/,
      'real-session durable get_attachment_parsed should not be auth-denied',
    );
  }

  const realDurableSearch = await search.handler({ id: durable.descriptor.id, query: 'test' }, ctx('sess-caller'));
  if (!realDurableSearch.ok) {
    assert.doesNotMatch(
      (realDurableSearch as { error?: string }).error ?? '',
      /attachment belongs to a different session/,
      'real-session durable search_document should not be auth-denied',
    );
  }

  // Absent sessionId + durable attachment → ALLOW (legitimate MCP/ingest/worker path).
  const absentDurableGet = await get.handler({ id: durable.descriptor.id }, ctx());
  assert.strictEqual(absentDurableGet.ok, true, 'absent-session durable get_attachment should be allowed');

  console.log('✅ all attachment ACL checks passed');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
