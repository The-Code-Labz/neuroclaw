/* Shell: Sidebar, TopBar, Footer terminal */

const coreTone = (state) => {
  if (state === 'awake' || state === 'ok' || state === 'online') return 'green';
  if (state === 'degraded' || state === 'warn') return 'amber';
  if (state === 'offline' || state === 'fail') return 'red';
  return 'muted';
};

const coreLabel = (state) => ({
  awake: 'AWAKE',
  degraded: 'DEGRADED',
  booting: 'BOOTING',
  offline: 'OFFLINE',
  online: 'ONLINE',
})[state] || String(state || 'LOADING').toUpperCase();

const formatUptime = (seconds) => {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
};

const compactModel = (model) => {
  const m = String(model || '—');
  if (m.length <= 18) return m;
  return m.replace(/^claude-/, '').replace(/^gpt-/, 'gpt-').slice(0, 18);
};

const refreshAge = () => {
  const at = window.NC_DATA?.LIVE_META?.refreshedAt || window.NC_LAST_REFRESH;
  if (!at) return 'loading';
  const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
  return secs < 60 ? `${secs}s ago` : `${Math.round(secs / 60)}m ago`;
};

const Sidebar = ({ active, setActive, collapsed, setCollapsed }) => {
  const { NAV, CORE, STATUS } = window.NC_DATA;
  const state = CORE?.state || STATUS?.status || 'loading';
  const tone = coreTone(state);
  const version = STATUS?.version || '1.0.0';
  const uptime = formatUptime(CORE?.uptimeSec ?? STATUS?.uptime);
  return (
    <aside className="sidebar nc-sidebar" style={{
      background: 'linear-gradient(180deg, rgba(7,17,31,0.95), rgba(2,6,23,0.95))',
      borderRight: '1px solid var(--line)',
      overflowY: 'auto',
      position: 'relative',
    }}>
      {/* Logo */}
      <div style={{ padding: collapsed ? '14px 8px' : '16px 16px 12px', display: 'flex', alignItems: 'center', gap: 10, borderBottom: '1px solid var(--line-soft)' }}>
        <div style={{ filter: 'drop-shadow(0 0 6px rgba(0,183,255,0.7))' }}>
          <Icon name="logo" size={collapsed ? 28 : 26} />
        </div>
        {!collapsed && (
          <div style={{ lineHeight: 1.05 }}>
            <div style={{ fontFamily: 'var(--display)', fontWeight: 700, letterSpacing: '0.18em', fontSize: 13 }}>NEUROCLAW</div>
            <div className="label-tiny" style={{ color: 'var(--neon-2)', letterSpacing: '0.24em', fontSize: 9 }}>AI · COMMAND · OS</div>
          </div>
        )}
      </div>

      {/* Nav */}
      <div style={{ padding: '10px 0' }}>
        {NAV.map((g, gi) => (
          <div key={gi} style={{ marginBottom: 6 }}>
            {!collapsed && (
              <div className="label-tiny" style={{ padding: '8px 16px 4px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span>{g.group}</span>
                <span className="dot muted" style={{ width: 5, height: 5 }} />
              </div>
            )}
            {g.items.map(it => (
              <a key={it.id}
                 href={'/dashboard-v2#' + it.id}
                 className={(active === it.id ? 'active ' : '') + (it.soon ? 'disabled ' : '')}
                 onClick={(e) => {
                   if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
                   e.preventDefault();
                   if (!it.soon) { setActive(it.id); if (window.innerWidth <= 640) { document.querySelector('.nc-sidebar').classList.remove('mob-open'); document.getElementById('sidebar-mob-overlay').classList.remove('open'); } }
                 }}
                 title={it.label}
                 style={{ justifyContent: collapsed ? 'center' : 'flex-start', padding: collapsed ? '10px 0' : '8px 14px' }}>
                <Icon name={it.icon} size={15} />
                {!collapsed && <span style={{ flex: 1 }}>{it.label}</span>}
                {!collapsed && it.soon && <span className="tag muted" style={{ fontSize: 8, padding: '1px 5px' }}>SOON</span>}
              </a>
            ))}
          </div>
        ))}
      </div>

      {/* Footer collapse + health */}
      <div style={{ position: 'sticky', bottom: 0, padding: 12, borderTop: '1px solid var(--line-soft)', background: 'rgba(2,6,23,0.9)' }}>
        {!collapsed ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div className="mono" style={{ fontSize: 10, color: 'var(--muted)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span className={`dot ${tone} ${tone !== 'muted' ? 'pulse' : ''}`} /> CORE · v{version}
              </div>
              <div style={{ marginTop: 3, color: 'var(--neon-2)' }}>uptime {uptime} · {coreLabel(state).toLowerCase()}</div>
            </div>
            <button className="nc-btn ghost" onClick={() => setCollapsed(true)} title="Collapse">
              <Icon name="menu" size={14} />
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
            <span className={`dot ${tone} ${tone !== 'muted' ? 'pulse' : ''}`} />
            <button className="nc-btn ghost" style={{ padding: 6 }} onClick={() => setCollapsed(false)} title="Expand">
              <Icon name="menu" size={14} />
            </button>
          </div>
        )}
      </div>
    </aside>
  );
};

const StatusChip = ({ tone = 'cyan', label, value }) => (
  <div className="chip" style={{ borderColor: 'var(--line)' }}>
    <span className={`dot ${tone === 'cyan' ? 'cyan' : tone} ${tone !== 'muted' ? 'pulse' : ''}`} />
    <span className="muted">{label}</span>
    <span style={{ color: 'var(--text)' }}>{value}</span>
  </div>
);

const TopBar = ({ activeLabel, onCmd }) => {
  const data = window.NC_DATA || {};
  const core = data.CORE || {};
  const actions = core.actions || {};
  const status = data.STATUS || {};
  const analytics = data.ANALYTICS || {};
  const mcpReady = actions.mcpReady ?? (data.MCP_SERVERS || []).filter(s => s.enabled !== false && (s.status === 'ready' || s.status === 'online')).length;
  const mcpTotal = actions.mcpTotal ?? (data.MCP_SERVERS || []).filter(s => s.enabled !== false).length;
  const vaultValue = actions.promotedMemories != null ? `${actions.promotedMemories}/${actions.memories || 0}` : `${(data.VAULT_TREE || []).length} roots`;
  const chips = [
    { tone: coreTone(core.state || status.status), label: 'SYS', value: coreLabel(core.state || status.status) },
    { tone: 'cyan', label: 'MODEL', value: compactModel(status.model || data.PROVIDERS?.[0]?.model) },
    { tone: actions.memories ? 'cyan' : 'muted', label: 'VAULT', value: vaultValue },
    { tone: mcpTotal > 0 && mcpReady === mcpTotal ? 'green' : mcpReady > 0 ? 'amber' : 'muted', label: 'MCP', value: `${mcpReady}/${mcpTotal}` },
    { tone: (actions.recent429s || analytics.c429 || 0) > 0 ? 'amber' : 'green', label: '429s', value: actions.recent429s ?? analytics.c429 ?? 0 },
    { tone: (actions.tempAgents ?? status.tempAgents ?? 0) > 0 ? 'violet' : 'muted', label: 'TEMP', value: actions.tempAgents ?? status.tempAgents ?? 0 },
    { tone: (actions.queuePressure || 0) > 0 ? 'amber' : 'cyan', label: 'QUEUE', value: actions.queuePressure ?? data.CLAUDE?.queueLength ?? 0 },
  ];
  return (
    <header className="topbar" style={{
      borderBottom: '1px solid var(--line)',
      background: 'linear-gradient(180deg, rgba(7,17,31,0.92), rgba(2,6,23,0.7))',
      display: 'flex', alignItems: 'center', gap: 14, padding: '0 16px',
    }}>
      {/* Crumbs */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontFamily: 'var(--mono)', fontSize: 11 }}>
        <span className="muted">NEUROCLAW</span>
        <span className="muted">/</span>
        <span style={{ color: 'var(--neon)' }}>{activeLabel}</span>
        <span className="blink neonc" style={{ marginLeft: 2 }}>_</span>
      </div>

      <div style={{ flex: 1 }} />

      {/* Status chips */}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {chips.map(chip => <StatusChip key={chip.label} {...chip} />)}
      </div>

      {/* Search / Cmd */}
      <button onClick={onCmd} className="nc-btn" style={{ minWidth: 220, justifyContent: 'space-between' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Icon name="search" size={13} />
          <span style={{ color: 'var(--muted)' }}>Search · Command...</span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} className="mono">
          <kbd style={{ background: 'rgba(0,183,255,0.1)', border: '1px solid var(--line)', padding: '0 5px', borderRadius: 2, fontSize: 10 }}>⌘</kbd>
          <kbd style={{ background: 'rgba(0,183,255,0.1)', border: '1px solid var(--line)', padding: '0 5px', borderRadius: 2, fontSize: 10 }}>K</kbd>
        </span>
      </button>
    </header>
  );
};

const FooterTerminal = () => {
  const [fps, setFps] = React.useState(null);
  React.useEffect(() => {
    let raf = 0;
    let frames = 0;
    let last = performance.now();
    const loop = (now) => {
      frames += 1;
      if (now - last >= 1000) {
        setFps(Math.round((frames * 1000) / (now - last)));
        frames = 0;
        last = now;
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  const data = window.NC_DATA || {};
  const status = data.STATUS || {};
  const proc = status.process || {};
  const mem = proc.memory || {};
  const spend = data.SPEND?.lastHour || {};
  const cpu = proc.cpuLoadPct;
  return (
    <footer className="footer mono" style={{
      borderTop: '1px solid var(--line)',
      background: 'rgba(0,8,20,0.85)',
      display: 'flex', alignItems: 'center', gap: 14, padding: '0 14px',
      fontSize: 10, color: 'var(--muted)',
      letterSpacing: '0.06em',
    }}>
      <div style={{ flex: 1 }} />
      <span>fps {fps ?? '—'}</span>
      <span>cpu {cpu == null ? '—' : `${cpu}%`}</span>
      <span>heap {mem.heapUsedMb || '—'}mb</span>
      <span>rss {mem.rssMb || '—'}mb</span>
      <span>calls/h {spend.call_count ?? '—'}</span>
      <span style={{ color: 'var(--neon-2)' }}>● refresh {refreshAge()}</span>
      <span style={{ color: 'var(--green)' }}>● {new Date().toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour12: true })} PT</span>
    </footer>
  );
};

const PageHeader = ({ title, subtitle, right }) => (
  <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 16, marginBottom: 18 }}>
    <div>
      <div className="label-tiny" style={{ color: 'var(--neon-2)' }}>// section</div>
      <h1 style={{ margin: '4px 0 6px', fontFamily: 'var(--display)', fontWeight: 600, fontSize: 28, letterSpacing: '-0.01em' }}>
        {title}
        <span className="blink neonc" style={{ marginLeft: 8, fontSize: 22 }}>_</span>
      </h1>
      {subtitle && <div className="muted mono" style={{ fontSize: 12 }}>{subtitle}</div>}
    </div>
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{right}</div>
  </div>
);

const Section = ({ title, right, children, padded = true }) => (
  <div className="nc-panel glow" style={{ padding: padded ? 16 : 0, marginBottom: 16 }}>
    {(title || right) && (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: padded ? 14 : 0, padding: padded ? 0 : '12px 14px', borderBottom: padded ? 'none' : '1px solid var(--line-soft)' }}>
        <div className="label-tiny" style={{ color: 'var(--neon)' }}>{title}</div>
        <div style={{ display: 'flex', gap: 8 }}>{right}</div>
      </div>
    )}
    {children}
  </div>
);

const StatCard = ({ label, value, sub, tone = 'cyan', icon }) => (
  <div className="nc-panel glow tilt" style={{ padding: 14, position: 'relative', overflow: 'hidden' }}>
    <div className="stripe-bg" style={{ position: 'absolute', inset: 0, opacity: 0.3, pointerEvents: 'none' }} />
    <div style={{ position: 'relative' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div className="label-tiny">{label}</div>
        {icon && <Icon name={icon} size={14} className={tone === 'cyan' ? 'neonc' : tone === 'violet' ? 'violetc' : 'amberc'} />}
      </div>
      <div style={{ fontFamily: 'var(--mono)', fontSize: 28, fontWeight: 600, marginTop: 6, color: 'var(--text)', textShadow: '0 0 12px rgba(0,183,255,0.35)' }}>
        {value}
      </div>
      <div className="mono" style={{ fontSize: 10, color: 'var(--muted)', marginTop: 2 }}>{sub}</div>
    </div>
  </div>
);

Object.assign(window, { Sidebar, TopBar, FooterTerminal, PageHeader, Section, StatCard, StatusChip });
