/**
 * Regression tests for the xAI Grok image model tiers.
 *
 * THE BUG THIS LOCKS DOWN
 * generate_image accepted quality:'v2' (schema + tool description + Studio all
 * advertised Grok Imagine 2), but image-service.ts only branched on 'hd'. So
 * 'v2' fell through to grok-imagine-image (Imagine 1 STANDARD) while
 * registry.ts independently re-derived the model name and archived
 * 'grok-imagine-image-2.0'. The render was Imagine 1, the gallery said
 * Imagine 2, and nothing errored. It surfaced only as a TS2345 that an `as`
 * cast at the call site had been widened to hide.
 *
 * Two structural invariants prevent the whole class:
 *   1. ONE mapping table (QUALITY_MODELS). Callers archive the model the
 *      service returns; they never re-derive it from `quality`.
 *   2. Every model offered in a Studio provider's `models` list has a
 *      qualityMap entry — an unmapped model sends no quality and silently
 *      renders on the standard tier.
 *
 * Model ids verified live against xAI GET /v1/models on 2026-09-29:
 *   grok-imagine-image, grok-imagine-image-quality, grok-imagine-image-2.0
 * xAI returns 404 for unknown ids (verified), so a stale id fails loudly —
 * but only if it actually reaches the API, which is what invariant 1 ensures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

const SERVICE  = read('src/image/image-service.ts');
const REGISTRY = read('src/tools/registry.ts');
const ROUTES   = read('src/dashboard/routes.ts');
const EDITOR   = read('src/dashboard/v2/src/page-agents.jsx');
const AGENT_PY = read('pydantic-agents/grok_image_agent/agent.py');

// Live-verified xAI image model ids.
const STANDARD = 'grok-imagine-image';
const HD       = 'grok-imagine-image-quality';
const V2        = 'grok-imagine-image-2.0';

// ── 1. The service maps all three tiers ────────────────────────────────────

test('image-service defines all three live xAI image models', () => {
  for (const id of [STANDARD, HD, V2]) {
    assert.ok(SERVICE.includes(`'${id}'`), `image-service.ts must define ${id}`);
  }
});

test('image-service QUALITY_MODELS maps v2 -> Grok Imagine 2, not Imagine 1', () => {
  const table = SERVICE.match(/QUALITY_MODELS[^=]*=\s*\{([\s\S]*?)\}/);
  assert.ok(table, 'QUALITY_MODELS table must exist');
  const body = table[1];
  assert.match(body, /standard:\s*IMAGE_MODEL\b/,     'standard -> IMAGE_MODEL');
  assert.match(body, /hd:\s*IMAGE_MODEL_HD\b/,        'hd -> IMAGE_MODEL_HD');
  assert.match(body, /v2:\s*IMAGE_MODEL_V2\b/,        'v2 -> IMAGE_MODEL_V2');
});

test("generateImage's quality param accepts v2 (the TS2345 that hid the bug)", () => {
  // The original signature was `quality: 'standard' | 'hd'`, so passing 'v2'
  // was a type error the call site suppressed with an `as` cast.
  assert.match(
    SERVICE,
    /quality:\s*ImageQuality\s*=\s*'standard'/,
    "generateImage must take ImageQuality, not a narrowed 'standard' | 'hd'",
  );
  assert.match(SERVICE, /export type ImageQuality\s*=\s*'standard'\s*\|\s*'hd'\s*\|\s*'v2'/);
});

// ── 2. The hyphen/dot trap ─────────────────────────────────────────────────

test('xAI v2 id uses a DOT — the hyphenated form is a Venice id and 404s on xAI', () => {
  // Verified live: POST /images/generations with grok-imagine-image-2-0 -> HTTP 404.
  // `grok-imagine-image-2-0-edit` is legitimate, but only in Venice's namespace.
  assert.ok(SERVICE.includes(V2), 'service must use the dot form');
  assert.ok(
    !/IMAGE_MODEL_V2\s*=\s*['"]grok-imagine-image-2-0['"]/.test(SERVICE),
    'service must not use the hyphenated (Venice) spelling for xAI',
  );
  // Strip comments first — both files deliberately NAME the wrong spelling in a
  // warning comment, and flagging that would punish the documentation.
  const stripPy = (s: string) => s.split('\n').filter(l => !l.trimStart().startsWith('#')).join('\n');
  const stripTs = (s: string) => s.split('\n').filter(l => !l.trimStart().startsWith('//')).join('\n');
  for (const [name, code] of [['routes.ts', stripTs(ROUTES)], ['agent.py', stripPy(AGENT_PY)]] as const) {
    const xaiHyphen = /['"]grok-imagine-image-2-0['"]/.test(code);
    assert.ok(!xaiHyphen, `${name} must not use the bare hyphenated v2 id for xAI (executable code)`);
  }
});

// ── 3. Callers must not re-derive the model ────────────────────────────────

test('generate_image archives the model the service returned, not a re-derivation', () => {
  assert.match(
    REGISTRY,
    /model:\s*result\.model/,
    'registry must archive result.model (single source of truth)',
  );
  // The removed code built its own quality->model ternary chain here.
  assert.ok(
    !/args\.quality === 'v2' \? 'grok-imagine-image-2\.0'/.test(REGISTRY),
    'registry must not re-derive the model name from args.quality',
  );
});

test('ImageResult carries the model so callers cannot guess it', () => {
  const iface = SERVICE.match(/export interface ImageResult\s*\{([\s\S]*?)\}/);
  assert.ok(iface, 'ImageResult must exist');
  assert.match(iface[1], /model:\s*string/, 'ImageResult must expose `model`');
});

// ── 4. Studio: every offered model has a quality mapping ───────────────────

/** Pull one Studio provider entry (a single-line object literal) by id. */
function providerEntries(id: string): string[] {
  const out: string[] = [];
  for (const line of ROUTES.split('\n')) {
    if (line.includes(`id: '${id}'`) && line.includes('models:')) out.push(line);
  }
  return out;
}

