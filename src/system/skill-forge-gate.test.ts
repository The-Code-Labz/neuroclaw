// Skill-forge admission gate.
//
// WHY THIS FILE EXISTS
// The forge authored 4,392 skills (7,463 on disk, 25 with an executable) under
// a gate of `toolCalls >= 3 || chars >= 1600`. The OR plus a ~400-token char
// floor admitted essentially every substantive turn. These tests pin the two
// properties that caused it — the OR, and the absence of any write-rate cap —
// so neither can come back silently.
//
// They drive the REAL exported policy functions (admitWith / nameTokenSet /
// recordForge) rather than re-deriving the rules locally. A test that restates
// the logic it is guarding passes happily against production code that no
// longer behaves that way.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { admitWith, nameTokenSet, recordForge } from './skill-forge';

function input(over: Partial<{ toolCallCount: number; chars: number; sessionId: string }> = {}) {
  return {
    sessionId:     over.sessionId ?? `s-${Math.random().toString(36).slice(2)}`,
    userText:      'u',
    assistantText: 'x'.repeat(over.chars ?? 4000),
    toolCallCount: over.toolCallCount ?? 9,
  };
}

/** Thresholds are read from config via process.env on every call (config uses
 *  getters), so a test can pin them without module mocking. */
function withEnv(vars: Record<string, string>, fn: () => void): void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) { prev[k] = process.env[k]; process.env[k] = v; }
  try { fn(); } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

const NO_CAPS = { SKILL_FORGE_PER_HOUR_MAX: '0', SKILL_FORGE_PER_SESSION_MAX: '0' };

test('admits a turn that clears BOTH floors', () => {
  withEnv(NO_CAPS, () => {
    assert.equal(admitWith(input({ toolCallCount: 9, chars: 4000 }), 0).ok, true);
  });
});

test('REGRESSION: a long reply with few tool calls is declined', () => {
  // This is the exact shape that produced the corpus. Under the old
  // `tools >= 3 || chars >= 1600` gate a 4,000-char reply admitted on its own,
  // so every substantive turn authored a skill. Reply length measures
  // verbosity, not a reusable procedure — the floors must be AND-ed.
  withEnv(NO_CAPS, () => {
    const v = admitWith(input({ toolCallCount: 1, chars: 40_000 }), 0);
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'below_tool_floor');
  });
});

test('REGRESSION: many tool calls with a short reply is declined', () => {
  // The other half of the same OR.
  withEnv(NO_CAPS, () => {
    const v = admitWith(input({ toolCallCount: 40, chars: 100 }), 0);
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'below_char_floor');
  });
});

test('tool floor is 5 by default, not the old 3', () => {
  withEnv(NO_CAPS, () => {
    assert.equal(admitWith(input({ toolCallCount: 3 }), 0).ok, false);
    assert.equal(admitWith(input({ toolCallCount: 5 }), 0).ok, true);
  });
});

test('per-session cap declines after the budget is spent', () => {
  withEnv({ SKILL_FORGE_PER_HOUR_MAX: '0', SKILL_FORGE_PER_SESSION_MAX: '1' }, () => {
    const sessionId = `cap-${Date.now()}`;
    assert.equal(admitWith(input({ sessionId }), 0).ok, true);
    recordForge(sessionId);
    const v = admitWith(input({ sessionId }), 0);
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'per_session_cap');
    // A different session is unaffected — the cap is per-session, not global.
    assert.equal(admitWith(input({ sessionId: `${sessionId}-other` }), 0).ok, true);
  });
});

test('per-hour cap declines at the cap', () => {
  withEnv({ SKILL_FORGE_PER_HOUR_MAX: '3', SKILL_FORGE_PER_SESSION_MAX: '0' }, () => {
    assert.equal(admitWith(input(), 2).ok, true);
    const v = admitWith(input(), 3);
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'per_hour_cap');
  });
});

test('per-hour cap fails CLOSED when the count is unreadable', () => {
  // Deliberate divergence from checkMemoryWriteBudget(), which fails OPEN
  // because a dropped memory is worse than an over-cap write. Here the
  // asymmetry is inverted: an unwritten skill costs nothing, an extra one is
  // permanent debt. If someone "fixes" this to match the memory pipeline for
  // consistency, this test is what tells them it was a choice.
  withEnv({ SKILL_FORGE_PER_HOUR_MAX: '3', SKILL_FORGE_PER_SESSION_MAX: '0' }, () => {
    const v = admitWith(input(), null);
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'per_hour_cap');
  });
});

test('a zero cap disables that cap rather than blocking everything', () => {
  withEnv(NO_CAPS, () => {
    // hourCount deliberately absurd — with the cap off it must be ignored.
    assert.equal(admitWith(input(), 10_000).ok, true);
  });
});

