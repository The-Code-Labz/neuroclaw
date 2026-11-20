/* Overview page — "Headquarters"
 * Real, clickable numbers; what needs attention leads the page; core status
 * is a one-line strip instead of a hero nobody needed. Layout: Status strip
 * → Needs attention → Metrics → Activity/Health → Providers/Hive → Roster.
 */

const Overview = () => {
  const { AGENTS, HIVE_EVENTS, ANALYTICS, DREAM, CORE } = window.NC_DATA;
  const [waking, setWaking] = React.useState(false);
  const [wakeMsg, setWakeMsg] = React.useState('');

  // "checked Xs ago" goes stale the instant the clock ticks past it — without
  // a local re-render timer it would silently lie between data refreshes,
  // which is the exact "system health is inaccurate" complaint this page
  // existed to fix. 5s is plenty — core status itself only refreshes every 15s.
  const [, tick] = React.useReducer(x => x + 1, 0);
  React.useEffect(() => {
    const t = setInterval(tick, 5000);
    return () => clearInterval(t);
  }, []);

  const sparkline = ANALYTICS.msgs;
  const sparkBuckets = ANALYTICS.msgsBuckets || [];
  const max = Math.max(1, ...sparkline);
  const core = CORE || {};
  const coreChecks = core.checks || {};
  const coreState = core.state || 'booting';

  const stateTone = (state) => ({
    awake: 'var(--accent-2)',
    online: 'var(--accent-2)',
    degraded: 'var(--amber)',
    booting: 'var(--accent)',
    offline: 'var(--danger)',
  }[state] || 'var(--text-soft)');
  const checkDotClass = (state) => ({ ok: 'green', warn: 'amber', fail: 'red', off: 'muted' }[state] || 'muted');
  const checkLevel = (state) => ({ ok: 0.92, warn: 0.6, off: 0.32, fail: 0.04 }[state] ?? 0.04);

  const goto = (hash) => { window.location.hash = hash; };
  const gotoKey = (hash) => (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); goto(hash); } };

  const ago = (iso) => {
    if (!iso) return '—';
    const sec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (sec < 5) return 'just now';
    if (sec < 60) return `${sec}s ago`;
    const min = Math.round(sec / 60);
    if (min < 60) return `${min}m ago`;
    return `${Math.round(min / 60)}h ago`;
  };

  const wakeCore = async () => {
    setWaking(true);
    setWakeMsg('running diagnostics...');
    try {
      const result = await window.NC_API.post('/api/core/wake', undefined, 60000);
      if (result?.core) window.NC_DATA.CORE = result.core;
      setWakeMsg(result?.ok ? 'diagnostics complete' : 'diagnostics completed with warnings');
      await window.NC_LIVE.refresh();
    } catch (err) {
      setWakeMsg(err.message || String(err));
    } finally {
      setWaking(false);
    }
  };

  const a   = AGENTS || [];
  const ts  = window.NC_DATA.TASKS || [];
  const ss  = window.NC_DATA.SESSIONS || [];
  const ms  = window.NC_DATA.MEMORIES || [];
  const memStats = window.NC_DATA.MEM_STATS || {};
  const an  = window.NC_DATA.ANALYTICS || {};
  const mcp = window.NC_DATA.MCP_SERVERS || [];
  const status = window.NC_DATA.STATUS || {};
  const idle = a.filter(x => x.status === 'idle').length;
  const busy = a.filter(x => x.status === 'busy').length;
  const temp = a.filter(x => x.temp).length;

  // mapTask() folds every raw status outside todo/doing/review/done into
  // 'todo' (see live-data.jsx) — so blocked/failed tasks were invisibly
  // inflating "pending", with no way to tell backlog from something actually
  // stuck. Read the raw status back off _raw for anything attention-worthy.
  const rawStatus = (t) => t._raw?.status || t.status;
  const openTasks = ts.filter(t => ['todo', 'doing', 'review'].includes(rawStatus(t)));
  const urgentTasks = ts.filter(t => ['blocked', 'failed'].includes(rawStatus(t)));
  const todo = openTasks.length;
  const memWritesToday = memStats.lastDay ?? 0;
  const totalMemories = memStats.total ?? ms.length;
  const onlineMcp = mcp.filter(m => m.status === 'online' || m.status === 'ready').length;
  const c429 = an.c429 ?? 0;

  // STATUS.sessions is a real SELECT COUNT(*); SESSIONS is just the first-100
  // preview list kept in memory for the Chat rail. The stat used to render
  // ss.length, which is why it was permanently stuck at 100.
  const sessionCount = status.sessions ?? core.actions?.activeSessions ?? ss.length;

  const analystAlerts = (window.NC_DATA.ANALYST_ALERTS || []).filter(x => !x.dismissed_at);
  const sevTone = (s) => s === 'critical' ? 'red' : s === 'warn' ? 'amber' : 'cyan';
  const attentionCount = analystAlerts.length + urgentTasks.length;
  const worstTone = analystAlerts.some(x => x.severity === 'critical') || urgentTasks.some(t => rawStatus(t) === 'failed')
    ? 'red'
    : attentionCount > 0 ? 'amber' : 'green';

  // Core subsystem chips — only wired to a destination page when one actually
  // exists for that check. Router has no dedicated screen, so it stays a
  // plain (non-clickable) readout rather than faking a link.
  const subsystems = [
    ['router',    coreChecks.router,     null],
    ['providers', coreChecks.providers,  'connect'],
    ['agents',    coreChecks.agents,     'agents'],
    ['memory',    coreChecks.memory,     'memory'],
    ['tools',     coreChecks.mcp,        'mcp'],
    ['daemons',   coreChecks.background, 'sentinel'],
  ];

  return (
    <div>
      <PageHeader
        title="Overview"
        subtitle="// headquarters · what needs attention · real numbers"
        right={<button className="nc-btn" onClick={() => window.NC_LIVE.refresh()}><Icon name="refresh" size={12}/> Refresh</button>}
      />

      {/* ── Signal-path signature: one trace, cyan at rest, lights amber/red
             only when the attention panel below actually has something. ── */}
      <div className="ov-signal-wrap">
      <div className="ov-strip">
        <span className="ov-signal-trace" aria-hidden="true" style={{
          '--trace-c': worstTone === 'red' ? 'var(--danger)' : worstTone === 'amber' ? 'var(--amber)' : 'var(--accent)',
          '--trace-o': worstTone === 'green' ? 0.12 : 0.6,
        }} />
        <div className="ov-strip__state">
          <span className={`dot ${checkDotClass(coreState === 'awake' || coreState === 'online' ? 'ok' : coreState === 'degraded' ? 'warn' : coreState === 'offline' ? 'fail' : 'off')}`} />
          <span style={{ color: stateTone(coreState) }}>{coreState}</span>
        </div>
        <div className="ov-strip__meta">
          <span className="mono">health {Number(core.score || 0).toFixed(2)}</span>
          <span className="mono">checked {ago(core.checkedAt)}</span>
        </div>
        <div className="ov-strip__subsystems">
          {subsystems.map(([k, check, page]) => {
            const dot = <span className={`dot ${checkDotClass(check?.state)}`} />;
            return page ? (
              <button key={k} className="ov-subsystem" title={check?.detail || ''} onClick={() => goto(page)}>
                {dot}<span className="mono">{k}</span>
              </button>
            ) : (
              <div key={k} className="ov-subsystem" title={check?.detail || ''}>
                {dot}<span className="mono">{k}</span>
              </div>
            );
          })}
        </div>
        <button className="nc-btn ghost" style={{ fontSize: 10, padding: '4px 10px' }} onClick={wakeCore} disabled={waking}>
          <Icon name="bolt" size={11}/> {waking ? 'Running…' : 'Run diagnostics'}
        </button>
        {wakeMsg && (
          <div className={`ov-whisper ${wakeMsg.includes('failed') ? 'is-error' : ''}`}>{wakeMsg}</div>
        )}
      </div>

      {/* ── Needs attention — leads the page. Alerts + tasks actually stuck,
             not the normal backlog. Collapses to one line when clean. ── */}
      <div className="ov-attention">
        {attentionCount === 0 ? (
          <div className="ov-attention--clear">
            <span className="dot green" />
            <span className="mono muted" style={{ fontSize: 11 }}>// all clear — no alerts, nothing blocked or failed</span>
          </div>
        ) : (
          <div className="ov-block ov-block--flush">
            <div className="ov-block__head" style={{ padding: '12px 18px', borderBottom: '1px solid var(--line-soft)', marginBottom: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className={`dot ${worstTone}`} />
                <div className="ov-block__title">Needs attention · {attentionCount}</div>
              </div>
            </div>
            {analystAlerts.slice(0, 3).map((al) => (
              <div key={al.id} className="ov-attention-row" role="button" tabIndex={0}
                   onClick={() => goto('sentinel')} onKeyDown={gotoKey('sentinel')}>
                <span className={`dot ${sevTone(al.severity)}`} style={{ marginTop: 4, flexShrink: 0 }} />
                <div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 3 }}>
                    <span className={`tag ${sevTone(al.severity)}`} style={{ fontSize: 9 }}>{al.type}</span>
                    <span className="mono muted" style={{ fontSize: 10 }}>{al.created_at ? new Date(al.created_at).toLocaleTimeString() : '—'}</span>
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', lineHeight: 1.4 }}>{al.message}</div>
                </div>
              </div>
            ))}
            {urgentTasks.slice(0, 3).map((t) => {
              const failed = rawStatus(t) === 'failed';
              return (
                <div key={t.id} className="ov-attention-row" role="button" tabIndex={0}
                     onClick={() => goto('tasks')} onKeyDown={gotoKey('tasks')}>
                  <span className={`dot ${failed ? 'red' : 'amber'}`} style={{ marginTop: 4, flexShrink: 0 }} />
                  <div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 3 }}>
                      <span className={`tag ${failed ? 'red' : 'amber'}`} style={{ fontSize: 9 }}>{rawStatus(t).toUpperCase()}</span>
                      <span className="mono muted" style={{ fontSize: 10 }}>{t.agent}</span>
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', lineHeight: 1.4 }}>{t.title}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
      </div>

      {/* ── Metrics strip — borderless, hairline dividers, real counts, clickable ── */}
      <div className="stat-grid" style={{ marginBottom: 24 }}>
        <StatCard label="ACTIVE AGENTS"   value={a.length} sub={`${idle} idle · ${busy} busy${temp ? ` · ${temp} temp` : ''}`} tone="cyan" icon="agents" onClick={() => goto('agents')}/>
        <StatCard label="SESSIONS"        value={sessionCount.toLocaleString()} sub={`${ss.length} loaded`} tone="cyan" icon="sessions" onClick={() => goto('sessions')}/>
        <StatCard label="PENDING TASKS"   value={todo} sub={urgentTasks.length ? `${urgentTasks.length} blocked/failed` : `${ts.length} total`} tone={urgentTasks.length ? 'amber' : 'cyan'} icon="tasks" onClick={() => goto('tasks')}/>
        <StatCard label="MEMORIES"        value={totalMemories.toLocaleString()} sub={`+${memWritesToday} today`} tone="cyan" icon="memory" onClick={() => goto('memory')}/>
        <StatCard label="MCP STATUS"      value={`${onlineMcp} / ${mcp.length}`} sub={mcp.length ? '' : 'none configured'} tone="cyan" icon="mcp" onClick={() => goto('mcp')}/>
        <StatCard label="SPEND (1H)"      value={an.estCostUsd != null ? '$' + an.estCostUsd.toFixed(4) : '—'} sub={`${an.tokens || '0'} tokens · ${c429} 429s`} tone={c429 > 0 ? 'amber' : 'cyan'} icon="vault" onClick={() => goto('usage')}/>
      </div>

      {/* ── Activity + Health ── */}
      <div className="ov-row ov-row--pair">
        <div className="ov-block">
          <div className="ov-block__head">
            <div className="ov-block__title">Agent activity · 24h</div>
            <div className="mono muted" style={{ fontSize: 10 }}>peak {max} msg · click a bar for detail</div>
          </div>
          <div style={{ height: 160, position: 'relative', padding: '10px 4px 4px', display: 'flex', alignItems: 'flex-end', gap: 3, borderRadius: 'var(--radius-inline)', border: '1px solid var(--line-soft)', background: 'var(--surface-1, var(--panel))' }}>
            {sparkline.map((v, i) => {
              const bucket = sparkBuckets[i];
              const label = bucket
                ? `${bucket.date.toLocaleString([], { hour: '2-digit', minute: '2-digit' })} · ${v} msg`
                : `${v} msg`;
              return (
                <div key={i} className="chart-bar chart-bar--clickable" title={label} role="button" tabIndex={0}
                     style={{ height: `${(v / max) * 92}%`, opacity: 0.55 + (i / sparkline.length) * 0.45 }}
                     onClick={() => goto('hivemind')} onKeyDown={gotoKey('hivemind')} />
              );
            })}
            <div style={{ position: 'absolute', left: 0, right: 0, top: '50%', borderTop: '1px dashed color-mix(in srgb, var(--accent) 18%, transparent)', pointerEvents: 'none' }} />
          </div>
          <div className="mono muted" style={{ display: 'flex', justifyContent: 'space-between', marginTop: 8, fontSize: 10 }}>
            {[0, 8, 16, 23].map((i) => (
              <span key={i}>{sparkBuckets[i] ? sparkBuckets[i].date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}</span>
            ))}
          </div>
        </div>

        <div className="ov-block">
          <div className="ov-block__head" style={{ marginBottom: 16 }}>
            <div className="ov-block__title">System health</div>
            <div className="mono muted" style={{ fontSize: 10 }}>checked {ago(core.checkedAt)}</div>
          </div>
          {(() => {
            const bars = [
              ['ROUTER',     coreChecks.router,     core.actions?.activeAgents != null ? `${core.actions.activeAgents} agents` : 'pending', null],
              ['PROVIDERS',  coreChecks.providers,  core.actions?.recent429s != null ? `${core.actions.recent429s} 429s · q${core.actions?.queuePressure || 0}` : 'pending', 'connect'],
              ['AGENTS',     coreChecks.agents,     core.actions?.heartbeatFailures != null ? `${core.actions.heartbeatFailures} fail · ${core.actions.heartbeatOk || 0} ok` : 'pending', 'agents'],
              ['MEMORY',     coreChecks.memory,     core.actions?.memories != null ? `${core.actions.memories} entries` : 'pending', 'memory'],
              ['MCP TOOLS',  coreChecks.mcp,        core.actions?.mcpTotal != null ? `${core.actions.mcpReady || 0}/${core.actions.mcpTotal} up` : 'pending', 'mcp'],
              ['DAEMONS',    coreChecks.background, core.actions?.backgroundTotal != null ? `${core.actions.backgroundReady || 0}/${core.actions.backgroundTotal} ready` : 'pending', 'sentinel'],
            ];
            return bars.map(([k, check, sub, page], i) => {
              const v = checkLevel(check?.state);
              const c = ({ ok: 'var(--green)', warn: 'var(--amber)', fail: 'var(--danger)', off: 'var(--muted)' })[check?.state] || 'var(--muted)';
              const content = (
                <>
                  <div className="mono" style={{ fontSize: 10, display: 'flex', justifyContent: 'space-between', color: 'var(--text-soft)', marginBottom: 5 }}>
                    <span>{k}</span><span style={{ color: 'var(--muted)', fontSize: 9 }}>{sub}</span>
                  </div>
                  <div className="bar-track ov-vital">
                    <div className="bar-fill ov-vital__fill" title={check?.detail || ''} style={{ width: `${v * 100}%`, background: `linear-gradient(90deg, ${c}, var(--accent-2))` }} />
                  </div>
                </>
              );
              return page ? (
                <div key={i} className="ov-vital-row--clickable" style={{ marginBottom: 12 }} role="button" tabIndex={0}
                     onClick={() => goto(page)} onKeyDown={gotoKey(page)}>
                  {content}
                </div>
              ) : (
                <div key={i} style={{ marginBottom: 12 }}>{content}</div>
              );
            });
          })()}
          <div style={{ borderTop: '1px solid var(--line-soft)', marginTop: 6, paddingTop: 12 }}>
            <div className="ov-eyebrow" style={{ marginBottom: 6 }}>Dream cycle</div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)' }}>next run · {DREAM.next}</div>
            <div className="mono muted" style={{ fontSize: 10, marginTop: 2 }}>
              {DREAM.lastRun ? `last: ${DREAM.lastRun}` : DREAM.lastExtracted ? `last: ${DREAM.lastExtracted}` : 'last: —'}
            </div>
          </div>
        </div>
      </div>

      {/* ── Providers + Hive — quieter, aux tone ── */}
      <div className="ov-row ov-row--pair">
        <div className="ov-block ov-block--aux">
          <div className="ov-block__title" style={{ marginBottom: 12 }}>Provider backends</div>
          {(window.NC_DATA.PROVIDERS || []).map((p, i, arr) => (
            <div key={p.id} className="ov-list-row" style={{ borderBottom: i < arr.length - 1 ? '1px solid var(--line-soft)' : 'none' }}>
              <span className={`dot ${p.status === 'online' ? 'green' : p.status === 'warn' ? 'amber' : 'red'} ${p.status === 'online' ? 'pulse' : ''}`} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="mono" style={{ fontSize: 12, color: 'var(--text)' }}>{p.name}</div>
                <div className="mono muted" style={{ fontSize: 10 }}>{p.backend} · {p.model}</div>
              </div>
              <div className="mono muted" style={{ fontSize: 10 }}>q{p.queue}</div>
            </div>
          ))}
        </div>

        <div className="ov-block ov-block--aux ov-block--flush">
          <div className="ov-block__head" style={{ padding: '14px 18px', borderBottom: '1px solid var(--line-soft)', marginBottom: 0 }}>
            <div className="ov-block__title">Hive mind · live</div>
            <div className="mono" style={{ fontSize: 10, color: 'var(--accent-2)' }}><span className="dot cyan pulse" style={{ marginRight: 4 }} />tx</div>
          </div>
          <div style={{ maxHeight: 236, overflow: 'auto' }}>
            {(HIVE_EVENTS || []).slice(0, 8).map((e, i) => (
              <div key={i} style={{ padding: '10px 18px', borderBottom: '1px solid var(--line-soft)', display: 'grid', gridTemplateColumns: '54px 1fr', gap: 8, alignItems: 'flex-start' }}>
                <span className="mono muted" style={{ fontSize: 10 }}>{(e.t || '').slice(0, 5)}</span>
                <div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 2 }}>
                    <span className={`tag ${['blue', 'cyan', 'violet', 'amber', 'red'].includes(e.tone) ? e.tone : 'green'}`} style={{ fontSize: 9, padding: '1px 6px' }}>{e.action}</span>
                    <span className="mono" style={{ fontSize: 10, color: 'var(--text-soft)' }}>{e.agent}</span>
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)' }}>{e.summary}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* ── Agent roster — full width, roll-call ── */}
      <div className="ov-block" style={{ marginBottom: 24 }}>
        <div className="ov-block__head">
          <div className="ov-block__title">Agent roster</div>
          <button className="nc-btn ghost" style={{ fontSize: 9, padding: '2px 8px' }} onClick={() => goto('agents')}>View all →</button>
        </div>
        <div className="ov-roster">
          {a.slice(0, 8).map(ag => (
            <div key={ag.id} className="ov-roster-row">
              <div className="ov-roster-avatar" style={{ background: ag.temp ? 'radial-gradient(circle, rgba(139,92,246,0.5), rgba(139,92,246,0.1))' : 'radial-gradient(circle, color-mix(in srgb, var(--accent) 50%, transparent), color-mix(in srgb, var(--accent) 10%, transparent))', border: `1px solid ${ag.temp ? 'rgba(139,92,246,0.5)' : 'var(--line-hard)'}` }}>
                {ag._raw?.avatar_url
                  ? <img {...(window.NC_AVATAR?.imgProps(ag._raw.avatar_url, 96) ?? { src: ag._raw.avatar_url })} style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'inherit' }} />
                  : ag.name[0]}
              </div>
              <div style={{ minWidth: 0 }}>
                <div className="ov-roster-name">{ag.name} {ag.temp && <span className="violetc" style={{ fontSize: 9, marginLeft: 6 }}>TEMP</span>}</div>
                <div className="ov-roster-sub">{ag.role} · {ag.model}</div>
              </div>
              <span className={`dot ${ag.status === 'live' ? 'green' : ag.status === 'busy' ? 'amber' : 'muted'} ${ag.status !== 'idle' ? 'pulse' : ''}`} />
              <span className="mono muted" style={{ fontSize: 10, textAlign: 'right' }}>{ag.tasks}t</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

window.Overview = Overview;