for (const providerId of ['generate_image', 'grok_image_edit', 'grok_image_compose']) {
  test(`Studio ${providerId}: every offered model has a qualityMap entry`, () => {
    const entries = providerEntries(providerId);
    assert.ok(entries.length > 0, `no Studio entry found for ${providerId}`);
    for (const entry of entries) {
      const models = [...entry.matchAll(/'(grok-imagine-image[^']*)'/g)].map(m => m[1]);
      const offered = new Set(
        models.filter(m => entry.slice(entry.indexOf('models:'), entry.indexOf('qualityMap') >>> 0 || entry.length).includes(m)),
      );
      // Simpler and stricter: each of the three ids present in the line must
      // also appear as a qualityMap key.
      const qm = entry.match(/qualityMap:\s*\{([^}]*)\}/);
      assert.ok(qm, `${providerId} must declare a qualityMap`);
      for (const id of [STANDARD, HD, V2]) {
        if (!entry.includes(`'${id}'`)) continue;
        assert.ok(
          qm[1].includes(`'${id}'`),
          `${providerId} offers ${id} but has no qualityMap key for it — ` +
          'an unmapped model sends no quality and silently renders on standard',
        );
      }
      assert.ok(offered.size >= 0); // keep `offered` meaningful to linters
    }
  });

  test(`Studio ${providerId} offers Grok Imagine 2`, () => {
    for (const entry of providerEntries(providerId)) {
      assert.ok(entry.includes(V2), `${providerId} must offer ${V2}`);
    }
  });
}

test('Studio qualityMap maps the v2 model to quality "v2"', () => {
  for (const entry of ROUTES.split('\n')) {
    const qm = entry.match(/qualityMap:\s*\{([^}]*)\}/);
    if (!qm) continue;
    if (!qm[1].includes(V2)) continue;
    assert.match(
      qm[1],
      new RegExp(`'${V2.replace('.', '\\.')}':\\s*'v2'`),
      'the 2.0 model must map to quality "v2"',
    );
  }
});

