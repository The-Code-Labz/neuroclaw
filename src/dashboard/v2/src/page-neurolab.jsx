/* NeuroLab — the agent floor.
 *
 * REWRITE NOTES (what the previous version actually did, and why none of it
 * survived):
 *
 * - The thought bubbles were a hardcoded array of six strings picked at
 *   random every 18 ticks: 'compiling…', 'tool: grep', 'route: opus'. Pure
 *   theatre. Real per-agent activity existed the whole time (568 attributed
 *   tool_calls/day) and nothing read it.
 *
 * - Movement was driven by /api/hive, but the handler read `ev.agent`, a
 *   field that endpoint has never returned (it returns agent_id/agent_name).
 *   So targeted travel never fired once, and the only remaining driver was
 *   "3+ events => send everyone to Command". mcp_probe_ok is 71% of hive
 *   traffic with zero agent attribution, so health checks were choreographing
 *   the floor. Measured: Engineering 7/7 away, Research 12/12 away, Strategy
 *   15/15 away — a permanent evacuation, not a sampling fluke.
 *
 * - Rooms were seeded from `role`. 78 of 82 agents have role 'specialist', so
 *   role-based rooms were structurally incapable of distributing anyone. That
 *   is the real reason one room held everybody.
 *
 * - The canvas was hardcoded 1100x490 regardless of viewport, giving ~1.9x
 *   sprite overdraw at 82 agents.
 *
 * - Nothing persisted. Rooms, names, colours and assignments were component
 *   state, and only the active sub-tab renders — so switching tabs silently
 *   discarded every edit the Room Manager offered.
 *
 * WHAT THIS DOES INSTEAD
 *
 * Agents are the unit, not rooms. Every agent gets its own desk with its own
 * portrait. Agents only share space when there is real evidence they are
 * together: an actual agent-to-agent message. Grouping is by what an agent IS
 * DOING (working / talking / idle) — data we have — rather than by role,
 * which we do not meaningfully have.
 *
 * Layout is a CSS grid, so it fills whatever space the pane gives it at any
 * viewport. The fixed canvas is gone rather than enlarged.
 */

const NL_POLL_MS = 5000;
/** Activity younger than this counts as "working now". */
const NL_ACTIVE_SEC = 300;
/** Desk size presets, in px. Drives the grid's column width. */
const NL_ZOOM = { s: 86, m: 116, l: 152 };

// ── helpers ────────────────────────────────────────────────────────────────

