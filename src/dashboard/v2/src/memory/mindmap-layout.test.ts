/* Mind Map layout — physics + projection.
 *
 * WHAT THESE TESTS ARE FOR
 * ------------------------
 * Every failure mode of a force layout is SILENT. There is no exception and no
 * error code; a divide-by-zero becomes NaN, NaN propagates through the centroid
 * and centering terms, and the canvas renders empty — identical on screen to
 * "the corpus has no memories". Likewise a missing centering force doesn't
 * throw, it just accelerates a disconnected component out of frame forever, and
 * a broken pick transform doesn't throw, it selects the wrong node.
 *
 * So the assertions below are mostly about FINITENESS, BOUNDEDNESS and
 * DETERMINISM rather than exact coordinates — exact coordinates would pin the
 * force constants, which are tuning, not contract.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  seedLayout, stepLayout, project, pickNode, nodeRadius,
  LAYOUT_ITERATIONS, SCENE_RADIUS, DEFAULT_CAMERA_DISTANCE,
  type LayoutNodeInput, type LayoutEdgeInput, type Camera,
} from './mindmap-layout';

const SRC = readFileSync(join(__dirname, 'mindmap-layout.ts'), 'utf8');

const cam = (over: Partial<Camera> = {}): Camera => ({
  yaw: 0.4, pitch: 0.2, distance: DEFAULT_CAMERA_DISTANCE,
  width: 800, height: 600, ...over,
});

/** n nodes, all singleton clusters, no edges. */
function singles(n: number): LayoutNodeInput[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `mem-${i}`, cluster: i, clusterSize: 1, importance: 0.5,
  }));
}

const allFinite = (s: ReturnType<typeof seedLayout>) =>
  s.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.z));

// ─────────────────────────── determinism ───────────────────────────

test('layout is DETERMINISTIC — same corpus lays out identically across runs', () => {
  const nodes = singles(40);
  const edges: LayoutEdgeInput[] = [{ source: 'mem-1', target: 'mem-2', weight: 0.8 }];

  const a = seedLayout(nodes, edges); stepLayout(a, 60);
  const b = seedLayout(nodes, edges); stepLayout(b, 60);

  for (let i = 0; i < a.nodes.length; i++) {
    assert.equal(a.nodes[i].x, b.nodes[i].x, `node ${i} x drifted between runs`);
    assert.equal(a.nodes[i].y, b.nodes[i].y, `node ${i} y drifted between runs`);
    assert.equal(a.nodes[i].z, b.nodes[i].z, `node ${i} z drifted between runs`);
  }
  // Guard against a vacuous pass: if nothing moved, equality is trivially true.
  const moved = a.nodes.some((n, i) => {
    const s = seedLayout(nodes, edges);
    return Math.abs(n.x - s.nodes[i].x) > 1e-9;
  });
  assert.ok(moved, 'VACUOUS: no node moved, so determinism was not actually exercised');
});

test('stepping N times in one call equals stepping once N times', () => {
  const nodes = singles(12);
  const a = seedLayout(nodes, []); stepLayout(a, 25);
  const b = seedLayout(nodes, []); for (let i = 0; i < 25; i++) stepLayout(b, 1);
  assert.deepEqual(a.nodes.map(n => n.x), b.nodes.map(n => n.x));
  assert.equal(a.iteration, b.iteration);
});

// ─────────────────── the degenerate cases that actually bite ───────────────────

test('COINCIDENT nodes do not produce NaN — the MIN_DIST guard', () => {
  // Force exact coincidence by overwriting the seeded positions. Duplicate
  // memories are the normal case this view exists to display, so two nodes
  // landing on top of each other is reachable, not hypothetical.
  const s = seedLayout(singles(6), []);
  for (const n of s.nodes) { n.x = 0; n.y = 0; n.z = 0; }

  stepLayout(s, 40);

  assert.ok(allFinite(s), 'coincident nodes produced NaN/Infinity — one NaN renders the whole map empty');
  // And they must actually separate, not merely stay finite while welded.
  const spread = Math.max(...s.nodes.map(n => Math.hypot(n.x, n.y, n.z)));
  assert.ok(spread > 1, `coincident nodes never separated (max radius ${spread})`);
});

test('a SINGLE node is stable and finite', () => {
  const s = seedLayout(singles(1), []);
  stepLayout(s, LAYOUT_ITERATIONS);
  assert.ok(allFinite(s));
});

test('EMPTY input does not crash', () => {
  const s = seedLayout([], []);
  stepLayout(s, 10);
  assert.equal(s.nodes.length, 0);
  assert.equal(s.iteration, 0, 'stepping an empty graph should be a no-op');
});