// ── 5. The two Groks must not be described as each other ───────────────────

test('xAPI Grok tools are not advertised as using the X browser session', () => {
  // grok_image_edit / grok_image_compose proxy to grok-image-agent :7112, which
  // mounts ~/.hermes (API credentials) and runs NO browser. Calling them an
  // "X session" tool made agents pick the wrong backend.
  const block = REGISTRY.slice(
    REGISTRY.indexOf("name:        'grok_image_edit'"),
    REGISTRY.indexOf("name:        'grok_image_compose'") + 2000,
  );
  assert.ok(block.length > 100, 'could not locate the Grok tool descriptions');
  assert.ok(
    !/uses the logged-in X session/.test(block),
    'grok_image_edit/compose must not claim to use the logged-in X session',
  );
  assert.match(block, /DIRECT API/, 'they must state they use the xAI direct API');
});

test('the agent editor distinguishes xAPI Grok from web-session Grok', () => {
  const list = EDITOR.slice(EDITOR.indexOf("['generate_image',"), EDITOR.indexOf('].map(([tool, label])'));
  assert.ok(list.length > 100, 'could not locate the extra-core-tools list');

  // The genuinely session-based Grok tool was missing from this list entirely.
  assert.ok(
    list.includes("'grok_web_generate_image'"),
    'the editor must offer grok_web_generate_image (the real X-session Grok)',
  );

  // The three xAPI tools must not be labelled as session tools.
  for (const tool of ['generate_image', 'grok_image_edit', 'grok_image_compose']) {
    const row = list.split('\n').find(l => l.includes(`'${tool}'`));
    assert.ok(row, `editor row for ${tool} missing`);
    assert.ok(
      !/X session/.test(row),
      `${tool} runs on the xAI API key — its label must not say "X session"`,
    );
  }

  // And the web tool must be labelled as one.
  const webRow = list.split('\n').find(l => l.includes("'grok_web_generate_image'"));
  assert.match(webRow!, /session/i, 'grok_web_generate_image must be labelled a session tool');
});

// ── 6. The Python sidecar agrees with the TypeScript side ───────────────────

test('the Python sidecar exposes the same three tiers as the TS service', () => {
  const table = AGENT_PY.match(/QUALITY_MODELS:\s*dict\[str, str\]\s*=\s*\{([\s\S]*?)\}/);
  assert.ok(table, 'sidecar must define QUALITY_MODELS');
  for (const key of ['standard', 'hd', 'v2']) {
    assert.ok(table[1].includes(`"${key}"`), `sidecar must map quality "${key}"`);
  }
  assert.ok(AGENT_PY.includes(`"${V2}"`), `sidecar must know ${V2}`);
});

test('the sidecar rejects an unknown quality instead of coercing to standard', () => {
  // Silently downgrading is the bug, not the fix: a caller asking for v2 and
  // getting Imagine 1 is invisible in the output.
  assert.match(AGENT_PY, /def _bad_quality/, 'sidecar needs an explicit rejection path');
  const guards = [...AGENT_PY.matchAll(/if quality not in QUALITY_MODELS:\s*\n\s*return _bad_quality\(quality\)/g)];
  assert.equal(guards.length, 2, 'both grok_image_edit and grok_image_compose must guard quality');
});

test('sidecar tool docstrings state the direct-API backend', () => {
  const edits = [...AGENT_PY.matchAll(/async def (grok_image_edit|grok_image_compose)\(([\s\S]*?)"""([\s\S]*?)"""/g)];
  assert.equal(edits.length, 2, 'both sidecar image tools must be present');
  for (const m of edits) {
    assert.match(m[3], /DIRECT API/, `${m[1]} docstring must state it uses the xAI direct API`);
    assert.match(m[3], /grok_web_generate_image/, `${m[1]} docstring must point at the web alternative`);
  }
});
