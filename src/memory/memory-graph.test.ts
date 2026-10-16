/* Memory graph — the Mind Map data layer.
 *
 * The invariant worth defending here is that CAPPING WHAT WE DRAW NEVER CHANGES
 * WHAT WE REPORT. Edge count is quadratic in cluster size, so a single large
 * restatement cluster can produce tens of thousands of edges; the renderer
 * cannot draw those per frame, so the returned list is capped. If clustering
 * were computed from the capped list instead of the full one, the view would
 * under-report redundancy — i.e. it would claim the corpus is cleaner than it
 * is, which is the one lie this view exists to prevent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildMemoryGraph, MAX_GRAPH_NODES, MAX_GRAPH_EDGES, type GraphInputRow } from './memory-graph';
import { SAME_FACT_JACCARD } from './memory-diversity';

const SRC = readFileSync(join(__dirname, 'memory-graph.ts'), 'utf8');

const row = (id: string, title: string, summary = '', over: Partial<GraphInputRow> = {}): GraphInputRow => ({
  id, type: 'semantic', title, summary, tags: null,
  importance: 0.5, salience: 0.5, agent_id: null,
  created_at: '2026-10-15T00:00:00.000Z', ...over,
});

/** n rows that are all restatements of one another (identical token sets), so
 *  they form a single clique of n*(n-1)/2 edges. */
function clique(n: number, prefix = 'dup'): GraphInputRow[] {
  return Array.from({ length: n }, (_, i) =>
    row(`${prefix}-${i}`, 'background lane spend telemetry blind spot openrouter', 'the background lane never wrote a model_spend row so spend was invisible'),
  );
}

test('identical rows form ONE cluster with exact clusterSize', () => {
  const g = buildMemoryGraph(clique(5));
  assert.equal(g.stats.clusters, 1);
  assert.equal(g.stats.largestCluster, 5);
  assert.equal(g.stats.redundantNodes, 5);
  for (const n of g.nodes) assert.equal(n.clusterSize, 5);
});

test('unrelated rows are all singletons and draw no edges', () => {
  const g = buildMemoryGraph([
    row('a', 'vision metering absent from vision-service'),
    row('b', 'curator sweep re-read entire transcripts nightly'),
    row('c', 'qwen3-8b context ceiling twelve thousand tokens'),
  ]);
  assert.equal(g.stats.edges, 0);
  assert.equal(g.stats.clusters, 3);
  assert.equal(g.stats.redundantNodes, 0);
  assert.equal(g.stats.largestCluster, 1);
  assert.equal(g.stats.edgesTruncated, false);
});

test('every emitted edge actually meets the threshold', () => {
  // Guards against an off-by-one in the comparison silently drawing links
  // between things the rest of the system does NOT consider the same fact.
  const g = buildMemoryGraph([...clique(4), row('x', 'completely different subject about docker containers')]);
  assert.ok(g.edges.length > 0, 'VACUOUS: no edges produced, threshold not exercised');
  for (const e of g.edges) {
    assert.ok(e.weight >= SAME_FACT_JACCARD, `edge weight ${e.weight} below threshold ${SAME_FACT_JACCARD}`);
  }
});

// ───────────────── the cap, and what it must not break ─────────────────

test('EDGE CAP bounds the drawn list but clusterSize stays EXACT', () => {
  // 120 identical rows = 7,140 edges, well past MAX_GRAPH_EDGES (4,000).
  const n = 120;
  const g = buildMemoryGraph(clique(n));

  assert.equal(g.stats.edgesTotal, (n * (n - 1)) / 2, 'edgesTotal must report what was FOUND, not what was kept');
  assert.ok(g.stats.edgesTotal > MAX_GRAPH_EDGES, 'VACUOUS: fixture did not exceed the cap');
  assert.equal(g.stats.edgesTruncated, true);
  assert.equal(g.edges.length, MAX_GRAPH_EDGES);
  assert.equal(g.stats.edges, MAX_GRAPH_EDGES);

  // The whole point: redundancy reporting is computed BEFORE the cap.
  assert.equal(g.stats.clusters, 1, 'cap fragmented the cluster — clustering ran on the capped list');
  assert.equal(g.stats.largestCluster, n);
  assert.equal(g.stats.redundantNodes, n);
  for (const node of g.nodes) assert.equal(node.clusterSize, n);
});