function nlAgo(sec) {
  if (sec == null) return '';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function nlInitials(name) {
  return (name || '?').trim().slice(0, 1).toUpperCase();
}

/*
 * Activity classes. The point of the floor is to answer "what is it doing" at a
 * glance, and that has three genuinely different answers — speaking, executing,
 * reasoning — which a single accent colour collapses. Status is separate because
 * a stuck agent must not look like a busy one.
 */
const NL_KIND = {
  say:    { icon: '◗', word: 'saying',    color: '#6fd3ff' },
  exec:   { icon: '▸', word: 'executing', color: '#8ee87a' },
  think:  { icon: '◆', word: 'thinking',  color: '#c79bff' },
  status: { icon: '!', word: 'blocked',   color: '#ff9a6f' },
};

function nlKind(kind) {
  return NL_KIND[kind] || NL_KIND.exec;
}

/*
 * Liveness reads `lastSeenSec`, never `ageSec`.
 *
 * The headline can be PROMOTED past an outcome echo — an ssh_invocation fires
 * 1-22s after its ssh_run and carries no command, so the bubble shows the
 * command instead. That makes the headline's own age older than the agent's
 * true last activity, and using it here would show a busy SSH agent as idle.
 * lastSeenSec tracks the newest event of any kind. Older payloads lack the
 * field, so fall back rather than reading every agent as idle.
 */
function nlLiveSec(act) {
  if (!act) return null;
  return act.lastSeenSec ?? act.ageSec ?? null;
}

/** Stable per-agent accent so a face stays findable across renders. */
function nlAccent(id) {
  const PAL = ['#00f5d4', '#00b7ff', '#8b5cf6', '#ffb86b', '#ff5f7e', '#69f0ae', '#f5d76e', '#b388ff'];
  let h = 0;
  for (let i = 0; i < (id || '').length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return PAL[h % PAL.length];
}

// ── portrait ───────────────────────────────────────────────────────────────

const NLPortrait = ({ agent, size, active, accent }) => {
  const raw = agent._raw?.avatar_url || null;
  // Ask for the thumbnail one step above the rendered size so it stays sharp
  // on a 2x display. imgProps also installs the self-heal fallback, so a
  // missing thumbnail degrades to the original rather than a blank box.
  const want = size <= 48 ? 96 : 192;
  const props = raw ? (window.NC_AVATAR?.imgProps(raw, want) ?? { src: raw }) : null;

  return (
    <div style={{
      width: size, height: size, borderRadius: '50%', overflow: 'hidden', flexShrink: 0,
      border: `2px solid ${active ? accent : 'var(--line-soft)'}`,
      boxShadow: active ? `0 0 10px ${accent}66` : 'none',
      background: `radial-gradient(circle, ${accent}22, transparent)`,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      fontWeight: 700, fontSize: Math.round(size * 0.36), color: accent,
      filter: active ? 'none' : 'grayscale(0.65) opacity(0.6)',
      transition: 'filter .25s, border-color .25s, box-shadow .25s',
    }}>
      {props
        ? <img {...props} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        : nlInitials(agent.name)}
    </div>
  );
};

// ── desk ───────────────────────────────────────────────────────────────────

const NLDesk = ({ agent, act, size, selected, onSelect }) => {
  const accent = nlAccent(agent.id);
  const liveSec = nlLiveSec(act);
  const active = liveSec != null && liveSec <= NL_ACTIVE_SEC;
  const kind = act ? nlKind(act.kind) : null;

  return (
    <div
      onClick={() => onSelect(agent.id)}
      title={act
        ? `${agent.name} — ${kind.word}: ${act.label}${act.detail ? ` — ${act.detail}` : ''}`
        : `${agent.name} — idle`}
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6,
        padding: '10px 6px 8px', borderRadius: 10, cursor: 'pointer',
        background: selected ? `${accent}14` : 'transparent',
        border: `1px solid ${selected ? `${accent}55` : 'transparent'}`,
        transition: 'background .2s, border-color .2s',
      }}
    >
      <div style={{ position: 'relative' }}>
        <NLPortrait agent={agent} size={size} active={active} accent={accent} />
        {/* Dot colour is the activity CLASS, not the agent accent: the thing
            you want to read across a floor of 80 faces is what they are doing. */}
        {active && (
          <span title={kind.word} style={{
            position: 'absolute', right: 1, bottom: 1, width: 10, height: 10,
            borderRadius: '50%', background: kind.color, border: '2px solid var(--bg)',
          }} />
        )}
      </div>

      <div style={{
        fontSize: 10, maxWidth: size + 22, textAlign: 'center',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: active ? 'var(--fg)' : 'var(--muted)',
      }}>{agent.name}</div>

      {/* The thought. Real activity or nothing — never filler. */}
      {act ? (
        <div style={{ maxWidth: size + 46, textAlign: 'center' }}>
          <div className="mono" style={{
            fontSize: 9, color: kind.color,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>{kind.icon} {act.label}</div>
          {act.detail && (
            <div className="mono" style={{
              fontSize: 8, color: 'var(--muted)', lineHeight: 1.3, marginTop: 1,
              display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}>{act.detail}</div>
          )}
          <div style={{ fontSize: 8, color: 'var(--muted)', opacity: 0.7, marginTop: 1 }}>
            {nlAgo(act.ageSec)} ago
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 8, color: 'var(--muted)', opacity: 0.45 }}>idle</div>
      )}
    </div>
  );
};

// ── shared space: two agents with evidence they are actually together ──────

const NLPairCell = ({ pair, byId, activity, size, selectedId, onSelect }) => {
  const from = byId[pair.fromId];
  const to = byId[pair.toId];
  if (!from || !to) return null;
  const accent = nlAccent(pair.fromId);

  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 4, padding: '8px 10px',
      border: `1px solid ${accent}44`, borderRadius: 12,
      background: `linear-gradient(135deg, ${accent}10, transparent)`,
    }}>
      <NLDesk agent={from} act={activity[from.id]} size={size}
        selected={from.id === selectedId} onSelect={onSelect} />
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, flexShrink: 0 }}>
        <span style={{ color: accent, fontSize: 13 }}>→</span>
        <span className="mono" style={{ fontSize: 8, color: 'var(--muted)' }}>{pair.status}</span>
      </div>
      <NLDesk agent={to} act={activity[to.id]} size={size}
        selected={to.id === selectedId} onSelect={onSelect} />
    </div>
  );
};

