/**
 * Memory graph — the data behind the Mind Map view.
 *
 * WHAT THE EDGES MEAN, AND WHY THAT CHOICE
 * ----------------------------------------
 * An edge is drawn when two memories are "the same fact" by the SAME relation the
 * rest of the memory system already uses: token-set Jaccard over title+summary,
 * at the threshold in memory-diversity.ts. That is deliberate and it is the whole
 * value of this view.
 *
 * The nightly dedupe pass merges at this relation. Retrieval diversity (D7)
 * suppresses crowding at this relation. So the mind map is not a decorative
 * projection — it is a direct picture of the structure those two subsystems act
 * on. A dense blob on screen IS a redundancy cluster that is eating retrieval
 * slots and that dedupe has not yet reached. If we drew edges on some other
 * similarity (shared tags, co-session, cosine) the picture would be prettier and
 * would no longer explain anything the system actually does.
 *
 * COST
 * ----
 * Edge building is O(n^2) in the node count, so node count is hard-capped. At the
 * 400-node ceiling that is ~80k Jaccard computations over small sets — single-digit
 * milliseconds, and it never touches the LLM or the embedding API. The cap exists
 * for the browser's benefit as much as the server's: a force simulation over
 * thousands of nodes is unreadable long before it is slow.
 */

import { diversityTokens, jaccard, SAME_FACT_JACCARD } from './memory-diversity';

/** Hard ceiling on nodes returned. O(n^2) edge build + force layout readability. */
export const MAX_GRAPH_NODES = 400;

/** Hard ceiling on edges RETURNED (not on edges considered).
 *
 *  Edge count is quadratic in cluster size, not in node count, so it cannot be
 *  bounded by MAX_GRAPH_NODES: one 63-node restatement cluster is already 1,953
 *  edges on its own, and 400 mutually-similar nodes would be 79,800. Measured
 *  on the live corpus, the query "dream cycle consolidation" returns 103 nodes
 *  and 1,806 edges — so this is the normal case, not a pathological one.
 *
 *  The renderer redraws every edge each frame, and ~80k line segments per frame
 *  does not fit a frame budget. Capping is safe for the diagnostic because
 *  cluster identity does NOT come from the returned edge list: union-find below
 *  runs over ALL edges before the cap, so `cluster` and `clusterSize` stay
 *  exact, and the force layout's cohesion term holds a cluster together from
 *  cluster membership alone. Highest-weight edges are kept, since those are the
 *  tightest restatements and therefore the most informative. */
export const MAX_GRAPH_EDGES = 4000;

/** Edge threshold. Intentionally the SAME relation dedupe and MMR use — see the
 *  header. A lower value here would paint clusters the rest of the system does
 *  not treat as duplicates, which would be a lie about the corpus. */
export const GRAPH_EDGE_THRESHOLD = SAME_FACT_JACCARD;

export interface GraphInputRow {
  id:         string;
  type:       string;
  title:      string;
  summary:    string | null;
  tags:       string | null;
  importance: number;
  salience:   number;
  agent_id:   string | null;
  created_at: string;
}

export interface GraphNode {
  id: string; label: string; type: string;
  importance: number; salience: number;
  agent: string | null; createdAt: string;
  tags: string[];
  /** Index of the connected component this node belongs to. Nodes sharing a
   *  cluster are restatements of one fact. */
  cluster: number;
  /** Size of that component. 1 == unique fact; >1 == redundancy. */
  clusterSize: number;
}

export interface GraphEdge { source: string; target: string; weight: number }

export interface MemoryGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: {
    nodes: number; edges: number;
    clusters: number;
    /** Nodes that are part of a multi-node cluster — i.e. redundant. */
    redundantNodes: number;
    largestCluster: number;
    truncated: boolean;
    /** Edges found before the MAX_GRAPH_EDGES cap. Reported separately so the
     *  UI can say "showing 4000 of 12000" rather than silently under-drawing —
     *  an under-drawn graph looks like a sparser corpus than you actually have,
     *  which is the one lie this view must not tell. */
    edgesTotal: number;
    edgesTruncated: boolean;
  };
}

/**
 * Build the graph. Pure — no I/O — so it is unit-testable and so the caller
 * controls which rows are in scope (type filter, search result, recency window).
 */
export function buildMemoryGraph(rows: readonly GraphInputRow[]): MemoryGraph {
  const truncated = rows.length > MAX_GRAPH_NODES;
  const use = rows.slice(0, MAX_GRAPH_NODES);
  const toks = use.map(r => diversityTokens(r.title, r.summary));

  // Union-find over the edge relation gives connected components in one pass.
  const parent = use.map((_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };

  const edges: GraphEdge[] = [];
  for (let i = 0; i < use.length; i++) {
    for (let j = i + 1; j < use.length; j++) {
      const w = jaccard(toks[i], toks[j]);
      if (w < GRAPH_EDGE_THRESHOLD) continue;
      edges.push({ source: use[i].id, target: use[j].id, weight: Number(w.toFixed(3)) });
      const a = find(i), b = find(j);
      if (a !== b) parent[a] = b;
    }
  }

  // Dense, stable cluster ids (0..k-1) in first-appearance order.
  const rootToCluster = new Map<number, number>();
  const clusterSizes: number[] = [];
  for (let i = 0; i < use.length; i++) {
    const root = find(i);
    let c = rootToCluster.get(root);
    if (c === undefined) { c = clusterSizes.length; rootToCluster.set(root, c); clusterSizes.push(0); }
    clusterSizes[c]++;
  }

  const nodes: GraphNode[] = use.map((r, i) => {
    const cluster = rootToCluster.get(find(i))!;
    return {
      id: r.id,
      label: r.title || '(untitled)',
      type: r.type || 'unknown',
      importance: r.importance ?? 0.5,
      salience: r.salience ?? 0.5,
      agent: r.agent_id ?? null,
      createdAt: r.created_at,
      tags: (r.tags ?? '').split(',').map(t => t.trim()).filter(Boolean),
      cluster,
      clusterSize: clusterSizes[cluster],
    };
  });

  // Cap AFTER clustering, never before: union-find above has already consumed
  // every edge, so clusterSize is exact regardless of what we draw. Sort by
  // weight descending to keep the tightest restatements.
  const edgesTotal = edges.length;
  const edgesTruncated = edgesTotal > MAX_GRAPH_EDGES;
  const outEdges = edgesTruncated
    ? [...edges].sort((a, b) => b.weight - a.weight).slice(0, MAX_GRAPH_EDGES)
    : edges;

  return {
    nodes,
    edges: outEdges,
    stats: {
      nodes: nodes.length,
      edges: outEdges.length,
      clusters: clusterSizes.length,
      redundantNodes: nodes.filter(n => n.clusterSize > 1).length,
      largestCluster: clusterSizes.length ? Math.max(...clusterSizes) : 0,
      truncated,
      edgesTotal,
      edgesTruncated,
    },
  };
}
