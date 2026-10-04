/* Notes v4 — shared notepad with a real left/right split layout.
 * Long-form markdown any agent can write; the human edits/copies here.
 * Left: note list. Right: rendered markdown / raw / edit with one-click copy.
 * Backed by /api/notes/*. */

const noteApi = (path, method, body) =>
  fetch(path, {
    method: method || 'GET', credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).then(r => r.json().catch(() => ({ ok: r.ok })));

const renderMd = (src) => {
  if (!src) return '';
  if (!window.marked) return null;
  try {
    const fn = window.marked.parse || window.marked;
    return fn(src, { mangle: false, headerIds: true });
  } catch { return null; }
};

const fmtWhen = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

/* Highlight occurrences of `term` in `text` as React elements — deliberately
 * NOT innerHTML. Note bodies are agent-authored, and this page already pipes
 * trusted-ish markdown through dangerouslySetInnerHTML; routing raw matched
 * text through the HTML parser too would widen that surface for free. */
const Highlight = ({ text, term }) => {
  if (!term || !text) return text || null;
  const hay = text.toLowerCase(), needle = term.toLowerCase();
  const parts = []; let from = 0, k = 0;
  while (k < 60) { // cap: a 1-char term in a 220-char snippet must not loop long
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={`h${k++}`} className="nt-hl">{text.slice(at, at + term.length)}</mark>);
    from = at + term.length;
  }
  if (!parts.length) return text;
  if (from < text.length) parts.push(text.slice(from));
  return parts;
};

const SEARCH_MIN = 2;

