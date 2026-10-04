/**
 * Documentation Freshness Checker
 *
 * Reports wiki articles whose source files have been committed more recently
 * than the article itself.
 *
 * ── WHY THIS WAS REWRITTEN (2026-10-03) ────────────────────────────────────
 *
 * The original compared `fs.statSync().mtime` of the doc against the mtime of
 * its sources. That cannot work in a git checkout. mtime is when git last
 * WROTE the file — a clone, a checkout, a `git clean`, a deploy — not when a
 * human edited it. Measured on the live checkout the day this was rewritten:
 *
 *     docs/wiki/reference/env-vars.md   mtime 2026-08-01   git 2026-05-04
 *     docs/wiki/tools/overview.md       mtime 2026-08-01   git 2026-05-07
 *     docs/wiki/agents/skills.md        mtime 2026-08-01   git 2026-05-06
 *
 * Every one of 42 articles reported the same mtime, 2026-08-01, because that
 * is when the tree was deployed. The real last-edit dates were five months
 * earlier. Worse, the SOURCE files got the same treatment, so the comparison
 * `sourceMtime > docMtime` was between two copies of the deploy timestamp and
 * the checker's verdict was "up to date" for a corpus that had drifted far
 * enough to document a deleted provider, 7 nonexistent env vars and 3
 * nonexistent tools.
 *
 * So this now asks git, via `git log -1 --format=%cI -- <path>`, which is
 * stable across checkouts and is the only record of when content actually
 * changed.
 *
 * Two further defects fixed in the same pass:
 *
 *   - The map covered 18 of 42 articles and had entries for 5 that had been
 *     deleted. It was structurally blind to most of the corpus while
 *     reporting a clean bill of health.
 *   - Two mapped sources did not exist (`src/skills/loader.ts`,
 *     `src/vision/index.ts` — the real files are `skill-loader.ts` and
 *     `vision-service.ts`). A missing source yields no timestamp, so those
 *     articles silently counted as fresh. Dead mappings are now reported
 *     loudly rather than passing.
 *
 * ── SCOPE ──────────────────────────────────────────────────────────────────
 *
 * Staleness is a PROMPT, not a defect: an old article can be perfectly
 * correct, and failing a build over age trains people to delete the mapping
 * to go green. The hard, build-failing checks live in
 * src/dashboard/docs-accuracy.test.ts, which asserts that docs never name an
 * env var, tool or source file that does not exist — the class of error that
 * actively misleads a reader. This script is the advisory half.
 *
 * Exit code is 1 only for structural faults (dead mappings, unmapped
 * articles), never for age alone.
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

const REPO_ROOT = path.resolve(__dirname, '..');
const WIKI_ROOT = path.join(REPO_ROOT, 'docs', 'wiki');

interface StaleItem { doc: string; source: string; docDate: Date; sourceDate: Date; days: number }
interface FreshnessReport {
  stale:        StaleItem[];
  deadSources:  Array<{ doc: string; source: string }>;
  unmapped:     string[];
  orphanedMap:  string[];
  upToDate:     number;
}

// Map wiki articles to the source files they describe.
//
// INVARIANT, enforced by src/dashboard/docs-accuracy.test.ts: every article
// without `external_url` frontmatter appears here exactly once, and every
// path listed here exists. Add a new article -> add it here, or CI fails.
// That is deliberate: the previous map's silence about 24 articles is what
// let them rot unnoticed.
const DOC_SOURCE_MAP: Record<string, string[]> = {
  // ── Getting started ──
  'getting-started/quickstart.md': [
    'src/db.ts',
    '.env.example',
  ],
  'getting-started/configuration.md': [
    'src/config.ts',
    '.env.example',
  ],
  'getting-started/architecture-overview.md': [
    'src/agent/alfred.ts',
    'src/system/spawner.ts',
    'src/system/router.ts',
  ],
  'getting-started/development.md': [
    'src/dashboard/v2/src/app.jsx',
    'package.json',
  ],
  'getting-started/testing.md': [
    'package.json',
  ],

  // ── Agents ──
  'agents/agent-roles.md': [
    'src/db.ts',
    'src/agent/alfred.ts',
  ],
  'agents/areas.md': [
    'src/db.ts',
  ],
  'agents/skills.md': [
    'src/skills/skill-loader.ts',
  ],
  'agents/reviewer-council.md': [
    'src/system/review-service.ts',
    'src/system/holdout-reviewer.ts',
    'src/config.ts',
  ],

  // ── Reference ──
  'reference/memory-system.md': [
    'src/memory/memory-pipeline.ts',
    'src/memory/memory-retriever.ts',
    'src/memory/memory-extractor.ts',
    'src/memory/memory-scorer.ts',
    'src/memory/memory-store.ts',
    'src/memory/context-compactor.ts',
  ],
  'reference/api-endpoints.md': [
    'src/dashboard/server.ts',
    'src/dashboard/routes.ts',
    'src/dashboard/wiki-loader.ts',
  ],
  'reference/env-vars.md': [
    'src/config.ts',
    '.env.example',
  ],
  'reference/model-catalog.md': [
    'src/system/model-triage.ts',
    'src/system/model-catalog.ts',
    'src/config.ts',
  ],
  'reference/dream-cycle.md': [
    // Consolidation (dedupe + prune) lives INSIDE dream-cycle.ts — there is no
    // separate dream-consolidation.ts, only its test file. Caught by this
    // script's own dead-mapping check on first run.
    'src/memory/dream-cycle.ts',
  ],
  'reference/heartbeat.md': [
    'src/system/heartbeat.ts',
  ],
  'reference/hive-mind-actions.md': [
    'src/system/hive-mind.ts',
  ],
  'reference/background-runs.md': [
    'src/system/background-tasks.ts',
    'src/system/detached-task-runtime.ts',
  ],

  // ── Tools ──
  'tools/overview.md': [
    'src/tools/registry.ts',
    'src/tools/context.ts',
  ],
  'tools/tool-reference.md': [
    'src/tools/registry.ts',
    'src/tools/schemas.ts',
  ],

  // ── Integrations ──
  'integrations/cli-providers.md': [
    'src/providers/claude-cli.ts',
    'src/providers/codex-cli.ts',
    'src/config.ts',
  ],
  'integrations/audio.md': [
    'src/audio/tts.ts',
    'src/audio/transcribe.ts',
  ],
  'integrations/vision.md': [
    'src/vision/vision-service.ts',
  ],
  'integrations/composio.md': [
    'src/tools/adapters/composio.ts',
  ],
  'integrations/ollama.md': [
    'src/agent/ollama-client.ts',
  ],
  'integrations/browser-tools.md': [
    'src/tools/registry.ts',
  ],
  'integrations/pydantic-ai-bridge.md': [
    'src/mcp/mcp-registry.ts',
  ],

  // ── Deployment ──
  'deployment/production.md': [
    'src/dashboard/server.ts',
    'src/config.ts',
  ],
  'deployment/overview.md': [
    'src/dashboard/server.ts',
  ],
  'deployment/systemd.md': [
    'scripts/dashboard.sh',
  ],
  'deployment/docker.md': [
    'pydantic-agents/docker-compose.yml',
  ],
  'deployment/mcp-clients.md': [
    'src/mcp/stdio-server.ts',
  ],

  // ── Troubleshooting ──
  'troubleshooting/common-issues.md': [
    'src/config.ts',
    'src/memory/memory-pipeline.ts',
  ],
  'troubleshooting/diagnostics.md': [
    'src/diagnostics/memory-check.ts',
    'src/diagnostics/claude-check.ts',
    'src/doctor/index.ts',
  ],
};

/**
 * Last commit date for a path, or null if git has never recorded one
 * (untracked, or a path that does not exist).
 *
 * Deliberately NOT mtime — see the header. `%cI` is the committer date in
 * strict ISO 8601.
 */
