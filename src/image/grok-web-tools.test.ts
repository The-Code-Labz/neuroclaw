/**
 * Regression tests for the grok-web (browser-session) tool set.
 *
 * THE BUG THIS LOCKS DOWN
 * The grok-web-agent CONTAINER served 10 tools while main's source carried 6.
 * grok_web_generate_image_batch, grok_web_edit_image, grok_web_remember_image
 * and grok_web_recall_image existed only on an unmerged branch (383aed18,
 * committed 2026-09-27 by A.S.A.G.I) plus the baked container image. They
 * worked — until a `docker compose build` would have silently deleted them,
 * with no error and nothing in git to explain it.
 *
 * Source-vs-container drift is invisible by construction: a running container
 * keeps answering from the image long after the source that built it is gone.
 * These tests make the SOURCE the assertion target, so the drift cannot
 * silently re-open.
 *
 * FOUR distinct silent failures are guarded here:
 *
 *   1. TOOL SET. agent.py must expose all 10 tools. A merge/reset that drops
 *      any of them now fails a test instead of surviving until the next build.
 *
 *   2. BATCH TRUNCATION. deliverMcpImage() uses `.find()` — the FIRST image
 *      block only. The web tier commits a batch server-side (12 observed live
 *      2026-09-29), so routing batch through the singular helper would deliver
 *      1 and bin 11 with no error — the batch tool would just look like a
 *      slower grok_web_generate_image. Batch MUST use deliverMcpImages().
 *
 *   3. WRONG-BACKEND GATING. The web tools live on MCP server 'grok_web'
 *      (:7113, cookie jar + Playwright); the xAPI tools on 'grok_image_edit'
 *      (:7112, ~/.hermes, no browser). Gating a web tool on the xAPI server
 *      would report it healthy while the sidecar holding the cookies was down.
 *      Studio's health switch also ends in `default: return false`, so an
 *      unlisted provider is permanently unselectable — equally silent.
 *
 *   4. THE /tmp MOUNT. grok_web_edit_image receives a host path from Studio's
 *      stageImageToTemp(). The running container mounts host /tmp read-only;
 *      docker-compose.yml had lost that line in the 2026-09-29 07:07-07:09
 *      hard resets. A recreate would have broken every Studio edit with
 *      "image_path not found" and no code change to blame.
 *
 * Verified live against the running sidecar before these were written:
 *   grok_web_generate_image_batch -> 12 candidates
 *   grok_web_edit_image           -> true image-to-image edit (red mug ->
 *                                    deep blue; pose, lighting, shadow intact)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

const REGISTRY  = read('src/tools/registry.ts');
const ROUTES    = read('src/dashboard/routes.ts');
const SCHEMAS   = read('src/tools/schemas.ts');
const AGENT_PY  = read('pydantic-agents/grok_web_agent/agent.py');
const COMPOSE   = read('pydantic-agents/docker-compose.yml');
const CLAUDECLI = read('src/providers/claude-cli.ts');
const RESULTCLS = read('src/tools/tool-result-class.ts');

/** Body of a top-level registry entry, from `name: '<tool>'` to the next entry. */
function registryEntry(tool: string): string {
  const start = REGISTRY.indexOf(`name:        '${tool}'`);
  assert.notEqual(start, -1, `${tool} is not registered in registry.ts`);
  const next = REGISTRY.indexOf('\n  {\n    name:        ', start);
  return REGISTRY.slice(start, next === -1 ? REGISTRY.length : next);
}

/**
 * The same entry with its `description:` template literal stripped out.
 * Assertions about BEHAVIOUR must run against code only — the descriptions
 * legitimately mention the other backend and its port ("no xAI API key",
 * "the xAPI sidecar :7112") to keep the two Groks distinguishable, and a naive
 * substring match on the whole entry reads that prose as if it were a call.
 */
function registryEntryCode(tool: string): string {
  const entry = registryEntry(tool);
  const open = entry.indexOf('description:');
  if (open === -1) return entry;
  const tickStart = entry.indexOf('`', open);
  if (tickStart === -1) {
    // Single-quoted one-line description.
    return entry.slice(0, open) + entry.slice(entry.indexOf('\n', open));
  }
  const tickEnd = entry.indexOf('`', tickStart + 1);
  return entry.slice(0, open) + entry.slice(tickEnd + 1);
}

