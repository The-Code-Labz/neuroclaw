/* Studio › Transcribe — standalone STT workbench.
 *
 * Two inputs into one backend: record from the mic (MediaRecorder → webm/opus)
 * or upload a file. Both POST multipart to /api/audio/transcribe, which picks
 * the provider server-side (Deepgram when DEEPGRAM_API_KEY is set, else VoidAI
 * Whisper) — the client does not choose, so there is no way for this tab to
 * drift out of sync with what agents actually use.
 *
 * Backend contract:
 *   POST /api/audio/transcribe (multipart: file, language?, prompt?)
 *        → { text, model, provider }
 */

const STT_MAX_MB = 25;         // mirrors AUDIO_MAX_MB default; server re-checks

const STT_LANGS = [
  { id: '',   name: 'Auto-detect' },
  { id: 'en', name: 'English' },
  { id: 'ja', name: 'Japanese' },
  { id: 'es', name: 'Spanish' },
  { id: 'fr', name: 'French' },
  { id: 'de', name: 'German' },
  { id: 'ko', name: 'Korean' },
  { id: 'zh', name: 'Chinese' },
];

function sttToken() {
  return window.NC_API?.token || new URLSearchParams(location.search).get('token') || '';
}

function sttUrl(path) {
  const t = sttToken();
  if (!t) return path;
  return path + (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(t);
}

function sttBytes(n) {
  if (!n && n !== 0) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

function sttClock(sec) {
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const SttStudio = () => {
  const [file, setFile]       = React.useState(null);
  const [fileUrl, setFileUrl] = React.useState('');
  const [lang, setLang]       = React.useState('');
  const [prompt, setPrompt]   = React.useState('');

  const [busy, setBusy]       = React.useState(false);
  const [err, setErr]         = React.useState('');
  const [result, setResult]   = React.useState(null);
  const [history, setHistory] = React.useState([]);
  const [copied, setCopied]   = React.useState(false);

  const [recording, setRecording] = React.useState(false);
  const [elapsed, setElapsed]     = React.useState(0);
  const [dragging, setDragging]   = React.useState(false);

  const recorderRef = React.useRef(null);
  const chunksRef   = React.useRef([]);
  const streamRef   = React.useRef(null);
  const tickRef     = React.useRef(null);
  const fileUrlRef  = React.useRef('');
  fileUrlRef.current = fileUrl;

  // Release the preview blob URL and, critically, stop the mic track. A live
  // MediaStream keeps the browser's recording indicator on and the hardware
  // held open until every track is stopped — leaving the tab must not leave
  // the mic hot.
  React.useEffect(() => () => {
    if (fileUrlRef.current) { try { URL.revokeObjectURL(fileUrlRef.current); } catch { /* noop */ } }
    if (tickRef.current) clearInterval(tickRef.current);
    if (streamRef.current) streamRef.current.getTracks().forEach(t => t.stop());
  }, []);

  const adoptFile = (f) => {
    if (!f) return;
    if (f.size > STT_MAX_MB * 1024 * 1024) {
      setErr(`file is ${sttBytes(f.size)} — limit is ${STT_MAX_MB} MB`);
      return;
    }
    setErr(''); setResult(null);
    if (fileUrl) { try { URL.revokeObjectURL(fileUrl); } catch { /* noop */ } }
    setFile(f);
    setFileUrl(URL.createObjectURL(f));
  };

  const startRecording = async () => {
    setErr('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setErr('this browser has no MediaRecorder / getUserMedia (needs HTTPS or localhost)');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      // Let the browser choose the codec — Chrome gives webm/opus, Safari mp4.
      // Both are accepted upstream, and hardcoding a mimeType throws on Safari.
      const rec = new MediaRecorder(stream);
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunksRef.current.push(e.data); };
      rec.onstop = () => {
        const type = rec.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type });
        const ext = type.includes('mp4') ? 'mp4' : type.includes('ogg') ? 'ogg' : 'webm';
        adoptFile(new File([blob], `recording-${Date.now()}.${ext}`, { type }));
        stream.getTracks().forEach(t => t.stop());
        streamRef.current = null;
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
      setElapsed(0);
      tickRef.current = setInterval(() => setElapsed(s => s + 1), 1000);
    } catch (e) {
      setErr(`mic unavailable: ${e.message || e}`);
    }
  };

  const stopRecording = () => {
    if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
    setRecording(false);
    try { recorderRef.current?.stop(); } catch { /* already stopped */ }
  };

  const doTranscribe = async () => {
    if (!file) return;
    setBusy(true); setErr(''); setCopied(false);
    const started = Date.now();
    try {
      const fd = new FormData();
      fd.append('file', file, file.name);
      if (lang)   fd.append('language', lang);
      if (prompt) fd.append('prompt', prompt);

      const res = await fetch(sttUrl('/api/audio/transcribe'), {
        method: 'POST',
        credentials: 'same-origin',
        body: fd,     // no content-type header — the browser sets the boundary
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);

      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        text: data?.text ?? '',
        model: data?.model || '—',
        provider: data?.provider || '—',
        ms: Date.now() - started,
        name: file.name,
        bytes: file.size,
      };
      setResult(entry);
      setHistory(prev => [entry, ...prev].slice(0, 12));
    } catch (e) {
      setErr(String(e.message || e));
    } finally {
      setBusy(false);
    }
  };

  const copyOut = () => {
    if (!result?.text) return;
    navigator.clipboard?.writeText(result.text)
      .then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })
      .catch(() => setErr('clipboard blocked by the browser'));
  };

  return (
    <div className="page" style={{ display: 'flex', flexDirection: 'column', minHeight: '100%' }}>
      <PageHeader
        title="Transcribe"
        subtitle="// speech → text · record or upload"
        right={<span className="muted mono" style={{ fontSize: 11 }}>max {STT_MAX_MB} MB</span>}
      />

      {err && (
        <div className="st-card" style={{ padding: 10, marginBottom: 12, borderColor: 'var(--danger, #e06c6c)' }}>
          <span className="mono" style={{ fontSize: 11, color: 'var(--danger, #e06c6c)' }}>// error: {err}</span>
        </div>
      )}

      <div className="st-grid" style={{ display: 'grid', gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)', gap: 14, alignItems: 'start' }}>

        {/* ── Input + result ─────────────────────────────────────── */}
        <div className="st-panel" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>

          <div
            onDragOver={e => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => { e.preventDefault(); setDragging(false); adoptFile(e.dataTransfer.files?.[0]); }}
            style={{
              border: `1px dashed ${dragging ? 'var(--accent, #e8913a)' : 'var(--border)'}`,
              borderRadius: 8, padding: 18, textAlign: 'center',
              background: dragging ? 'rgba(232,145,58,0.06)' : 'transparent',
              transition: 'all .15s ease',
            }}
          >
            <div className="muted mono" style={{ fontSize: 11, marginBottom: 10 }}>
              {file ? `// ${file.name} · ${sttBytes(file.size)}` : '// drop an audio file here, or —'}
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
              <label className="nc-btn" style={{ cursor: 'pointer' }}>
                ⬆ Choose file
                <input
                  type="file"
                  accept="audio/*,video/webm,.m4a,.ogg,.wav,.mp3,.webm"
                  style={{ display: 'none' }}
                  onChange={e => { adoptFile(e.target.files?.[0]); e.target.value = ''; }}
                />
              </label>
              {!recording ? (
                <button className="nc-btn" onClick={startRecording}>● Record</button>
              ) : (
                <button className="nc-btn primary" onClick={stopRecording}>■ Stop · {sttClock(elapsed)}</button>
              )}
            </div>
          </div>

          {fileUrl && !recording && (
            <audio controls src={fileUrl} style={{ width: '100%', height: 34 }} />
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '160px 1fr', gap: 10 }}>
            <div className="field">
              <label>Language</label>
              <select className="nc-select" value={lang} onChange={e => setLang(e.target.value)}>
                {STT_LANGS.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </div>
            <div className="field">
              <label>
                Prompt <span className="muted" style={{ fontSize: 10 }}>(priming hint — names/jargon; VoidAI Whisper only)</span>
              </label>
              <input
                className="nc-input mono"
                value={prompt}
                onChange={e => setPrompt(e.target.value)}
                placeholder="NeuroClaw, Piper, Kokoro, Oracle…"
                style={{ fontSize: 11 }}
              />
            </div>
          </div>

          <div>
            <button className="nc-btn primary" onClick={doTranscribe} disabled={busy || !file || recording}>
              {busy ? '◐ Transcribing…' : '▶ Transcribe'}
            </button>
          </div>

          {result && (
            <div className="st-card" style={{ padding: 12, display: 'grid', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="mono" style={{ fontSize: 11 }}>// transcript</span>
                <span className="muted mono" style={{ fontSize: 10 }}>
                  {result.provider} · {result.model} · {result.ms}ms
                </span>
              </div>
              {result.text ? (
                <div style={{ fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {result.text}
                </div>
              ) : (
                /* An empty transcript is a legitimate result (silence), not a
                 * failure — the server distinguishes it from a bad response. */
                <span className="muted" style={{ fontSize: 11 }}>// no speech detected</span>
              )}
              <div>
                <button className="nc-btn" onClick={copyOut} disabled={!result.text} style={{ fontSize: 10, padding: '4px 8px' }}>
                  {copied ? '✓ Copied' : '⧉ Copy'}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* ── History ────────────────────────────────────────────── */}
        <div className="st-panel" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <span className="mono" style={{ fontSize: 11 }}>// this session</span>
          {history.length === 0 && (
            <span className="muted" style={{ fontSize: 11 }}>// nothing transcribed yet</span>
          )}
          {history.map(h => (
            <div key={h.id} className="st-card" style={{ padding: 10, display: 'grid', gap: 5 }}>
              <div className="muted mono" style={{ fontSize: 10 }}>{h.name} · {sttBytes(h.bytes)}</div>
              <div style={{ fontSize: 11, lineHeight: 1.45, wordBreak: 'break-word' }}>
                {h.text ? (h.text.length > 140 ? h.text.slice(0, 140) + '…' : h.text) : '(no speech)'}
              </div>
              <div className="muted mono" style={{ fontSize: 10 }}>{h.provider} · {h.ms}ms</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

window.SttStudio = SttStudio;
