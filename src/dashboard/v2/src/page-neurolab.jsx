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

/*
 * Is this agent working? Read the SERVER'S answer; do not re-derive one.
 *
 * Event recency alone was the whole bug, and it fails in both directions:
 *   - FALSE IDLE: an agent inside a long bash/ssh/render call logs nothing for
 *     minutes, crosses NL_ACTIVE_SEC and drops to Idle while genuinely
 *     working. That is the "stuck / does not move to where it needs to be"
 *     symptom.
 *   - FALSE BUSY: an agent that finished four minutes ago still renders as
 *     Working, with its last action presented as current.
 *
 * The endpoint resolves it against runs.status — an authoritative, reaped fact
 * (heartbeat per tick, startStaleRunSweeper flips silent runs to 'dropped') —
 * UNIONed with event recency, because 86% of some agents' events carry no
 * run_id and run-only liveness would peg those agents idle forever.
 * Re-deriving it here would reintroduce exactly the drift the server field
 * exists to remove.
 *
 * Falls back to recency only when the field is absent, so an older payload
 * degrades to the previous behaviour instead of reading everyone as idle.
 */
function nlWorking(act, activeSec = NL_ACTIVE_SEC) {
  if (!act) return false;
  if (typeof act.working === 'boolean') return act.working;
  const live = nlLiveSec(act);
  return live != null && live <= activeSec;
}

/** Count of live concurrent runs. 0 when the payload predates lanes. */
function nlLiveRuns(act) {
  return act?.liveRunCount ?? 0;
}

/**
 * Concurrent lanes for an agent, live-first (the server sorts them).
 *
 * An agent is not doing one thing at a time: measured over 7 days Oracle peaks
 * at 10 simultaneous runs across 6 sessions. Synthesises a single lane from the
 * headline when the payload predates this field, so an old server degrades to
 * one lane rather than rendering nothing.
 */
function nlLanes(act) {
  if (!act) return [];
  if (Array.isArray(act.lanes) && act.lanes.length) return act.lanes;
  if (!act.action) return [];
  return [{
    runId: act.runId ?? null, origin: null, sessionId: null, status: null,
    live: false, ageSec: null, headline: act, recent: act.recent || [],
  }];
}

/**
 * The step this agent has a tool mid-execution on, if any.
 *
 * The strongest "what is it doing" signal available, and the one that closes
 * the last stuck case. `startRunStep` writes status='running' BEFORE the tool
 * runs, so a long call is visible in the database for its whole duration —
 * measured over 24h, 131 steps ran >5s and 50 ran >30s with a 919s maximum.
 * Nothing read that until now, which is why a live run could render the dead
 * bubble "run is live and has not logged a step yet" while an ssh_run was 40s
 * deep.
 *
 * Absent on an older payload, in which case the UI falls back to the hive
 * headline exactly as before rather than rendering nothing.
 */
function nlInFlight(act) {
  return act?.inFlight ?? null;
}

/** Traced tool executions for a lane, newest-first. [] on an older payload. */
function nlSteps(lane) {
  return Array.isArray(lane?.steps) ? lane.steps : [];
}

/*
 * Step outcome colours. The hive feed flattens every outcome into one
 * undifferentiated "executing" — 216 error and 121 blocked rows all-time were
 * indistinguishable from success there. Separating them is most of the value
 * of reading the tracer at all.
 */
const NL_STEP_STATUS = {
  running:      { color: '#ffd166', glyph: '◌', word: 'running' },
  success:      { color: '#8ee87a', glyph: '✓', word: 'ok' },
  error:        { color: '#ff6b6b', glyph: '✗', word: 'error' },
  blocked:      { color: '#ff9a6f', glyph: '⊘', word: 'blocked' },
  rate_limited: { color: '#ffb86b', glyph: '⏳', word: 'throttled' },
};

function nlStepStatus(status) {
  return NL_STEP_STATUS[status] || { color: 'var(--muted)', glyph: '·', word: status || '?' };
}