function gitDate(relPath: string): Date | null {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cI', '--', relPath], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return null;
    const d = new Date(out);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

function listArticles(): string[] {
  const out: string[] = [];
  for (const section of fs.readdirSync(WIKI_ROOT, { withFileTypes: true })) {
    if (!section.isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(WIKI_ROOT, section.name))) {
      if (!f.endsWith('.md')) continue;
      const rel = `${section.name}/${f}`;
      // External-link articles render as links; their body is never shown, so
      // there is no prose to keep in sync with source.
      const body = fs.readFileSync(path.join(WIKI_ROOT, rel), 'utf8');
      if (/^external_url:/m.test(body)) continue;
      out.push(rel);
    }
  }
  return out.sort();
}

const DAY_MS = 1000 * 60 * 60 * 24;

function checkFreshness(): FreshnessReport {
  const report: FreshnessReport = {
    stale: [], deadSources: [], unmapped: [], orphanedMap: [], upToDate: 0,
  };

  const articles = listArticles();
  const mapped = new Set(Object.keys(DOC_SOURCE_MAP));

  report.unmapped    = articles.filter((a) => !mapped.has(a));
  report.orphanedMap = [...mapped].filter((k) => !fs.existsSync(path.join(WIKI_ROOT, k))).sort();

  for (const [docRel, sources] of Object.entries(DOC_SOURCE_MAP)) {
    if (!fs.existsSync(path.join(WIKI_ROOT, docRel))) continue;   // reported as orphan
    const docDate = gitDate(`docs/wiki/${docRel}`);
    if (!docDate) continue;                                       // uncommitted article

    let newest: Date | null = null;
    let newestSource = '';
    for (const source of sources) {
      if (!fs.existsSync(path.join(REPO_ROOT, source))) {
        report.deadSources.push({ doc: docRel, source });
        continue;
      }
      const d = gitDate(source);
      if (d && (!newest || d > newest)) { newest = d; newestSource = source; }
    }

    if (newest && newest > docDate) {
      report.stale.push({
        doc: docRel,
        source: newestSource,
        docDate,
        sourceDate: newest,
        days: Math.floor((newest.getTime() - docDate.getTime()) / DAY_MS),
      });
    } else {
      report.upToDate++;
    }
  }

  report.stale.sort((a, b) => b.days - a.days);
  return report;
}

