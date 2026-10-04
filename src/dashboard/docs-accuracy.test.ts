// Guards docs/wiki against claiming things the codebase does not have.
//
// WHY THIS IS A TEST AND NOT A SCRIPT
// scripts/docs-freshness.ts already existed and reported nothing useful for
// months, for two reasons worth not repeating:
//
//   1. It was CLI-only. Nothing ran it, so nothing enforced it.
//   2. It compared FILE MTIMES. In a git checkout mtime is when git last
//      WROTE the file, not when a human edited it — so a deploy or a fresh
//      clone resets every doc and every source file to the same timestamp and
//      the comparison is between two meaningless numbers. Measured 2026-10-03
//      on the live checkout: every article reported mtime 2026-08-01 (a deploy
//      event) while `git log` put the real last edit in MAY. The corpus was
//      five months stale and the checker's own verdict was "up to date".
//
// So freshness-by-mtime cannot work, and freshness-by-date cannot be a hard
// CI gate anyway — a doc being old is not a defect, and failing a build for it
// would train people to delete the mapping. What IS a defect, mechanically
// checkable, and worth failing a build over is a doc that names something that
// does not exist. That is what this file checks.
//
// WHAT THIS CAUGHT (audit 2026-10-03, before cd4f3465)
//   7 phantom env vars  CLAUDE_CONCURRENCY_LIMIT, CLAUDE_MAX_TURNS,
//                       GEMINI_CLI_COMMAND, GEMINI_MODEL, GEMINI_TIMEOUT_MS,
//                       GEMINI_CONCURRENCY_LIMIT,
//                       PYDANTIC_REVIEWER_COUNCIL_PORT
//   3 phantom tools     search_vault, get_context_pack,
//                       retrieve_relevant_memory
//   1 dead source path  src/providers/gemini-cli.ts (deleted 2026-05-24)
//
// The env-var class is the one that actually hurts. Three separate articles
// told a reader to fix rate limiting by setting CLAUDE_CONCURRENCY_LIMIT /
// VOIDAI_CONCURRENCY_LIMIT. Nothing reads either. The reader edits .env,
// restarts, observes no change, and has no way to tell a no-op setting from
// an ineffective one. That is strictly worse than the variable being
// undocumented.
//
// TWO TRAPS THE NAIVE VERSION OF EACH CHECK FALLS INTO
//
// (a) SUBSTRING MATCHES. `grep GEMINI_MODEL src/config.ts` returns a hit — on
//     BG_GEMINI_MODEL. GEMINI_MODEL itself does not exist. Equally VISION_MODEL
//     and CLAUDE_CLI_PATH look phantom against config.ts alone but are real,
//     read via process.env elsewhere in src/. So existence is checked with a
//     WORD-BOUNDARY match across all of src/ plus .env.example, never a
//     substring against one file.
//
// (b) REMOVAL NOTES. cd4f3465 deliberately documents the dead variables by
//     name ("there is no VOIDAI_CONCURRENCY_LIMIT"). A checker that flags the
//     token anywhere flags the very note that records the removal, which
//     pressures the next person to delete the warning rather than keep it.
//     Hence KNOWN_ABSENT below: a token may be named in docs while absent from
//     code, but only with a written reason. A NEW phantom fails, because
//     nobody will have added it here.
//
// The allowlist is the point, not a weakness. It converts "is this token
// real?" from a judgement the test has to make into a decision a human already
// made and signed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WIKI_ROOT = path.join(REPO_ROOT, 'docs', 'wiki');
const SRC_ROOT = path.join(REPO_ROOT, 'src');