/** Wall time for a step. In-flight shows elapsed-so-far, which is the point. */
function nlStepTime(step) {
  if (step.inFlight) return `${nlAgo(step.elapsedSec)} so far`;
  if (step.durationMs == null) return '—';
  return step.durationMs < 1000
    ? `${step.durationMs}ms`
    : `${(step.durationMs / 1000).toFixed(step.durationMs < 10000 ? 1 : 0)}s`;
}

/** Which conversation a lane belongs to, in a few readable characters. */
function nlLaneName(lane) {
  const origin = lane.origin || 'unscoped';
  const tag = lane.sessionId ? lane.sessionId.slice(0, 6)
    : lane.runId ? lane.runId.slice(0, 6)
    : 'no run id';
  return `${origin} · ${tag}`;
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

// `showActivity=false` suppresses the activity TEXT block only — the portrait,
// liveness dot and parallel-run badge stay. Those are agent-level facts that
// read as agent-level ("this face is alive"), whereas the text block reads as
// a claim about whatever frame it is rendered inside. In a per-conversation
// cell that claim is false: one agent messaging three peers rendered the same
// bubble three times, implying one tool call was sent to all three. The dot
// keeps its own in-flight tooltip, so the live tool is still nameable on hover.
const NLDesk = ({ agent, act, size, selected, onSelect, activeSec, showActivity = true, titleOverride = null }) => {
  const accent = nlAccent(agent.id);
  const active = nlWorking(act, activeSec);
  const kind = act ? nlKind(act.kind) : null;
  const liveRuns = nlLiveRuns(act);
  // A finished action must not masquerade as a current one. The server flags it
  // because an unlabelled stale bubble frozen mid-action is precisely what
  // "stuck" looks like to a human reading the floor.
  const stale = !!act?.stale;
  // A tool mid-execution. When present this desk is showing something HAPPENING
  // rather than something finished, and the distinction is the whole difference
  // between a floor that reads as live and one that reads as a changelog.
  const inFlight = nlInFlight(act);

  return (
    <div
      onClick={() => onSelect(agent.id)}
      // An agent-global tooltip inside a per-conversation cell is the same
      // misattribution as the bubble, just on hover — so it is overridden
      // rather than left as the one surviving path to the wrong claim.
      title={titleOverride ?? (act
        ? `${agent.name} — ${stale ? 'last did' : kind.word}: ${act.label}` +
          `${act.detail ? ` — ${act.detail}` : ''}` +
          `${liveRuns > 1 ? `\n${liveRuns} runs in parallel` : ''}`
        : `${agent.name} — idle`)}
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
          <span
            title={inFlight ? `${inFlight.tool} — running ${nlAgo(inFlight.elapsedSec)}` : kind.word}
            className={inFlight ? 'pulse' : undefined}
            style={{
              position: 'absolute', right: 1, bottom: 1, width: 10, height: 10,
              borderRadius: '50%',
              background: inFlight ? NL_STEP_STATUS.running.color : kind.color,
              border: '2px solid var(--bg)',
            }}
          />
        )}
        {/* Parallel-run count. An agent running N conversations at once used to
            render as one indistinguishable desk; the badge is the only thing on
            the floor that says there is more here than one line of work. */}
        {liveRuns > 1 && (
          <span title={`${liveRuns} runs in parallel`} style={{
            position: 'absolute', left: 1, top: 1, minWidth: 14, height: 14,
            padding: '0 3px', borderRadius: 7, background: 'var(--bg)',
            border: `1px solid ${accent}`, color: accent,
            fontSize: 9, lineHeight: '13px', textAlign: 'center', fontWeight: 600,
          }}>{liveRuns}</span>
        )}
      </div>

      <div style={{
        fontSize: 10, maxWidth: size + 22, textAlign: 'center',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: active ? 'var(--fg)' : 'var(--muted)',
      }}>{agent.name}</div>

      {/* The thought. Real activity or nothing — never filler. Omitted
          entirely in a per-conversation cell, where the cell body carries the
          message instead and this would contradict it. */}
      {!showActivity ? null : act ? (
        <div style={{ maxWidth: size + 46, textAlign: 'center', opacity: stale ? 0.55 : 1 }}>
          <div className="mono" style={{
            fontSize: 9,
            color: stale ? 'var(--muted)' : inFlight ? NL_STEP_STATUS.running.color : kind.color,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>
            {stale ? '✓' : inFlight ? NL_STEP_STATUS.running.glyph : kind.icon} {act.label}
          </div>
          {act.detail && (
            <div className="mono" style={{
              fontSize: 8, color: 'var(--muted)', lineHeight: 1.3, marginTop: 1,
              display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}>{act.detail}</div>
          )}
          {/* "running 4m" and "4m ago" mean opposite things. An in-flight step
              is counting UP from dispatch, not sitting N minutes in the past,
              and labelling it with "ago" is what made long calls read as
              abandoned work. */}
          <div style={{
            fontSize: 8, marginTop: 1, opacity: inFlight ? 0.95 : 0.7,
            color: inFlight ? NL_STEP_STATUS.running.color : 'var(--muted)',
          }}>
            {inFlight ? `running · ${nlAgo(inFlight.elapsedSec)}`
              : stale ? `last · ${nlAgo(act.ageSec)} ago`
              : `${nlAgo(act.ageSec)} ago`}
          </div>
        </div>
      ) : (
        <div style={{ fontSize: 8, color: 'var(--muted)', opacity: 0.45 }}>idle</div>
      )}
    </div>
  );
};

// ── shared space: two agents with evidence they are actually together ──────

/**
 * One exchange. The cell's subject is the MESSAGE, so the message is what it
 * renders — not either agent's current activity.
 *
 * Both desks pass showActivity={false}. The previous version rendered each
 * agent's agent-global activity headline here, so an agent that messaged three
 * peers produced three cells carrying an identical bubble, reading as "this
 * one tool call went to all three". The message text is the only fact that is
 * actually per-conversation, and it is distinct by construction.
 */
const NLPairCell = ({ pair, byId, activity, size, selectedId, onSelect, activeSec }) => {
  const from = byId[pair.fromId];
  const to = byId[pair.toId];
  if (!from || !to) return null;
  const accent = nlAccent(pair.fromId);
  // A reply and a failure are DIFFERENT facts and the server now serves them in
  // different fields. They used to share one column, so "Claude CLI returned
  // 429 (rate limit)" rendered in the same style as something an agent said.
  const replied = !!pair.response;
  const failed = !!pair.error;
  // Age is server-computed. Parsing pair.at here would read a SQLite
  // 'YYYY-MM-DD HH:MM:SS' (UTC, no zone marker) as LOCAL time in every engine,
  // silently shifting every conversation by the host's offset.
  const ageSec = typeof pair.ageSec === 'number' ? pair.ageSec : null;

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px',
      border: `1px solid ${accent}44`, borderRadius: 12,
      background: `linear-gradient(135deg, ${accent}10, transparent)`,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <NLDesk agent={from} act={activity[from.id]} size={size} showActivity={false}
          titleOverride={`${from.name} → ${to.name}\n${pair.content || '(no content)'}`}
          selected={from.id === selectedId} onSelect={onSelect} activeSec={activeSec} />
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          <span style={{ color: accent, fontSize: 13 }}>→</span>
          <span className="mono" style={{
            fontSize: 8, color: failed ? NL_STEP_STATUS.error.color : 'var(--muted)',
          }}>{pair.status}</span>
          {ageSec != null && (
            <span style={{ fontSize: 8, color: 'var(--muted)', opacity: 0.7 }}>{nlAgo(ageSec)} ago</span>
          )}
        </div>
        <NLDesk agent={to} act={activity[to.id]} size={size} showActivity={false}
          titleOverride={replied
            ? `${to.name} replied\n${pair.response}`
            : failed
              ? `${to.name} — delivery failed\n${pair.error}`
              : `${to.name} — ${pair.status}, no reply yet`}
          selected={to.id === selectedId} onSelect={onSelect} activeSec={activeSec} />
      </div>

      {/* The exchange itself. Clamped, because the mean message is ~1.6k chars
          and this is a floor tile, not a transcript — the detail panel and the
          Timeline carry the full text. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
        <div className="mono" title={pair.content} style={{
          fontSize: 9, color: accent, lineHeight: 1.35, minWidth: 0,
          display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
        }}>→ {pair.content || '(no content)'}</div>
        {/* Three distinct outcomes, three distinct renderings. An unanswered
            message says so — rendering nothing would make "awaiting a reply"
            indistinguishable from "replied with nothing". And a FAILURE is not
            a reply: the text is an infrastructure string the peer never wrote,
            so it gets the error glyph and colour rather than being dressed as
            speech. */}
        {replied ? (
          <div className="mono" title={pair.response} style={{
            fontSize: 9, color: 'var(--muted)', lineHeight: 1.35, minWidth: 0,
            display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
          }}>← {pair.response}</div>
        ) : failed ? (
          <div className="mono" title={pair.error} style={{
            fontSize: 9, color: NL_STEP_STATUS.error.color, lineHeight: 1.35, minWidth: 0,
            display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
          }}>{NL_STEP_STATUS.error.glyph} {pair.error}</div>
        ) : (
          <div style={{ fontSize: 8, color: 'var(--muted)', opacity: 0.6 }}>← no reply yet</div>
        )}
      </div>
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

const NLDetail = ({ agent, act, onClose, activeSec }) => {
  if (!agent) {
    return (
      <div style={{ padding: 14, fontSize: 11, color: 'var(--muted)' }}>
        Select an agent to see what it is doing.
      </div>
    );
  }
  const accent = nlAccent(agent.id);
  const lanes = nlLanes(act);
  const liveRuns = nlLiveRuns(act);
  return (
    <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <NLPortrait agent={agent} size={48} active={nlWorking(act, activeSec)} accent={accent} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 13, color: accent, overflow: 'hidden', textOverflow: 'ellipsis' }}>{agent.name}</div>
          <div className="mono" style={{ fontSize: 9, color: 'var(--muted)' }}>{agent.role} · {agent.model}</div>
          {liveRuns > 1 && (
            <div className="mono" style={{ fontSize: 9, color: accent, marginTop: 2 }}>
              {liveRuns} runs in parallel
            </div>
          )}
        </div>
        <button className="btn" style={{ fontSize: 10, padding: '2px 7px' }} onClick={onClose}>✕</button>
      </div>

      {/* One block PER LANE. The previous panel showed a single "current
          activity" plus one merged stream, so an agent running N conversations
          at once rendered as one agent doing a baffling interleaved sequence.
          Each lane is a separate line of work with its own headline and its
          own stream — which is what makes the parallelism readable instead of
          merely present in the data. */}
      {lanes.length === 0 ? (
        <div style={{ fontSize: 10, color: 'var(--muted)' }}>
          No attributed activity in the window. Idle, or working through a path that does not log to the hive.
        </div>
      ) : lanes.map((lane, li) => {
        const head = lane.headline;
        const k = head ? nlKind(head.kind) : null;
        return (
          <div key={lane.runId || `unscoped-${li}`} style={{
            borderLeft: `2px solid ${lane.live ? accent : 'var(--border)'}`,
            paddingLeft: 8, opacity: lane.live ? 1 : 0.72,
          }}>
            <div style={{
              display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 4,
              fontSize: 9, textTransform: 'uppercase', letterSpacing: 0.6,
              color: lane.live ? accent : 'var(--muted)',
            }}>
              <span>{lanes.length > 1 ? `Lane ${li + 1}` : 'Current activity'}</span>
              <span className="mono" style={{ textTransform: 'none', letterSpacing: 0, color: 'var(--muted)' }}>
                {nlLaneName(lane)}
                {lane.status ? ` · ${lane.status}` : ''}
                {lane.ageSec != null ? ` · ${nlAgo(lane.ageSec)} in` : ''}
              </span>
            </div>

            {head ? (
              <div style={{ fontSize: 10, lineHeight: 1.5 }}>
                <div className="mono" style={{ color: k.color }}>
                  {k.icon} {k.word} · {head.label}
                </div>
                {head.detail && (
                  <div className="mono" style={{ color: 'var(--fg)', opacity: 0.85, wordBreak: 'break-word', marginTop: 3 }}>
                    {head.detail}
                  </div>
                )}
                <div style={{ color: 'var(--muted)', marginTop: 4 }}>
                  {head.action} · {nlAgo(head.ageSec)} ago
                </div>
              </div>
            ) : (
              /* Genuinely nothing: no hive row AND no traced step. Before the
                 tracer was wired this message also appeared whenever a tool was
                 simply mid-execution, which was the common case on any call
                 over a few seconds — the run was logging fine, we were reading
                 the wrong table. Now it means what it says. */
              <div style={{ fontSize: 10, color: 'var(--muted)' }}>
                Run is live and has not dispatched a tool yet.
              </div>
            )}

            {/* ── traced execution ────────────────────────────────────────────
                The high-fidelity half. Same events as `recent` above where they
                overlap, but with the three things the hive row structurally
                cannot carry: real wall time, the actual outcome, and dispatch
                order. Kept as its own block rather than merged into the event
                stream — ~630 events/day appear in BOTH tables, so merging would
                double-count them. */}
            {nlSteps(lane).length > 0 && (
              <div style={{ marginTop: 8 }}>
                <div style={{
                  fontSize: 8, textTransform: 'uppercase', letterSpacing: 0.6,
                  color: 'var(--muted)', marginBottom: 4,
                }}>
                  Traced execution · {nlSteps(lane).length} step{nlSteps(lane).length === 1 ? '' : 's'}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  {nlSteps(lane).map((s, i) => {
                    const st = nlStepStatus(s.status);
                    return (
                      <div
                        key={`${s.seq}-${i}`}
                        className={s.inFlight ? 'pulse' : undefined}
                        style={{
                          display: 'flex', gap: 6, alignItems: 'baseline',
                          fontSize: 10, lineHeight: 1.4, padding: '2px 5px',
                          borderRadius: 3, borderLeft: `2px solid ${st.color}`,
                          background: s.inFlight ? `${NL_STEP_STATUS.running.color}14` : 'transparent',
                        }}
                      >
                        <span className="mono" style={{ color: st.color, flexShrink: 0 }}>{st.glyph}</span>
                        {/* seq is per-run dispatch order, so a turn reads as a
                            sequence instead of being guessed from timestamps. */}
                        {s.seq > 0 && (
                          <span className="mono" style={{ color: 'var(--muted)', opacity: 0.6, flexShrink: 0 }}>
                            #{s.seq}
                          </span>
                        )}
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <span className="mono" style={{ color: st.color }}>{s.tool}</span>
                          {s.attempts > 1 && (
                            <span className="mono" style={{ color: NL_STEP_STATUS.rate_limited.color, opacity: 0.9 }}>
                              {' '}×{s.attempts}
                            </span>
                          )}
                          {s.error && (
                            <span className="mono" style={{ color: NL_STEP_STATUS.error.color, wordBreak: 'break-word' }}>
                              {' '}— {s.error}
                            </span>
                          )}
                        </div>
                        <span className="mono" style={{
                          color: s.inFlight ? NL_STEP_STATUS.running.color : 'var(--muted)',
                          opacity: s.inFlight ? 1 : 0.7, flexShrink: 0,
                        }}>{nlStepTime(s)}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {lane.recent?.length > 1 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 }}>
                {lane.recent.map((e, i) => {
                  const ek = nlKind(e.kind);
                  return (
                    <div key={`${e.at}-${i}`} style={{
                      display: 'flex', gap: 6, fontSize: 10, lineHeight: 1.45,
                      paddingLeft: 7, borderLeft: `2px solid ${ek.color}`,
                    }}>
                      <span className="mono" style={{ color: ek.color, flexShrink: 0 }}>{ek.icon}</span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <span className="mono" style={{ color: ek.color }}>{e.label}</span>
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
            )}
          </div>
        );
      })}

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

/**
 * @param onInspectAgent optional. Called with an agent's NAME when its desk is
 *   selected, so a parent can hand the same agent to the chronological view.
 *   The floor answers "who and what"; the timeline answers "when and in what
 *   order" — they are two lenses on one dataset, and the handoff is what makes
 *   them one feature rather than two tabs that happen to be adjacent.
 */
const NeuroLab = ({ onInspectAgent } = {}) => {
  const { AGENTS = [] } = window.NC_DATA;

  const [data, setData] = React.useState({ activity: {}, pairs: [], windowSec: 900 });
  const [err, setErr] = React.useState(null);
  const [zoom, setZoom] = React.useState('m');
  const [selectedId, setSelectedId] = React.useState(null);
  const [activeOnly, setActiveOnly] = React.useState(false);

  // Selecting a desk both opens the detail panel AND publishes the agent to the
  // parent. Toggling off must NOT publish a name, or the timeline would stay
  // filtered to an agent the floor no longer has selected.
  const byIdRef = React.useRef({});
  const selectAgent = React.useCallback((id) => {
    setSelectedId((prev) => {
      const next = prev === id ? null : id;
      if (onInspectAgent) onInspectAgent(next ? (byIdRef.current[next]?.name ?? null) : null);
      return next;
    });
  }, [onInspectAgent]);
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
  // Served by the endpoint so the client cannot drift from the threshold the
  // server actually used for `working`. Falls back for older payloads.
  const activeSec = data.activeSec ?? NL_ACTIVE_SEC;
  const byId = React.useMemo(() => Object.fromEntries(AGENTS.map(a => [a.id, a])), [AGENTS]);
  React.useEffect(() => { byIdRef.current = byId; }, [byId]);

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
      // Placement reads the server's `working` fact, not event recency. An
      // agent inside a long silent tool call is working and must stay in the
      // Working section; one that finished minutes ago must leave it. Deciding
      // here from ageSec is what made agents stick in the wrong place.
      if (nlWorking(activity[a.id], activeSec)) w.push(a);
      else if (!activeOnly) i.push(a);
    }
    // Most parallel runs first, then most recently active, so the agent with
    // the most going on is always top-left.
    const rank = (x, y) => {
      const d = nlLiveRuns(activity[y.id]) - nlLiveRuns(activity[x.id]);
      if (d) return d;
      return (nlLiveSec(activity[x.id]) ?? 1e9) - (nlLiveSec(activity[y.id]) ?? 1e9);
    };
    w.sort(rank);
    i.sort(rank);
    return { working: w, idle: i };
  }, [AGENTS, activity, inPair, activeOnly, q, activeSec]);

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
          {/* In-flight is its OWN state, not a fifth activity class: it is any
              of the above with a tool still executing. Labelled because the
              pulse and the amber would otherwise be unexplained decoration. */}
          <span className="mono" style={{ fontSize: 9, color: NL_STEP_STATUS.running.color }}>
            {NL_STEP_STATUS.running.glyph} tool running now
          </span>
          <span className="mono" style={{ fontSize: 9, color: NL_STEP_STATUS.error.color }}>
            {NL_STEP_STATUS.error.glyph} failed step
          </span>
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
              {/* Keyed on the message row id, not the array index: the list is
                  re-sorted by recency on every 3s poll, so an index key makes
                  React reuse a cell for a DIFFERENT conversation — which is the
                  same misattribution as the bug above, reintroduced by the
                  reconciler. Falls back for payloads served before `id`. */}
              {pairs.map((p, i) => (
                <NLPairCell key={p.id || `${p.fromId}-${p.toId}-${i}`} pair={p} byId={byId}
                  activity={activity} size={size} selectedId={selectedId}
                  onSelect={selectAgent} activeSec={activeSec} />
              ))}
            </NLSection>
          )}

          <NLSection title="Working" count={working.length} min={cell}
            hint={`live runs, or attributed activity in the last ${Math.round(activeSec / 60)} min`}>
            {working.map(a => (
              <NLDesk key={a.id} agent={a} act={activity[a.id]} size={size}
                selected={a.id === selectedId} onSelect={selectAgent} activeSec={activeSec} />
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
              hint="at their own desk: no live run and no recent activity">
              {idle.map(a => (
                <NLDesk key={a.id} agent={a} act={activity[a.id]} size={size}
                  selected={a.id === selectedId} onSelect={selectAgent} activeSec={activeSec} />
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
          onClose={() => { setSelectedId(null); if (onInspectAgent) onInspectAgent(null); }} activeSec={activeSec} />
      </div>
    </div>
  );
};

window.NeuroLab = NeuroLab;
