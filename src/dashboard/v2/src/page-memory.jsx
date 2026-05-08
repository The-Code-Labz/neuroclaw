/* Memory page (live-wired) with infinite scroll */
const PAGE_SIZE = 100;

const Memory = () => {
  const { MEM_STATS } = window.NC_DATA;
  const [memories, setMemories] = React.useState([]);
  const [filter, setFilter] = React.useState('all');
  const [search, setSearch] = React.useState('');
  const [activeRaw, setActive] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  const [hasMore, setHasMore] = React.useState(true);
  const [offset, setOffset] = React.useState(0);
  const loaderRef = React.useRef(null);

  const totalCount = MEM_STATS?.total ?? memories.length ?? 0;

  // Initial load and filter/search changes
  const loadMemories = async (reset = false) => {
    if (loading) return;
    const newOffset = reset ? 0 : offset;
    if (!reset && !hasMore) return;

    setLoading(true);
    try {
      const typeParam = filter !== 'all' ? `&type=${filter}` : '';
      const resp = await window.NC_API.get(`/api/memory/index?limit=${PAGE_SIZE}&offset=${newOffset}${typeParam}`);
      const mapped = (resp || []).map(m => ({
        id: m.id?.slice(0, 8) || '?',
        type: m.type || 'unknown',
        title: m.title || '(untitled)',
        summary: m.summary || '',
        tags: m.tags ? m.tags.split(',').map(t => t.trim()).filter(Boolean) : [],
        importance: m.importance ?? 0.5,
        salience: m.salience ?? 0.5,
        promoted: !!(m.vault_path || m.vault_note_id),
        vault: m.vault_path || m.vault_note_id || '—',
        agent: m.agent_id?.slice(0, 8) || '—',
        state: m.vault_path ? 'promoted' : 'local',
        lastSeen: m.last_accessed ? new Date(m.last_accessed).toLocaleDateString() : new Date(m.created_at).toLocaleDateString(),
        decay: false,
        _raw: m,
      }));

      if (reset) {
        setMemories(mapped);
        setOffset(PAGE_SIZE);
      } else {
        setMemories(prev => [...prev, ...mapped]);
        setOffset(prev => prev + PAGE_SIZE);
      }
      setHasMore(mapped.length === PAGE_SIZE);
    } catch (err) {
      console.error('Failed to load memories:', err);
    } finally {
      setLoading(false);
    }
  };

  // Load on mount and when filter changes
  React.useEffect(() => {
    loadMemories(true);
  }, [filter]);

  // Infinite scroll observer
  React.useEffect(() => {
    if (!loaderRef.current) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries[0].isIntersecting && hasMore && !loading) {
          loadMemories(false);
        }
      },
      { threshold: 0.1 }
    );
    observer.observe(loaderRef.current);
    return () => observer.disconnect();
  }, [hasMore, loading, offset]);

  // Set first memory as active
  React.useEffect(() => {
    if (memories.length > 0 && !activeRaw) setActive(memories[0]);
  }, [memories]);

  const empty = memories.length === 0 && !loading;

  if (empty) {
    return (
      <div>
        <PageHeader title="Memory" subtitle="// neural archive · salience · promotion" right={<>
          <button className="nc-btn" onClick={() => loadMemories(true)}><Icon name="refresh" size={12}/> Refresh</button>
        </>}/>
        <div className="nc-panel glow" style={{ padding: 30, textAlign: 'center' }}>
          <div className="mono muted">// no memories yet — they appear automatically after assistant turns</div>
        </div>
      </div>
    );
  }

  const active = activeRaw || memories[0];
  const types = ['all','working','episodic','semantic','procedural','preference','insight','session_summary','project','plan'];

  // Filter by search (client-side on loaded memories)
  const list = memories.filter(m => !search || (m.title + ' ' + m.summary).toLowerCase().includes(search.toLowerCase()));

  const onDelete = async (m) => {
    if (!confirm(`Delete memory "${m.title}"? (Vault note is not removed.)`)) return;
    try {
      await fetch('/api/memory/index/' + (m._raw?.id || m.id), { method: 'DELETE', credentials: 'same-origin' });
      setMemories(prev => prev.filter(x => (x._raw?.id || x.id) !== (m._raw?.id || m.id)));
      if (activeRaw && (activeRaw._raw?.id || activeRaw.id) === (m._raw?.id || m.id)) setActive(null);
    } catch (e) { alert('Failed: ' + e.message); }
  };

  // Get type counts from MEM_STATS if available
  const getTypeCount = (t) => {
    if (t === 'all') return totalCount;
    if (MEM_STATS?.byType) {
      const found = MEM_STATS.byType.find(x => x.type === t);
      return found?.n ?? 0;
    }
    return memories.filter(m => m.type === t).length;
  };

  return (
    <div>
      <PageHeader title="Memory" subtitle="// neural archive · salience · promotion" right={<>
        <input className="nc-input" placeholder="search…" value={search} onChange={e => setSearch(e.target.value)} style={{ maxWidth: 200 }}/>
        <button className="nc-btn" onClick={() => loadMemories(true)}><Icon name="refresh" size={12}/> Refresh</button>
      </>}/>

      <div className="stack" style={{ gap: 12 }}>
        {/* Type filters - collapsible on mobile */}
        <div className="nc-panel glow hide-mobile" style={{ padding: 12, minWidth: 180, flex: '0 0 180px' }}>
          <div className="label-tiny neonc" style={{ marginBottom: 10 }}>TYPES</div>
          {types.map(t => (
            <div key={t} onClick={() => setFilter(t)} style={{ padding: '7px 10px', borderRadius: 2, cursor: 'pointer', background: filter === t ? 'rgba(0,183,255,0.12)' : 'transparent', border: filter === t ? '1px solid var(--line-hard)' : '1px solid transparent', marginBottom: 3, fontFamily: 'var(--mono)', fontSize: 11, color: filter === t ? '#fff' : 'var(--text-soft)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span>{t}</span>
              <span className="mono muted" style={{ fontSize: 9 }}>{getTypeCount(t)}</span>
            </div>
          ))}
          <hr className="nc-hr" style={{ margin: '12px 0' }}/>
          <div className="label-tiny" style={{ marginBottom: 8 }}>LOADED</div>
          <div className="mono" style={{ fontSize: 11, padding: '4px 6px', color: 'var(--neon-2)' }}>{memories.length} / {totalCount}</div>
        </div>

        {/* Cards */}
        <div style={{ flex: 1, display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 10, alignContent: 'start' }}>
          {list.map(m => {
            const dim = m.decay;
            return (
              <div key={m._raw?.id || m.id} className="nc-panel glow tilt" onClick={() => setActive(m)} style={{ padding: 12, cursor: 'pointer', opacity: dim ? 0.55 : 1, position: 'relative', boxShadow: m.salience > 0.7 ? '0 0 0 1px var(--neon), 0 0 20px rgba(0,183,255,0.25)' : undefined }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                  <span className={`tag ${m.type === 'preference' ? 'violet' : m.type === 'insight' ? 'cyan' : m.type === 'procedural' ? 'blue' : 'muted'}`} style={{ fontSize: 9 }}>{m.type}</span>
                  <span className="mono muted" style={{ fontSize: 9 }}>{m.id}</span>
                </div>
                <div className="mono" style={{ fontSize: 12, color: '#fff', marginBottom: 4, display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                  {m.promoted && <Icon name="star" size={11} className="amberc" style={{ marginTop: 2, flex: 'none' }}/>}
                  <span>{m.title}</span>
                </div>
                <div className="mono" style={{ fontSize: 10, color: 'var(--text-soft)', lineHeight: 1.5, marginBottom: 8 }}>{m.summary}</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 6 }}>
                  <div>
                    <div className="label-tiny" style={{ fontSize: 8 }}>IMPORTANCE</div>
                    <div className="bar-track" style={{ marginTop: 3 }}><div className="bar-fill" style={{ width: `${m.importance*100}%` }}/></div>
                  </div>
                  <div>
                    <div className="label-tiny" style={{ fontSize: 8 }}>SALIENCE</div>
                    <div className="bar-track" style={{ marginTop: 3 }}><div className="bar-fill" style={{ width: `${m.salience*100}%`, background: 'linear-gradient(90deg, var(--neon-2), var(--violet))' }}/></div>
                  </div>
                </div>
                <div className="mono muted" style={{ fontSize: 9, display: 'flex', justifyContent: 'space-between' }}>
                  <span>@{m.agent}</span><span>{m.lastSeen}</span>
                </div>
              </div>
            );
          })}

          {/* Infinite scroll loader */}
          <div ref={loaderRef} style={{ gridColumn: '1 / -1', padding: 20, textAlign: 'center' }}>
            {loading && <div className="mono muted" style={{ fontSize: 11 }}>loading more...</div>}
            {!loading && hasMore && <div className="mono muted" style={{ fontSize: 10 }}>scroll for more</div>}
            {!loading && !hasMore && memories.length > 0 && <div className="mono muted" style={{ fontSize: 10 }}>— all {memories.length} memories loaded —</div>}
          </div>
        </div>

        {/* Inspector - hidden on mobile, visible on tablet+ */}
        {active && (
          <div className="nc-panel glow hide-tablet" style={{ padding: 14, alignSelf: 'start', position: 'sticky', top: 0, minWidth: 280, maxWidth: 320 }}>
            <div className="label-tiny neonc" style={{ marginBottom: 10 }}>MEMORY INSPECTOR</div>
            <div className="mono" style={{ fontSize: 12, color: '#fff', marginBottom: 4, display: 'flex', gap: 6 }}>
              {active.promoted && <Icon name="star" size={12} className="amberc"/>}
              {active.title}
            </div>
            <div className="mono muted" style={{ fontSize: 10, marginBottom: 10 }}>{active.id} · {active.type}</div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', lineHeight: 1.6, marginBottom: 12 }}>{active.summary}</div>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 12 }}>
              {active.tags.map(t => <span key={t} className="tag" style={{ fontSize: 9 }}>#{t}</span>)}
            </div>
            {[
              ['IMPORTANCE', active.importance, 'var(--neon)'],
              ['SALIENCE', active.salience, 'var(--neon-2)'],
            ].map(([l, v, c], i) => (
              <div key={i} style={{ marginBottom: 8 }}>
                <div className="mono" style={{ fontSize: 10, display: 'flex', justifyContent: 'space-between', color: 'var(--text-soft)' }}><span>{l}</span><span>{(v*100).toFixed(0)}%</span></div>
                <div className="bar-track" style={{ marginTop: 3 }}><div className="bar-fill" style={{ width: `${v*100}%`, background: `linear-gradient(90deg, ${c}, var(--neon-2))` }}/></div>
              </div>
            ))}
            <hr className="nc-hr" style={{ margin: '12px 0' }}/>
            <div className="mono" style={{ fontSize: 10, color: 'var(--text-soft)', lineHeight: 1.7 }}>
              <div><span className="muted">vault:</span> <span className="neonc">{active.vault}</span></div>
              <div><span className="muted">agent:</span> @{active.agent}</div>
              <div><span className="muted">state:</span> {active.state}</div>
              <div><span className="muted">last:</span> {active.lastSeen}</div>
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 12 }}>
              <button className="nc-btn ghost" style={{ flex: 1, fontSize: 10, color: 'var(--danger)' }} onClick={() => onDelete(active)}>Delete</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
window.Memory = Memory;