// ── Tokens that may appear in docs while absent from code ───────────────────
// Every entry needs a reason. "It was already failing" is not a reason.
const KNOWN_ABSENT: Record<string, string> = {
  // Consumed by the runtime / third-party deps rather than our own code.
  // NeuroClaw itself never reads NODE_ENV (0 occurrences in src/), but Node
  // tooling and several dependencies do, so production.md telling a reader to
  // set it is correct — it is simply not OUR variable. Found by the widened
  // fence-assignment check below; the backtick-only version never saw it.
  NODE_ENV: 'Node/dependency convention, not read by src/',

  // OS-level names, not configuration.
  ECONNRESET: 'POSIX errno, surfaced in error text',
  ENOBUFS:    'POSIX errno, surfaced in error text',
  ETIMEDOUT:  'POSIX errno, surfaced in error text',
  SIGTERM:    'POSIX signal',
  SIGKILL:    'POSIX signal',

  // HTTP / API vocabulary.
  PATCH: 'HTTP method',
  PAGES: 'GitHub Pages product name',
  GITHUB_CREATE_ISSUE: 'Composio tool slug, not an env var',

  // Code identifiers the docs cite ON PURPOSE, to point a reader at the
  // authoritative definition instead of restating a list that then rots.
  // These are the fix for the model-catalog provider table, so they must not
  // be mistaken for the disease.
  MODEL_PROVIDERS:     'exported const in src/system/model-catalog.ts',
  KNOWN_PRICES:        'const in src/system/model-catalog.ts',
  SEEDED_AGENT_NAMES:  'const in src/db.ts',

  // Named in docs precisely BECAUSE they are dead — see trap (b) above.
  // Removing these entries would re-flag the removal notes.
  CLAUDE_CONCURRENCY_LIMIT: 'documented as nonexistent in cli-providers.md / common-issues.md / production.md',
  VOIDAI_CONCURRENCY_LIMIT: 'documented as nonexistent in common-issues.md / production.md',
  CLAUDE_MAX_TURNS:         'documented as nonexistent in cli-providers.md',
  NEUROVAULT_MCP_URL:       'declared in config.ts but consumed nowhere; documented as dead in memory-system.md',
  NEUROVAULT_DEFAULT_VAULT: 'declared in config.ts but consumed nowhere; documented as dead in memory-system.md',
  PYDANTIC_REVIEWER_COUNCIL_PORT: 'never existed; documented as nonexistent in reviewer-council.md (no reviewer_council package either)',
};

// Source paths a doc may name while absent from disk.
const KNOWN_ABSENT_PATHS: Record<string, string> = {
  'src/dashboard/v2/src/page-mypage.jsx':
    'development.md walkthrough instructs the reader to create this file',
  // Trap (b) again, and this one bit on the first run: the removal note in
  // reviewer-council.md names review-council.ts in order to say it does not
  // exist, and the guard dutifully flagged the warning as the defect.
  'src/system/review-council.ts':
    'never existed; reviewer-council.md names it to record that the real path is review-service.ts',
};

// ── helpers ─────────────────────────────────────────────────────────────────

