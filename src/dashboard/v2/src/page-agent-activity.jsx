/* Agent Activity — Mission Control sub-tab merging the spatial floor
 * (NeuroLab) with the chronological event log (Hive Mind).
 *
 * WHY MERGE, AND WHY HERE
 *
 * NeuroLab lived in Studio, which holds seventeen sub-tabs of CREATIVE tools —
 * Canvas, Generate, Video, Music, Gallery, Photopea. It was the only entry in
 * that group that is not a creative tool at all; it is an operations view of
 * the agent fleet, which is what Mission Control already is (Tasks ·
 * Automation · Discipline · Hive Mind).
 *
 * The two views are not redundant and neither replaces the other:
 *
 *   FLOOR     spatial. "Who is working, on what, right now." One desk per
 *             agent, portrait, in-flight tool, parallel lane count. Answers a
 *             question at a glance that a log cannot.
 *   TIMELINE  chronological. "When, in what order, and what came before."
 *             Carries event classes the floor does not surface at all, plus
 *             the per-run Traces drill-down.
 *
 * They share one dataset and now share one selection: picking a desk on the
 * floor hands that agent to the timeline, which is what makes this one feature
 * instead of two adjacent tabs.
 *
 * LAYOUT NOTE: `SubTabs` renders its active child into a bare fragment with no
 * height, so a `height:100%` root here would collapse and any inner scroller
 * would have nothing to scroll. Natural document flow only.
 */
import './page-neurolab.jsx';
import './page-hivemind.jsx';

const AA_VIEWS = [
  { id: 'floor',    label: 'Floor',    hint: 'who is working, and on what, right now' },
  { id: 'timeline', label: 'Timeline', hint: 'when it happened, and in what order' },
];

const AgentActivity = () => {
  const [view, setView] = React.useState('floor');
  /* Agent NAME, not id — the timeline's filter matches on name, and carrying
     the id would mean resolving the roster twice. Null = no handoff. */
  const [focus, setFocus] = React.useState(null);

  /* Selecting a desk arms the handoff but does NOT auto-switch views. Yanking
     the view out from under a click would fight the user: they clicked a desk
     to read the desk. The affordance below is offered instead, so crossing
     over stays their decision. */
  const onInspectAgent = React.useCallback((name) => setFocus(name || null), []);

  const active = AA_VIEWS.find((v) => v.id === view) ?? AA_VIEWS[0];

  return (
    <div>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8,
        flexWrap: 'wrap', marginBottom: 12,
      }}>
        {AA_VIEWS.map((v) => (
          <button
            key={v.id}
            className={`nc-btn${view === v.id ? ' primary' : ''}`}
            onClick={() => setView(v.id)}
            title={v.hint}
            style={{ textTransform: 'uppercase', fontSize: 11 }}
          >{v.label}</button>
        ))}

        <span className="mono muted" style={{ fontSize: 9 }}>{active.hint}</span>

        <span style={{ flex: 1 }} />

        {/* The cross-view handoff, only when there is something to hand over. */}
        {focus && (
          <>
            <span className="mono" style={{ fontSize: 9, color: 'var(--accent-2)' }}>
              @{focus}
            </span>
            <button
              className="nc-btn"
              style={{ fontSize: 10 }}
              onClick={() => setView(view === 'floor' ? 'timeline' : 'floor')}
            >
              {view === 'floor' ? 'See its timeline' : 'Back to the floor'}
            </button>
            <button
              className="nc-btn"
              style={{ fontSize: 10 }}
              onClick={() => setFocus(null)}
              title="Clear the agent handoff"
            >✕</button>
          </>
        )}
      </div>

      {/* Only the active view mounts. NeuroLab polls its endpoint on a 5s
          interval, so keeping it alive behind a hidden div would poll forever
          for a view nobody is looking at. The state worth preserving across
          the toggle (`focus`) lives here, not in either child. */}
      {view === 'floor'
        ? <NeuroLab onInspectAgent={onInspectAgent} />
        : <HiveMind agentFocus={focus} />}
    </div>
  );
};

window.AgentActivity = AgentActivity;
