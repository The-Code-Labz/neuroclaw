/* Studio › Speech — standalone TTS workbench.
 *
 * Deliberately UNRESTRICTED: every provider the server has configured is
 * selectable here (VoidAI / ElevenLabs / Kokoro / Piper). That is the split
 * from the agent voice picker, which is locked to Piper — agents run at fleet
 * scale where Piper's ~60ms synthesis is the only viable backend, but this tab
 * is an operator surface where reaching for ElevenLabs on a one-off is fine.
 *
 * Also the debugging surface for TTS text normalization: "Preview" shows the
 * exact string the provider will be asked to say, and (Piper only) the espeak
 * phonemes it actually pronounces. That is how normalization rules get proven
 * against measured output instead of by ear.
 *
 * Backend contract:
 *   GET  /api/audio/voices            → { voidai[], elevenlabs[], kokoro[], piper[], *Available }
 *   POST /api/audio/normalize-preview → { original, normalized, changed, phonemes?, enabled }
 *   POST /api/audio/speak             → audio bytes (+ X-Voice-Id / X-Tts-Provider headers)
 */

const TTS_PROVIDERS = [
  { id: 'piper',      label: 'Piper (self-hosted)',   availKey: 'piperAvailable',      hint: 'PIPER_ENABLED=true' },
  { id: 'kokoro',     label: 'Kokoro (self-hosted)',  availKey: 'kokoroAvailable',     hint: 'KOKORO_API_KEY' },
  { id: 'voidai',     label: 'VoidAI (OpenAI-compat)', availKey: null,                 hint: '' },
  { id: 'elevenlabs', label: 'ElevenLabs',            availKey: 'elevenlabsAvailable', hint: 'ELEVENLABS_API_KEY' },
];

const TTS_EXAMPLES = [
  'Ara ara~ **what** do we have here? 🎉',
  'Systems nominal. All agents reporting green.',
  'Check https://example.com for the full report!!!!',
  'My, my... you really did it this time.',
];

const TTS_HISTORY_MAX = 12;

function ttsToken() {
  return window.NC_API?.token || new URLSearchParams(location.search).get('token') || '';
}

function ttsUrl(path) {
  const t = ttsToken();
  if (!t) return path;
  return path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(t);
}

function ttsBytes(n) {
  if (!n && n !== 0) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

/* Character-level diff so a normalization change is visible at a glance
 * rather than requiring the operator to eyeball two near-identical strings. */
const NormDiff = ({ original, normalized }) => {
  if (original === normalized) {
    return <span className="muted" style={{ fontSize: 11 }}>// unchanged — nothing to normalize</span>;
  }
  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <div style={{ fontSize: 11, lineHeight: 1.5 }}>
        <span className="muted" style={{ fontSize: 10, display: 'block' }}>SENT BY AGENT</span>
        <code style={{ color: 'var(--danger, #e06c6c)', wordBreak: 'break-word' }}>{original}</code>
      </div>
      <div style={{ fontSize: 11, lineHeight: 1.5 }}>
        <span className="muted" style={{ fontSize: 10, display: 'block' }}>ACTUALLY SPOKEN</span>
        <code style={{ color: 'var(--ok, #6ce09a)', wordBreak: 'break-word' }}>{normalized || '(empty)'}</code>
      </div>
    </div>
  );
};

