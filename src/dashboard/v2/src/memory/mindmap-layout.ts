/**
 * Mind Map layout — 3D force-directed placement + perspective projection.
 *
 * WHY THIS IS HAND-ROLLED AND NOT three.js
 * ----------------------------------------
 * The reference implementation the design came from loads three.js from a CDN.
 * We deliberately do not, for two reasons that both point the same way:
 *
 *  1. The dashboard is a PRIVILEGED origin — it holds every agent memory, every
 *     secret name, the full task board. The one place in this codebase that does
 *     allow remote script (unpkg/jsdelivr/esm.sh) is the user-generated canvas
 *     artifact route, and its own comment scopes that permission explicitly:
 *     "no sensitive data in scope for a user-generated app, so this is
 *     contained." That reasoning does not transfer here.
 *  2. v2 already migrated AWAY from CDN script tags — its entry comment records
 *     "replaces 36 <script type=text/babel> tags + CDN React/Babel". Re-adding a
 *     remote <script> to the privileged origin would reverse a decision this
 *     project already made on purpose.
 *
 * The remaining option would be `npm i three` (~150 KB gzip + a separate
 * OrbitControls module). That is a dependency decision for a human, not
 * something to slip into a feature commit — so this renders with canvas 2D and
 * an explicit projection instead. For a scene that is spheres, lines and
 * labels, the visual result is equivalent; what we give up is real lighting and
 * materials. If that trade is ever judged wrong, the escape hatch is narrow:
 * everything DOM-facing lives in the .jsx view and consumes `project()` below,
 * so swapping the renderer does not touch the layout.
 *
 * WHY THE MATH LIVES IN .ts AND THE RENDERER IN .jsx
 * --------------------------------------------------
 * tsconfig includes src/** and declares lib: ["ES2020"] with no "dom", so a
 * browser-typed module here would not compile. Keeping this file PURE (no
 * document, no canvas, no Math.random) therefore buys both typechecking and
 * node:test unit coverage of the part that can actually be wrong — the physics
 * and the projection — while the untypechecked JSX stays thin glue.
 */

/** Deliberately not Math.random. The same corpus must lay out the SAME way on
 *  every reload: otherwise "the big cluster on the left" is not a thing anyone
 *  can say to anyone else, two screenshots of one corpus are not comparable,
 *  and the layout cannot be unit tested. Hashing the memory id gives a stable
 *  seed per node that is still well-spread. */
function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic unit-ish pseudo-random in [0,1) from a seed + salt. */
function rand(seed: number, salt: number): number {
  let x = (seed ^ Math.imul(salt + 1, 2654435761)) >>> 0;
  x ^= x << 13; x >>>= 0;
  x ^= x >> 17;
  x ^= x << 5;  x >>>= 0;
  return x / 4294967296;
}

export interface LayoutNodeInput {
  id: string;
  cluster: number;
  clusterSize: number;
  importance: number;
}

export interface LayoutEdgeInput {
  source: string;
  target: string;
  weight: number;
}

export interface LayoutNode {
  id: string;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  cluster: number;
  clusterSize: number;
  importance: number;
}

export interface LayoutState {
  nodes: LayoutNode[];
  /** Edges resolved to array indices once, so the hot loop does no map lookups. */
  links: Array<{ a: number; b: number; weight: number }>;
  /** Per-cluster member indices, for the cohesion force. */
  clusters: Map<number, number[]>;
  iteration: number;
}

export const LAYOUT_ITERATIONS = 300;

/** Scene half-extent. Coordinates are kept inside roughly +/- this by the
 *  centering force, which is what lets the camera use a fixed default distance. */
export const SCENE_RADIUS = 260;

/** Minimum separation used in every inverse-square denominator.
 *
 *  THIS GUARD IS LOAD-BEARING, not defensive dressing. Two nodes at the exact
 *  same coordinates give distance 0, so an unguarded repulsion divides by zero,
 *  produces Infinity, and one NaN poisons every subsequent position through the
 *  centroid and centering terms — the entire map silently renders empty. Exact
 *  coincidence is reachable here rather than hypothetical: duplicate memories
 *  are the normal case this view exists to show, and two ids that hash to
 *  nearby seeds can land arbitrarily close. Pinned by test. */
const MIN_DIST = 0.5;

