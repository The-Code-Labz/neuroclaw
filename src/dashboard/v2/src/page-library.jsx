/* Library — permanent verbatim document storage.
 *
 * THIS IS NOT NOTEBOOKS. Notebooks chunk + embed + vector-search to produce a
 * synthesized answer (lossy). The Library stores the raw file forever and hands
 * back the LITERAL text via DocuFlow (exact). Store a textbook here, read the
 * exact wording of chapter 7 later.
 *
 * Backed by /api/library/*. Gated on DOC_ARCHIVE_ENABLED (Supabase storage).
 *
 * Layout note: this page uses dedicated `.lib-*` classes, not the global
 * `.stack` (a horizontal flexbox on desktop — reusing it here previously
 * caused the whole page, including nested row groups, to lay out sideways
 * on wide viewports instead of the intended vertical panel stack).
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

// One row in the document rail. Split out so the overflow menu's keyboard
// and outside-click handling is scoped per-row instead of the whole list
// re-wiring document-level listeners on every render.
const DocRow = ({ doc, active, busy, onSelect, onRemove, onPurge }) => {
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [menuUp, setMenuUp] = React.useState(false); // flip above the trigger near the viewport bottom
  const btnRef = React.useRef(null);
  const menuRef = React.useRef(null);

  // The rail can be short (few documents) or the last row can sit near the
  // viewport edge — measure available space below the trigger and flip the
  // menu upward rather than letting it clip off-screen.
  React.useLayoutEffect(() => {
    if (!menuOpen || !btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    setMenuUp(window.innerHeight - rect.bottom < 100);
  }, [menuOpen]);

  React.useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e) => {
      if (menuRef.current?.contains(e.target) || btnRef.current?.contains(e.target)) return;
      setMenuOpen(false);
    };
    // Escape closes the menu AND returns focus to its trigger, so keyboard
    // users don't lose their place in the list.
    const onKey = (e) => {
      if (e.key === 'Escape') { setMenuOpen(false); btnRef.current?.focus(); }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const label = doc.title || doc.filename;
  const ext = (doc.filename || '').split('.').pop()?.toUpperCase();
  const busyDel = busy === `del-${doc.id}`;

  return (
    <li style={{ listStyle: 'none' }}>
      <div className={`lib-row ${active ? 'is-active' : ''}`}>
        <button
          type="button" className="lib-row-select"
          aria-current={active ? 'true' : undefined}
          onClick={() => onSelect(doc)}
        >
          <span className="lib-row-title">{label}</span>
          <span className="lib-row-meta">
            <span>{ext || doc.mime || 'file'}</span>
            <span>·</span>
            <span>{fmtBytes(doc.size_bytes)}</span>
            <span>·</span>
            <span>{fmtChars(doc.char_count)}</span>
            {doc.source_kind === 'url' && <><span>·</span><span>url</span></>}
            {/* Parse state is always spelled out in text — never color-only. */}
            {doc.parse_status !== 'done' && (
              <><span>·</span><span className={`tag ${doc.parse_status === 'failed' ? 'red' : 'amber'}`} style={{ fontSize: 9 }}>{doc.parse_status}</span></>
            )}
          </span>
          {doc.tags?.length > 0 && (
            <span className="lib-row-tags">
              {doc.tags.map(t => <span key={t} className="tag blue" style={{ fontSize: 9 }}>{t}</span>)}
            </span>
          )}
        </button>
        <div className="lib-row-menu-wrap">
          <button
            ref={btnRef} type="button" className="lib-row-menu-btn"
            aria-haspopup="menu" aria-expanded={menuOpen}
            aria-controls={`lib-menu-${doc.id}`}
            aria-label={`Actions for ${label}`}
            onClick={() => setMenuOpen(o => !o)}
          ><Icon name="menu" size={14}/></button>
          {menuOpen && (
            <div id={`lib-menu-${doc.id}`} ref={menuRef} role="menu" className={`lib-menu ${menuUp ? 'lib-menu--up' : ''}`}>
              <button
                role="menuitem" type="button" className="lib-menu-item" disabled={busyDel}
                onClick={() => { setMenuOpen(false); onRemove(doc); }}
              >Remove</button>
              <button
                role="menuitem" type="button" className="lib-menu-item is-danger" disabled={busyDel}
                title="Permanently purge — cannot be undone"
                onClick={() => { setMenuOpen(false); onPurge(doc); }}
              >Purge (permanent)</button>
            </div>
          )}
        </div>
      </div>
      {doc.parse_error && <div className="lib-row-error mono">parse error: {doc.parse_error}</div>}
    </li>
  );
};