const TtsStudio = () => {
  const [catalog, setCatalog]   = React.useState(null);
  const [provider, setProvider] = React.useState('piper');
  const [voice, setVoice]       = React.useState('');
  const [text, setText]         = React.useState(TTS_EXAMPLES[0]);
  const [fmt, setFmt]           = React.useState('wav');

  const [busy, setBusy]         = React.useState(false);
  const [err, setErr]           = React.useState('');
  const [preview, setPreview]   = React.useState(null);
  const [previewing, setPreviewing] = React.useState(false);
  const [history, setHistory]   = React.useState([]);

  const historyRef = React.useRef([]);
  historyRef.current = history;

  // Blob URLs are process-lifetime unless revoked. Release everything on
  // unmount so leaving the tab does not leak every clip synthesized.
  React.useEffect(() => () => {
    historyRef.current.forEach(h => { try { URL.revokeObjectURL(h.url); } catch { /* already gone */ } });
  }, []);

  React.useEffect(() => {
    window.NC_API.get('/api/audio/voices')
      .then(v => setCatalog(v || {}))
      .catch(e => setErr(String(e.message || e)));
  }, []);

  const voices = React.useMemo(() => {
    if (!catalog) return [];
    return catalog[provider] || [];
  }, [catalog, provider]);

  // Piper ignores an unknown/blank voice silently (HTTP 200, serves whatever
  // model the server launched with) — so surface the fallback rather than
  // letting the operator believe they picked something.
  const voiceIsDefault = !voice;

  const doPreview = async (withPhonemes) => {
    setPreviewing(true); setErr('');
    try {
      const r = await window.NC_API.post('/api/audio/normalize-preview', {
        text, voice: voice || undefined, phonemes: !!withPhonemes,
      }, 30000);
      setPreview(r);
    } catch (e) {
      setErr(String(e.message || e));
    } finally {
      setPreviewing(false);
    }
  };

  const doSpeak = async () => {
    if (!text.trim()) return;
    setBusy(true); setErr('');
    const started = Date.now();
    try {
      const res = await fetch(ttsUrl('/api/audio/speak'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, provider, voice: voice || undefined, format: fmt, sync: true }),
      });
      if (!res.ok) {
        let msg = `${res.status} ${res.statusText}`;
        try { const d = await res.json(); if (d?.error) msg = d.error; } catch { /* binary/empty */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        url: URL.createObjectURL(blob),
        bytes: blob.size,
        mime: blob.type || 'audio/wav',
        ms: Date.now() - started,
        provider: res.headers.get('X-Tts-Provider') || provider,
        voice: res.headers.get('X-Voice-Id') || voice || '(server default)',
        cached: res.headers.get('X-Cache-Hit') === '1',
        text,
        at: new Date().toISOString(),
      };
      setHistory(prev => {
        const next = [entry, ...prev];
        // Revoke anything falling off the end — otherwise long sessions pin
        // every clip in memory.
        next.slice(TTS_HISTORY_MAX).forEach(h => { try { URL.revokeObjectURL(h.url); } catch { /* noop */ } });
        return next.slice(0, TTS_HISTORY_MAX);
      });
    } catch (e) {
      setErr(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const providerAvailable = (p) => {
    if (!p.availKey) return true;
    if (!catalog) return true;   // unknown until the catalog loads — do not pre-disable
    return !!catalog[p.availKey];
  };

  return (
    <div className="page" style={{ display: 'flex', flexDirection: 'column', minHeight: '100%' }}>
      <PageHeader
        title="Speech"
        subtitle="// text → speech · all providers · normalization preview"
        right={
          <span className="muted mono" style={{ fontSize: 11 }}>
            {catalog ? `${(catalog[provider] || []).length} voices` : 'loading…'}
          </span>
        }
      />

      {err && (
        <div className="st-card" style={{ padding: 10, marginBottom: 12, borderColor: 'var(--danger, #e06c6c)' }}>
          <span className="mono" style={{ fontSize: 11, color: 'var(--danger, #e06c6c)' }}>// error: {err}</span>
        </div>
      )}

      <div className="st-grid" style={{ display: 'grid', gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)', gap: 14, alignItems: 'start' }}>

        {/* ── Composer ───────────────────────────────────────────── */}
        <div className="st-panel" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr auto', gap: 10 }}>
            <div className="field">
              <label>Provider</label>
              <select
                className="nc-select"
                value={provider}
                onChange={e => { setProvider(e.target.value); setVoice(''); setPreview(null); }}
              >
                {TTS_PROVIDERS.map(p => (
                  <option key={p.id} value={p.id} disabled={!providerAvailable(p)}>
                    {p.label}{!providerAvailable(p) && p.hint ? ` (set ${p.hint})` : ''}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>Voice</label>
              <select className="nc-select" value={voice} onChange={e => { setVoice(e.target.value); setPreview(null); }}>
                <option value="">(server default)</option>
                {voices.map(v => <option key={v.id} value={v.id}>{v.name || v.id}</option>)}
              </select>
            </div>
            <div className="field">
              <label>Format</label>
              <select className="nc-select" value={fmt} onChange={e => setFmt(e.target.value)} style={{ minWidth: 80 }}>
                <option value="wav">wav</option>
                <option value="mp3">mp3</option>
                <option value="opus">opus</option>
              </select>
            </div>
          </div>

          {voiceIsDefault && provider === 'piper' && (
            <span className="muted mono" style={{ fontSize: 10 }}>
              // blank voice → Piper serves its launch model silently (HTTP 200, no error). Pick one to be sure.
            </span>
          )}

          <div className="field">
            <label>Text <span className="muted" style={{ fontSize: 10 }}>({text.length} chars)</span></label>
            <textarea
              className="nc-input mono"
              value={text}
              onChange={e => { setText(e.target.value); setPreview(null); }}
              rows={6}
              style={{ resize: 'vertical', fontSize: 12, lineHeight: 1.5 }}
              placeholder="Type what you want spoken…"
            />
          </div>

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {TTS_EXAMPLES.map((ex, i) => (
              <button
                key={i}
                className="nc-btn"
                onClick={() => { setText(ex); setPreview(null); }}
                style={{ fontSize: 10, padding: '4px 8px' }}
                title={ex}
              >
                {ex.length > 28 ? ex.slice(0, 28) + '…' : ex}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button className="nc-btn primary" onClick={doSpeak} disabled={busy || !text.trim()}>
              {busy ? '◐ Synthesizing…' : '▶ Speak'}
            </button>
            <button className="nc-btn" onClick={() => doPreview(false)} disabled={previewing || !text.trim()}>
              {previewing ? '◐ …' : 'Preview text'}
            </button>
            <button
              className="nc-btn"
              onClick={() => doPreview(true)}
              disabled={previewing || !text.trim() || provider !== 'piper'}
              title={provider === 'piper' ? 'Synthesize once and read back the espeak phonemes' : 'Phoneme readout is Piper-only'}
            >
              + phonemes
            </button>
          </div>

          {preview && (
            <div className="st-card" style={{ padding: 12, display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontSize: 11 }}>// normalization</span>
                <span className="muted mono" style={{ fontSize: 10 }}>
                  {preview.enabled ? 'enabled' : 'DISABLED (TTS_NORMALIZE_ENABLED=false)'}
                  {preview.japaneseVoice ? ' · japanese voice → romaji kept' : ''}
                </span>
              </div>
              <NormDiff original={preview.original} normalized={preview.normalized} />
              {preview.phonemes && (
                <div>
                  <span className="muted mono" style={{ fontSize: 10, display: 'block' }}>ESPEAK PHONEMES</span>
                  <code style={{ fontSize: 12, wordBreak: 'break-word' }}>{preview.phonemes.join('')}</code>
                </div>
              )}
              {preview.phonemeError && (
                <span className="muted mono" style={{ fontSize: 10 }}>// phonemes unavailable: {preview.phonemeError}</span>
              )}
            </div>
          )}
        </div>

        {/* ── History ────────────────────────────────────────────── */}
        <div className="st-panel" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <span className="mono" style={{ fontSize: 11 }}>// this session</span>
          {history.length === 0 && (
            <span className="muted" style={{ fontSize: 11 }}>// nothing synthesized yet</span>
          )}
          {history.map(h => (
            <div key={h.id} className="st-card" style={{ padding: 10, display: 'grid', gap: 6 }}>
              <div style={{ fontSize: 11, wordBreak: 'break-word', lineHeight: 1.4 }}>
                {h.text.length > 90 ? h.text.slice(0, 90) + '…' : h.text}
              </div>
              <audio controls src={h.url} style={{ width: '100%', height: 32 }} />
              <div className="muted mono" style={{ fontSize: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <span>{h.provider}</span>
                <span>· {h.voice}</span>
                <span>· {ttsBytes(h.bytes)}</span>
                <span>· {h.cached ? 'cached' : `${h.ms}ms`}</span>
              </div>
              <a
                className="nc-btn"
                href={h.url}
                download={`tts-${h.id}.${(h.mime.split('/')[1] || 'wav').replace('mpeg', 'mp3')}`}
                style={{ fontSize: 10, padding: '4px 8px', textAlign: 'center', textDecoration: 'none' }}
              >
                ⤓ Download
              </a>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

window.TtsStudio = TtsStudio;