const fmt = (d: Date) => d.toISOString().slice(0, 10);

function main(): void {
  console.log('=== Documentation Freshness Check ===');
  console.log('(dates are git commit dates, not file mtimes — see header)\n');

  const report = checkFreshness();

  if (report.deadSources.length > 0) {
    console.log(`❌ DEAD SOURCE MAPPINGS (${report.deadSources.length}) — these made articles look fresh:\n`);
    for (const { doc, source } of report.deadSources) {
      console.log(`  ${doc}`);
      console.log(`     -> ${source}  (does not exist)\n`);
    }
  }

  if (report.orphanedMap.length > 0) {
    console.log(`❌ MAPPED BUT DELETED (${report.orphanedMap.length}):\n`);
    for (const k of report.orphanedMap) console.log(`  ${k}`);
    console.log();
  }

  if (report.unmapped.length > 0) {
    console.log(`❌ UNMAPPED ARTICLES (${report.unmapped.length}) — nothing can tell when their source moved:\n`);
    for (const a of report.unmapped) console.log(`  ${a}`);
    console.log();
  }

  if (report.stale.length > 0) {
    console.log(`⚠️  STALE (${report.stale.length}), oldest drift first:\n`);
    for (const i of report.stale) {
      console.log(`  ${i.doc}  — ${i.days}d behind`);
      console.log(`     doc ${fmt(i.docDate)}   <   ${i.source} ${fmt(i.sourceDate)}\n`);
    }
  }

  console.log(`✅ Up-to-date:     ${report.upToDate}`);
  console.log(`⚠️  Stale:          ${report.stale.length}`);
  console.log(`❌ Dead mappings:  ${report.deadSources.length}`);
  console.log(`❌ Unmapped:       ${report.unmapped.length}`);
  console.log(`❌ Mapped-deleted: ${report.orphanedMap.length}`);

  // Age alone is advisory. Only structural faults fail, because those are the
  // ones that make this report lie.
  const structural = report.deadSources.length + report.unmapped.length + report.orphanedMap.length;
  if (structural > 0) {
    console.log(`\n${structural} structural fault(s) — the report above is incomplete until these are fixed.`);
    process.exit(1);
  }
}

main();
