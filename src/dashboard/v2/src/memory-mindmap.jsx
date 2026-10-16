/* Memory Mind Map — 3D force-directed view of the memory corpus.
 *
 * Renderer only. All physics and projection live in ./memory/mindmap-layout.ts,
 * which is pure, typechecked and unit-tested; this file is the DOM glue and is
 * deliberately thin for that reason (tsconfig has lib: ES2020 with no "dom", so
 * anything touching canvas cannot live in the .ts side).
 *
 * WHAT A CLUSTER ON SCREEN MEANS
 * ------------------------------
 * Edges are the SAME "same fact" relation that the nightly dedupe pass merges
 * on and that retrieval diversity suppresses on. So a dense blob is not
 * decoration — it is a redundancy cluster that is currently eating retrieval
 * slots and that dedupe has not yet reached. See memory-graph.ts.
 *
 * Shared by both dashboards: v4 imports this path directly (the established
 * cross-import pattern — see v4/entry.jsx importing ../v2/src/*).
 */
import {
  seedLayout, stepLayout, project, pickNode, nodeRadius,
  LAYOUT_ITERATIONS, DEFAULT_CAMERA_DISTANCE,
} from './memory/mindmap-layout.ts';

/** Type palette. Concrete hex rather than CSS vars: canvas cannot resolve
 *  var(--x), and reading computed styles per frame would be a per-frame layout
 *  read. Hues are kept consistent with the tag colours used in the list view. */
const TYPE_COLORS = {
  working:         '#4aa3ff',
  episodic:        '#39d0d8',
  semantic:        '#6ee7a8',
  procedural:      '#8b9cff',
  preference:      '#c084fc',
  insight:         '#38e8ff',
  session_summary: '#f5a623',
  project:         '#ff8a65',
  plan:            '#ffd166',
  user_model:      '#f472b6',
  unknown:         '#7a7a86',
};
const colorFor = (t) => TYPE_COLORS[t] || TYPE_COLORS.unknown;

/** How many physics iterations to advance per animation frame while settling.
 *  Chosen so a worst-case 400-node graph (O(n^2) repulsion => ~80k pairs per
 *  iteration) stays inside a frame budget instead of blocking the main thread
 *  for the whole layout. The side effect is that you WATCH it settle, which
 *  also makes the structure legible as it forms. */
const ITERS_PER_FRAME = 4;