export function seedLayout(
  nodes: readonly LayoutNodeInput[],
  edges: readonly LayoutEdgeInput[],
): LayoutState {
  const index = new Map<string, number>();
  const out: LayoutNode[] = nodes.map((n, i) => {
    index.set(n.id, i);
    const seed = hash32(n.id);
    // Spread on a sphere surface rather than in a cube: a cube seeds a dense
    // core that the repulsion then has to blow apart, which wastes most of the
    // iteration budget before any structure appears.
    const theta = rand(seed, 0) * Math.PI * 2;
    const phi = Math.acos(2 * rand(seed, 1) - 1);
    const r = SCENE_RADIUS * (0.35 + 0.5 * rand(seed, 2));
    return {
      id: n.id,
      x: r * Math.sin(phi) * Math.cos(theta),
      y: r * Math.sin(phi) * Math.sin(theta),
      z: r * Math.cos(phi),
      vx: 0, vy: 0, vz: 0,
      cluster: n.cluster,
      clusterSize: n.clusterSize,
      importance: n.importance,
    };
  });

  const links: Array<{ a: number; b: number; weight: number }> = [];
  for (const e of edges) {
    const a = index.get(e.source);
    const b = index.get(e.target);
    // Drop edges to nodes outside the capped set rather than crashing: the
    // graph builder caps nodes at MAX_GRAPH_NODES, and a caller could hand us
    // an edge list built before that cap.
    if (a === undefined || b === undefined || a === b) continue;
    links.push({ a, b, weight: e.weight });
  }

  const clusters = new Map<number, number[]>();
  out.forEach((n, i) => {
    const arr = clusters.get(n.cluster);
    if (arr) arr.push(i); else clusters.set(n.cluster, [i]);
  });

  return { nodes: out, links, clusters, iteration: 0 };
}

/**
 * One simulation step. Mutates `state` in place and advances `iteration`.
 *
 * Four forces, each earning its place:
 *   repulsion  — spreads everything so labels are readable at all
 *   springs    — pulls "same fact" pairs together (edges ARE the dedupe relation)
 *   cohesion   — pulls each cluster toward its own centroid, so a redundancy
 *                cluster reads as one visible BLOB. Without this, sparse edges
 *                over 400 nodes look like uniform noise and the view explains
 *                nothing, which is the only reason it exists.
 *   centering  — weak pull to origin. Required, not cosmetic: a disconnected
 *                component feels repulsion and no attraction, so without this
 *                it accelerates away forever and the camera loses it.
 *
 * Cooling is a fixed schedule over LAYOUT_ITERATIONS. Force layouts do not
 * converge to a fixed point, they wander; a budget plus cooling is what makes
 * the end state reproducible for a given corpus.
 */
export function stepLayout(state: LayoutState, iterations = 1): void {
  const { nodes, links, clusters } = state;
  const n = nodes.length;
  if (n === 0) return;

  for (let iter = 0; iter < iterations; iter++) {
    const t = Math.min(1, state.iteration / LAYOUT_ITERATIONS);
    // Cool from 1 -> ~0.05. Keeps early motion large (structure forms fast) and
    // late motion small (the picture stops jittering instead of boiling).
    const cool = Math.max(0.05, 1 - t) ** 1.5;

    for (let i = 0; i < n; i++) { nodes[i].vx *= 0.82; nodes[i].vy *= 0.82; nodes[i].vz *= 0.82; }

    // ── repulsion (O(n^2); bounded because the graph builder caps nodes) ──
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < n; j++) {
        const b = nodes[j];
        let dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
        let d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < MIN_DIST * MIN_DIST) {
          // Exactly coincident (or nearly): no gradient to push along, so inject
          // a deterministic jitter derived from the pair rather than leaving
          // them welded together or dividing by ~0.
          const s = rand(hash32(a.id + b.id), iter);
          dx = (s - 0.5) * MIN_DIST; dy = (rand(hash32(b.id + a.id), iter) - 0.5) * MIN_DIST; dz = (s - 0.25) * MIN_DIST;
          d2 = Math.max(dx * dx + dy * dy + dz * dz, MIN_DIST * MIN_DIST);
        }
        const d = Math.sqrt(d2);
        const f = 900 / d2;
        const ux = dx / d, uy = dy / d, uz = dz / d;
        a.vx += ux * f; a.vy += uy * f; a.vz += uz * f;
        b.vx -= ux * f; b.vy -= uy * f; b.vz -= uz * f;
      }
    }

    // ── springs along "same fact" edges ──
    for (const l of links) {
      const a = nodes[l.a], b = nodes[l.b];
      const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
      const d = Math.max(Math.sqrt(dx * dx + dy * dy + dz * dz), MIN_DIST);
      // Stronger edge weight (more token overlap) => shorter rest length, so the
      // most redundant pairs sit tightest.
      const rest = 34 - 18 * l.weight;
      const f = (d - rest) * 0.015 * (0.5 + l.weight);
      const ux = dx / d, uy = dy / d, uz = dz / d;
      a.vx += ux * f; a.vy += uy * f; a.vz += uz * f;
      b.vx -= ux * f; b.vy -= uy * f; b.vz -= uz * f;
    }

    // ── cluster cohesion ──
    for (const members of clusters.values()) {
      if (members.length < 2) continue;
      let cx = 0, cy = 0, cz = 0;
      for (const i of members) { cx += nodes[i].x; cy += nodes[i].y; cz += nodes[i].z; }
      cx /= members.length; cy /= members.length; cz /= members.length;
      for (const i of members) {
        const a = nodes[i];
        a.vx += (cx - a.x) * 0.06;
        a.vy += (cy - a.y) * 0.06;
        a.vz += (cz - a.z) * 0.06;
      }
    }

    // ── weak centering ──
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      a.vx -= a.x * 0.004; a.vy -= a.y * 0.004; a.vz -= a.z * 0.004;
    }

    // ── integrate, with a per-step displacement cap ──
    // The cap is what keeps the very first iterations (where repulsion between
    // near-coincident seeds is largest) from launching nodes out of the scene.
    const maxStep = 14 * cool + 0.5;
    for (let i = 0; i < n; i++) {
      const a = nodes[i];
      const sp = Math.sqrt(a.vx * a.vx + a.vy * a.vy + a.vz * a.vz);
      const k = sp > maxStep ? maxStep / sp : 1;
      a.x += a.vx * k * cool;
      a.y += a.vy * k * cool;
      a.z += a.vz * k * cool;
    }

    state.iteration++;
  }
}