// ── 1. Tool set: source must match what the container serves ────────────────

const SIDECAR_TOOLS = [
  'grok_web_setup',
  'grok_web_setup_complete',
  'grok_web_import_cookies',
  'grok_web_generate_image',
  'grok_web_generate_image_batch',
  'grok_web_edit_image',
  'grok_web_remember_image',
  'grok_web_recall_image',
  'grok_web_search',
  'grok_web_load_storage_state',
];

test('agent.py defines every tool the running sidecar serves', () => {
  for (const t of SIDECAR_TOOLS) {
    assert.match(
      AGENT_PY, new RegExp(`^async def ${t}\\(`, 'm'),
      `${t} missing from agent.py — source has drifted BELOW the container again. ` +
      `A container rebuild would delete this tool silently.`,
    );
  }
});

test('agent.py tool count matches the sidecar exactly (no extras, no gaps)', () => {
  const defined = [...AGENT_PY.matchAll(/^async def (grok_web_\w+)\(/gm)].map(m => m[1]);
  assert.deepEqual(
    defined.sort(), [...SIDECAR_TOOLS].sort(),
    'agent.py tool set diverged from the live sidecar inventory.',
  );
});

// ── 2. Batch truncation guard ───────────────────────────────────────────────

test('deliverMcpImages exists and delivers EVERY image block, not just the first', () => {
  assert.match(REGISTRY, /async function deliverMcpImages\(/,
    'deliverMcpImages (plural) is gone — batch would silently truncate to 1 image.');

  const body = REGISTRY.slice(
    REGISTRY.indexOf('async function deliverMcpImages('),
    REGISTRY.indexOf('// ── Image-wrapper delivery helper'),
  );
  assert.match(body, /\.filter\(/,
    'deliverMcpImages must .filter() all image blocks; .find() would keep only one.');
  assert.doesNotMatch(body, /const img = arr\.find\(/,
    'deliverMcpImages must not use the singular .find() path.');
  assert.match(body, /urls\b/, 'deliverMcpImages must return a urls[] array.');
});

test('batch tool uses the PLURAL delivery helper', () => {
  const entry = registryEntry('grok_web_generate_image_batch');
  assert.match(entry, /deliverMcpImages\(/,
    'batch must use deliverMcpImages — the singular helper drops all but one candidate.');
  assert.doesNotMatch(entry, /deliverMcpImage\(/,
    'batch must NOT use the singular deliverMcpImage.');
});

test('edit tool uses the plural helper too (web tier may return >1 candidate)', () => {
  const entry = registryEntry('grok_web_edit_image');
  assert.match(entry, /deliverMcpImages\(/);
});

test('single-image grok_web_generate_image keeps the singular helper', () => {
  // Guards against an over-eager sweep flipping every call site to plural.
  const entry = registryEntry('grok_web_generate_image');
  assert.match(entry, /deliverMcpImage\(/);
});

// ── 3. Backend separation and Studio wiring ─────────────────────────────────

test('both new tools proxy to the web sidecar port (7113), not the xAPI one (7112)', () => {
  for (const t of ['grok_web_generate_image_batch', 'grok_web_edit_image']) {
    const code = registryEntryCode(t);   // code only — descriptions name :7112 on purpose
    assert.match(code, /callTool\('http:\/\/127\.0\.0\.1:7113\/mcp'/,
      `${t} must call the grok-web sidecar (:7113).`);
    assert.doesNotMatch(code, /:7112/, `${t} must NOT call the xAPI sidecar (:7112).`);
  }
});

test('web providers are gated on the grok_web MCP server, not grok_image_edit', () => {
  const gate = ROUTES.slice(
    ROUTES.indexOf("case 'grok_image_edit':"),
    ROUTES.indexOf('default:\n        return false;'),
  );
  for (const p of ['grok_web_generate_image_batch', 'grok_web_edit_image']) {
    assert.match(gate, new RegExp(`case '${p}':`),
      `${p} missing from the health switch — \`default: return false\` makes it ` +
      `permanently unselectable in Studio.`);
  }
  assert.match(gate, /case 'grok_web_edit_image':\s*\n\s*return mcpServers\.some\(s => s\.name === 'grok_web'/,
    'web providers must resolve health against the grok_web server.');
});

test('batch is offered in the Studio generate manifest', () => {
  const gen = ROUTES.slice(
    ROUTES.indexOf('const STUDIO_IMAGE_PROVIDERS'),
    ROUTES.indexOf('const STUDIO_IMAGE_PROVIDER_IDS'),
  );
  assert.match(gen, /id: 'grok_web_generate_image_batch'/);
  assert.match(gen, /id: 'grok_web_generate_image_batch'[^}]*requiresSession: true/,
    'the web tier is cookie-backed — requiresSession must be true.');
});

test('web edit is offered in the Studio EDIT manifest', () => {
  const edit = ROUTES.slice(
    ROUTES.indexOf('const STUDIO_EDIT_PROVIDERS'),
    ROUTES.indexOf('const STUDIO_EDIT_PROVIDER_IDS'),
  );
  assert.match(edit, /id: 'grok_web_edit_image'/);
  assert.match(edit, /id: 'grok_web_edit_image'[^}]*requiresSession: true/);
});

test('web providers advertise no model/quality tier (the web UI has none)', () => {
  // Offering a fake model would send a quality the sidecar ignores — the exact
  // silent lie the old 'grok-edit'/'grok-compose' placeholders produced.
  for (const block of [
    ROUTES.slice(ROUTES.indexOf('const STUDIO_IMAGE_PROVIDERS'), ROUTES.indexOf('const STUDIO_IMAGE_PROVIDER_IDS')),
    ROUTES.slice(ROUTES.indexOf('const STUDIO_EDIT_PROVIDERS'), ROUTES.indexOf('const STUDIO_EDIT_PROVIDER_IDS')),
  ]) {
    for (const line of block.split('\n').filter(l => l.includes("id: 'grok_web_"))) {
      assert.match(line, /models: \[\]/, `web provider must expose an empty models list:\n${line}`);
      assert.doesNotMatch(line, /qualityMap/, `web provider must not carry a qualityMap:\n${line}`);
    }
  }
});

test('Studio edit dispatch stages a temp file for the web edit provider', () => {
  const from = ROUTES.indexOf("} else if (provider === 'grok_web_edit_image')");
  assert.notEqual(from, -1, 'grok_web_edit_image has no Studio edit dispatch branch.');
  // Bound the slice to THIS branch only — the next `} else` starts the next one.
  const rest   = ROUTES.slice(from + 10);
  const branch = rest.slice(0, rest.indexOf('} else'));
  assert.match(branch, /stageImageToTemp\(/,
    'web edit must stage the source image to host /tmp for the container to read.');
  const args = branch.slice(branch.indexOf('toolArgs =')).split('\n')[0];
  assert.doesNotMatch(args, /quality/,
    'web edit must not send a quality — the web tier has no tier selector.');
});

// ── 4. The /tmp mount (pending-regression guard) ────────────────────────────

test('docker-compose mounts host /tmp read-only into grok-web-agent', () => {
  const svc = COMPOSE.slice(
    COMPOSE.indexOf('grok-web-agent:'),
    COMPOSE.indexOf('gemini-web-agent:', COMPOSE.indexOf('grok-web-agent:')),
  );
  assert.match(svc, /- \/tmp:\/tmp:ro/,
    'grok-web-agent lost its /tmp mount — Studio stages the source image on the ' +
    'host and the container would fail every edit with "image_path not found".');
});

test('agent.py redirects Playwright TMPDIR away from the read-only /tmp mount', () => {
  // Without this, the read-only mount above makes EVERY browser launch EROFS.
  assert.match(AGENT_PY, /os\.environ\.setdefault\("TMPDIR", _PW_TMP_DIR\)/);
  const tmpdirAt = AGENT_PY.indexOf('os.environ.setdefault("TMPDIR"');
  // Match the CALL, not the word — the explanatory comment above the fix names
  // launch_persistent_context() and would otherwise be found first.
  const launchAt = AGENT_PY.search(/\w+\.chromium\.launch_persistent_context\(/);
  assert.notEqual(launchAt, -1, 'no Playwright launch_persistent_context call found.');
  assert.ok(tmpdirAt !== -1 && tmpdirAt < launchAt,
    'TMPDIR must be set before any Playwright launch.');
});

// ── 5. xAPI / web split must stay legible ───────────────────────────────────

test('new web tools identify themselves as browser-session, not API-key', () => {
  for (const t of ['grok_web_generate_image_batch', 'grok_web_edit_image']) {
    const entry = registryEntry(t);
    assert.match(entry, /browser-session|browser session|X (web )?session/i,
      `${t} description must state it needs a browser session.`);
    // The descriptions deliberately MENTION the API key to contrast the two
    // backends ("no xAI API key", "use grok_image_edit … direct xAI API").
    // What must never appear is a POSITIVE claim that THIS tool uses it.
    assert.doesNotMatch(entry, /(?<!no )(?<!the OTHER )\buses the xAI API key\b/i,
      `${t} must not claim to use the xAI API key — that is the other Grok backend.`);
    assert.match(entry, /grok_image_edit|direct-API|direct API/,
      `${t} should point at the xAPI alternative so the two are not confused.`);
  }
});

test('the batch tool warns that batch size is not caller-controlled', () => {
  const entry = registryEntry('grok_web_generate_image_batch');
  assert.match(entry, /batch/i);
  assert.match(entry, /single|exactly one/i,
    'must point callers at the direct-API tools when they need one image.');
});

test('the edit tool documents the silent-moderation failure mode', () => {
  // A moderated source produces no result and reads as a timeout. Proven live.
  const entry = registryEntry('grok_web_edit_image');
  assert.match(entry, /moderat/i);
  assert.match(AGENT_PY, /silently drops moderated source images/,
    'the sidecar timeout message must name moderation as the likely cause.');
});

// ── 6. Schema drift: description vs. what zod actually accepts ──────────────

test("grok xAPI edit/compose schemas accept every quality their docs promise", () => {
  // These advertised quality:'v2' in their tool descriptions while the zod enum
  // still only allowed standard|hd — so an agent passing v2 was rejected at
  // validation for a tier the tool documented as supported. Studio bypasses zod
  // (calls tool.handler directly), so this only ever bit agents.
  for (const shape of ['grokImageEditShape', 'grokImageComposeShape']) {
    const block = SCHEMAS.slice(SCHEMAS.indexOf(`export const ${shape}`));
    const quality = block.slice(0, block.indexOf('};'));
    assert.match(quality, /z\.enum\(\['standard', 'hd', 'v2'\]\)/,
      `${shape}.quality must accept 'v2' — the tool description promises it.`);
  }
});

test('web schemas expose no quality/model field', () => {
  for (const shape of ['grokWebEditImageShape', 'grokWebGenerateBatchShape']) {
    const block = SCHEMAS.slice(SCHEMAS.indexOf(`export const ${shape}`));
    const body = block.slice(0, block.indexOf('};'));
    assert.doesNotMatch(body, /quality:|model:/,
      `${shape} must not advertise a tier the web UI cannot honour.`);
  }
});

// ── 7. Delivery-bypass guard ────────────────────────────────────────────────

test('raw sidecar web tools are blocked so agents use the archiving wrappers', () => {
  for (const t of ['grok_web_generate_image_batch', 'grok_web_edit_image']) {
    assert.match(CLAUDECLI, new RegExp(`'mcp__grok_web__${t}'`),
      `raw ${t} must be disallowed — calling it directly bypasses Gallery ` +
      `archiving and returns a /data/outputs path that 404s.`);
  }
});

test('new web tools are classified retry-safe', () => {
  for (const t of ['grok_web_generate_image_batch', 'grok_web_edit_image']) {
    assert.match(RESULTCLS, new RegExp(`'${t}'`),
      `${t} missing from RETRY_SAFE_MUTATE — it creates new media and mutates nothing.`);
  }
});
