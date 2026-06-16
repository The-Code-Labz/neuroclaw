/* The Vault page — collapsible tree, inline editor, search, create/edit/open */
const Vault = () => {
  const { VAULT_TREE } = window.NC_DATA;

  // ── pick first leaf as initial selection ──
  const firstLeaf = (() => {
    const findLeaf = (items) => {
      for (const it of items || []) {
        if (it.path) return it.path;
        if (it.children) { const r = findLeaf(it.children); if (r) return r; }
      }
      return null;
    };
    return findLeaf(VAULT_TREE) || '';
  })();

  const [active, setActive] = React.useState(firstLeaf);
  const [noteBody, setNoteBody] = React.useState('// click a file to load its contents from NeuroVault MCP');
  const [editing, setEditing] = React.useState(false);
  const [editBuffer, setEditBuffer] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [savedFlash, setSavedFlash] = React.useState(false);

  // tree UI state
  const [expanded, setExpanded] = React.useState(() => new Set()); // collapsed by default
  const [search, setSearch] = React.useState('');
  const [searchResults, setSearchResults] = React.useState(null); // null = not searching
  const [searchLoading, setSearchLoading] = React.useState(false);
  const searchTimer = React.useRef(null);

  // create-note modal
  const [showCreate, setShowCreate] = React.useState(false);
  const [newPath, setNewPath] = React.useState('');
  const [newContent, setNewContent] = React.useState('');
  const [createBusy, setCreateBusy] = React.useState(false);
  const [createError, setCreateError] = React.useState('');

  const [error, setError] = React.useState('');

  // ── load note when active changes ──
  React.useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setEditing(false);
    setNoteBody('// loading…');
    setError('');
    window.NC_API.get('/api/vault/file?path=' + encodeURIComponent(active))
      .then(r => {
        if (cancelled) return;
        const text = r?.content ?? '// (empty)';
        setNoteBody(text);
        setEditBuffer(text);
      })
      .catch(err => {
        if (cancelled) return;
        setNoteBody('// error: ' + err.message);
        setError(err.message);
      });
    return () => { cancelled = true; };
  }, [active]);

  // ── debounced vault search ──
  React.useEffect(() => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    const q = search.trim();
    if (!q) { setSearchResults(null); setSearchLoading(false); return; }
    setSearchLoading(true);
    searchTimer.current = setTimeout(() => {
      window.NC_API.get('/api/vault/search?q=' + encodeURIComponent(q) + '&limit=60')
        .then(r => {
          const list = Array.isArray(r?.results) ? r.results : [];
          // Normalize: pull a path-like field from common shapes.
          const norm = list.map(item => {
            if (typeof item === 'string') return { path: item, name: item.split('/').pop() };
            const path = item.full_path || item.path || item.note_id || item.file?.path || '';
            return { path, name: item.filename || (path ? path.split('/').pop() : '(unnamed)'), snippet: item.snippet || item.preview || '' };
          }).filter(x => x.path);
          setSearchResults(norm);
        })
        .catch(() => setSearchResults([]))
        .finally(() => setSearchLoading(false));
    }, 250);
    return () => { if (searchTimer.current) clearTimeout(searchTimer.current); };
  }, [search]);

  // ── tree expand/collapse ──
  const toggleDir = (key) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };
  const expandAll = () => {
    const keys = new Set();
    const walk = (items, prefix) => {
      for (const it of items || []) {
        if (it.children) {
          const key = prefix + '/' + it.name;
          keys.add(key);
          walk(it.children, key);
        }
      }
    };
    walk(VAULT_TREE, '');
    setExpanded(keys);
  };
  const collapseAll = () => setExpanded(new Set());

  // Auto-expand path of currently-active file so it stays visible after refresh
  React.useEffect(() => {
    if (!active) return;
    setExpanded(prev => {
      const next = new Set(prev);
      const segs = active.replace(/^\/+/, '').split('/');
      let key = '';
      for (let i = 0; i < segs.length - 1; i++) {
        key += '/' + segs[i] + '/';
        next.add(key);
      }
      return next;
    });
  }, [active]);

  // ── tree component ──
  const Tree = ({ items, depth = 0, prefix = '' }) => (
    <div>
      {items.map((it, i) => {
        const key = prefix + '/' + it.name;
        const isDir = !!it.children;
        const isActive = !isDir && active === (it.path || it.name);
        const isOpen = expanded.has(key);
        return (
          <div key={key + ':' + i}>
            <div
              onClick={() => isDir ? toggleDir(key) : setActive(it.path || it.name)}
              style={{
                padding: '4px 6px',
                paddingLeft: 8 + depth * 14,
                fontFamily: 'var(--mono)',
                fontSize: 11,
                cursor: 'pointer',
                color: isActive ? '#fff' : 'var(--text-soft)',
                background: isActive ? 'rgba(0,183,255,0.12)' : 'transparent',
                borderLeft: isActive ? '2px solid var(--accent)' : '2px solid transparent',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                userSelect: 'none',
              }}
              title={it.path || it.name}
            >
              {isDir
                ? <span className="neonc" style={{ width: 10, display: 'inline-block', textAlign: 'center' }}>{isOpen ? '▾' : '▸'}</span>
                : <span className="muted" style={{ width: 10, display: 'inline-block', textAlign: 'center' }}>·</span>}
              <span style={{ color: isDir ? 'var(--accent-2)' : undefined, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {isDir ? it.name.replace(/\/$/, '') : it.name}
              </span>
            </div>
            {isDir && isOpen && it.children && it.children.length > 0 && (
              <Tree items={it.children} depth={depth + 1} prefix={key} />
            )}
            {isDir && isOpen && (!it.children || it.children.length === 0) && (
              <div
                className="mono muted"
                style={{
                  paddingLeft: 8 + (depth + 1) * 14,
                  fontSize: 10,
                  fontStyle: 'italic',
                  padding: '2px 6px',
                  paddingLeft: 8 + (depth + 1) * 14,
                }}
              >
                // empty
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  // ── search results list ──
  const SearchList = () => {
    if (searchLoading) return <div className="mono muted" style={{ padding: 12, fontSize: 11 }}>// searching…</div>;
    if (!searchResults || searchResults.length === 0) return <div className="mono muted" style={{ padding: 12, fontSize: 11 }}>// no results</div>;
    return (
      <div>
        {searchResults.map((r, i) => (
          <div
            key={i}
            onClick={() => setActive(r.path)}
            style={{
              padding: '6px 10px',
              fontFamily: 'var(--mono)',
              fontSize: 11,
              cursor: 'pointer',
              color: active === r.path ? '#fff' : 'var(--text-soft)',
              background: active === r.path ? 'rgba(0,183,255,0.12)' : 'transparent',
              borderLeft: active === r.path ? '2px solid var(--accent)' : '2px solid transparent',
              borderBottom: '1px dashed rgba(0,183,255,0.06)',
            }}
            title={r.path}
          >
            <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</div>
            <div className="muted" style={{ fontSize: 9, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.path}</div>
            {r.snippet && <div className="muted" style={{ fontSize: 10, marginTop: 2, lineHeight: 1.3, maxHeight: 26, overflow: 'hidden' }}>{r.snippet}</div>}
          </div>
        ))}
      </div>
    );
  };

  // ── actions ──
  const startEdit = () => {
    if (!active) return;
    setEditBuffer(noteBody === '// loading…' ? '' : noteBody);
    setEditing(true);
  };
  const cancelEdit = () => { setEditing(false); setEditBuffer(noteBody); };
  const saveEdit = async () => {
    if (!active) return;
    setSaving(true);
    setError('');
    try {
      await window.NC_API.put('/api/vault/note', { path: active, content: editBuffer });
      setNoteBody(editBuffer);
      setEditing(false);
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1500);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };
  const openRaw = () => {
    if (!active) return;
    window.open('/api/vault/file?path=' + encodeURIComponent(active), '_blank', 'noopener');
  };

  const openCreate = () => {
    const today = new Date().toISOString().slice(0, 10);
    setNewPath(`logs/${today}--note.md`);
    setNewContent(`# Note\n\n`);
    setCreateError('');
    setShowCreate(true);
  };
  const submitCreate = async () => {
    const path = newPath.trim();
    if (!path) { setCreateError('path is required'); return; }
    setCreateBusy(true);
    setCreateError('');
    try {
      const r = await window.NC_API.post('/api/vault/note', { path, content: newContent, type: 'note' });
      setShowCreate(false);
      // Refresh tree, then select the new note.
      try {
        const t = await window.NC_API.get('/api/vault/tree');
        if (t?.tree) window.NC_DATA.VAULT_TREE = t.tree;
        window.dispatchEvent(new CustomEvent('nc-data-tick'));
      } catch { /* tree reload optional */ }
      setActive(r?.path || path);
    } catch (err) {
      setCreateError(err.message);
    } finally {
      setCreateBusy(false);
    }
  };

  const syncTree = async () => {
    try {
      const t = await window.NC_API.get('/api/vault/tree');
      if (t?.tree) {
        window.NC_DATA.VAULT_TREE = t.tree;
        window.dispatchEvent(new CustomEvent('nc-data-tick'));
      }
    } catch { /* silent */ }
  };

  return (
    <div>
      <PageHeader title="The Vault" subtitle="// markdown vault · MCP-bridged · obsidian-compatible" right={<>
        <span className="tag green"><span className="dot green pulse" />connected</span>
        <span className="tag muted">vault: <span className="neonc">default</span></span>
        <button className="nc-btn" onClick={syncTree}><Icon name="refresh" size={12} /> Sync</button>
        <button className="nc-btn primary" onClick={openCreate}><Icon name="plus" size={12} /> New Note</button>
      </>} />

      <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr 280px', gap: 12 }}>
        {/* Tree */}
        <div className="nc-panel glow" style={{ padding: 0, height: 580, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--line-soft)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <input
              className="nc-input"
              placeholder="vault search..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{ fontSize: 11 }}
            />
            <div style={{ display: 'flex', gap: 6, justifyContent: 'space-between', alignItems: 'center' }}>
              <div className="label-tiny" style={{ color: 'var(--accent-2)' }}>
                {searchResults ? `${searchResults.length} hits` : 'tree'}
              </div>
              {!searchResults && (
                <div style={{ display: 'flex', gap: 4 }}>
                  <button className="nc-btn ghost" style={{ fontSize: 9, padding: '2px 6px' }} onClick={expandAll} title="Expand all">expand</button>
                  <button className="nc-btn ghost" style={{ fontSize: 9, padding: '2px 6px' }} onClick={collapseAll} title="Collapse all">collapse</button>
                </div>
              )}
              {searchResults && (
                <button className="nc-btn ghost" style={{ fontSize: 9, padding: '2px 6px' }} onClick={() => setSearch('')}>clear</button>
              )}
            </div>
          </div>
          <div style={{ flex: 1, overflow: 'auto', padding: '6px 0' }}>
            {searchResults ? <SearchList /> : <Tree items={VAULT_TREE} />}
          </div>
        </div>

        {/* Preview / Editor */}
        <div className="nc-panel glow" style={{ padding: 0, display: 'flex', flexDirection: 'column', height: 580, overflow: 'hidden' }}>
          <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--line-soft)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <div className="mono" style={{ fontSize: 11, color: 'var(--accent-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>{active || '— no file selected —'}</div>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              {savedFlash && <span className="tag green" style={{ fontSize: 9 }}>saved</span>}
              {error && !editing && <span className="tag red" style={{ fontSize: 9 }} title={error}>error</span>}
              {!editing ? (
                <>
                  <button className="nc-btn ghost" style={{ fontSize: 10 }} onClick={startEdit} disabled={!active}>edit</button>
                  <button className="nc-btn ghost" style={{ fontSize: 10 }} onClick={openRaw} disabled={!active}>open</button>
                </>
              ) : (
                <>
                  <button className="nc-btn ghost" style={{ fontSize: 10 }} onClick={cancelEdit} disabled={saving}>cancel</button>
                  <button className="nc-btn primary" style={{ fontSize: 10 }} onClick={saveEdit} disabled={saving}>{saving ? 'saving…' : 'save'}</button>
                </>
              )}
            </div>
          </div>
          {editing ? (
            <textarea
              className="mono"
              value={editBuffer}
              onChange={e => setEditBuffer(e.target.value)}
              spellCheck={false}
              style={{
                flex: 1, padding: 18, margin: 0, fontSize: 12, color: 'var(--text)',
                lineHeight: 1.7, background: 'rgba(0,8,20,0.4)', border: 'none', outline: 'none',
                resize: 'none', fontFamily: 'var(--mono)',
              }}
            />
          ) : (
            <pre className="mono" style={{ flex: 1, overflow: 'auto', padding: 18, margin: 0, fontSize: 12, color: 'var(--text-soft)', lineHeight: 1.7, background: 'transparent' }}>{noteBody}</pre>
          )}
          {error && editing && <div className="mono" style={{ padding: '6px 14px', fontSize: 10, color: 'var(--danger)', borderTop: '1px solid var(--line-soft)' }}>// {error}</div>}
        </div>

        {/* Side */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="nc-panel glow" style={{ padding: 14 }}>
            <div className="label-tiny neonc" style={{ marginBottom: 8 }}>MCP CONNECTION</div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', lineHeight: 1.7 }}>
              <div><span className="muted">server:</span> <span className="neonc">neurovault</span></div>
              <div><span className="muted">url:</span> wss://****.local</div>
              <div><span className="muted">vault:</span> default</div>
              <div><span className="muted">uuid:</span> 4f6···c92</div>
              <div><span className="muted">tools:</span> 4 / 4</div>
              <div><span className="muted">latency:</span> <span className="greenc">84ms</span></div>
            </div>
          </div>
          <div className="nc-panel glow" style={{ padding: 14 }}>
            <div className="label-tiny neonc" style={{ marginBottom: 8 }}>RECENT WRITES</div>
            {['insights/mcp-latency.md', 'agents/alfred/style.md', 'procedures/mcp-retry.md', 'logs/2026-04-30.md'].map((p, i) => (
              <div key={i} className="mono" style={{ fontSize: 11, padding: '5px 0', borderBottom: '1px dashed rgba(0,183,255,0.06)', display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: 'var(--text-soft)' }}>{p}</span>
                <span className="muted" style={{ fontSize: 9 }}>{i * 4 + 2}m</span>
              </div>
            ))}
          </div>
          <div className="nc-panel glow" style={{ padding: 14 }}>
            <div className="label-tiny neonc" style={{ marginBottom: 8 }}>FAILED SYNCS</div>
            <div className="mono muted" style={{ fontSize: 11 }}>// 0 in queue</div>
          </div>
        </div>
      </div>

      {/* New Note modal */}
      {showCreate && (
        <div
          onClick={() => !createBusy && setShowCreate(false)}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,4,12,0.78)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9500,
            backdropFilter: 'blur(2px)',
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            className="nc-panel glow"
            style={{ width: 'min(560px, 92vw)', padding: 18, background: '#07111f', border: '1px solid var(--line)' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <div className="label-tiny neonc">NEW NOTE</div>
              <button className="nc-btn ghost" style={{ fontSize: 10 }} onClick={() => setShowCreate(false)} disabled={createBusy}>×</button>
            </div>
            <label className="label-tiny" style={{ color: 'var(--muted)', display: 'block', marginBottom: 4 }}>path</label>
            <input
              className="nc-input"
              value={newPath}
              onChange={e => setNewPath(e.target.value)}
              placeholder="logs/2026-05-06--my-note.md"
              style={{ fontSize: 12, marginBottom: 10, fontFamily: 'var(--mono)' }}
              autoFocus
            />
            <label className="label-tiny" style={{ color: 'var(--muted)', display: 'block', marginBottom: 4 }}>content</label>
            <textarea
              className="mono"
              value={newContent}
              onChange={e => setNewContent(e.target.value)}
              spellCheck={false}
              style={{
                width: '100%', height: 200, padding: 10, fontSize: 12,
                background: 'rgba(0,8,20,0.4)', color: 'var(--text)',
                border: '1px solid var(--line-soft)', outline: 'none',
                resize: 'vertical', fontFamily: 'var(--mono)', lineHeight: 1.6,
              }}
            />
            {createError && <div className="mono" style={{ fontSize: 11, color: 'var(--danger)', marginTop: 8 }}>// {createError}</div>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button className="nc-btn ghost" onClick={() => setShowCreate(false)} disabled={createBusy}>cancel</button>
              <button className="nc-btn primary" onClick={submitCreate} disabled={createBusy}>{createBusy ? 'creating…' : 'create'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
window.Vault = Vault;