// ── section wrapper ────────────────────────────────────────────────────────

const NLSection = ({ title, count, hint, children, min }) => (
  <div style={{ marginBottom: 18 }}>
    <div style={{
      display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 8,
      paddingBottom: 5, borderBottom: '1px solid var(--line-soft)',
    }}>
      <span style={{ fontSize: 11, letterSpacing: 0.6, textTransform: 'uppercase', color: 'var(--fg)' }}>{title}</span>
      <span className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>{count}</span>
      {hint && <span style={{ fontSize: 9, color: 'var(--muted)', opacity: 0.7, marginLeft: 'auto' }}>{hint}</span>}
    </div>
    <div style={{
      display: 'grid',
      // auto-fill is what makes this responsive: the floor is as wide as the
      // pane at any viewport, instead of a hardcoded 1100x490 canvas.
      gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))`,
      gap: 6,
    }}>{children}</div>
  </div>
);

// ── detail panel ───────────────────────────────────────────────────────────

const NLDetail = ({ agent, act, onClose }) => {
  if (!agent) {
    return (
      <div style={{ padding: 14, fontSize: 11, color: 'var(--muted)' }}>
        Select an agent to see what it is doing.
      </div>
    );
  }
  const accent = nlAccent(agent.id);
  return (
    <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <NLPortrait agent={agent} size={48} active={!!act} accent={accent} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 13, color: accent, overflow: 'hidden', textOverflow: 'ellipsis' }}>{agent.name}</div>
          <div className="mono" style={{ fontSize: 9, color: 'var(--muted)' }}>{agent.role} · {agent.model}</div>
        </div>
        <button className="btn" style={{ fontSize: 10, padding: '2px 7px' }} onClick={onClose}>✕</button>
      </div>

      <div>
        <div style={{ fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6, color: 'var(--muted)', marginBottom: 4 }}>
          Current activity
        </div>
        {act ? (
          <div style={{ fontSize: 10, lineHeight: 1.5 }}>
            <div className="mono" style={{ color: nlKind(act.kind).color }}>
              {nlKind(act.kind).icon} {nlKind(act.kind).word} · {act.label}
            </div>
            {act.detail && (
              <div className="mono" style={{ color: 'var(--fg)', opacity: 0.85, wordBreak: 'break-word', marginTop: 3 }}>
                {act.detail}
              </div>
            )}
            <div style={{ color: 'var(--muted)', marginTop: 4 }}>{act.action} · {nlAgo(act.ageSec)} ago</div>
          </div>
        ) : (
          <div style={{ fontSize: 10, color: 'var(--muted)' }}>
            No attributed activity in the window. Idle, or working through a path that does not log to the hive.
          </div>
        )}
      </div>

      {/* The stream. The headline answers "what now"; this answers "what has it
          been doing" — the sequence of thinking, speaking and executing that a
          single bubble cannot show. Older payloads have no `recent`, so this
          section simply does not render rather than erroring. */}
      {act?.recent?.length > 1 && (
        <div>
          <div style={{ fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6, color: 'var(--muted)', marginBottom: 4 }}>
            Recent stream
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {act.recent.map((e, i) => {
              const k = nlKind(e.kind);
              return (
                <div key={`${e.at}-${i}`} style={{
                  display: 'flex', gap: 6, fontSize: 10, lineHeight: 1.45,
                  paddingLeft: 7, borderLeft: `2px solid ${k.color}`,
                }}>
                  <span className="mono" style={{ color: k.color, flexShrink: 0 }}>{k.icon}</span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <span className="mono" style={{ color: k.color }}>{e.label}</span>
                    {e.detail && (
                      <span className="mono" style={{ color: 'var(--fg)', opacity: 0.8, wordBreak: 'break-word' }}>
                        {' '}— {e.detail}
                      </span>
                    )}
                  </div>
                  <span className="mono" style={{ color: 'var(--muted)', opacity: 0.7, flexShrink: 0 }}>
                    {nlAgo(e.ageSec)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {agent.caps?.length > 0 && (
        <div>
          <div style={{ fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6, color: 'var(--muted)', marginBottom: 4 }}>
            Capabilities
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3 }}>
            {agent.caps.slice(0, 12).map((c, i) => (
              <span key={i} className="tag muted mono" style={{ fontSize: 8, padding: '1px 5px' }}>{c}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

// ── page ───────────────────────────────────────────────────────────────────

const NeuroLab = () => {
  const { AGENTS = [] } = window.NC_DATA;

  const [data, setData] = React.useState({ activity: {}, pairs: [], windowSec: 900 });
  const [err, setErr] = React.useState(null);
  const [zoom, setZoom] = React.useState('m');
  const [selectedId, setSelectedId] = React.useState(null);
  const [activeOnly, setActiveOnly] = React.useState(false);
  const [q, setQ] = React.useState('');

  // Poll the focused endpoint rather than aggregating /api/hive client-side.
  // /api/hive is 71% unattributed probe noise; filtering it in the browser
  // means shipping that noise over the wire just to throw it away.
  React.useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await window.NC_API.get('/api/neurolab/activity?window=900');
        if (!alive) return;
        setData(r);
        setErr(null);
      } catch (e) {
        if (alive) setErr(String(e?.message || e));
      }
    };
    load();
    const id = setInterval(load, NL_POLL_MS);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const size = NL_ZOOM[zoom];
  const activity = data.activity || {};
  const byId = React.useMemo(() => Object.fromEntries(AGENTS.map(a => [a.id, a])), [AGENTS]);

  // Only pairs where BOTH agents are on the roster — a message from a deleted
  // agent must not render half a conversation.
  const pairs = React.useMemo(() => {
    const seen = new Set();
    return (data.pairs || []).filter(p => {
      if (!byId[p.fromId] || !byId[p.toId]) return false;
      const key = [p.fromId, p.toId].sort().join('|');
      if (seen.has(key)) return false;   // newest only, per pair
      seen.add(key);
      return true;
    });
  }, [data.pairs, byId]);

  const inPair = React.useMemo(() => {
    const s = new Set();
    pairs.forEach(p => { s.add(p.fromId); s.add(p.toId); });
    return s;
  }, [pairs]);

  const { working, idle } = React.useMemo(() => {
    const needle = q.trim().toLowerCase();
    const w = [], i = [];
    for (const a of AGENTS) {
      if (needle && !a.name?.toLowerCase().includes(needle)) continue;
      if (inPair.has(a.id)) continue;                 // rendered in Conversations
      const act = activity[a.id];
      const live = nlLiveSec(act);
      if (live != null && live <= NL_ACTIVE_SEC) w.push(a);
      else if (!activeOnly) i.push(a);
    }
    // Most recently active first, so the busiest agent is always top-left.
    // Sorted on liveness, not the headline age, for the same reason the dot is.
    const byAge = (x, y) => (nlLiveSec(activity[x.id]) ?? 1e9) - (nlLiveSec(activity[y.id]) ?? 1e9);
    w.sort(byAge);
    i.sort(byAge);
    return { working: w, idle: i };
  }, [AGENTS, activity, inPair, activeOnly, q]);

  const selected = selectedId ? byId[selectedId] : null;
  const cell = size + 56;

  return (
    // Natural document flow, NOT height:100%. SubTabs renders its active tab
    // into a bare fragment with no height constraint, so a percentage height
    // here collapses to zero and takes the inner scroller with it. The floor
    // grows, the page scrolls, and the detail panel sticks instead.
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      <div style={{ flex: 1, minWidth: 0 }}>

        {/* toolbar */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
          <input
            value={q} onChange={e => setQ(e.target.value)} placeholder="filter agents…"
            style={{
              background: 'var(--bg-soft)', border: '1px solid var(--line-soft)', borderRadius: 6,
              padding: '4px 8px', fontSize: 11, color: 'var(--fg)', width: 150,
            }}
          />
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 10, color: 'var(--muted)' }}>
            <input type="checkbox" checked={activeOnly} onChange={e => setActiveOnly(e.target.checked)} />
            active only
          </label>
          <div style={{ display: 'flex', gap: 2, marginLeft: 'auto' }}>
            {Object.keys(NL_ZOOM).map(k => (
              <button key={k} className="btn" onClick={() => setZoom(k)}
                style={{
                  fontSize: 10, padding: '2px 8px', textTransform: 'uppercase',
                  borderColor: zoom === k ? 'var(--accent)' : undefined,
                  color: zoom === k ? 'var(--accent)' : undefined,
                }}>{k}</button>
            ))}
          </div>
          <span className="mono" style={{ fontSize: 9, color: 'var(--muted)' }}>
            {working.length} working · {pairs.length} talking · {AGENTS.length} total
          </span>
        </div>

        {/* Legend. The class colours carry the meaning now, so leaving them
            unlabelled would make them decoration — which is the exact failure
            the fake thought bubbles were. */}
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
          {Object.entries(NL_KIND).map(([k, v]) => (
            <span key={k} className="mono" style={{ fontSize: 9, color: v.color }}>
              {v.icon} {v.word}
            </span>
          ))}
        </div>

        {err && (
          <div style={{
            fontSize: 10, color: '#ffb86b', border: '1px solid var(--line-soft)',
            borderRadius: 6, padding: '6px 9px', marginBottom: 8,
          }}>
            activity feed unavailable — {err}. Showing the roster without activity.
          </div>
        )}

        <div>
          {pairs.length > 0 && (
            <NLSection title="Conversations" count={pairs.length} min={cell * 2 + 40}
              hint="sharing space because they actually messaged each other">
              {pairs.map((p, i) => (
                <NLPairCell key={`${p.fromId}-${p.toId}-${i}`} pair={p} byId={byId}
                  activity={activity} size={size} selectedId={selectedId} onSelect={setSelectedId} />
              ))}
            </NLSection>
          )}

          <NLSection title="Working" count={working.length} min={cell}
            hint={`attributed activity in the last ${Math.round(NL_ACTIVE_SEC / 60)} min`}>
            {working.map(a => (
              <NLDesk key={a.id} agent={a} act={activity[a.id]} size={size}
                selected={a.id === selectedId} onSelect={setSelectedId} />
            ))}
          </NLSection>

          {working.length === 0 && pairs.length === 0 && (
            <div style={{ fontSize: 10, color: 'var(--muted)', padding: '4px 0 12px' }}>
              Nobody is working right now. That is a real reading, not an empty state —
              only agents that logged attributable activity appear here.
            </div>
          )}

          {!activeOnly && (
            <NLSection title="Idle" count={idle.length} min={cell}
              hint="at their own desk, no recent attributed activity">
              {idle.map(a => (
                <NLDesk key={a.id} agent={a} act={activity[a.id]} size={size}
                  selected={a.id === selectedId} onSelect={setSelectedId} />
              ))}
            </NLSection>
          )}
        </div>
      </div>

      {/* Sticky rather than full-height: see the layout note on the root. */}
      <div style={{
        width: 250, flexShrink: 0, borderLeft: '1px solid var(--line-soft)',
        position: 'sticky', top: 8, maxHeight: 'calc(100vh - 150px)', overflowY: 'auto',
      }}>
        <NLDetail agent={selected} act={selected ? activity[selected.id] : null}
          onClose={() => setSelectedId(null)} />
      </div>
    </div>
  );
};

window.NeuroLab = NeuroLab;