export interface Camera {
  /** Orbit angles in radians. */
  yaw: number;
  pitch: number;
  /** Distance from origin. */
  distance: number;
  /** Viewport. */
  width: number;
  height: number;
}

export interface Projected {
  id: string;
  sx: number; sy: number;
  /** Camera-space depth; larger == further away. Used for painter's-algorithm
   *  sorting and for fog/size falloff. */
  depth: number;
  /** Perspective scale factor at this depth. */
  scale: number;
  /** False when the node is behind the camera and must not be drawn. */
  visible: boolean;
}

export const DEFAULT_CAMERA_DISTANCE = 620;
/** Focal length in pixels. Fixed rather than FOV-derived to keep the math small. */
const FOCAL = 620;
/** Near plane. Nodes closer than this are dropped — projecting them would
 *  divide by ~0 and smear a single node across the whole viewport. */
const NEAR = 1;

/**
 * Perspective projection of one layout node.
 *
 * Pure, and exported separately from the renderer so hit-testing uses the EXACT
 * same transform as drawing. A separate inverse-transform for picking is the
 * classic source of "clicks land on the wrong node", so there isn't one: the
 * view projects, then picks in screen space against those same results.
 */
export function project(
  node: { x: number; y: number; z: number; id: string },
  cam: Camera,
): Projected {
  const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);

  // Yaw about Y, then pitch about X.
  const x1 = node.x * cy - node.z * sy;
  const z1 = node.x * sy + node.z * cy;
  const y2 = node.y * cp - z1 * sp;
  const z2 = node.y * sp + z1 * cp;

  const depth = z2 + cam.distance;
  if (depth <= NEAR) {
    return { id: node.id, sx: 0, sy: 0, depth, scale: 0, visible: false };
  }
  const scale = FOCAL / depth;
  return {
    id: node.id,
    sx: cam.width / 2 + x1 * scale,
    sy: cam.height / 2 + y2 * scale,
    depth,
    scale,
    visible: true,
  };
}

/** Radius in px a node should draw at, given depth-scale and importance. */
export function nodeRadius(importance: number, clusterSize: number, scale: number): number {
  const base = 2.6 + 4.4 * Math.max(0, Math.min(1, importance)) + Math.min(3.2, Math.log2(Math.max(1, clusterSize)) * 1.1);
  return Math.max(1.2, base * scale * 1.55);
}

/**
 * Nearest node to a screen point, or null.
 *
 * Front-most wins on ties, which is what a user means by "I clicked that one":
 * candidates are gathered within the hit radius and then resolved by depth, NOT
 * by nearest-centre. Picking purely by 2D distance would select a node behind a
 * closer one that the user can clearly see is in front.
 */
export function pickNode(
  projected: readonly Projected[],
  radii: readonly number[],
  mx: number,
  my: number,
  slop = 4,
): string | null {
  let best: string | null = null;
  let bestDepth = Infinity;
  for (let i = 0; i < projected.length; i++) {
    const p = projected[i];
    if (!p.visible) continue;
    const r = (radii[i] ?? 3) + slop;
    const dx = p.sx - mx, dy = p.sy - my;
    if (dx * dx + dy * dy > r * r) continue;
    if (p.depth < bestDepth) { bestDepth = p.depth; best = p.id; }
  }
  return best;
}