const Library = () => {
  const [docs, setDocs]       = React.useState([]);
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy]       = React.useState('');
  const [msg, setMsg]         = React.useState(null);
  const msgTimer              = React.useRef(null);

  const [addOpen, setAddOpen]     = React.useState(false);
  const [tagFilter, setTagFilter] = React.useState('');
  const [urlInput, setUrlInput]   = React.useState('');
  const [tagsInput, setTagsInput] = React.useState('');

  // Unified search: scope decides whether `searchText` filters titles
  // (live, server-side ilike) or runs the literal full-text endpoint
  // (explicit action — a content scan is heavier than a title filter).
  const [scope, setScope]           = React.useState('titles'); // 'titles' | 'fulltext'
  const [searchText, setSearchText] = React.useState('');
  const [matches, setMatches]       = React.useState(null); // null = no search run yet

  // Reader state
  const [active, setActive]   = React.useState(null);   // selected document row
  const [text, setText]       = React.useState(null);   // { text, range, total_chars, ... }
  const [section, setSection] = React.useState('');
  const [reading, setReading] = React.useState(false);

  // Below 900px only one pane is visible at a time.
  const [mobilePane, setMobilePane] = React.useState('list'); // 'list' | 'reader'

  const fileRef = React.useRef(null);

  // Clear-then-set (next frame) so a repeated identical status message still
  // gets announced — screen readers generally don't re-announce an aria-live
  // region whose text content didn't change.
  const flash = (text, ok = true) => {
    setMsg(null);
    window.clearTimeout(msgTimer.current);
    requestAnimationFrame(() => {
      setMsg({ text, ok });
      msgTimer.current = window.setTimeout(() => setMsg(null), 6000);
    });
  };

  const load = React.useCallback(async () => {
    const qs = new URLSearchParams();
    if (tagFilter) qs.set('tag', tagFilter);
    if (scope === 'titles' && searchText.trim()) qs.set('q', searchText.trim());
    const r = await libRaw(`/api/library${qs.toString() ? `?${qs}` : ''}`, 'GET');
    setDocs(Array.isArray(r.documents) ? r.documents : []);
    setLoading(false);
  }, [tagFilter, scope, searchText]);

  React.useEffect(() => { load(); }, [load]);

  // Move focus into the add panel when it opens, for keyboard users.
  React.useEffect(() => { if (addOpen) fileRef.current?.focus(); }, [addOpen]);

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
    setMobilePane('reader');
    const qs = new URLSearchParams();
    if (opts.section) qs.set('section', opts.section);
    if (opts.char_offset !== undefined) qs.set('char_offset', String(opts.char_offset));
    const r = await libRaw(`/api/library/${doc.id}/text${qs.toString() ? `?${qs}` : ''}`, 'GET');
    setText(r.ok ? r : { error: r.error || 'failed to read' });
    setReading(false);
  };

  const runSearch = async () => {
    const q = searchText.trim();
    if (!q) { setMatches(null); return; }
    setBusy('search');
    const r = await libRaw(`/api/library/search?q=${encodeURIComponent(q)}`, 'GET');
    setMatches(r.ok ? (r.matches || []) : []);
    setBusy('');
  };

  const switchScope = (next) => {
    setScope(next);
    if (next === 'titles') setMatches(null); // stale results from the other mode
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

  // /api/library/search has no tag param — narrow its results client-side
  // using the tags already on the (tag-filtered) doc list.
  const visibleMatches = React.useMemo(() => {
    if (!matches || !tagFilter) return matches;
    return matches.filter(m => (docs.find(d => d.id === m.document_id)?.tags || []).includes(tagFilter));
  }, [matches, tagFilter, docs]);

  const openMatch = (m) => {
    const doc = docs.find(d => d.id === m.document_id);
    if (doc) openDoc(doc, { char_offset: Math.max(0, m.char_offset - 1000) });
  };

  return (
    <div>
      <PageHeader
        title="Library"
        subtitle="Permanent sources · exact text · stored indefinitely"
        right={<>
          <span className="muted label-tiny mono" style={{ alignSelf: 'center' }}>
            {docs.length} document{docs.length === 1 ? '' : 's'}
          </span>
          <button
            type="button" className="nc-btn primary" onClick={() => setAddOpen(o => !o)}
            aria-expanded={addOpen} aria-controls="lib-add-panel"
          >{addOpen ? 'Close' : '+ Add document'}</button>
        </>}
      />

      {msg && (
        <div className={`lib-msg ${msg.ok ? 'is-ok' : 'is-err'}`} role="status" aria-live="polite" style={{ marginBottom: 12 }}>
          {msg.text}
        </div>
      )}

      {/* Addition is not a permanent panel — it expands below the header on
          demand so the document rail + reader stay the primary surface. */}
      {addOpen && (
        <div id="lib-add-panel" className="mem-panel" style={{ marginBottom: 16 }}>
          <div className="lib-add-grid">
            <div className="lib-add-section">
              <h3 className="lib-add-heading">Upload files</h3>
              <div
                className="lib-dropzone"
                onDragOver={e => { e.preventDefault(); e.currentTarget.classList.add('is-drag'); }}
                onDragLeave={e => e.currentTarget.classList.remove('is-drag')}
                onDrop={e => {
                  e.preventDefault();
                  e.currentTarget.classList.remove('is-drag');
                  upload([...e.dataTransfer.files]);
                }}
              >
                <label htmlFor="lib-file-input" className="lib-dropzone-text">
                  Drag files here, or choose files
                </label>
                {/* Real file input — no fake drop-zone control. */}
                <input
                  id="lib-file-input" ref={fileRef} type="file" multiple
                  accept=".pdf,.docx,.epub,.txt,.md,.markdown,.html,.htm"
                  onChange={e => upload([...e.target.files])}
                  disabled={busy === 'upload'}
                />
              </div>
              <div className="muted label-tiny" style={{ marginTop: 8 }}>
                PDF · DOCX · EPUB · TXT · MD · HTML — stored permanently in Supabase, parsed by DocuFlow.
              </div>
              {busy === 'upload' && <div className="muted label-tiny" role="status" style={{ marginTop: 6 }}>Uploading…</div>}
            </div>
            <div className="lib-add-section">
              <h3 className="lib-add-heading">Import from URL</h3>
              <label htmlFor="lib-url-input" className="label-tiny muted" style={{ display: 'block', marginBottom: 4 }}>Document URL</label>
              <input
                id="lib-url-input" className="nc-input" placeholder="https://…"
                value={urlInput} onChange={e => setUrlInput(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && addUrl()}
              />
              <button type="button" className="nc-btn" style={{ marginTop: 8 }} onClick={addUrl} disabled={!urlInput.trim() || busy === 'url'}>
                {busy === 'url' ? 'Storing…' : 'Store from URL'}
              </button>
            </div>
          </div>
          <div className="lib-add-tags">
            <label htmlFor="lib-tags-input" className="label-tiny muted">Tags (comma separated) — applied to the next document added</label>
            <input id="lib-tags-input" className="nc-input" value={tagsInput} onChange={e => setTagsInput(e.target.value)} placeholder="e.g. research, contracts" />
          </div>
        </div>
      )}

      <div className="lib-toolbar">
        <div className="lib-search-group" role="search" aria-label="Search library">
          <label htmlFor="lib-search-input" className="sr-only">
            {scope === 'titles' ? 'Filter by title or filename' : 'Search exact text across documents'}
          </label>
          <input
            id="lib-search-input" className="nc-input"
            placeholder={scope === 'titles' ? 'Filter by title or filename…' : 'Exact words to find…'}
            value={searchText} onChange={e => setSearchText(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && scope === 'fulltext' && runSearch()}
          />
          {scope === 'fulltext' && (
            <button type="button" className="nc-btn ghost" onClick={runSearch} disabled={busy === 'search'}>
              {busy === 'search' ? 'Searching…' : 'Search'}
            </button>
          )}
        </div>
        <div className="lib-scope-seg" role="group" aria-label="Search scope">
          <button
            type="button" className={`lib-seg-btn ${scope === 'titles' ? 'is-active' : ''}`}
            aria-pressed={scope === 'titles'} onClick={() => switchScope('titles')}
          >Titles</button>
          <button
            type="button" className={`lib-seg-btn ${scope === 'fulltext' ? 'is-active' : ''}`}
            aria-pressed={scope === 'fulltext'} onClick={() => switchScope('fulltext')}
          >Full text</button>
        </div>
        {allTags.length > 0 && (
          <div className="lib-tag-filter">
            <label htmlFor="lib-tag-select" className="sr-only">Filter by tag</label>
            <select id="lib-tag-select" className="nc-select" value={tagFilter} onChange={e => setTagFilter(e.target.value)}>
              <option value="">All tags</option>
              {allTags.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
        )}
        <div className="lib-scope-note muted label-tiny mono">
          {scope === 'fulltext' ? 'Exact text match — not semantic.' : 'Matches document title or filename.'}
        </div>
      </div>

      <div className="lib-mobile-tabs">
        <button type="button" className={`nc-btn ghost ${mobilePane === 'list' ? 'is-active' : ''}`} aria-pressed={mobilePane === 'list'} onClick={() => setMobilePane('list')}>Documents</button>
        <button type="button" className={`nc-btn ghost ${mobilePane === 'reader' ? 'is-active' : ''}`} aria-pressed={mobilePane === 'reader'} onClick={() => setMobilePane('reader')} disabled={!active}>Reader</button>
      </div>

      <div className="lib-split">
        {/* ── Document rail ── */}
        <div className={`lib-rail ${mobilePane === 'reader' ? 'lib-mobile-hide' : ''}`}>
          {scope === 'titles' ? (
            <ul className="lib-rail-list" style={{ margin: 0, padding: 0 }}>
              {loading && [0, 1, 2, 3].map(i => <li key={i} style={{ listStyle: 'none' }}><div className="lib-skel-row"/></li>)}
              {!loading && docs.length === 0 && (
                <li style={{ listStyle: 'none' }}>
                  <div className="lib-empty mem-panel">
                    {tagFilter || searchText.trim()
                      ? 'No documents match your filter.'
                      : 'Nothing stored yet. Use “+ Add document” above — it stays until you delete it.'}
                  </div>
                </li>
              )}
              {!loading && docs.map(d => (
                <DocRow
                  key={d.id} doc={d} active={active?.id === d.id} busy={busy}
                  onSelect={openDoc} onRemove={doc => del(doc, false)} onPurge={doc => del(doc, true)}
                />
              ))}
            </ul>
          ) : (
            <div className="lib-rail-list">
              {visibleMatches === null && (
                <div className="lib-hint mem-panel">Press Enter or Search to run a literal, exact-text search.</div>
              )}
              {visibleMatches !== null && visibleMatches.length === 0 && (
                <div className="lib-empty mem-panel">No matches{searchText.trim() ? ` for "${searchText.trim()}"` : ''}.</div>
              )}
              {visibleMatches?.map((m, i) => (
                <div key={i} className="lib-match">
                  <div className="lib-match-meta mono">{m.title} · offset {m.char_offset.toLocaleString()}</div>
                  <div className="lib-match-excerpt mono">…{m.excerpt}…</div>
                  <button type="button" className="nc-btn ghost" style={{ alignSelf: 'flex-start' }} onClick={() => openMatch(m)}>Open here</button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── Reader ── */}
        <div className={`lib-reader ${mobilePane === 'list' ? 'lib-mobile-hide' : ''}`}>
          {!active && <div className="lib-reader-empty">Select a document to read its verbatim text.</div>}
          {active && (
            <>
              <div className="lib-reader-head">
                <div style={{ minWidth: 0 }}>
                  <div className="lib-reader-title">{active.title || active.filename}</div>
                  {text?.ok && (
                    <div className="lib-reader-meta mono">
                      chars {text.range.char_offset.toLocaleString()}–{(text.range.char_offset + text.range.char_limit).toLocaleString()} of {text.total_chars.toLocaleString()}
                      {' · '}<span className="tag blue" style={{ fontSize: 9 }}>verbatim</span>
                      {' · '}{text.source === 'cache' ? 'cached parse' : 're-parsed from raw file'}
                    </div>
                  )}
                </div>
                <button type="button" className="nc-btn ghost" onClick={() => { setActive(null); setText(null); setMobilePane('list'); }}>Close</button>
              </div>

              <div className="lib-reader-section">
                <input
                  className="nc-input" placeholder='Jump to section, e.g. "Chapter 7"'
                  value={section} onChange={e => setSection(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && openDoc(active, { section })}
                  style={{ flex: '1 1 220px' }}
                />
                <button type="button" className="nc-btn ghost" onClick={() => openDoc(active, { section })} disabled={reading}>Go</button>
                <button type="button" className="nc-btn ghost" onClick={() => { setSection(''); openDoc(active); }} disabled={reading}>Start</button>
              </div>

              {reading && <div className="muted label-tiny" role="status" style={{ padding: '10px 16px' }}>Reading…</div>}
              {text?.error && <div className="tag red" role="status" style={{ margin: '10px 16px' }}>{text.error}</div>}

              {text?.ok && (
                <>
                  <div className="lib-reader-body-wrap">
                    <div className="lib-reader-body">{text.text}</div>
                  </div>
                  <div className="lib-reader-actions">
                    {text.range.char_offset > 0 && (
                      <button type="button" className="nc-btn ghost" onClick={() => openDoc(active, { char_offset: Math.max(0, text.range.char_offset - 40000) })}>← Previous</button>
                    )}
                    {text.truncated && (
                      <button type="button" className="nc-btn" onClick={() => openDoc(active, { char_offset: text.next_cursor })}>Next →</button>
                    )}
                    <button type="button" className="nc-btn ghost" onClick={() => navigator.clipboard?.writeText(text.text)}>Copy</button>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};

window.Library = Library;
