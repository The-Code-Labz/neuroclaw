/* Library — permanent verbatim document storage.
 *
 * THIS IS NOT NOTEBOOKS. Notebooks chunk + embed + vector-search to produce a
 * synthesized answer (lossy). The Library stores the raw file forever and hands
 * back the LITERAL text via DocuFlow (exact). Store a textbook here, read the
 * exact wording of chapter 7 later.
 *
 * Backed by /api/library/*. Gated on DOC_ARCHIVE_ENABLED (Supabase storage).
 */

const libRaw = (path, method, body) =>
  fetch(path, {
    method, credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).then(r => r.json().catch(() => ({ ok: r.ok })));

const fmtBytes = (n) => {
  if (!n && n !== 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};

const fmtChars = (n) => (n || n === 0 ? `${n.toLocaleString()} chars` : '—');

const Library = () => {
  const [docs, setDocs]       = React.useState([]);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy]       = React.useState('');
  const [msg, setMsg]         = React.useState(null);
  const [filter, setFilter]   = React.useState('');
  const [tagFilter, setTagFilter] = React.useState('');
  const [urlInput, setUrlInput]   = React.useState('');
  const [tagsInput, setTagsInput] = React.useState('');

  // Reader state
  const [active, setActive]   = React.useState(null);   // document row
  const [text, setText]       = React.useState(null);   // { text, range, total_chars, ... }
  const [section, setSection] = React.useState('');
  const [reading, setReading] = React.useState(false);

  // Search state
  const [query, setQuery]     = React.useState('');
  const [matches, setMatches] = React.useState(null);

  const fileRef = React.useRef(null);

  const flash = (text, ok = true) => { setMsg({ text, ok }); setTimeout(() => setMsg(null), 6000); };

  const load = React.useCallback(async () => {
    const qs = new URLSearchParams();
    if (tagFilter) qs.set('tag', tagFilter);
    if (filter) qs.set('q', filter);
    const r = await libRaw(`/api/library${qs.toString() ? `?${qs}` : ''}`, 'GET');
    setDocs(Array.isArray(r.documents) ? r.documents : []);
    setLoading(false);
  }, [filter, tagFilter]);

  React.useEffect(() => { load(); }, [load]);

  const upload = async (files) => {
    if (!files?.length) return;
    setBusy('upload');
    const fd = new FormData();
    for (const f of files) fd.append('file', f);
    if (tagsInput.trim()) fd.append('tags', tagsInput.trim());
    try {
      const r = await fetch('/api/library/upload', { method: 'POST', credentials: 'same-origin', body: fd })
        .then(x => x.json().catch(() => ({ ok: false })));
      const dupes = (r.results || []).filter(x => x.deduped).length;
      flash(
        r.ok
          ? `Stored ${r.added} document(s)${dupes ? ` (${dupes} already in library)` : ''}`
          : `Stored ${r.added || 0}, failed ${r.failed || 0}`,
        !!r.ok,
      );
      await load();
    } catch (e) {
      flash(`Upload failed: ${e.message}`, false);
    } finally {
      setBusy('');
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const addUrl = async () => {
    const url = urlInput.trim();
    if (!url) return;
    setBusy('url');
    const tags = tagsInput.trim() ? tagsInput.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const r = await libRaw('/api/library/from-url', 'POST', { url, tags });
    flash(r.ok ? 'Document stored' : (r.error || 'failed'), !!r.ok);
    if (r.ok) { setUrlInput(''); await load(); }
    setBusy('');
  };

  const openDoc = async (doc, opts = {}) => {
    setActive(doc);
    setReading(true);
    setText(null);
    const qs = new URLSearchParams();
    if (opts.section) qs.set('section', opts.section);
    if (opts.char_offset !== undefined) qs.set('char_offset', String(opts.char_offset));
    const r = await libRaw(`/api/library/${doc.id}/text${qs.toString() ? `?${qs}` : ''}`, 'GET');
    setText(r.ok ? r : { error: r.error || 'failed to read' });
    setReading(false);
  };

  const runSearch = async () => {
    const q = query.trim();
    if (!q) { setMatches(null); return; }
    setBusy('search');
    const r = await libRaw(`/api/library/search?q=${encodeURIComponent(q)}`, 'GET');
    setMatches(r.ok ? (r.matches || []) : []);
    setBusy('');
  };

  // Soft by default — the Library is a shared corpus with no per-row ACL, so an
  // irreversible cross-principal delete is a real risk. Hard purge is opt-in.
  const del = async (doc, hard = false) => {
    const label = doc.title || doc.filename;
    const prompt = hard
      ? `PERMANENTLY purge "${label}" and its stored file? This cannot be undone.`
      : `Remove "${label}" from the library? The stored file is kept and this can be undone.`;
    if (!window.confirm(prompt)) return;
    setBusy(`del-${doc.id}`);
    const r = await libRaw(`/api/library/${doc.id}${hard ? '?hard=1' : ''}`, 'DELETE');
    flash(r.ok ? (hard ? 'Purged' : 'Removed (recoverable)') : (r.error || 'delete failed'), !!r.ok);
    if (r.ok) { if (active?.id === doc.id) { setActive(null); setText(null); } await load(); }
    setBusy('');
  };

  const allTags = React.useMemo(() => {
    const s = new Set();
    for (const d of docs) for (const t of (d.tags || [])) s.add(t);
    return [...s].sort();
  }, [docs]);

  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="mem-panel">
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h2 style={{ margin: 0 }}>Library</h2>
            <div className="muted label-tiny">
              Permanent document storage. Full verbatim text on demand — not RAG.
              For synthesized cross-document answers use Memory → Notebooks.
            </div>
          </div>
          <div className="muted label-tiny mono">{docs.length} document{docs.length === 1 ? '' : 's'}</div>
        </div>

        {msg && (
          <div className={msg.ok ? 'tag blue' : 'tag muted'} style={{ marginTop: 10, display: 'inline-block' }}>
            {msg.text}
          </div>
        )}

        {/* ── Add ── */}
        <div className="stack" style={{ gap: 8, marginTop: 14 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              ref={fileRef} type="file" multiple
              accept=".pdf,.docx,.epub,.txt,.md,.markdown,.html,.htm"
              onChange={e => upload([...e.target.files])}
              disabled={busy === 'upload'}
              style={{ flex: '1 1 260px' }}
            />
            <input
              className="nc-input" placeholder="tags (comma separated)"
              value={tagsInput} onChange={e => setTagsInput(e.target.value)}
              style={{ flex: '0 1 200px' }}
            />
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              className="nc-input" placeholder="…or paste a document URL (https://…)"
              value={urlInput} onChange={e => setUrlInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && addUrl()}
              style={{ flex: '1 1 320px' }}
            />
            <button className="nc-btn" onClick={addUrl} disabled={!urlInput.trim() || busy === 'url'}>
              {busy === 'url' ? 'Storing…' : 'Store from URL'}
            </button>
          </div>
          <div className="muted label-tiny">
            PDF · DOCX · EPUB · TXT · MD · HTML — stored permanently in Supabase, parsed by DocuFlow.
          </div>
        </div>
      </div>

      {/* ── Search across stored text ── */}
      <div className="mem-panel">
        <div className="label-tiny muted">Find literal text across the library (keyword, not semantic)</div>
        <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          <input
            className="nc-input" placeholder="exact words to find…"
            value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && runSearch()}
            style={{ flex: '1 1 320px' }}
          />
          <button className="nc-btn ghost" onClick={runSearch} disabled={busy === 'search'}>
            {busy === 'search' ? 'Searching…' : 'Search'}
          </button>
          {matches && <button className="nc-btn ghost" onClick={() => { setMatches(null); setQuery(''); }}>Clear</button>}
        </div>
        {matches && (
          <div className="stack" style={{ gap: 8, marginTop: 10 }}>
            {matches.length === 0 && <div className="muted label-tiny">No matches.</div>}
            {matches.map((m, i) => (
              <div key={i} className="stack" style={{ gap: 4, padding: 8, borderLeft: '2px solid var(--accent)' }}>
                <div className="label-tiny mono muted">
                  {m.title} · offset {m.char_offset.toLocaleString()}
                </div>
                <div className="mono" style={{ fontSize: '0.82em', whiteSpace: 'pre-wrap', opacity: 0.9 }}>
                  …{m.excerpt}…
                </div>
                <button
                  className="nc-btn ghost" style={{ alignSelf: 'flex-start' }}
                  onClick={() => {
                    const doc = docs.find(d => d.id === m.document_id);
                    if (doc) openDoc(doc, { char_offset: Math.max(0, m.char_offset - 1000) });
                  }}
                >Open here</button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Documents ── */}
      <div className="mem-panel">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
          <input
            className="nc-input" placeholder="filter by title / filename"
            value={filter} onChange={e => setFilter(e.target.value)}
            style={{ flex: '1 1 220px' }}
          />
          {allTags.length > 0 && (
            <select className="nc-input" value={tagFilter} onChange={e => setTagFilter(e.target.value)} style={{ flex: '0 1 160px' }}>
              <option value="">all tags</option>
              {allTags.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          )}
        </div>

        {loading && <div className="muted label-tiny">Loading…</div>}
        {!loading && docs.length === 0 && (
          <div className="muted label-tiny">
            Nothing stored yet. Upload a document above — it stays until you delete it.
          </div>
        )}

        <div className="stack" style={{ gap: 6 }}>
          {docs.map(d => (
            <div
              key={d.id}
              className="stack"
              style={{
                gap: 4, padding: 10, borderRadius: 6,
                border: active?.id === d.id ? '1px solid var(--accent)' : '1px solid transparent',
                background: 'rgba(255,255,255,0.02)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 auto', minWidth: 0 }}>
                  <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {d.title || d.filename}
                  </div>
                  <div className="label-tiny muted mono">
                    {d.filename} · {fmtBytes(d.size_bytes)} · {fmtChars(d.char_count)}
                    {d.parse_status !== 'done' && <> · <span className="tag muted">{d.parse_status}</span></>}
                    {d.source_kind === 'url' && <> · url</>}
                  </div>
                  {(d.tags || []).length > 0 && (
                    <div style={{ display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
                      {d.tags.map(t => <span key={t} className="tag blue label-tiny">{t}</span>)}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                  <button className="nc-btn" onClick={() => openDoc(d)}>Read</button>
                  <button className="nc-btn ghost" onClick={() => del(d)} disabled={busy === `del-${d.id}`}>Remove</button>
                  <button className="nc-btn ghost" title="Permanently purge — cannot be undone"
                          onClick={() => del(d, true)} disabled={busy === `del-${d.id}`}>Purge</button>
                </div>
              </div>
              {d.parse_error && <div className="label-tiny mono muted">parse error: {d.parse_error}</div>}
            </div>
          ))}
        </div>
      </div>

      {/* ── Reader ── */}
      {active && (
        <div className="mem-panel">
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontWeight: 600 }}>{active.title || active.filename}</div>
              {text?.ok && (
                <div className="label-tiny muted mono">
                  chars {text.range.char_offset.toLocaleString()}–
                  {(text.range.char_offset + text.range.char_limit).toLocaleString()} of {text.total_chars.toLocaleString()}
                  {' · '}<span className="tag blue">verbatim</span>
                  {' · '}{text.source === 'cache' ? 'cached parse' : 're-parsed from raw file'}
                </div>
              )}
            </div>
            <button className="nc-btn ghost" onClick={() => { setActive(null); setText(null); }}>Close</button>
          </div>

          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            <input
              className="nc-input" placeholder='jump to section, e.g. "Chapter 7"'
              value={section} onChange={e => setSection(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && openDoc(active, { section })}
              style={{ flex: '1 1 240px' }}
            />
            <button className="nc-btn ghost" onClick={() => openDoc(active, { section })} disabled={reading}>
              Go
            </button>
            <button className="nc-btn ghost" onClick={() => { setSection(''); openDoc(active); }} disabled={reading}>
              Start
            </button>
          </div>

          {reading && <div className="muted label-tiny" style={{ marginTop: 10 }}>Reading…</div>}
          {text?.error && <div className="tag muted" style={{ marginTop: 10 }}>{text.error}</div>}

          {text?.ok && (
            <>
              <pre
                className="mono"
                style={{
                  marginTop: 10, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                  maxHeight: '60vh', overflow: 'auto', fontSize: '0.85em',
                  background: 'rgba(0,0,0,0.25)', padding: 12, borderRadius: 6,
                }}
              >{text.text}</pre>
              <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                {text.range.char_offset > 0 && (
                  <button
                    className="nc-btn ghost"
                    onClick={() => openDoc(active, { char_offset: Math.max(0, text.range.char_offset - 40000) })}
                  >← Previous</button>
                )}
                {text.truncated && (
                  <button
                    className="nc-btn"
                    onClick={() => openDoc(active, { char_offset: text.next_cursor })}
                  >Next →</button>
                )}
                <button
                  className="nc-btn ghost"
                  onClick={() => navigator.clipboard?.writeText(text.text)}
                >Copy</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};

window.Library = Library;