const Notes = () => {
  const [notes, setNotes]     = React.useState([]);
  const [activeId, setActiveId] = React.useState(null);
  const [note, setNote]       = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  const [mode, setMode]       = React.useState('view');
  const [busy, setBusy]       = React.useState('');
  const [msg, setMsg]         = React.useState(null);
  const [showArchived, setShowArchived] = React.useState(false);
  const [draft, setDraft]     = React.useState({ title: '', content: '' });
  const [mobilePane, setMobilePane] = React.useState('list'); // 'list' | 'note' — narrow-viewport toggle
  const [query, setQuery]     = React.useState('');    // what's in the box
  const [term, setTerm]       = React.useState('');    // debounced, what we searched
  const [searched, setSearched] = React.useState(false);

  const flash = (text, ok = true) => { setMsg({ text, ok }); setTimeout(() => setMsg(null), 4000); };

  // Debounce so search-as-you-type doesn't fire a full-corpus scan per keystroke.
  React.useEffect(() => {
    const t = setTimeout(() => setTerm(query.trim()), 220);
    return () => clearTimeout(t);
  }, [query]);

  // Monotonic request id: typing fast overlaps requests, and without this a
  // slow earlier response can land last and overwrite newer results.
  const reqSeq = React.useRef(0);

  const load = React.useCallback(async () => {
    const seq = ++reqSeq.current;
    const qs = [];
    if (showArchived) qs.push('archived=1');
    // encodeURIComponent is load-bearing, and measured against this stack:
    // unencoded, `a&b` truncates to `a` (it becomes a second query param) and
    // `C++` silently arrives as `C  ` (`+` decodes to a space). `%` and `#`
    // happen to survive here, so don't "simplify" this away on that evidence.
    if (term.length >= SEARCH_MIN) qs.push(`q=${encodeURIComponent(term)}`);
    const r = await noteApi(`/api/notes${qs.length ? `?${qs.join('&')}` : ''}`);
    if (seq !== reqSeq.current) return; // a newer request already won
    setNotes(Array.isArray(r.items) ? r.items : []);
    setSearched(r.searched === true);
    setLoading(false);
  }, [showArchived, term]);

  const loadNote = React.useCallback(async (id) => {
    if (!id) { setNote(null); return; }
    const r = await noteApi(`/api/notes/${id}`);
    if (r.ok) setNote(r.note);
  }, []);

  React.useEffect(() => { load(); }, [load]);
  React.useEffect(() => { loadNote(activeId); setMode('view'); }, [activeId, loadNote]);

  React.useEffect(() => {
    const t = setInterval(() => {
      if (mode === 'edit') return;
      load();
      if (activeId) loadNote(activeId);
    }, 8000);
    return () => clearInterval(t);
  }, [mode, activeId, load, loadNote]);

  const createNote = async () => {
    setBusy('new');
    const r = await noteApi('/api/notes', 'POST', { title: 'Untitled note', content: '', author: 'User' });
    setBusy('');
    if (r.ok) { await load(); setActiveId(r.note.id); setDraft({ title: r.note.title, content: r.note.content }); setMode('edit'); setMobilePane('note'); }
    else flash('create failed', false);
  };

  const startEdit = () => { if (note) { setDraft({ title: note.title, content: note.content }); setMode('edit'); } };

  const save = async () => {
    if (!note) return;
    setBusy('save');
    const r = await noteApi(`/api/notes/${note.id}`, 'PATCH', { title: draft.title, content: draft.content });
    setBusy('');
    if (r.ok) { setNote(r.note); setMode('view'); flash('Saved'); load(); }
    else flash('save failed', false);
  };

  const patch = async (fields) => {
    if (!note) return;
    const r = await noteApi(`/api/notes/${note.id}`, 'PATCH', fields);
    if (r.ok) { setNote(r.note); load(); }
  };

  const del = async () => {
    if (!note || !confirm(`Delete note "${note.title}"? This can't be undone.`)) return;
    await noteApi(`/api/notes/${note.id}`, 'DELETE');
    setActiveId(null); setNote(null); flash('Deleted'); load();
  };

  const copy = async () => {
    if (!note) return;
    try { await navigator.clipboard.writeText(note.content || ''); flash('Copied markdown to clipboard'); }
    catch { flash('copy failed — select & copy manually', false); }
  };

  const html = mode === 'view' && note ? renderMd(note.content) : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <PageHeader title="Notes" subtitle="// shared notepad · long-form markdown agents write & you copy · no length limit" right={<>
        <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
          <input className="nc-input mono" value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape') setQuery(''); }}
            placeholder="search titles & bodies…" spellCheck={false}
            style={{ fontSize: 11, width: 210, paddingRight: query ? 22 : 8 }} />
          {query && <button className="nc-btn ghost" onClick={() => setQuery('')} title="Clear (Esc)"
            style={{ position: 'absolute', right: 2, padding: '0 5px', fontSize: 11, lineHeight: 1.4, border: 'none', background: 'none' }}>×</button>}
        </div>
        <label className="mono" style={{ fontSize: 10, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 5 }}>
          <input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> archived
        </label>
        <button className="nc-btn" onClick={load}><Icon name="refresh" size={12}/> Refresh</button>
        <button className="nc-btn" onClick={createNote} disabled={busy === 'new'}>+ New note</button>
      </>}/>

      {msg && <div className="nc-panel" style={{ padding: '8px 12px', marginBottom: 12, borderColor: msg.ok ? 'var(--accent)' : 'var(--error)' }}>
        <span className="mono" style={{ fontSize: 12, color: msg.ok ? 'var(--accent)' : 'var(--error)' }}>{msg.text}</span>
      </div>}

      {loading ? <div className="mono muted" style={{ padding: 24 }}>loading notes…</div> : (
      <>
      <div className="nt-mobile-tabs">
        <button className={`nc-btn ghost ${mobilePane === 'list' ? 'active' : ''}`} onClick={() => setMobilePane('list')}><Icon name="sessions" size={12}/> List</button>
        <button className={`nc-btn ghost ${mobilePane === 'note' ? 'active' : ''}`} onClick={() => setMobilePane('note')} disabled={!note}><Icon name="docs" size={12}/> Note</button>
      </div>
      <div className="split-view">
        {/* Note list */}
        <div className={`split-sidebar notes-list ${mobilePane === 'note' ? 'nt-mobile-hide' : ''}`}>
          {searched && <div className="mono" style={{ fontSize: 10, color: 'var(--text-secondary)', padding: '0 2px 8px' }}>
            {notes.length} match{notes.length === 1 ? '' : 'es'} for <span className="neonc">{term}</span>
            {' · '}<a onClick={() => setQuery('')} style={{ cursor: 'pointer' }} className="muted">clear</a>
          </div>}
          {notes.length === 0 && (searched
            ? <div className="nc-panel" style={{ padding: 14 }}>
                <div className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                  No note contains <span className="neonc">{term}</span>.
                  <br/><span className="muted">Titles and full bodies are both searched{showArchived ? '' : '; archived notes are not'}.</span>
                </div>
              </div>
            : <div className="nc-panel" style={{ padding: 14 }}>
                <div className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.6 }}>No notes yet.<br/><span className="muted">Agents can write here with <span className="neonc">write_note</span> / <span className="neonc">append_note</span>, or make one yourself.</span></div>
              </div>)}
          {notes.map(n => (
            <div key={n.id}
              className={`nt-card notes-list-item ${activeId === n.id ? 'is-active' : ''} ${n.pinned ? 'is-pinned' : ''} ${n.archived ? 'is-archived' : ''}`}
              onClick={() => { setActiveId(n.id); setMobilePane('note'); }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                <div className="mono" style={{ fontSize: 13, color: 'var(--text-primary)', wordBreak: 'break-word' }}>
                  {n.pinned ? <Icon name="pin" size={11} style={{ color: 'var(--accent)', marginRight: 4, verticalAlign: -1 }} /> : null}
                  {searched ? <Highlight text={n.title} term={term} /> : n.title}
                </div>
              </div>
              {/* When searching, show the matched context rather than the first
                  240 chars — the match is usually nowhere near the start. */}
              {searched && n.snippet
                ? <div className="mono" style={{ fontSize: 10, color: 'var(--text-secondary)', marginTop: 4, lineHeight: 1.5, maxHeight: 44, overflow: 'hidden', wordBreak: 'break-word' }}><Highlight text={n.snippet} term={term} /></div>
                : n.preview && <div className="mono" style={{ fontSize: 10, color: 'var(--text-secondary)', marginTop: 4, lineHeight: 1.5, maxHeight: 30, overflow: 'hidden' }}>{n.preview}</div>}
              <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                <span className="tag accent" style={{ fontSize: 9 }}>{n.author}</span>
                <span className="tag blue" style={{ fontSize: 9 }}>{n.chars} char{n.chars === 1 ? '' : 's'}</span>
                {/* Says WHY the note matched when the body doesn't show it. */}
                {searched && !n.snippet && n.titleMatch ? <span className="tag" style={{ fontSize: 9 }}>title match</span> : null}
                {n.archived ? <span className="tag muted" style={{ fontSize: 9 }}>archived</span> : null}
                <span className="tag muted" style={{ fontSize: 9 }}>{fmtWhen(n.updated_at)}</span>
              </div>
            </div>
          ))}
        </div>

        {/* Selected note */}
        <div className={`split-main notes-editor ${mobilePane === 'list' ? 'nt-mobile-hide' : ''}`}>
          {!note && <div className="nt-panel" style={{ textAlign: 'center', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <div className="mono muted" style={{ fontSize: 11 }}>← select a note, or create one</div>
          </div>}
          {note && (
            <div className="nt-panel nt-panel--flush" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
              {/* Toolbar */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: '1px solid var(--border-subtle)', flexWrap: 'wrap', flexShrink: 0 }}>
                {mode === 'edit'
                  ? <input className="nc-input" value={draft.title} onChange={e => setDraft(d => ({ ...d, title: e.target.value }))} placeholder="note title" style={{ flex: 1, minWidth: 160 }} />
                  : <div className="mono" style={{ flex: 1, minWidth: 160, fontSize: 14, color: 'var(--text-primary)', wordBreak: 'break-word' }}>{note.title}</div>}
                {mode === 'edit' ? (
                  <>
                    <button className="nc-btn" onClick={save} disabled={busy === 'save'}>{busy === 'save' ? 'Saving…' : <><Icon name="save" size={12}/> Save</>}</button>
                    <button className="nc-btn ghost" onClick={() => { setMode('view'); loadNote(note.id); }}>Cancel</button>
                  </>
                ) : (
                  <>
                    <div className="seg" style={{ display: 'flex', gap: 2 }}>
                      <button className={`nc-btn ghost ${mode === 'view' ? 'active' : ''}`} onClick={() => setMode('view')} style={{ fontSize: 10 }}>Rendered</button>
                      <button className={`nc-btn ghost ${mode === 'raw' ? 'active' : ''}`} onClick={() => setMode('raw')} style={{ fontSize: 10 }}>Raw</button>
                    </div>
                    <button className="nt-toolbar-btn" onClick={copy} title="Copy markdown"><Icon name="copy" size={14}/></button>
                    <button className="nt-toolbar-btn" onClick={startEdit} title="Edit"><Icon name="edit" size={14}/></button>
                    <button className={`nt-toolbar-btn ${note.pinned ? 'is-active' : ''}`} onClick={() => patch({ pinned: !note.pinned })} title={note.pinned ? 'Unpin' : 'Pin'}><Icon name="pin" size={14}/></button>
                    <button className={`nt-toolbar-btn ${note.archived ? 'is-active' : ''}`} onClick={() => patch({ archived: !note.archived })} title={note.archived ? 'Unarchive' : 'Archive'}><Icon name="archive" size={14}/></button>
                    <button className="nt-toolbar-btn is-danger" onClick={del} title="Delete"><Icon name="trash" size={14}/></button>
                  </>
                )}
              </div>

              {/* Meta */}
              <div className="mono muted" style={{ fontSize: 10, padding: '6px 14px', borderBottom: '1px solid var(--border-subtle)', flexShrink: 0 }}>
                {note.author} · updated {fmtWhen(note.updated_at)} · {(note.content || '').length} chars
              </div>

              {/* Body */}
              <div style={{ padding: 16, flex: 1, overflowY: 'auto', minHeight: 0 }}>
                {mode === 'edit' && (
                  <textarea className="nc-input" value={draft.content} onChange={e => setDraft(d => ({ ...d, content: e.target.value }))}
                    placeholder="write markdown here…" spellCheck={false}
                    style={{ width: '100%', minHeight: '100%', fontFamily: 'var(--mono)', fontSize: 13, lineHeight: 1.6, resize: 'none' }} />
                )}
                {mode === 'raw' && (
                  <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'var(--mono)', fontSize: 12, lineHeight: 1.6, margin: 0 }}>{note.content || <span className="muted">— empty —</span>}</pre>
                )}
                {mode === 'view' && (
                  (note.content || '').trim() === ''
                    ? <div className="mono muted" style={{ fontSize: 12 }}>— empty note —</div>
                    : html != null
                      ? <div className="nc-prose" dangerouslySetInnerHTML={{ __html: html }} />
                      : <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'var(--mono)', fontSize: 12, lineHeight: 1.6, margin: 0 }}>{note.content}</pre>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
      </>
      )}
    </div>
  );
};

window.Notes = Notes;
