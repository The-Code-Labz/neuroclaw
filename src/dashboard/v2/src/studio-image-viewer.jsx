/* Studio — shared full-view image modal.
 *
 * One modal implementation reused by Generate, Editor, and Gallery so
 * "click an image, see everything about it" behaves identically across all
 * three Studio surfaces. Loaded before those pages (see page-studio.jsx
 * import order) so `window.StudioImageViewer` exists by the time they render.
 *
 * Callers normalize their own item shape — { id|_id, url, prompt, model,
 * provider, agent_name, source_tool, bytes, created_at, session_id } — and
 * pass whichever fields they have; empty ones are skipped. `actions` lets
 * each caller add its own buttons (e.g. "Open in Editor", "Use as source").
 */

const STUDIO_VIEWER_RAIL_W = 380;   // metadata rail width on wide viewports
const STUDIO_VIEWER_STACK_AT = 980; // below this, stack image over metadata

function studioViewerBytes(n) {
  if (!n || n < 0) return null;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function studioViewerDate(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const StudioViewerField = ({ label, children, color }) => (
  <div style={{ minWidth: 0 }}>
    <div className="label-tiny" style={{ fontSize: 9 }}>{label}</div>
    <div className="mono" style={{
      fontSize: 11, color: color || 'var(--text-soft)', marginTop: 4, lineHeight: 1.5,
      overflowWrap: 'anywhere',
    }}>{children}</div>
  </div>
);

const StudioImageViewer = ({ item, onClose, onPrev, onNext, hasPrev, hasNext, actions = [] }) => {
  const [stacked, setStacked] = React.useState(() => window.innerWidth < STUDIO_VIEWER_STACK_AT);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft' && hasPrev) onPrev();
      if (e.key === 'ArrowRight' && hasNext) onNext();
    };
    const onResize = () => setStacked(window.innerWidth < STUDIO_VIEWER_STACK_AT);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('resize', onResize); };
  }, [onClose, onPrev, onNext, hasPrev, hasNext]);

  // Reset the transient copy confirmation when navigating to another image.
  React.useEffect(() => { setCopied(false); }, [item?.id, item?._id]);

  const copyPrompt = () => {
    if (!item?.prompt) return;
    navigator.clipboard?.writeText(item.prompt)
      .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })
      .catch(() => {});
  };

  if (!item) return null;
  const idLabel = String(item.id || item._id || '').slice(0, 8);
  const metaBits = [studioViewerBytes(item.bytes), studioViewerDate(item.created_at)].filter(Boolean);

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 9999,
      background: 'rgba(0,4,12,0.94)', display: 'flex', flexDirection: 'column',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 16px', borderBottom: '1px solid var(--line-soft)', flexShrink: 0 }}>
        <span className="label-tiny" style={{ color: 'var(--accent)' }}>// IMAGE{idLabel ? ` · ${idLabel}` : ''}</span>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {actions.map(a => (
            <button key={a.key} className="nc-btn" title={a.title || a.label} onClick={a.onClick} style={{ fontSize: 11 }}>{a.label}</button>
          ))}
          <button className="nc-btn" onClick={onClose} style={{ fontSize: 11 }}>✕ close</button>
        </div>
      </div>

      <div style={{ flex: 1, display: 'flex', flexDirection: stacked ? 'column' : 'row', minHeight: 0, overflow: 'hidden' }}>
        {/* Image pane. minWidth/minHeight:0 are required — without them a flex
            item refuses to shrink below its intrinsic size and `contain` can
            never kick in, so a large image overflows instead of fitting. */}
        <div style={{
          flex: stacked ? '0 0 auto' : 1, minWidth: 0, minHeight: 0,
          height: stacked ? '46vh' : 'auto',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          position: 'relative', overflow: 'hidden', padding: 16,
        }}>
          {item.url ? (
            <img
              src={item.url}
              alt={item.alt || item.prompt}
              style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', borderRadius: 3, boxShadow: '0 0 30px color-mix(in srgb, var(--accent) 15%, transparent)' }}
            />
          ) : (
            <div className="mono muted" style={{ fontSize: 12 }}>// image unavailable</div>
          )}
          {hasPrev && (
            <button onClick={onPrev} className="nc-btn ghost" style={{ position: 'absolute', left: 16, top: '50%', transform: 'translateY(-50%)', fontSize: 18, padding: '8px 12px' }}>‹</button>
          )}
          {hasNext && (
            <button onClick={onNext} className="nc-btn ghost" style={{ position: 'absolute', right: 16, top: '50%', transform: 'translateY(-50%)', fontSize: 18, padding: '8px 12px' }}>›</button>
          )}
        </div>

        <div style={{
          width: stacked ? 'auto' : STUDIO_VIEWER_RAIL_W,
          flex: stacked ? 1 : `0 0 ${STUDIO_VIEWER_RAIL_W}px`,
          minHeight: 0, overflowY: 'auto',
          padding: '14px 16px',
          borderLeft: stacked ? 'none' : '1px solid var(--line-soft)',
          borderTop: stacked ? '1px solid var(--line-soft)' : 'none',
          display: 'flex', flexDirection: 'column', gap: 14,
        }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div className="label-tiny" style={{ fontSize: 9 }}>PROMPT</div>
              {item.prompt && (
                <button className="nc-btn ghost" onClick={copyPrompt} style={{ fontSize: 9, padding: '2px 6px' }}>
                  {copied ? '✓ copied' : '⧉ copy'}
                </button>
              )}
            </div>
            {/* pre-wrap keeps the agent's own line breaks; anywhere-wrap stops a
                long unbroken token (URL, seed hash) blowing out the rail. */}
            <div className="mono" style={{
              fontSize: 11.5, color: 'var(--text)', marginTop: 6, lineHeight: 1.6,
              whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text',
            }}>{item.prompt || '(no prompt)'}</div>
          </div>

          <div style={{ height: 1, background: 'var(--line-soft)', flexShrink: 0 }} />

          {item.model && <StudioViewerField label="MODEL" color="var(--accent)">{item.model}</StudioViewerField>}
          {item.provider && <StudioViewerField label="PROVIDER" color="var(--accent-2)">{item.provider}</StudioViewerField>}
          {item.agent_name && <StudioViewerField label="AGENT" color="var(--accent-2)">@{item.agent_name}</StudioViewerField>}
          {item.source_tool && <StudioViewerField label="SOURCE">{item.source_tool}</StudioViewerField>}
          {metaBits.length > 0 && <StudioViewerField label="META">{metaBits.join(' · ')}</StudioViewerField>}
          {item.session_id && <StudioViewerField label="SESSION">{String(item.session_id).slice(0, 8)}</StudioViewerField>}
        </div>
      </div>
    </div>
  );
};

window.StudioImageViewer = StudioImageViewer;