test('DISCONNECTED nodes stay BOUNDED — centering force is present', () => {
  // No edges at all: every node feels repulsion and zero spring attraction.
  // Without the centering term this diverges without limit and the camera
  // loses the scene entirely.
  const s = seedLayout(singles(80), []);
  stepLayout(s, LAYOUT_ITERATIONS);

  assert.ok(allFinite(s));
  const maxR = Math.max(...s.nodes.map(n => Math.hypot(n.x, n.y, n.z)));
  // THRESHOLD IS MEASURED, NOT GUESSED. With centering this corpus settles at
  // maxR 243 (SCENE_RADIUS is 260); with the centering term deleted it reaches
  // 584. 1.5x == 390 sits cleanly between the two, so this assertion actually
  // discriminates. An earlier 4x bound passed in BOTH states and was therefore
  // worthless — it was only caught by mutating the implementation.
  assert.ok(
    maxR < SCENE_RADIUS * 1.5,
    `unbounded drift: max radius ${maxR.toFixed(0)} vs bound ${SCENE_RADIUS * 1.5} (centering force missing?)`,
  );
});

test('full iteration budget on a 400-node graph stays finite and bounded', () => {
  // 400 is MAX_GRAPH_NODES — the worst case the server will ever hand the view.
  const nodes = singles(400);
  const edges: LayoutEdgeInput[] = [];
  for (let i = 0; i + 1 < 60; i += 2) edges.push({ source: `mem-${i}`, target: `mem-${i + 1}`, weight: 0.7 });
  const s = seedLayout(nodes, edges);
  stepLayout(s, LAYOUT_ITERATIONS);
  assert.ok(allFinite(s));
  assert.ok(Math.max(...s.nodes.map(n => Math.hypot(n.x, n.y, n.z))) < SCENE_RADIUS * 4);
});

// ─────────────────── the diagnostic claim: clusters blob ───────────────────

test('COHESION works — a CHAIN-linked redundancy cluster still reads as one blob', () => {
  // This is the claim the whole view rests on: a dense blob on screen IS a
  // redundancy cluster. If cohesion were absent the picture would explain
  // nothing.
  //
  // THE FIXTURE IS A CHAIN, AND THAT IS THE POINT. An earlier version of this
  // test wired the cluster as a COMPLETE graph, where the springs alone pull
  // every member tight — measured ratio 0.218 with cohesion and 0.218 without,
  // so the test could not detect cohesion at all and only a mutation revealed
  // it. A chain is also the realistic shape: clusters come from union-find over
  // the edge relation, so A~B~C with A NOT similar to C is a genuine connected
  // component, and single-link chaining is explicitly called out as expected
  // behaviour in memory-diversity.ts. Springs there only bind adjacent pairs,
  // which leaves the chain free to stretch out — cohesion is what compacts it.
  //
  // Measured on this fixture: ratio 0.252 with cohesion, 0.537 without. The
  // 0.40 bound below sits between those, so it genuinely discriminates.
  const nodes: LayoutNodeInput[] = [
    ...Array.from({ length: 8 }, (_, i) => ({ id: `dup-${i}`, cluster: 0, clusterSize: 8, importance: 0.5 })),
    ...Array.from({ length: 12 }, (_, i) => ({ id: `uniq-${i}`, cluster: i + 1, clusterSize: 1, importance: 0.5 })),
  ];
  const edges: LayoutEdgeInput[] = [];
  for (let i = 0; i + 1 < 8; i++) edges.push({ source: `dup-${i}`, target: `dup-${i + 1}`, weight: 0.9 });

  const s = seedLayout(nodes, edges);
  stepLayout(s, LAYOUT_ITERATIONS);

  const dup = s.nodes.filter(n => n.cluster === 0);
  const uniq = s.nodes.filter(n => n.cluster !== 0);
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

  const dupPairs: number[] = [];
  for (let i = 0; i < dup.length; i++) for (let j = i + 1; j < dup.length; j++) {
    dupPairs.push(Math.hypot(dup[i].x - dup[j].x, dup[i].y - dup[j].y, dup[i].z - dup[j].z));
  }
  const uniqPairs: number[] = [];
  for (let i = 0; i < uniq.length; i++) for (let j = i + 1; j < uniq.length; j++) {
    uniqPairs.push(Math.hypot(uniq[i].x - uniq[j].x, uniq[i].y - uniq[j].y, uniq[i].z - uniq[j].z));
  }

  const ratio = mean(dupPairs) / mean(uniqPairs);
  assert.ok(
    ratio < 0.40,
    `cluster did not visibly tighten: ratio ${ratio.toFixed(3)} (intra ${mean(dupPairs).toFixed(1)} vs unrelated ${mean(uniqPairs).toFixed(1)}) — cohesion force missing?`,
  );
});

// ─────────────────────────── edge resolution ───────────────────────────