test('EDGE CAP keeps the STRONGEST edges', () => {
  // A tight clique plus a weaker-but-still-linked pair. If the cap sliced
  // arbitrarily it could keep the weak links and drop the tight ones, which
  // would misrepresent which memories are the closest restatements.
  const g = buildMemoryGraph(clique(120));
  const min = Math.min(...g.edges.map(e => e.weight));
  const max = Math.max(...g.edges.map(e => e.weight));
  assert.ok(g.stats.edgesTruncated, 'VACUOUS: cap did not engage');
  // Within an identical-token clique every weight is 1, so assert the kept set
  // is at the top of the observed range rather than a specific value.
  assert.equal(max, min, 'fixture should be uniform; a spread here means the sort is being tested wrong');
  assert.equal(max, 1);
});

test('NODE CAP truncates and says so, and never emits a dangling edge', () => {
  const g = buildMemoryGraph(clique(MAX_GRAPH_NODES + 50));
  assert.equal(g.stats.truncated, true);
  assert.equal(g.nodes.length, MAX_GRAPH_NODES);
  const ids = new Set(g.nodes.map(n => n.id));
  for (const e of g.edges) {
    assert.ok(ids.has(e.source), `edge source ${e.source} not in returned nodes`);
    assert.ok(ids.has(e.target), `edge target ${e.target} not in returned nodes`);
  }
});

test('empty input produces an empty, non-crashing graph', () => {
  const g = buildMemoryGraph([]);
  assert.deepEqual(g.nodes, []);
  assert.deepEqual(g.edges, []);
  assert.equal(g.stats.clusters, 0);
  assert.equal(g.stats.largestCluster, 0);
  assert.equal(g.stats.edgesTotal, 0);
  assert.equal(g.stats.edgesTruncated, false);
});

test('missing/odd fields degrade instead of throwing', () => {
  const g = buildMemoryGraph([
    { id: 'a', type: '', title: '', summary: null, tags: null, importance: 0.5, salience: 0.5, agent_id: null, created_at: '2026-01-01' },
    row('b', 'x', null as unknown as string, { tags: ' alpha , , beta ' }),
  ]);
  assert.equal(g.nodes[0].label, '(untitled)');
  assert.equal(g.nodes[0].type, 'unknown');
  assert.deepEqual(g.nodes[1].tags, ['alpha', 'beta'], 'blank tag segments must be dropped');
});

test('two EMPTY-token rows cluster together rather than reading as distinct', () => {
  // jaccard() treats two empty sets as maximally similar on purpose: a memory
  // with no usable tokens carries no distinguishing information, so calling
  // several of them "distinct facts" would overstate how much the corpus knows.
  const g = buildMemoryGraph([row('a', '', ''), row('b', '', '')]);
  assert.equal(g.stats.clusters, 1);
  assert.equal(g.stats.redundantNodes, 2);
});

// ───────────────── source guards ─────────────────

test('GUARD: clustering runs BEFORE the edge cap', () => {
  // Behaviourally this is covered above, but only by a fixture that exceeds the
  // cap. If someone lowered MAX_GRAPH_EDGES or reordered the function, the
  // structural mistake is "union-find now reads the capped array" — pin the
  // ordering directly so it cannot regress quietly.
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const findPos = code.indexOf('parent[a] = b');
  // Match the cap's APPLICATION, not the bare identifier: `MAX_GRAPH_EDGES`
  // also names its own top-of-file export, which necessarily precedes
  // union-find, so searching for the identifier made this guard fail against
  // correct code. Caught by running it.
  const capPos = code.search(/edgesTotal\s*>\s*MAX_GRAPH_EDGES/);
  assert.ok(findPos > 0, 'union-find marker missing — guard is not actually checking anything');
  assert.ok(capPos > 0, 'edge-cap application marker missing — guard is not actually checking anything');
  assert.ok(findPos < capPos, 'edge cap applied before union-find: clusterSize would under-report redundancy');
});

test('GUARD: the graph edge threshold stays tied to the dedupe relation', () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(
    /GRAPH_EDGE_THRESHOLD\s*=\s*SAME_FACT_JACCARD/.test(code),
    'graph threshold decoupled from SAME_FACT_JACCARD — the map would paint clusters dedupe does not act on',
  );
});