test('name-permutation signature is order- and duplicate-insensitive', () => {
  // Measured 2026-11-11 over the live 7,472-skill corpus: 8 collision GROUPS
  // covering 16 skills, e.g. cross-reference-roster vs roster-cross-reference,
  // diagnose-llm-slow-inference vs diagnose-slow-llm-inference. (Earlier notes
  // said "16 groups" and "7 groups" — both were miscounts of this one number.)
  assert.equal(nameTokenSet('repo-git-devops-audit'), nameTokenSet('git-devops-repo-audit'));
  assert.equal(nameTokenSet('spec-grounded-review'),  nameTokenSet('grounded-spec-review'));
  assert.equal(nameTokenSet('a-b-a'), nameTokenSet('b-a'));
  assert.notEqual(nameTokenSet('verify-gpu-driver'), nameTokenSet('verify-gpu-firmware'));
  assert.equal(nameTokenSet(''), '');
});

// ───────────────────────────────────────────────────────────────────────────
// Tool-call plumbing on the claude-cli lane.
//
// The gate's tool floor is only a complexity signal if the count reaching it is
// real. It was not: alfred.ts's claude lane passed a literal 0, so EVERY turn
// on the lane that serves ~all of production declined as `below_tool_floor`
// with `observed:0` — a gate that looked tuned while being structurally off.
// Source-level guards, because a behavioural test would need a full SDK turn.
// ───────────────────────────────────────────────────────────────────────────

function alfredSource(): string {
  return require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../agent/alfred.ts'), 'utf8',
  ) as string;
}

test('REGRESSION: the claude lane passes a real tool count, never a literal 0', () => {
  const live = alfredSource().split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.ok(
    !/toolCallCount:\s*0\b/.test(live),
    'no forge call site may hardcode toolCallCount: 0 — that silently disables authoring for the whole lane',
  );
  // And the count must come from the same event stream the live feed reads,
  // not a second traversal: two counters for one quantity drift apart.
  assert.ok(
    /if\s*\(e\?\.type\s*===\s*'mcp_call_start'\)\s*nativeToolCalls\+\+/.test(live),
    'the tally must increment off mcp_call_start, the event the SSE/Discord feed already consumes',
  );
  assert.ok(
    /onMeta:\s*countMeta/.test(live),
    'streamClaudeCliChat must receive the counting wrapper, not the raw _onMeta',
  );
});

test('REGRESSION: the tool tally resets per retry attempt', () => {
  // A retried attempt replays its tool calls. A tally that survived the retry
  // would report the sum of every attempt for a turn whose text is only the
  // last one's — inflating the count past the floor on the strength of work
  // that was discarded.
  const live = alfredSource();
  assert.ok(
    /textAccum\s*=\s*'';[\s\S]{0,400}?nativeToolCalls\s*=\s*0;/.test(live),
    'nativeToolCalls must be reset alongside textAccum inside the retry loop',
  );
});

test('declines are recorded in hive_mind, not only the log', () => {
  // The write side (skill_authored / skill_patched) was queryable and the
  // decline side was not, so declined:authored:patched — the one ratio that
  // distinguishes a tuned gate from an off one — needed a 40 MB log grep.
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, './skill-forge.ts'), 'utf8',
  ) as string;
  assert.ok(
    /logHive\(\s*'skill_forge_declined'/.test(src),
    'evaluate() must log a skill_forge_declined hive row on every decline',
  );
  // Carrying reason+observed+cap is the point: "a decline happened" does not
  // say which floor bit, so it cannot be tuned against.
  const block = /logHive\(\s*'skill_forge_declined'[\s\S]{0,400}?\);/.exec(src)?.[0] ?? '';
  for (const field of ['reason', 'observed', 'cap']) {
    assert.ok(block.includes(field), `decline telemetry must carry ${field}`);
  }
});

