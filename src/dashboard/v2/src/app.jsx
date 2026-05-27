/* App entry */
import React from 'react';
import ReactDOM from 'react-dom/client';

// Mobile bottom navigation for PWA experience
const MobileBottomNav = ({ active, setActive }) => {
  const quickNavItems = [
    { id: 'overview', label: 'Home', icon: 'overview' },
    { id: 'chat', label: 'Chat', icon: 'chat' },
    { id: 'agents', label: 'Agents', icon: 'agents' },
    { id: 'tasks', label: 'Tasks', icon: 'tasks' },
    { id: 'memory', label: 'Memory', icon: 'memory' },
  ];
  return (
    <nav className="mobile-bottom-nav">
      <div className="mobile-bottom-nav-inner">
        {quickNavItems.map(item => (
          <a key={item.id} 
             href={`/dashboard#${item.id}`}
             className={active === item.id ? 'active' : ''}
             onClick={e => { e.preventDefault(); setActive(item.id); }}>
            <Icon name={item.icon} size={20} />
            <span>{item.label}</span>
          </a>
        ))}
      </div>
    </nav>
  );
};

const PAGES = {
  overview: { label: 'Overview', cmp: () => <Overview/> },
  chat: { label: 'Chat', cmp: () => <Chat/> },
  agents: { label: 'Agents', cmp: () => <Agents/> },
  canvas: { label: 'Canvas', cmp: () => typeof Canvas !== 'undefined' ? <Canvas/> : <div className="mono muted" style={{padding:32}}>Canvas module failed to load — refresh the page.</div> },
  neurolab: { label: 'NeuroLab', cmp: () => <NeuroLab/> },
  neuroroom: { label: 'Neuro Room', cmp: () => <NeuroRoom /> },
  tasks: { label: 'Mission Control', cmp: () => <Tasks/> },
  sessions: { label: 'Sessions', cmp: () => <Sessions/> },
  terminal: { label: 'Terminal', cmp: () => typeof Terminal !== 'undefined' ? <Terminal/> : <div className="mono muted" style={{padding:32}}>Terminal module failed to load — refresh the page.</div> },
  memory: { label: 'Memory', cmp: () => <Memory/> },
  vault: { label: 'NeuroVault', cmp: () => <Vault/> },
  dream: { label: 'Dream Cycle', cmp: () => <Dream/> },
  sentinel:   { label: 'Sentinel',   cmp: () => <Sentinel/>   },
  automation: { label: 'Automation', cmp: () => typeof Automation !== 'undefined' ? <Automation/> : <div className="mono muted" style={{padding:32}}>Automation module failed to load — refresh the page.</div> },
  hivemind:   { label: 'Hive Mind',  cmp: () => <HiveMind/>   },
  comms: { label: 'Comms', cmp: () => <Comms/> },
  channels: { label: 'Channels', cmp: () => <Channels/> },
  mcp: { label: 'MCP Tools', cmp: () => <MCP/> },
  skills: { label: 'Skills', cmp: () => <Skills/> },
  providers: { label: 'Providers', cmp: () => <Providers/> },
  connections: { label: 'Connections', cmp: () => typeof Connections !== 'undefined' ? <Connections/> : <div className="mono muted" style={{padding:32}}>Connections module failed to load — refresh the page.</div> },
  analytics: { label: 'Analytics', cmp: () => typeof Analytics !== 'undefined' ? <Analytics/> : <div className="mono muted" style={{padding:32}}>Analytics module failed to load — refresh the page.</div> },
  usage: { label: 'Usage', cmp: () => typeof Usage !== 'undefined' ? <Usage/> : <div className="mono muted" style={{padding:32}}>Usage module failed to load.</div> },
  logs: { label: 'Logs', cmp: () => <Logs/> },
  health: { label: 'Health', cmp: () => typeof Health !== 'undefined' ? <Health/> : <div className="mono muted" style={{padding:32}}>Health module failed to load.</div> },
  settings: { label: 'Settings', cmp: () => <Settings/> },
  secrets: { label: 'Secrets', cmp: () => typeof Secrets !== 'undefined' ? <Secrets/> : <div className="mono muted" style={{padding:32}}>Secrets module failed to load — refresh the page.</div> },
  docs: { label: 'Docs', cmp: () => <Docs/> },
  approvals: { label: 'Approvals', cmp: () => <Approvals/> },
};

