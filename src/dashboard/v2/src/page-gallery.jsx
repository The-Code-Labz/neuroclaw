/* Gallery — agent-generated image archive.
 *
 * Reads from /api/gallery (SQLite metadata + fresh Supabase signed URLs).
 * Renders a responsive grid, supports lightbox view, and paginates via
 * limit/offset. Bytes live in the private 'agent-images' bucket; the backend
 * mints signed URLs so the service key never reaches the browser.
 */

const PAGE_SIZE = 48;

function formatBytes(n) {
  if (!n || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDate(ts) {
  if (!ts) return '—';
  const d = typeof ts === 'number' ? new Date(ts) : new Date(ts);
  if (isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// Force a real file download. Hits the backend /download endpoint (same-origin,
// Content-Disposition: attachment) rather than the cross-origin signed URL —
// the HTML download attr is ignored cross-origin, so a signed-URL link would
// just open the image in a tab instead of saving it.
function downloadImage(item) {
  if (!item?.id) return;
  const tok = window.NC_API?.token;
  const tq  = tok ? `?token=${encodeURIComponent(tok)}` : '';
  const a = document.createElement('a');
  a.href = `/api/gallery/${item.id}/download${tq}`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// Stable same-origin image URL. Hits a backend redirect that re-mints the
// signature on every request, so a tab open past the 1 h signed-URL lifetime
// keeps rendering. `item.url` is still the health signal — null means signing
// failed server-side, so there is nothing for the redirect to point at either.
function rawUrl(item) {
  if (!item?.id) return null;
  const tok = window.NC_API?.token;
  return `/api/gallery/${item.id}/raw${tok ? `?token=${encodeURIComponent(tok)}` : ''}`;
}

function makeQuery({ limit, offset, agent, session, q: search }) {
  const q = new URLSearchParams();
  q.set('limit', String(limit));
  q.set('offset', String(offset));
  if (agent) q.set('agent', agent);
  if (session) q.set('session', session);
  if (search) q.set('q', search);
  return `/api/gallery?${q.toString()}`;
}

// Hand an image off to the Editor tab — same contract Generate's "send to
// editor" uses, so either entry point lands the operator in the same place.
function sendToEditor(item) {
  const url = rawUrl(item) || item.url;
  if (!url) return;
  try {
    window.__ncStudioEditorImage = { url, prompt: item.prompt, provider: item.source_tool, createdAt: Date.now() };
    window.dispatchEvent(new CustomEvent('nc-studio-send-to-editor', { detail: { imageUrl: url, prompt: item.prompt, provider: item.source_tool } }));
    location.hash = 'studio/editor';
  } catch {
    // Non-fatal: the image stays in the gallery regardless.
  }
}

const Gallery = () => {
  const [items, setItems] = React.useState([]);
  const [total, setTotal] = React.useState(0);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [offset, setOffset] = React.useState(0);
  const [hasMore, setHasMore] = React.useState(true);
  const [filterAgent, setFilterAgent] = React.useState('');
  const [filterSession, setFilterSession] = React.useState('');
  const [searchInput, setSearchInput] = React.useState('');
  const [searchQuery, setSearchQuery] = React.useState('');
  const [lightboxIndex, setLightboxIndex] = React.useState(null);
  const [agentOptions, setAgentOptions] = React.useState([]);
  const loaderRef = React.useRef(null);

  // Full agent roster for the select — fetched once from the whole archive,
  // not derived from whatever page of (possibly filtered) results happens to
  // be loaded. That's what let agents silently disappear from the dropdown
  // the moment a search term filtered them out of the visible page.
  React.useEffect(() => {
    window.NC_API.get('/api/gallery/agents')
      .then(data => setAgentOptions(data?.agents || []))
      .catch(() => {});
  }, []);

  // Debounce free-text search (prompt/caption/model/agent) so every keystroke
  // doesn't fire a request — settles 350ms after the user stops typing.
  React.useEffect(() => {
    const t = setTimeout(() => setSearchQuery(searchInput.trim()), 350);
    return () => clearTimeout(t);
  }, [searchInput]);

  // ── Upload (single image or a whole folder) ──────────────────────────────
  const [uploading, setUploading] = React.useState(false);
  const [uploadNote, setUploadNote] = React.useState('');
  const [uploadStat, setUploadStat] = React.useState({ done: 0, total: 0, failed: 0 });
  const fileInputRef = React.useRef(null);
  const folderInputRef = React.useRef(null);

  // webkitdirectory is a non-standard attribute React won't reliably emit —
  // set it on the DOM node directly so the folder picker actually recurses.
  React.useEffect(() => {
    if (folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, []);

  const load = React.useCallback(async (reset = false) => {
    if (loading) return;
    const nextOffset = reset ? 0 : offset;
    if (!reset && !hasMore) return;

    setLoading(true);
    setError(null);
    try {
      const data = await window.NC_API.get(makeQuery({
        limit: PAGE_SIZE,
        offset: nextOffset,
        agent: filterAgent,
        session: filterSession,
        q: searchQuery,
      }));
      const fetched = data?.items || [];
      setTotal(data?.total || 0);
      if (reset) {
        setItems(fetched);
        setOffset(PAGE_SIZE);
      } else {
        setItems(prev => [...prev, ...fetched]);
        setOffset(prev => prev + PAGE_SIZE);
      }
      setHasMore(fetched.length === PAGE_SIZE);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setLoading(false);
    }
  }, [loading, offset, hasMore, filterAgent, filterSession, searchQuery]);

  // Upload a FileList (from the image picker or a folder picker). Images are
  // filtered client-side, then POSTed to /api/gallery/upload in small batches
  // so a big folder doesn't create one giant request body. Refreshes on done.
  const doUpload = React.useCallback(async (fileList) => {
    // Accept by MIME when the browser provides it, else fall back to the file
    // extension — folder (webkitdirectory) uploads and some OS/browser combos
    // leave file.type empty even for obvious images.
    const IMAGE_EXT = /\.(png|jpe?g|jfif|gif|webp|bmp|svg|avif|heic|heif|tiff?|ico)$/i;
    const isImageFile = (f) => (f.type && f.type.startsWith('image/')) || IMAGE_EXT.test(f.name || '');
    const all = Array.from(fileList || []).filter(isImageFile);
    if (all.length === 0) { setError('No image files in the selection'); return; }

    setUploading(true);
    setError(null);
    setUploadStat({ done: 0, total: all.length, failed: 0 });

    const BATCH = 6;
    const tok = window.NC_API?.token;
    const tq  = tok ? `?token=${tok}` : '';
    let done = 0, failed = 0;
    try {
      for (let i = 0; i < all.length; i += BATCH) {
        const chunk = all.slice(i, i + BATCH);
        const form = new FormData();
        chunk.forEach(f => form.append('file', f));
        if (uploadNote.trim()) form.append('note', uploadNote.trim());
        const res = await fetch(`/api/gallery/upload${tq}`, { method: 'POST', body: form, credentials: 'same-origin' });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) { failed += chunk.length; }
        else { done += (json.uploaded || 0); failed += (json.failed || 0); }
        setUploadStat({ done: done + failed, total: all.length, failed });
      }
      if (failed > 0) setError(`${failed} of ${all.length} file(s) failed to upload`);
    } catch (e) {
      setError(e?.message || String(e));
    } finally {
      setUploading(false);
      load(true); // pull the freshly-archived images into the grid
    }
  }, [uploadNote, load]);

  const onPick = (e) => {
    // Materialize a real array BEFORE clearing the input — `e.target.files` is a
    // live FileList, and resetting `value` empties it, which would drop every
    // file on the floor (the "No image files in the selection" bug).
    const f = Array.from(e.target.files || []);
    e.target.value = '';
    doUpload(f);
  };

  // Initial load + refetch when filters change
  React.useEffect(() => {
    load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterAgent, filterSession, searchQuery]);

  // Infinite scroll
  React.useEffect(() => {
    if (!loaderRef.current) return;
    const observer = new IntersectionObserver(
      entries => { if (entries[0].isIntersecting && hasMore && !loading) load(false); },
      { threshold: 0.1 }
    );
    observer.observe(loaderRef.current);
    return () => observer.disconnect();
  }, [hasMore, loading, load]);

  // Agent filter options come from the full archive-wide roster (agentOptions,
  // fetched once above) — not from whatever page of results is loaded, so an
  // active search/filter never hides an agent from the dropdown.
  const agents = React.useMemo(() => {
    const map = new Map();
    agentOptions.forEach(a => { if (a.id) map.set(a.id, a.name || a.id.slice(0, 8)); });
    if (filterAgent && !map.has(filterAgent)) map.set(filterAgent, filterAgent.slice(0, 8));
    return Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [agentOptions, filterAgent]);

  const lightboxItem = lightboxIndex != null ? items[lightboxIndex] : null;

  return (
    <div className="page" style={{ display: 'flex', flexDirection: 'column', minHeight: '100%' }}>
      <PageHeader
        title="Gallery"
        subtitle={`// agent-generated images · ${total.toLocaleString()} archived`}
        right={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ position: 'relative', width: 180 }}>
              <input
                className="nc-input mono"
                placeholder="search prompt, model, agent…"
                value={searchInput}
                onChange={e => setSearchInput(e.target.value)}
                style={{ fontSize: 11, padding: '6px 24px 6px 8px', width: '100%' }}
              />
              {searchInput && (
                <button
                  onClick={() => setSearchInput('')}
                  title="clear search"
                  style={{
                    position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)',
                    background: 'none', border: 'none', color: 'var(--text-soft)', cursor: 'pointer',
                    fontSize: 13, lineHeight: 1, padding: 2,
                  }}
                >×</button>
              )}
            </div>
            {agents.length > 0 && (
              <select
                className="nc-input mono"
                value={filterAgent}
                onChange={e => setFilterAgent(e.target.value)}
                style={{ fontSize: 11, padding: '6px 8px', minWidth: 140 }}
              >
                <option value="">all agents</option>
                {agents.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            )}
            <input
              className="nc-input mono"
              placeholder="session id…"
              value={filterSession}
              onChange={e => setFilterSession(e.target.value.trim())}
              style={{ fontSize: 11, padding: '6px 8px', width: 140 }}
            />
            <button className="nc-btn" onClick={() => load(true)} disabled={loading} style={{ fontSize: 11 }}>
              <Icon name="refresh" size={12}/> Refresh
            </button>
          </div>
        }
      />

      {/* Upload bar — single image or a whole folder */}
      <div className="nc-panel" style={{ padding: 10, marginBottom: 14, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className="label-tiny" style={{ color: 'var(--accent)' }}>UPLOAD</span>
        <input
          className="nc-input mono"
          placeholder="note / description for these images (optional)…"
          value={uploadNote}
          onChange={e => setUploadNote(e.target.value)}
          disabled={uploading}
          style={{ fontSize: 11, padding: '6px 8px', flex: 1, minWidth: 180 }}
        />
        <button className="nc-btn" onClick={() => fileInputRef.current?.click()} disabled={uploading} style={{ fontSize: 11 }}>
          <Icon name="image" size={12}/> Image(s)
        </button>
        <button className="nc-btn" onClick={() => folderInputRef.current?.click()} disabled={uploading} style={{ fontSize: 11 }}>
          ▤ Folder
        </button>
        {uploading && (
          <span className="mono" style={{ fontSize: 11, color: 'var(--accent-2)' }}>
            uploading {uploadStat.done}/{uploadStat.total}{uploadStat.failed > 0 ? ` · ${uploadStat.failed} failed` : ''}…
          </span>
        )}
        <input ref={fileInputRef}   type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={onPick} />
        <input ref={folderInputRef} type="file" multiple                style={{ display: 'none' }} onChange={onPick} />
      </div>

      {error && (
        <div className="nc-panel" style={{ padding: 12, marginBottom: 14, borderColor: 'var(--danger)' }}>
          <div className="mono" style={{ fontSize: 11, color: 'var(--danger)' }}>! {error}</div>
        </div>
      )}

      {items.length === 0 && !loading && (
        <div className="st-panel" style={{ padding: 40, textAlign: 'center' }}>
          <Icon name="image" size={48} className="neonc" style={{ opacity: 0.6 }}/>
          {searchQuery || filterAgent || filterSession ? (
            <>
              <div className="mono muted" style={{ marginTop: 14, fontSize: 12 }}>// no images match these filters</div>
              <div className="mono muted" style={{ marginTop: 4, fontSize: 10 }}>try a different search term or clear the filters</div>
            </>
          ) : (
            <>
              <div className="mono muted" style={{ marginTop: 14, fontSize: 12 }}>// no archived images yet</div>
              <div className="mono muted" style={{ marginTop: 4, fontSize: 10 }}>agent-generated images land here automatically — or upload your own above</div>
            </>
          )}
        </div>
      )}

      {items.length > 0 && (
        <div className="st-grid" style={{ alignContent: 'start' }}>
          {items.map((it, idx) => (
            <div
              key={it.id}
              className="st-card"
              onClick={() => setLightboxIndex(idx)}
              style={{
                padding: 8, cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 8,
                position: 'relative', overflow: 'hidden',
              }}
            >
              <button
                className="nc-btn"
                title="download"
                onClick={(e) => { e.stopPropagation(); downloadImage(it); }}
                style={{
                  position: 'absolute', top: 12, right: 12, zIndex: 3,
                  fontSize: 13, lineHeight: 1, padding: '4px 7px',
                  background: 'rgba(0,4,12,0.7)', backdropFilter: 'blur(2px)',
                }}
              >⤓</button>
              <div style={{
                aspectRatio: '1 / 1', background: 'rgba(0,4,12,0.5)', borderRadius: 3,
                display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
                border: '1px solid var(--line-soft)',
              }}>
                {it.url ? (
                  <img
                    src={rawUrl(it) || it.url}
                    alt={it.alt || it.prompt}
                    loading="lazy"
                    onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                ) : (
                  <div className="mono muted" style={{ fontSize: 10, textAlign: 'center', padding: 8 }}>// url unavailable</div>
                )}
              </div>
              <div style={{ minWidth: 0 }}>
                <div className="mono" style={{ fontSize: 10, color: 'var(--text-soft)', lineHeight: 1.45, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                  {it.prompt || '(no prompt)'}
                </div>
                <div className="mono muted" style={{ fontSize: 9, marginTop: 6, display: 'flex', justifyContent: 'space-between' }}>
                  <span>@{it.agent_name || '—'}</span>
                  <span>{formatBytes(it.bytes)}</span>
                </div>
                <div className="mono muted" style={{ fontSize: 9, marginTop: 2, display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                  <span style={{ color: 'var(--accent-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.model || '—'}</span>
                  <span style={{ flexShrink: 0 }}>{formatDate(it.created_at)}</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <div ref={loaderRef} style={{ padding: 24, textAlign: 'center' }}>
        {loading && <div className="mono muted" style={{ fontSize: 11 }}>loading…</div>}
        {!loading && hasMore && items.length > 0 && <div className="mono muted" style={{ fontSize: 10 }}>scroll for more</div>}
        {!loading && !hasMore && items.length > 0 && <div className="mono muted" style={{ fontSize: 10 }}>— {items.length} of {total} images loaded —</div>}
      </div>

      {lightboxItem && (
        <window.StudioImageViewer
          item={{ ...lightboxItem, url: rawUrl(lightboxItem) || lightboxItem.url }}
          onClose={() => setLightboxIndex(null)}
          onPrev={() => setLightboxIndex(i => Math.max(0, i - 1))}
          onNext={() => setLightboxIndex(i => Math.min(items.length - 1, i + 1))}
          hasPrev={lightboxIndex > 0}
          hasNext={lightboxIndex < items.length - 1}
          actions={[
            { key: 'dl', label: '⤓ download', onClick: () => downloadImage(lightboxItem) },
            { key: 'editor', label: '✎ open in editor', onClick: () => { sendToEditor(lightboxItem); setLightboxIndex(null); } },
          ]}
        />
      )}
    </div>
  );
};

window.Gallery = Gallery;