const MemoryMindMap = ({ type = 'all', query = '', onSelect, limit = 250 }) => {
  const wrapRef   = React.useRef(null);
  const canvasRef = React.useRef(null);

  const [graph, setGraph]   = React.useState(null);
  const [loading, setLoad]  = React.useState(true);
  const [error, setError]   = React.useState(null);
  const [selected, setSel]  = React.useState(null);
  const [hover, setHover]   = React.useState(null);
  const [settling, setSet]  = React.useState(false);

  // Mutable render state kept in refs: these change every frame and must never
  // trigger a React re-render.
  const stateRef = React.useRef(null);
  const camRef   = React.useRef({ yaw: 0.6, pitch: 0.25, distance: DEFAULT_CAMERA_DISTANCE, width: 1, height: 1 });
  const projRef  = React.useRef([]);
  const radiiRef = React.useRef([]);
  const rafRef   = React.useRef(0);
  const dragRef  = React.useRef(null);
  const selRef   = React.useRef(null);
  const hovRef   = React.useRef(null);

  // ── data ────────────────────────────────────────────────────────────────
  // Request counter, not an AbortController: a slow earlier response must not
  // land after a newer one and overwrite it. Same race the Docs page had.
  const reqRef = React.useRef(0);
  React.useEffect(() => {
    const seq = ++reqRef.current;
    setLoad(true); setError(null);
    const qs = new URLSearchParams({ limit: String(limit) });
    if (type && type !== 'all') qs.set('type', type);
    if (query) qs.set('q', query);
    window.NC_API.get(`/api/memory/graph?${qs}`)
      .then(g => { if (seq === reqRef.current) { setGraph(g); setLoad(false); } })
      .catch(e => { if (seq === reqRef.current) { setError(String(e?.message || e)); setLoad(false); } });
  }, [type, query, limit]);

  // ── layout + render loop ────────────────────────────────────────────────
  React.useEffect(() => {
    if (!graph || !canvasRef.current) return;

    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    stateRef.current = seedLayout(
      graph.nodes.map(n => ({ id: n.id, cluster: n.cluster, clusterSize: n.clusterSize, importance: n.importance })),
      graph.edges,
    );
    const byId = new Map(graph.nodes.map(n => [n.id, n]));
    setSet(true);

    const fit = () => {
      const r = wrapRef.current?.getBoundingClientRect();
      if (!r) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width  = Math.max(1, Math.floor(r.width  * dpr));
      canvas.height = Math.max(1, Math.floor(r.height * dpr));
      canvas.style.width  = `${r.width}px`;
      canvas.style.height = `${r.height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      camRef.current.width  = r.width;
      camRef.current.height = r.height;
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(wrapRef.current);

    const draw = () => {
      const st = stateRef.current;
      if (!st) return;
      const cam = camRef.current;

      if (st.iteration < LAYOUT_ITERATIONS) {
        stepLayout(st, ITERS_PER_FRAME);
        if (st.iteration >= LAYOUT_ITERATIONS) setSet(false);
      }

      // One projection pass feeds BOTH drawing and hit-testing, so a click can
      // never disagree with what is on screen.
      const proj = st.nodes.map(n => project(n, cam));
      const radii = st.nodes.map((n, i) => nodeRadius(n.importance, n.clusterSize, proj[i].scale));
      projRef.current = proj;
      radiiRef.current = radii;

      ctx.clearRect(0, 0, cam.width, cam.height);

      // Edges first, so nodes sit on top. Alpha by depth gives cheap fog.
      ctx.lineWidth = 1;
      for (const l of st.links) {
        const a = proj[l.a], b = proj[l.b];
        if (!a.visible || !b.visible) continue;
        const depth = (a.depth + b.depth) / 2;
        const fog = Math.max(0.05, Math.min(0.5, 420 / depth));
        ctx.strokeStyle = `rgba(120,160,255,${(fog * (0.35 + 0.65 * l.weight)).toFixed(3)})`;
        ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy); ctx.stroke();
      }

      // Painter's algorithm: furthest first.
      const order = proj.map((p, i) => i).filter(i => proj[i].visible).sort((x, y) => proj[y].depth - proj[x].depth);

      for (const i of order) {
        const p = proj[i], n = st.nodes[i], meta = byId.get(n.id);
        const r = radii[i];
        const fog = Math.max(0.22, Math.min(1, 520 / p.depth));
        const isSel = selRef.current === n.id;
        const isHov = hovRef.current === n.id;
        const col = colorFor(meta?.type);

        if (isSel || isHov) {
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, r + (isSel ? 6 : 3.5), 0, Math.PI * 2);
          ctx.fillStyle = isSel ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.10)';
          ctx.fill();
        }

        ctx.beginPath();
        ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2);
        ctx.globalAlpha = fog;
        ctx.fillStyle = col;
        ctx.fill();
        // Ring marks a REDUNDANT node (member of a multi-node cluster) — the
        // single most useful thing this view can tell you at a glance.
        if (n.clusterSize > 1) {
          ctx.globalAlpha = Math.min(1, fog + 0.2);
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
        ctx.lineWidth = 1;

        // Labels only where they are readable and will not carpet the screen.
        if (isSel || isHov || (r > 5.5 && p.depth < cam.distance * 1.05)) {
          const label = (meta?.label || '').slice(0, 42);
          if (label) {
            ctx.font = `${isSel || isHov ? 11 : 10}px ui-monospace, SFMono-Regular, Menlo, monospace`;
            ctx.textBaseline = 'middle';
            ctx.globalAlpha = isSel || isHov ? 1 : Math.min(0.85, fog);
            ctx.fillStyle = '#0a0c12';
            ctx.fillText(label, p.sx + r + 5, p.sy + 1);
            ctx.fillStyle = isSel || isHov ? '#ffffff' : '#c9d4e8';
            ctx.fillText(label, p.sx + r + 4, p.sy);
            ctx.globalAlpha = 1;
          }
        }
      }

      rafRef.current = requestAnimationFrame(draw);
    };
    rafRef.current = requestAnimationFrame(draw);

    return () => { cancelAnimationFrame(rafRef.current); ro.disconnect(); };
  }, [graph]);

  // Mirror selection/hover into refs so the render loop reads them without
  // being re-created (re-creating it would restart the physics).
  React.useEffect(() => { selRef.current = selected; }, [selected]);
  React.useEffect(() => { hovRef.current = hover; }, [hover]);

  // ── interaction ─────────────────────────────────────────────────────────
  const localPos = (e) => {
    const r = canvasRef.current.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const onDown = (e) => {
    const { x, y } = localPos(e);
    dragRef.current = { x: e.clientX, y: e.clientY, moved: 0, startYaw: camRef.current.yaw, startPitch: camRef.current.pitch, downX: x, downY: y };
  };
  const onMove = (e) => {
    const d = dragRef.current;
    const { x, y } = localPos(e);
    if (d) {
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      d.moved = Math.max(d.moved, Math.abs(dx) + Math.abs(dy));
      camRef.current.yaw = d.startYaw + dx * 0.006;
      // Clamp pitch just short of the poles: at exactly +/-pi/2 the orbit basis
      // degenerates and the scene appears to flip.
      camRef.current.pitch = Math.max(-1.45, Math.min(1.45, d.startPitch + dy * 0.006));
      return;
    }
    setHover(pickNode(projRef.current, radiiRef.current, x, y));
  };
  const onUp = (e) => {
    const d = dragRef.current;
    dragRef.current = null;
    // A drag that happened to end over a node is an orbit, not a click.
    if (!d || d.moved > 4) return;
    const { x, y } = localPos(e);
    const id = pickNode(projRef.current, radiiRef.current, x, y);
    setSel(id);
    if (id && onSelect) {
      const n = graph?.nodes.find(g => g.id === id);
      if (n) onSelect(n);
    }
  };
  const onWheel = (e) => {
    e.preventDefault();
    const c = camRef.current;
    c.distance = Math.max(140, Math.min(2200, c.distance * (e.deltaY > 0 ? 1.12 : 0.893)));
  };

  // Wheel must be a non-passive native listener; React's onWheel is passive, so
  // preventDefault() there is ignored and the page scrolls instead of zooming.
  React.useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [graph]);

  const s = graph?.stats;
  const sel = selected ? graph?.nodes.find(n => n.id === selected) : null;

  return (
    <div className="mem-panel" style={{ padding: 0, position: 'relative', overflow: 'hidden', borderRadius: 10 }}>
      <div ref={wrapRef} style={{ position: 'relative', height: 'min(72vh, 680px)', background:
        'radial-gradient(ellipse at 50% 40%, #0b1020 0%, #05070d 70%)' }}>
        <canvas
          ref={canvasRef}
          onMouseDown={onDown} onMouseMove={onMove} onMouseUp={onUp}
          onMouseLeave={() => { dragRef.current = null; setHover(null); }}
          style={{ display: 'block', cursor: hover ? 'pointer' : (dragRef.current ? 'grabbing' : 'grab') }}
        />

        {/* HUD */}
        <div style={{ position: 'absolute', top: 12, left: 14, pointerEvents: 'none', fontFamily: 'var(--mono)' }}>
          <div style={{ fontSize: 11, color: '#9fd0ff', letterSpacing: 0.4 }}>MEMORY MIND MAP</div>
          {loading && <div style={{ fontSize: 10, color: '#8892a6', marginTop: 4 }}>loading graph…</div>}
          {error && <div style={{ fontSize: 10, color: 'var(--danger, #ff6b6b)', marginTop: 4 }}>{error}</div>}
          {settling && !loading && <div style={{ fontSize: 10, color: '#8892a6', marginTop: 4 }}>settling layout…</div>}
          {s && !loading && (
            <div style={{ fontSize: 10, color: '#8892a6', marginTop: 4, lineHeight: 1.7 }}>
              <div>
                {s.nodes} nodes · {s.edges} links{s.edgesTruncated ? ` of ${s.edgesTotal}` : ''} · {s.clusters} distinct facts
              </div>
              {/* ZERO REDUNDANCY IS A RESULT, NOT A FAILURE — and it has to say
                  so. Measured on the live corpus, the newest 400 memories have
                  no "same fact" pair at all (max Jaccard 0.415 against a 0.65
                  threshold) because nightly dedupe has been merging ~500/night.
                  So an unfiltered map is legitimately a field of unconnected
                  dots, which reads exactly like a broken render unless named.
                  Redundancy here is TOPIC-LOCAL: search a subject and clusters
                  appear immediately ("dream cycle consolidation" returns a
                  63-node cluster), which is why the hint points at search. */}
              {s.redundantNodes > 0 ? (
                <div style={{ color: '#ffd166' }}>
                  {s.redundantNodes} redundant {s.redundantNodes === 1 ? 'node' : 'nodes'}
                  {s.largestCluster > 1 ? ` · largest cluster ${s.largestCluster}` : ''}
                </div>
              ) : (
                <div style={{ color: '#6ee7a8' }}>
                  no redundancy here — every memory in view is distinct
                  <div style={{ color: '#6b7488' }}>search a topic to surface clusters</div>
                </div>
              )}
              {s.edgesTruncated && (
                <div style={{ color: '#f5a623' }}>drawing strongest {s.edges} links — clusters still exact</div>
              )}
              {s.truncated && <div style={{ color: '#f5a623' }}>showing first {s.nodes} — narrow with search or type</div>}
            </div>
          )}
        </div>

        {/* Legend / reading instructions. Without this the picture is pretty and
            uninterpretable; the ring is the whole diagnostic. */}
        <div style={{ position: 'absolute', bottom: 12, left: 14, pointerEvents: 'none', fontFamily: 'var(--mono)', fontSize: 9, color: '#7f8a9e', lineHeight: 1.8 }}>
          <div><span style={{ color: '#fff' }}>○ ringed</span> = restated elsewhere (redundant)</div>
          <div>link = “same fact” — what dedupe merges on</div>
          <div>size = importance · drag to orbit · scroll to zoom</div>
        </div>

        {/* Selection card */}
        {sel && (
          <div style={{ position: 'absolute', top: 12, right: 12, width: 250, background: 'rgba(8,11,18,0.92)',
            border: '1px solid rgba(120,160,255,0.22)', borderRadius: 8, padding: 12, fontFamily: 'var(--mono)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <span style={{ fontSize: 9, color: colorFor(sel.type) }}>{sel.type}</span>
              <span style={{ fontSize: 9, color: '#6b7488' }}>{sel.id.slice(0, 8)}</span>
            </div>
            <div style={{ fontSize: 11, color: '#e8ecf4', lineHeight: 1.5, marginBottom: 8 }}>{sel.label}</div>
            <div style={{ fontSize: 9, color: '#8892a6', lineHeight: 1.8 }}>
              <div>importance {(sel.importance * 100).toFixed(0)}% · salience {(sel.salience * 100).toFixed(0)}%</div>
              <div>agent {sel.agent ? sel.agent.slice(0, 8) : '—'} · {new Date(sel.createdAt).toLocaleDateString()}</div>
              <div style={{ color: sel.clusterSize > 1 ? '#ffd166' : '#6ee7a8' }}>
                {sel.clusterSize > 1
                  ? `restated ${sel.clusterSize - 1}x — this cluster occupies ${sel.clusterSize} retrieval slots`
                  : 'unique — no restatements in view'}
              </div>
            </div>
            {sel.tags?.length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {sel.tags.slice(0, 6).map(t => (
                  <span key={t} style={{ fontSize: 8, color: '#8892a6', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 3, padding: '1px 4px' }}>#{t}</span>
                ))}
              </div>
            )}
          </div>
        )}

        {!loading && !error && graph && graph.nodes.length === 0 && (
          <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center',
            fontFamily: 'var(--mono)', fontSize: 11, color: '#6b7488' }}>
            no memories match this filter
          </div>
        )}
      </div>
    </div>
  );
};

window.MemoryMindMap = MemoryMindMap;