test('edges to unknown ids and self-edges are dropped, not crashed on', () => {
  const s = seedLayout(singles(3), [
    { source: 'mem-0', target: 'mem-1', weight: 0.7 },
    { source: 'mem-0', target: 'does-not-exist', weight: 0.9 }, // node cap dropped it
    { source: 'mem-2', target: 'mem-2', weight: 1.0 },          // self-edge
  ]);
  assert.equal(s.links.length, 1);
  stepLayout(s, 10);
  assert.ok(allFinite(s));
});

// ─────────────────────────── projection ───────────────────────────

test('projection places the origin at viewport centre', () => {
  const p = project({ id: 'o', x: 0, y: 0, z: 0 }, cam({ yaw: 0, pitch: 0 }));
  assert.ok(p.visible);
  assert.ok(Math.abs(p.sx - 400) < 1e-9);
  assert.ok(Math.abs(p.sy - 300) < 1e-9);
});

test('nodes BEHIND the camera are marked invisible, not projected', () => {
  // Past the near plane the perspective divide would blow up and smear one node
  // across the whole viewport.
  const p = project({ id: 'behind', x: 0, y: 0, z: -DEFAULT_CAMERA_DISTANCE - 50 }, cam({ yaw: 0, pitch: 0 }));
  assert.equal(p.visible, false);
  assert.equal(p.scale, 0);
  assert.ok(Number.isFinite(p.sx) && Number.isFinite(p.sy), 'invisible nodes must still carry finite coords');
});

test('nearer nodes project LARGER (perspective is actually applied)', () => {
  const c = cam({ yaw: 0, pitch: 0 });
  const near = project({ id: 'n', x: 0, y: 0, z: -200 }, c);
  const far  = project({ id: 'f', x: 0, y: 0, z: 200 }, c);
  assert.ok(near.scale > far.scale, 'no perspective: near and far scale alike');
  assert.ok(near.depth < far.depth, 'depth ordering inverted — painter sort would draw back-to-front wrong');
});

test('projection stays finite across a full orbit', () => {
  for (let yaw = 0; yaw < Math.PI * 2; yaw += 0.2) {
    for (const pitch of [-1.4, -0.5, 0, 0.5, 1.4]) {
      const p = project({ id: 'n', x: 120, y: -40, z: 75 }, cam({ yaw, pitch }));
      assert.ok(Number.isFinite(p.sx) && Number.isFinite(p.sy) && Number.isFinite(p.scale));
    }
  }
});

// ─────────────────────────── picking ───────────────────────────

test('pickNode returns the FRONT-MOST node when two overlap on screen', () => {
  // Picking by nearest 2D centre instead of by depth would select the node
  // behind the one the user can plainly see in front.
  const projected = [
    { id: 'back',  sx: 100, sy: 100, depth: 900, scale: 1, visible: true },
    { id: 'front', sx: 102, sy: 101, depth: 300, scale: 1, visible: true },
  ];
  assert.equal(pickNode(projected, [8, 8], 100, 100), 'front');
});

test('pickNode ignores invisible nodes and misses return null', () => {
  const projected = [
    { id: 'hidden', sx: 100, sy: 100, depth: 10, scale: 0, visible: false },
  ];
  assert.equal(pickNode(projected, [8], 100, 100), null, 'picked a node behind the camera');
  assert.equal(pickNode([{ id: 'a', sx: 10, sy: 10, depth: 5, scale: 1, visible: true }], [4], 400, 400), null);
});

test('nodeRadius grows with importance and cluster size, and never collapses to 0', () => {
  assert.ok(nodeRadius(1, 1, 1) > nodeRadius(0, 1, 1), 'importance ignored');
  assert.ok(nodeRadius(0.5, 40, 1) > nodeRadius(0.5, 1, 1), 'cluster size ignored');
  assert.ok(nodeRadius(0, 1, 0.0001) > 0, 'radius collapsed to zero at extreme distance — node vanishes');
});

// ─────────────────── source guards: claims that behaviour cannot show ───────────────────

test('GUARD: layout uses no Math.random — determinism is a stated property', () => {
  // A behavioural determinism test above would start failing only
  // intermittently if someone introduced Math.random, which is the worst way to
  // learn about it. Pin the absence directly. Comment prose is stripped first so
  // a mention of the identifier in documentation cannot satisfy or trip this.
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(!/Math\.random/.test(code), 'Math.random in layout code breaks reproducible maps');
});

test('GUARD: no remote script / three.js dependency on the privileged origin', () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(!/unpkg\.com|cdn\.jsdelivr\.net|esm\.sh/.test(code), 'remote script source added to the dashboard origin');
  assert.ok(!/from\s+['"]three/.test(code), 'three.js import added — that is a dependency decision, not a feature detail');
});

test('GUARD: the near-plane and MIN_DIST divide guards are still in place', () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  assert.ok(/depth\s*<=\s*NEAR/.test(code), 'near-plane check removed — projection can divide by ~0');
  assert.ok(/MIN_DIST\s*\*\s*MIN_DIST/.test(code), 'coincident-node distance floor removed — NaN risk');
});