const TWEAK_DEFAULTS = /*EDITMODE-BEGIN*/{
  "accent": "#00b7ff",
  "accent2": "#00f5d4",
  "violet": "#8b5cf6",
  "scanlines": true,
  "gridOverlay": true,
  "density": "comfy",
  "page": "overview"
}/*EDITMODE-END*/;

const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches ||
  navigator.standalone === true;

const getStoredServer = () => {
  try { return JSON.parse(localStorage.getItem('nclaw_server') || 'null'); } catch { return null; }
};

const CommandPalette = ({ open, onClose, setActive }) => {
  const [q, setQ] = React.useState('');
  if (!open) return null;
  const items = [
    ...Object.entries(PAGES).map(([id, p]) => ({ kind: 'goto', label: `Go to ${p.label}`, hint: id, do: () => { setActive(id); onClose(); } })),
    { kind: 'cmd', label: 'Spawn temp agent', hint: 'spawn', do: onClose },
    { kind: 'cmd', label: 'Run dream cycle now', hint: 'dream', do: onClose },
    { kind: 'cmd', label: 'Failover provider', hint: 'failover', do: onClose },
    { kind: 'cmd', label: 'Promote memory by id', hint: 'memory', do: onClose },
  ];
  const filtered = items.filter(it => !q || it.label.toLowerCase().includes(q.toLowerCase()) || it.hint.includes(q.toLowerCase()));
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="nc-panel glow" onClick={e => e.stopPropagation()} style={{ width: 560, maxHeight: '70vh', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line-soft)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <Icon name="cmd" size={14} className="neonc"/>
          <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="type a command or page..." style={{ flex: 1, background: 'transparent', border: 0, outline: 0, color: '#fff', fontFamily: 'var(--mono)', fontSize: 13 }}/>
          <span className="blink neonc">▌</span>
        </div>
        <div style={{ overflow: 'auto', maxHeight: '50vh' }}>
          {filtered.map((it, i) => (
            <div key={i} onClick={it.do} className="mono" style={{ padding: '10px 16px', display: 'flex', justifyContent: 'space-between', cursor: 'pointer', borderBottom: '1px dashed rgba(0,183,255,0.06)', fontSize: 12 }}
                 onMouseOver={e => e.currentTarget.style.background = 'rgba(0,183,255,0.08)'}
                 onMouseOut={e => e.currentTarget.style.background = 'transparent'}>
              <span><span className={`tag ${it.kind === 'goto' ? 'blue' : 'cyan'}`} style={{ fontSize: 9, marginRight: 8 }}>{it.kind}</span>{it.label}</span>
              <span className="muted" style={{ fontSize: 10 }}>{it.hint}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

const App = () => {
  const initialPage = (() => {
    const hash = location.hash.replace('#', '');
    return (hash && PAGES[hash]) ? hash : (TWEAK_DEFAULTS.page || 'overview');
  })();
  const [active, setActiveState] = React.useState(initialPage);
  const setActive = React.useCallback((page) => {
    setActiveState(page);
    history.pushState(null, '', '/dashboard#' + page);
  }, []);
  
  // Auto-collapse sidebar based on screen width
  // < 640px: hidden (mobile menu takes over)
  // 640-1024px: collapsed (icons only)
  // > 1024px: expanded
  const getInitialCollapsed = () => window.innerWidth < 1024;
  const [collapsed, setCollapsed] = React.useState(getInitialCollapsed);
  
  // Listen for resize and auto-collapse/expand
  React.useEffect(() => {
    const handleResize = () => {
      const width = window.innerWidth;
      if (width < 1024) {
        setCollapsed(true);
      }
      // Don't auto-expand - let user control that
    };
    window.addEventListener('resize', handleResize);
    // Run once on mount
    handleResize();
    return () => window.removeEventListener('resize', handleResize);
  }, []);
  
  const [cmd, setCmd] = React.useState(false);
  const [serverConfig, setServerConfig] = React.useState(() =>
    isStandalone() ? getStoredServer() : 'local'
  );
  const [tweaks, setTweak] = window.useTweaks(TWEAK_DEFAULTS);
  // Re-render whenever live-data refreshes window.NC_DATA.
  const [, setDataTick] = React.useState(0);

  React.useEffect(() => {
    const onTick = () => setDataTick(t => t + 1);
    window.addEventListener('nc-data-tick', onTick);
    return () => window.removeEventListener('nc-data-tick', onTick);
  }, []);

  // Back/forward button support.
  React.useEffect(() => {
    const onPop = () => {
      const hash = location.hash.replace('#', '');
      if (hash && PAGES[hash]) setActiveState(hash);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Cross-page nav (e.g. Sessions "open" button jumps to Chat).
  React.useEffect(() => {
    const onGoto = (e) => {
      if (e?.detail?.page) setActive(e.detail.page);
      if (e?.detail?.sessionId) window.NC_PENDING_SESSION = e.detail.sessionId;
    };
    window.addEventListener('nc-goto', onGoto);
    return () => window.removeEventListener('nc-goto', onGoto);
  }, [setActive]);

  React.useEffect(() => {
    const onKey = e => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmd(c => !c);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  React.useEffect(() => {
    const handler = (e) => {
      e.preventDefault();
      window.__pwaInstallPrompt = e;
      window.dispatchEvent(new Event('pwa-install-available'));
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  React.useEffect(() => {
    if (serverConfig && serverConfig !== 'local') {
      window.__ncServer = serverConfig;
    }
  }, [serverConfig]);

  React.useEffect(() => {
    const r = document.documentElement;
    r.style.setProperty('--neon', tweaks.accent);
    r.style.setProperty('--neon-2', tweaks.accent2);
    r.style.setProperty('--violet', tweaks.violet);
  }, [tweaks.accent, tweaks.accent2, tweaks.violet]);

  const Page = PAGES[active]?.cmp || PAGES.overview.cmp;
  const label = PAGES[active]?.label || 'Overview';

  if (serverConfig === null) {
    return <ConnectScreen onConnected={(cfg) => {
      window.__ncServer = cfg;
      setServerConfig(cfg);
    }} />;
  }

  return (
    <>
      {!tweaks.scanlines && <style>{`body::after{display:none}`}</style>}
      {!tweaks.gridOverlay && <style>{`body::before{display:none}`}</style>}
      <div className={`app ${collapsed ? 'collapsed' : ''}`} data-screen-label={`${active}`}>
        <Sidebar active={active} setActive={setActive} collapsed={collapsed} setCollapsed={setCollapsed}/>
        <TopBar activeLabel={label} onCmd={() => setCmd(true)}/>
        <main className="main" style={{ padding: tweaks.density === 'compact' ? 14 : 22 }}>
          <Page/>
        </main>
        <FooterTerminal/>
      </div>

      <CommandPalette open={cmd} onClose={() => setCmd(false)} setActive={setActive}/>
      
      {/* Mobile bottom nav for PWA */}
      <MobileBottomNav active={active} setActive={setActive} />

      <window.TweaksPanel title="NEUROCLAW · TWEAKS">
        <window.TweakSection title="Theme">
          <window.TweakColor label="Primary neon" value={tweaks.accent} onChange={v => setTweak('accent', v)}/>
          <window.TweakColor label="Secondary neon" value={tweaks.accent2} onChange={v => setTweak('accent2', v)}/>
          <window.TweakColor label="Violet" value={tweaks.violet} onChange={v => setTweak('violet', v)}/>
        </window.TweakSection>
        <window.TweakSection title="FX">
          <window.TweakToggle label="Scanlines" value={tweaks.scanlines} onChange={v => setTweak('scanlines', v)}/>
          <window.TweakToggle label="Grid overlay" value={tweaks.gridOverlay} onChange={v => setTweak('gridOverlay', v)}/>
          <window.TweakRadio label="Density" value={tweaks.density} options={[{value: 'compact', label: 'Compact'}, {value: 'comfy', label: 'Comfy'}]} onChange={v => setTweak('density', v)}/>
        </window.TweakSection>
        <window.TweakSection title="Quick Nav">
          <window.TweakSelect label="Page" value={active} options={Object.entries(PAGES).map(([id, p]) => ({ value: id, label: p.label }))} onChange={v => setActive(v)}/>
        </window.TweakSection>
      </window.TweaksPanel>
    </>
  );
};

ReactDOM.createRoot(document.getElementById('root')).render(<App/>);
