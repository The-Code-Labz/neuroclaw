/* Artifacts — read-only browse of the agent workspace sandbox
 * (workspaces/<session>/<agent>/). Shows what an agent actually built even when
 * a mid-task error swallowed the chat reply. List workspaces → files → preview. */
const Artifacts = () => {
  const [entries, setEntries]   = React.useState(null); // null = loading
  const [sel, setSel]           = React.useState(null); // { session, agent }
  const [files, setFiles]       = React.useState(null);
  const [preview, setPreview]   = React.useState(null); // { file, data }
  const [err, setErr]           = React.useState('');
  // Tree navigation. A flat recursive list truncates hard on 30k-file projects,
  // so browsing is directory-at-a-time; `meta` carries the honest total.
  const [cwd, setCwd]           = React.useState('');   // relPath of current dir
  const [dirs, setDirs]         = React.useState([]);
  const [meta, setMeta]         = React.useState(null); // { total, truncated, totalPartial }

  const loadEntries = React.useCallback(async () => {
    setErr('');
    try {
      const r = await fetch('/api/workspace-artifacts', { credentials: 'same-origin' });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'failed to load');
      setEntries(j.items);
    } catch (e) { setErr(e.message); setEntries([]); }
  }, []);

  React.useEffect(() => { loadEntries(); }, [loadEntries]);

  // Browse one directory (immediate children only — never truncates).
  const openDir = React.useCallback(async (e, relDir) => {
    setFiles(null); setDirs([]); setPreview(null);
    try {
      const r = await fetch(`/api/workspace-artifacts/${encodeURIComponent(e.session)}/${encodeURIComponent(e.agent)}/dir?path=${encodeURIComponent(relDir || '')}`, { credentials: 'same-origin' });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'failed');
      setDirs(j.dirs || []); setFiles(j.files || []); setCwd(j.relDir === '.' ? '' : j.relDir || '');
    } catch { setDirs([]); setFiles([]); }
  }, []);

  const openWorkspace = async (e) => {
    setSel(e); setCwd(''); setMeta(null);
    // Honest total for the header, alongside the directory view.
    fetch(`/api/workspace-artifacts/${encodeURIComponent(e.session)}/${encodeURIComponent(e.agent)}/files`, { credentials: 'same-origin' })
      .then((r) => r.json())
      .then((j) => { if (j.ok) setMeta({ total: j.total, truncated: j.truncated, totalPartial: j.totalPartial }); })
      .catch(() => {});
    await openDir(e, '');
  };

  // Breadcrumb segments for the current directory.
  const crumbs = cwd ? cwd.split('/').filter(Boolean) : [];

  const rawUrl = (f) =>
    `/api/workspace-artifacts/${encodeURIComponent(sel.session)}/${encodeURIComponent(sel.agent)}/raw?path=${encodeURIComponent(f.relPath)}`;

  const openFile = async (f) => {
    setPreview({ file: f, data: null });
    if (f.kind === 'text') {
      try {
        const r = await fetch(`/api/workspace-artifacts/${encodeURIComponent(sel.session)}/${encodeURIComponent(sel.agent)}/file?path=${encodeURIComponent(f.relPath)}`, { credentials: 'same-origin' });
        const j = await r.json();
        setPreview({ file: f, data: j.ok ? j : { content: `Error: ${j.error}`, truncated: false } });
      } catch (e) { setPreview({ file: f, data: { content: `Error: ${e.message}`, truncated: false } }); }
    }
  };

  const fmtBytes = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b/1024).toFixed(1)} KB` : `${(b/1048576).toFixed(1)} MB`;
  const ago = (ms) => {
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    if (m < 1440) return `${Math.round(m/60)}h ago`;
    return `${Math.round(m/1440)}d ago`;
  };
  const kindIcon = (k) => ({ text: '📄', image: '🖼', video: '🎬', audio: '🎵', pdf: '📕', binary: '⬢' }[k] || '⬢');

  const prettySession = (s) => s === '_shared' ? '_shared' : s === '_persistent' ? '_persistent' : s.length > 14 ? s.slice(0, 8) + '…' + s.slice(-4) : s;

  return (
    <div>
      <PageHeader title="Artifacts" subtitle="// what agents built — scoped workspace sandbox" right={
        <button className="nc-btn" onClick={loadEntries}><Icon name="refresh" size={12}/> Refresh</button>
      }/>

      {err && <div className="mono" style={{ color: 'var(--danger)', fontSize: 11, marginBottom: 10 }}>{err}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: '260px 1fr', gap: 12 }}>
        {/* Workspace list */}
        <Section title="WORKSPACES">
          {entries === null && <div className="mono muted" style={{ fontSize: 11 }}>Loading…</div>}
          {entries?.length === 0 && <div className="mono muted" style={{ fontSize: 11 }}>No agent output yet.</div>}
          <div style={{ maxHeight: 520, overflowY: 'auto' }}>
            {entries?.map((e) => {
              const active = sel && sel.session === e.session && sel.agent === e.agent;
              return (
                <div key={`${e.session}/${e.agent}`} onClick={() => openWorkspace(e)}
                     className={active ? 'ob-row ob-active-row' : 'ob-row'}
                     style={{ marginBottom: 2 }}>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--text)' }}>
                    {e.entryKind === 'project' ? '📁 ' : ''}{e.agent}
                  </div>
                  <div className="mono muted" style={{ fontSize: 9 }}>
                    {prettySession(e.session)} · {e.countPartial ? '≥' : ''}{(e.fileCount ?? 0).toLocaleString()} file{e.fileCount === 1 ? '' : 's'} · {ago(e.mtime)}
                  </div>
                </div>
              );
            })}
          </div>
        </Section>

        {/* Files + preview */}
        <Section title={sel ? `FILES · ${sel.agent}` : 'FILES'}>
          {!sel && <div className="mono muted" style={{ fontSize: 11 }}>Select a workspace to browse its files.</div>}
          {sel && files === null && <div className="mono muted" style={{ fontSize: 11 }}>Loading files…</div>}

          {/* Breadcrumb + honest total. The old flat list silently showed 200 of
              32,044; now the tree is walkable and the count is stated. */}
          {sel && files !== null && (
            <div className="mono muted" style={{ fontSize: 9, marginBottom: 6, display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
              <span onClick={() => openDir(sel, '')} style={{ cursor: 'pointer', color: cwd ? 'var(--accent)' : 'var(--text)' }}>{sel.agent}</span>
              {crumbs.map((seg, i) => (
                <span key={i}>
                  <span style={{ opacity: 0.5 }}> / </span>
                  <span onClick={() => openDir(sel, crumbs.slice(0, i + 1).join('/'))}
                        style={{ cursor: 'pointer', color: i === crumbs.length - 1 ? 'var(--text)' : 'var(--accent)' }}>{seg}</span>
                </span>
              ))}
              {meta && (
                <span style={{ marginLeft: 'auto', opacity: 0.7 }}>
                  {meta.totalPartial ? '≥' : ''}{(meta.total ?? 0).toLocaleString()} files total
                </span>
              )}
            </div>
          )}

          {sel && files !== null && dirs.length === 0 && files.length === 0 && (
            <div className="mono muted" style={{ fontSize: 11 }}>Empty directory.</div>
          )}

          {sel && files !== null && (dirs.length > 0 || files.length > 0) && (
            <div style={{ display: 'grid', gridTemplateColumns: preview ? '1fr 1.4fr' : '1fr', gap: 12 }}>
              <div style={{ maxHeight: 500, overflowY: 'auto' }}>
                {/* Folders first — this is what makes a 30k-file project browsable. */}
                {cwd && (
                  <div onClick={() => openDir(sel, crumbs.slice(0, -1).join('/'))} className="ob-row"
                       style={{ display: 'flex', alignItems: 'center', gap: 6, borderBottom: '1px solid var(--line-soft)' }}>
                    <span style={{ fontSize: 12 }}>↩</span>
                    <div className="mono" style={{ fontSize: 11 }}>..</div>
                  </div>
                )}
                {dirs.map((d) => (
                  <div key={d.relPath} onClick={() => openDir(sel, d.relPath)} className="ob-row"
                       style={{ display: 'flex', alignItems: 'center', gap: 6, borderBottom: '1px solid var(--line-soft)' }}>
                    <span style={{ fontSize: 12 }}>📁</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="mono" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name}/</div>
                      <div className="mono muted" style={{ fontSize: 9 }}>{ago(d.mtime)}</div>
                    </div>
                  </div>
                ))}
                {files.map((f) => {
                  const active = preview && preview.file.relPath === f.relPath;
                  return (
                    <div key={f.relPath} onClick={() => openFile(f)}
                         className={active ? 'ob-row ob-active-row' : 'ob-row'}
                         style={{ display: 'flex', alignItems: 'center', gap: 6, borderBottom: '1px solid var(--line-soft)' }}>
                      <span style={{ fontSize: 12 }}>{kindIcon(f.kind)}</span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="mono" style={{ fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name || f.relPath}</div>
                        <div className="mono muted" style={{ fontSize: 9 }}>{fmtBytes(f.bytes)} · {ago(f.mtime)}</div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {preview && (
                <div style={{ minWidth: 0 }}>
                  <div className="mono muted" style={{ fontSize: 9, marginBottom: 6, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preview.file.relPath}</span>
                    <a className="nc-btn" href={rawUrl(preview.file)} target="_blank" rel="noreferrer" style={{ fontSize: 9, padding: '2px 6px', textDecoration: 'none', flexShrink: 0 }}>Open ↗</a>
                  </div>
                  {preview.file.kind === 'image' && (
                    <img src={rawUrl(preview.file)} alt={preview.file.name}
                         className="ob-preview-box" style={{ maxWidth: '100%' }}/>
                  )}
                  {preview.file.kind === 'video' && (
                    <video src={rawUrl(preview.file)} controls style={{ maxWidth: '100%', borderRadius: 2 }}/>
                  )}
                  {preview.file.kind === 'audio' && (
                    <audio src={rawUrl(preview.file)} controls style={{ width: '100%' }}/>
                  )}
                  {preview.file.kind === 'pdf' && (
                    <iframe src={rawUrl(preview.file)} title={preview.file.name} style={{ width: '100%', height: 480, border: '1px solid var(--line-soft)', borderRadius: 2 }}/>
                  )}
                  {preview.file.kind === 'text' && (
                    preview.data === null
                      ? <div className="mono muted" style={{ fontSize: 11 }}>Loading…</div>
                      : <>
                          {preview.data.truncated && <div className="mono" style={{ fontSize: 9, color: 'var(--amber)', marginBottom: 4 }}>⚠ truncated to 1 MB</div>}
                          <pre className="mono ob-preview-box" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 480, overflowY: 'auto', margin: 0, padding: 8 }}>{preview.data.content}</pre>
                        </>
                  )}
                  {preview.file.kind === 'binary' && (
                    <div className="mono muted" style={{ fontSize: 11 }}>Binary file · {fmtBytes(preview.file.bytes)} — use Open ↗ to download.</div>
                  )}
                </div>
              )}
            </div>
          )}
        </Section>
      </div>
    </div>
  );
};

Object.assign(window, { Artifacts });