test('REGRESSION: the hourly budget counts patches as well as creates', () => {
  // recordForge() runs on BOTH the patch and create paths and bumps the
  // in-process _hourCache on both. The authoritative DB query counted only
  // 'skill_authored', so a patch spent the hourly budget for up to the 60s
  // cache TTL and then silently stopped spending it on refresh — two counters
  // disagreeing about one quantity. Guard the query, not the comment.
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, './skill-forge.ts'), 'utf8',
  ) as string;
  const query = /SELECT COUNT\(\*\) AS n FROM hive_mind[\s\S]{0,300}?`/.exec(src)?.[0] ?? '';
  assert.ok(query, 'the hourly-budget query must exist');
  for (const action of ['skill_authored', 'skill_patched']) {
    assert.ok(
      query.includes(action),
      `the hourly-budget query must count ${action} — every write that calls recordForge() must be countable`,
    );
  }
  // Every logHive that directly follows a recordForge() is a write and must be
  // in that query. Catches a third write action being added without the query.
  const writes = [...src.matchAll(/recordForge\(sessionId\);[\s\S]{0,700}?logHive\(\s*'([a-z_]+)'/g)]
    .map(m => m[1]);
  assert.ok(writes.length >= 2, 'expected to find both the patch and create write paths');
  for (const action of writes) {
    assert.ok(
      query.includes(action),
      `'${action}' follows a recordForge() but is not counted by the hourly-budget query`,
    );
  }
  // Declines must NOT be counted — a declined turn is not a write, and
  // counting it would let declines exhaust the authoring budget.
  assert.ok(
    !query.includes('skill_forge_declined'),
    'declines are not writes and must not spend the hourly budget',
  );
});

test('the forge is not wired to memory promotion', () => {
  // Skill authoring was coupled to promotion into the permanent `procedural`
  // tier, so one mis-typed memory minted two pieces of permanent debt. It also
  // never worked: `skill_promoted_from_memory` had 0 rows across the corpus'
  // entire history. Source-level guard — a behavioural one would need a full
  // dream-cycle run.
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../memory/dream-cycle.ts'), 'utf8',
  ) as string;
  const live = src
    .split('\n')
    .filter(l => !l.trim().startsWith('//'))
    .join('\n');
  assert.ok(
    !/SkillForge\.generateFromMemory\s*\(/.test(live),
    'dream-cycle must not call generateFromMemory — skill authoring is decoupled from memory promotion',
  );
});

test('generateFromMemory is opt-in and off by default', () => {
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, './skill-forge.ts'), 'utf8',
  ) as string;
  assert.ok(
    /if\s*\(!config\.skillForge\.fromMemory\)\s*return;/.test(src),
    'generateFromMemory must early-return unless config.skillForge.fromMemory is on',
  );
  // And the default must be off, so re-adding a caller does not re-enable it.
  delete process.env.SKILL_FORGE_FROM_MEMORY;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { config } = require('../config');
  assert.equal(config.skillForge.fromMemory, false);
});

// ───────────────────────────────────────────────────────────────────────────
// Reuse ladder (classifyWith) + patch guards (validatePatch)
//
// WHY THESE EXIST
// The forge was CREATE-ONLY — evaluate() and generateFromMemory(), no patch
// path. So even a perfect novelty gate could only say "don't create", never
// "improve the one we have": quality could not accumulate, only quantity.
// These pin the ladder's bands and, more importantly, the one destructive
// write in the subsystem. `.claude/` is gitignored in the main repo and backed
// up on a 6-hourly timer, so a merge that silently drops content has a
// six-hour recovery window. The guards must be deterministic.
//
// Drives the REAL exported functions. The band logic is NOT restated here.

import { classifyWith, validatePatch } from './skill-forge';
import { buildSkillEmbedText } from '../skills/skill-index';
import { renderSkillMarkdown } from '../skills/skill-loader';

// A name whose token-set cannot collide with the live corpus, so these tests
// exercise the semantic bands rather than tripping the name-permutation rung.
const UNIQ = () => `zz-${Math.random().toString(36).slice(2, 10)}-probe`;

const PATCH_ON = { SKILL_FORGE_PATCH: 'true', SKILL_FORGE_PATCH_MIN: '0.80', SKILL_FORGE_DUPLICATE_MIN: '0.95' };

test('ladder: no neighbour at all -> create', () => {
  withEnv(PATCH_ON, () => {
    assert.equal(classifyWith(UNIQ(), null, true).action, 'create');
  });
});

test('ladder: neighbour below patchMin -> create', () => {
  withEnv(PATCH_ON, () => {
    // 0.543 is the measured random-document-pair maximum on this corpus.
    const v = classifyWith(UNIQ(), { name: 'some-skill', score: 0.543 }, true);
    assert.equal(v.action, 'create');
  });
});

test('ladder: neighbour in the patch band -> PATCH that skill', () => {
  withEnv(PATCH_ON, () => {
    // 0.775-0.901 is the measured band of verified duplicate pairs.
    const v = classifyWith(UNIQ(), { name: 'target-skill', score: 0.84 }, true);
    assert.equal(v.action, 'patch');
    assert.equal(v.target, 'target-skill');
  });
});

test('ladder: near-verbatim neighbour -> decline as duplicate', () => {
  withEnv(PATCH_ON, () => {
    const v = classifyWith(UNIQ(), { name: 'target-skill', score: 0.96 }, true);
    assert.equal(v.action, 'decline');
    assert.equal(v.reason, 'semantic_duplicate');
  });
});

test('REGRESSION: index unavailable fails CLOSED, not open', () => {
  // An embedding outage must turn authoring OFF, not fall back to the lexical
  // gate that is measured dead on this corpus (body-Jaccard@0.5 matched 0 of
  // 604k pairs). A skill not written costs nothing; an extra one is permanent
  // debt. Distinct reason so "the forge went quiet" is diagnosable.
  withEnv(PATCH_ON, () => {
    const v = classifyWith(UNIQ(), null, false);
    assert.equal(v.action, 'decline');
    assert.equal(v.reason, 'index_unavailable');
  });
});

test('REGRESSION: patching disabled still DECLINES the patch band', () => {
  // The dedupe win is independent of whether we can merge. If this band fell
  // through to create() when patching is off, flipping one env var would
  // restore the duplicate generator.
  withEnv({ ...PATCH_ON, SKILL_FORGE_PATCH: 'false' }, () => {
    const v = classifyWith(UNIQ(), { name: 'target-skill', score: 0.84 }, true);
    assert.equal(v.action, 'decline');
    assert.equal(v.reason, 'patch_disabled');
  });
});

const PATCH_GUARDS = { SKILL_FORGE_PATCH_MIN_RECALL: '0.80', SKILL_FORGE_PATCH_MAX_GROWTH: '3.0' };
const ORIGINAL = [
  'Step one: capture the baseline counters before changing anything.',
  'Step two: apply the change in a reversible way.',
  'Step three: verify the counters moved as predicted.',
  'Caveat: a passing status code from a proxy proves nothing about the provider.',
].join('\n');

test('patch guard: a genuine addition is accepted', () => {
  withEnv(PATCH_GUARDS, () => {
    const merged = ORIGINAL + '\nStep four: re-embed the row so the index is not stale.';
    const c = validatePatch(ORIGINAL, merged);
    assert.equal(c.ok, true);
    assert.ok((c.recall ?? 0) > 0.99);
  });
});

test('patch guard: a shorter body is rejected', () => {
  withEnv(PATCH_GUARDS, () => {
    const c = validatePatch(ORIGINAL, 'Step one: capture the baseline counters.');
    assert.equal(c.ok, false);
    assert.equal(c.reason, 'shrink');
  });
});

test('REGRESSION: a same-length REWRITE is rejected on recall', () => {
  // The failure that matters is not a bad addition — it is a fluent rewrite
  // that silently drops what was already there. Length alone cannot see it,
  // which is why there is a token-recall check and not just a size check.
  withEnv(PATCH_GUARDS, () => {
    const rewrite = 'x'.repeat(ORIGINAL.length) + ' totally different wording about unrelated matters indeed.';
    const c = validatePatch(ORIGINAL, rewrite);
    assert.equal(c.ok, false);
    assert.equal(c.reason, 'low_recall');
  });
});

test('patch guard: empty merge is rejected', () => {
  withEnv(PATCH_GUARDS, () => {
    assert.equal(validatePatch(ORIGINAL, '   ').reason, 'empty');
  });
});

test('patch guard: runaway growth is rejected', () => {
  withEnv(PATCH_GUARDS, () => {
    const c = validatePatch(ORIGINAL, ORIGINAL + ' and more.'.repeat(500));
    assert.equal(c.ok, false);
    assert.equal(c.reason, 'oversized');
  });
});

test('candidate embed text matches the index construction', () => {
  // The index embeds `name + "\n\n" + raw SKILL.md` (frontmatter INCLUDED).
  // A candidate scored against it must be rendered the same way or the
  // calibrated thresholds mean nothing — and that drift fails silently, by
  // making slightly worse decisions forever. Pins both composition points.
  const name = 'probe-skill-name';
  const md = renderSkillMarkdown({ name, description: 'A probe.', body: 'Do the thing.' });
  const { text } = buildSkillEmbedText(name, md);
  assert.ok(text.startsWith(`${name}\n\n---\nname: ${name}`),
    'embed text must prepend the name and retain the frontmatter block');
  assert.ok(text.includes('description:'), 'frontmatter description must be embedded, not stripped');
});

test('REGRESSION: embed model label is lane-independent', () => {
  // The index is filtered on (model, dim) — cosine across metric spaces is
  // meaningless, not merely weaker. But the OpenRouter lane returns a
  // provider-prefixed WIRE name, so when the OpenAI key was restored the
  // primary began returning the bare name and `WHERE model = ?` matched 0 of
  // 7,472 rows. Nothing errored: embedding succeeded and the lookup just said
  // "no match", so every semantic decision silently became "create".
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { canonicalEmbedModel } = require('../memory/embeddings');
  assert.equal(canonicalEmbedModel('openai/text-embedding-3-small'), 'text-embedding-3-small');
  assert.equal(canonicalEmbedModel('text-embedding-3-small'), 'text-embedding-3-small');
  // Both lanes must agree, or a lane switch re-blinds the index.
  assert.equal(
    canonicalEmbedModel('openai/text-embedding-3-small'),
    canonicalEmbedModel('text-embedding-3-small'),
  );
});