function walk(dir: string, match: (f: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...walk(full, match));
    } else if (match(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const wikiFiles = walk(WIKI_ROOT, (f) => f.endsWith('.md'));
const srcFiles  = walk(SRC_ROOT,  (f) => /\.(ts|tsx|jsx)$/.test(f) && !f.endsWith('.test.ts'));

/** All of src/ concatenated, read once. */
const srcBlob = srcFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
const envExample = (() => {
  try { return fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8'); }
  catch { return ''; }
})();

/**
 * Word-boundary existence check. NOT a substring test: `GEMINI_MODEL` must not
 * be satisfied by `BG_GEMINI_MODEL`. \b alone is insufficient because `_` is a
 * word character, so BG_GEMINI_MODEL would match \bGEMINI_MODEL\b at the
 * underscore — hence the explicit [A-Z0-9_] guards on both sides.
 */
function existsAsToken(token: string, haystack: string): boolean {
  const re = new RegExp(`(^|[^A-Z0-9_])${token}($|[^A-Z0-9_])`, 'm');
  return re.test(haystack);
}

interface Cite { token: string; file: string }

function citationsOf(re: RegExp): Cite[] {
  const out: Cite[] = [];
  for (const file of wikiFiles) {
    const body = fs.readFileSync(file, 'utf8');
    for (const m of body.matchAll(re)) {
      out.push({ token: m[1], file: path.relative(WIKI_ROOT, file) });
    }
  }
  return out;
}

/**
 * Rows of markdown tables whose first header cell is literally "Tool".
 * Walks line by line and only collects rows while inside such a table, so a
 * `| Column | Type |` table two paragraphs later is not mistaken for one.
 */
function toolTableRows(): Cite[] {
  const out: Cite[] = [];
  for (const file of wikiFiles) {
    const rel = path.relative(WIKI_ROOT, file);
    let inToolTable = false;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (/^\|\s*Tool\s*\|/i.test(line)) { inToolTable = true; continue; }
      if (!line.trimStart().startsWith('|')) { inToolTable = false; continue; }
      if (!inToolTable) continue;
      if (/^\|[\s:|-]+\|/.test(line)) continue;        // the |---|---| separator
      const m = /^\|\s*`([a-z][a-z0-9_]{2,})`\s*\|/.exec(line);
      if (m) out.push({ token: m[1], file: rel });
    }
  }
  return out;
}

// ── 1. env vars ─────────────────────────────────────────────────────────────

test('docs cite no nonexistent env vars', () => {
  // TWO positions, and the second one was missed by the first version of this
  // guard — caught by its own negative control, which is the only reason it is
  // here. Backticked prose (`FOO_BAR`) is one. The other is an ASSIGNMENT
  // inside a fence:
  //
  //     ```bash
  //     VOIDAI_CONCURRENCY_LIMIT=2
  //     ```
  //
  // That form carries no backticks, so a backtick-only regex never sees it —
  // and it is the highest-risk position of the two, because it is the one a
  // reader copies verbatim into .env. It is also exactly how common-issues.md
  // shipped two phantom variables. A guard that covers only the safe position
  // is worse than none: it reports green over the real hazard.
  const cites = [
    ...citationsOf(/`([A-Z][A-Z0-9_]{3,})`/g),
    ...citationsOf(/^\s*([A-Z][A-Z0-9_]{3,})=/gm),
  ];
  assert.ok(cites.length > 50, `expected a real corpus, got ${cites.length} citations`);

  const phantom = new Map<string, Set<string>>();
  for (const { token, file } of cites) {
    if (token in KNOWN_ABSENT) continue;
    if (existsAsToken(token, srcBlob)) continue;
    if (existsAsToken(token, envExample)) continue;
    if (!phantom.has(token)) phantom.set(token, new Set());
    phantom.get(token)!.add(file);
  }

  const lines = [...phantom].map(([t, files]) => `  ${t} — cited in ${[...files].join(', ')}`);
  assert.equal(
    phantom.size, 0,
    `docs name ${phantom.size} env var(s) that do not exist in src/ or .env.example:\n${lines.join('\n')}\n\n` +
    `Either the variable was removed (delete the claim, or add it to ` +
    `KNOWN_ABSENT with a reason if the doc names it to say it is dead), ` +
    `or the doc invented it. Do NOT add it to KNOWN_ABSENT just to go green.`,
  );
});

// ── 2. tools ────────────────────────────────────────────────────────────────

test('docs cite no nonexistent agent tools', () => {
  // Scoped to tables whose HEADER is `| Tool | ... |`, not every table with a
  // backticked first column. The naive version matched DB-column tables
  // (`icon_glyph`, `sort_order`) and the agent-role table (`orchestrator`) and
  // reported them all as phantom tools — 5 false positives. A guard that cries
  // wolf gets deleted, so it has to know what it is looking at.
  const cites = toolTableRows();
  assert.ok(cites.length > 30, `expected a real tool table, got ${cites.length} rows`);

  const registry = fs.readFileSync(path.join(SRC_ROOT, 'tools', 'registry.ts'), 'utf8');
  const schemas  = fs.readFileSync(path.join(SRC_ROOT, 'tools', 'schemas.ts'), 'utf8');
  const blob = registry + '\n' + schemas;

  const phantom = new Map<string, Set<string>>();
  for (const { token, file } of cites) {
    // Tool names are referenced as string literals in the registry.
    if (blob.includes(`'${token}'`) || blob.includes(`"${token}"`)) continue;
    if (!phantom.has(token)) phantom.set(token, new Set());
    phantom.get(token)!.add(file);
  }

  const lines = [...phantom].map(([t, files]) => `  ${t} — documented in ${[...files].join(', ')}`);
  assert.equal(
    phantom.size, 0,
    `docs document ${phantom.size} tool(s) with no registry entry:\n${lines.join('\n')}\n\n` +
    `An agent reading a documented-but-absent tool will try to call it and fail.`,
  );
});

// ── 3. source paths ─────────────────────────────────────────────────────────

test('docs cite no nonexistent source files', () => {
  const cites = citationsOf(/`(src\/[A-Za-z0-9_./-]+\.(?:ts|tsx|jsx))`/g);
  assert.ok(cites.length > 10, `expected real source citations, got ${cites.length}`);

  const dead = new Map<string, Set<string>>();
  for (const { token, file } of cites) {
    if (token in KNOWN_ABSENT_PATHS) continue;
    if (fs.existsSync(path.join(REPO_ROOT, token))) continue;
    if (!dead.has(token)) dead.set(token, new Set());
    dead.get(token)!.add(file);
  }

  const lines = [...dead].map(([p, files]) => `  ${p} — cited in ${[...files].join(', ')}`);
  assert.equal(
    dead.size, 0,
    `docs point at ${dead.size} source file(s) that do not exist:\n${lines.join('\n')}\n\n` +
    `This is how the Gemini CLI section survived five months after 02285dba ` +
    `deleted src/providers/gemini-cli.ts.`,
  );
});

// ── 4. freshness map integrity ──────────────────────────────────────────────
// The map in scripts/docs-freshness.ts is the only thing that knows which
// source files a given article describes. It had entries for FIVE articles
// that no longer exist and no entry for 24 that do — so the checker was
// structurally blind to most of the corpus while reporting a clean bill.
// These two assertions are what keep the map honest as articles come and go.

function mapKeys(): string[] {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'docs-freshness.ts'), 'utf8');
  const block = src.slice(src.indexOf('DOC_SOURCE_MAP'));
  return [...block.matchAll(/^\s*'([a-z0-9-]+\/[a-z0-9-]+\.md)':/gm)].map((m) => m[1]);
}

test('freshness map has no entries for deleted articles', () => {
  const orphans = mapKeys().filter((k) => !fs.existsSync(path.join(WIKI_ROOT, k)));
  assert.deepEqual(
    orphans, [],
    `DOC_SOURCE_MAP maps ${orphans.length} article(s) that no longer exist: ${orphans.join(', ')}`,
  );
});

test('every freshness-map source file exists', () => {
  // A mapped source that does not exist yields no timestamp, and the old
  // checker treated "no timestamp" as "not newer than the doc" — i.e. fresh.
  // Two entries were in that state (src/skills/loader.ts and
  // src/vision/index.ts; the real files are skill-loader.ts and
  // vision-service.ts), so those articles were exempt from the only check
  // that existed. Silence-as-success is the failure mode to guard, not the
  // typo.
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'docs-freshness.ts'), 'utf8');
  const block = src.slice(src.indexOf('const DOC_SOURCE_MAP'), src.indexOf('function gitDate'));
  const paths = [...block.matchAll(/^\s*'((?:src|scripts|pydantic-agents)\/[^']+|\.env\.example|package\.json)',?$/gm)]
    .map((m) => m[1]);

  assert.ok(paths.length > 30, `expected a populated map, parsed ${paths.length} source paths`);

  const dead = [...new Set(paths.filter((p) => !fs.existsSync(path.join(REPO_ROOT, p))))].sort();
  assert.deepEqual(
    dead, [],
    `DOC_SOURCE_MAP points at ${dead.length} nonexistent source file(s):\n${dead.map((d) => '  ' + d).join('\n')}\n\n` +
    `Articles mapped only to a dead path are silently exempt from the freshness check.`,
  );
});

test('every article is covered by the freshness map', () => {
  const mapped = new Set(mapKeys());
  const articles = wikiFiles
    .map((f) => path.relative(WIKI_ROOT, f))
    .filter((rel) => {
      // External-link articles carry external_url frontmatter; their markdown
      // body is never rendered (wiki-loader returns the URL and page-docs
      // navigates away), so there is no content to keep in sync with source.
      const body = fs.readFileSync(path.join(WIKI_ROOT, rel), 'utf8');
      return !/^external_url:/m.test(body);
    });

  const unmapped = articles.filter((a) => !mapped.has(a)).sort();
  assert.deepEqual(
    unmapped, [],
    `${unmapped.length} article(s) have no DOC_SOURCE_MAP entry, so nothing ` +
    `can tell when their source moved:\n${unmapped.map((u) => '  ' + u).join('\n')}`,
  );
});
