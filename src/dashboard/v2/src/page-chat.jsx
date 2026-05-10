/* Chat page - command center (live-wired to /api/chat SSE) */

const Chat = () => {
  const { AGENTS, SESSIONS } = window.NC_DATA;
  // Don't auto-select SESSIONS[0] on mount — early renders can see stale/seed
  // data before live-data.jsx populates real UUIDs, which caused a cold-load
  // GET /api/sessions/<bad-id>/messages → 404. Let the user pick, or let the
  // first /api/chat send synthesize a new session id.
  const [activeSession, setActiveSession] = React.useState(null);
  // Default to A.S.A.G.I; fall back to Alfred, then first agent.
  const [activeAgent, setActiveAgent] = React.useState(() => {
    const agents = window.NC_DATA.AGENTS || [];
    return (agents.find(a => a.name === 'A.S.A.G.I') || agents.find(a => a.name === 'Alfred') || agents[0])?.id || null;
  });
  // When a new session is created mid-stream (session SSE event), we must NOT
  // let the useEffect re-fetch messages — that would overwrite the live streaming
  // bubbles. Store the new session ID here; the effect checks and skips once.
  const skipSessionReloadRef = React.useRef(null);
  const [draft, setDraft] = React.useState('');
  const [pendingImages, setPendingImages] = React.useState([]);   // [{name, dataUrl}]
  const [pendingDocs, setPendingDocs] = React.useState([]);        // [{name, text|null}]
  const fileInputRef = React.useRef(null);
  const [messages, setMessages] = React.useState([]);
  const [builtinCmds, setBuiltinCmds] = React.useState([]);
  const [streaming, setStreaming] = React.useState(false);
  const [route, setRoute] = React.useState(null);
  const [tools, setTools] = React.useState([]);
  const [spawned, setSpawned] = React.useState([]);
  const [error, setError] = React.useState(null);
  const liveRef = React.useRef(null);
  const abortRef = React.useRef(null);
  const scrollRef = React.useRef(null);
  // Audio: mic-to-transcript and speaker playback. The MediaRecorder ref keeps
  // a handle to the in-flight recorder so the same button can stop it; chunks
  // accumulate until stop, then we POST the full Blob to /api/audio/transcribe.
  const [recording, setRecording] = React.useState(false);
  const [transcribing, setTranscribing] = React.useState(false);
  const [playingIdx, setPlayingIdx] = React.useState(null);  // index of message currently playing
  const recorderRef = React.useRef(null);
  const recordChunksRef = React.useRef([]);
  const audioRef = React.useRef(null);
  const textareaRef = React.useRef(null);

  // ── Slash-command autocomplete (skills) ────────────────────────────────
  // Plain inline compute — recomputes on every render so a late-arriving
  // SKILLS list (live-data tick) updates the popup without keystrokes.
  const slashState = (() => {
    if (!draft.startsWith('/')) return { open: false, query: '', cmdMatches: [], skillMatches: [], firstWord: '' };
    const rest = draft.slice(1);
    const spaceIdx = rest.indexOf(' ');
    const firstWord = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    if (spaceIdx !== -1) return { open: false, query: firstWord, cmdMatches: [], skillMatches: [], firstWord };
    const q = firstWord.toLowerCase();
    const cmdMatches = builtinCmds.filter(c => c.name.toLowerCase().startsWith(q));
    const skillMatches = (window.NC_DATA.SKILLS || []).filter(s => s.name.toLowerCase().startsWith(q)).slice(0, 8);
    return { open: cmdMatches.length > 0 || skillMatches.length > 0, query: firstWord, cmdMatches, skillMatches, firstWord };
  })();

  const acceptSlash = (name) => setDraft(`/${name} `);

  // Expand a `/skill-name [args]` message into the full prompt body so the
  // skill works for any provider (VoidAI / Claude CLI / Codex / OpenAI / …)
  // without requiring the agent to have it in its declared skills list.
  const expandSlashCommand = (text) => {
    if (!text.startsWith('/')) return text;
    const rest = text.slice(1);
    const spaceIdx = rest.indexOf(' ');
    const name = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    const args = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();
    const skill = (window.NC_DATA.SKILLS || []).find(s => s.name === name);
    if (!skill || !skill.body) return text;   // unknown skill → leave as-is so user sees the literal
    const argsBlock = args ? `\n\n---\n\n${args}` : '';
    return `[Skill activated: /${skill.name}]\n${skill.body}${argsBlock}`;
  };

  // ── Voice input: MediaRecorder → /api/audio/transcribe → draft ──────────
  const startRecording = async () => {
    if (recording || transcribing) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('mic capture not supported in this browser');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Pick the most compatible mime; webm/opus is the default in Chromium.
      // Whisper handles both webm and ogg via the file extension hint we send.
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
                 : MediaRecorder.isTypeSupported('audio/webm')             ? 'audio/webm'
                 : '';
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      recordChunksRef.current = [];
      rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) recordChunksRef.current.push(e.data); };
      rec.onstop = async () => {
        stream.getTracks().forEach(t => t.stop());
        const blob = new Blob(recordChunksRef.current, { type: rec.mimeType || 'audio/webm' });
        recordChunksRef.current = [];
        if (blob.size === 0) { setRecording(false); return; }
        setRecording(false);
        setTranscribing(true);
        try {
          const fd = new FormData();
          fd.append('file', blob, 'voice.webm');
          const r = await fetch('/api/audio/transcribe', { method: 'POST', credentials: 'same-origin', body: fd });
          if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 120)}`);
          const data = await r.json();
          const text = (data?.text || '').trim();
          if (text) setDraft(d => d ? `${d} ${text}` : text);
        } catch (err) {
          setError('transcribe: ' + err.message);
        } finally {
          setTranscribing(false);
        }
      };
      recorderRef.current = rec;
      rec.start();
      setRecording(true);
      setError(null);
    } catch (err) {
      setError('mic: ' + err.message);
    }
  };
  const stopRecording = () => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
  };
  const toggleRecording = () => recording ? stopRecording() : startRecording();

  // ── Speaker playback: POST /api/audio/speak → blob → <audio> ────────────
  const speakMessage = async (msg, idx) => {
    if (playingIdx === idx) {
      // Toggle off — stop current playback.
      audioRef.current?.pause();
      audioRef.current = null;
      setPlayingIdx(null);
      return;
    }
    audioRef.current?.pause();
    setPlayingIdx(idx);
    try {
      const agentId = (window.NC_DATA.AGENTS || []).find(a => a.name === msg.agent)?.id || activeAgent;
      const r = await fetch('/api/audio/speak', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: msg.body, agentId }),
      });
      if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 120)}`);
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => { URL.revokeObjectURL(url); if (audioRef.current === audio) { audioRef.current = null; setPlayingIdx(null); } };
      audio.onerror  = () => { URL.revokeObjectURL(url); setPlayingIdx(null); setError('playback failed'); };
      await audio.play();
    } catch (err) {
      setPlayingIdx(null);
      setError('speak: ' + err.message);
    }
  };

  // Load built-in slash commands once on mount.
  React.useEffect(() => {
    window.NC_API.get('/api/commands').then(setBuiltinCmds).catch(() => {});
  }, []);

  // Load session messages whenever the active session changes.
  React.useEffect(() => {
    if (!activeSession) { setMessages([]); return; }
    // Skip the DB reload when this session was just created by send() — the
    // streaming bubbles are already in state and we must not overwrite them.
    if (skipSessionReloadRef.current === activeSession) {
      skipSessionReloadRef.current = null;
      return;
    }
    let cancelled = false;
    setError(null);
    window.NC_API.get('/api/sessions/' + activeSession + '/messages')
      .then(rows => {
        if (cancelled) return;
        const agentsById = Object.fromEntries((window.NC_DATA.AGENTS || []).map(a => [(a._raw?.id || a.id), a.name]));
        const mapped = (rows || []).map(r => {
          // Prefer the JOINed agent_name from the API; fall back to the live
          // AGENTS map; only fall back to the raw id when the agent has been
          // deleted. This stops "@<uuid>" from appearing on tab-switch reloads.
          const fallbackName = (r.agent_id && agentsById[r.agent_id]) || (r.agent_id ? r.agent_id.slice(0, 8) : 'agent');
          return {
            kind:  r.role === 'user' ? 'user' : r.role === 'assistant' ? 'agent' : 'event',
            who:   r.role === 'user' ? 'You' : (r.agent_name || fallbackName),
            agent: r.role === 'user' ? null : (r.agent_name || fallbackName),
            model: r.model || '',
            provider: '',
            mem:   0,
            t:     r.created_at ? new Date(r.created_at).toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour12: true }) : '',
            body:  r.content || '',
            tone:  'cyan',
            text:  r.role === 'system' ? (r.content || '') : '',
          };
        });
        setMessages(mapped);
        setRoute(null); setTools([]); setSpawned([]);
        // Default the agent picker to whoever last responded in this session.
        const lastAssistantRow = [...(rows || [])].reverse().find(r => r.role === 'assistant');
        if (lastAssistantRow?.agent_id) setActiveAgent(lastAssistantRow.agent_id);
      })
      .catch(err => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [activeSession]);

  // Auto-scroll to bottom on new messages.
  React.useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [messages.length, streaming]);

  // Auto-resize textarea as draft content grows.
  React.useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
  }, [draft]);

  // Convert a File to a data URL (base64 inline). VoidAI/OpenAI's vision
  // endpoint accepts data: URIs, so no temp upload service required.
  const fileToDataUrl = (f) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload  = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });

  const MAX_TEXT_SIZE = 100 * 1024;
  const TEXT_EXTS_CHAT = ['.txt', '.md', '.csv', '.json', '.yaml', '.yml', '.xml', '.py', '.js', '.ts', '.html', '.css', '.sh', '.sql'];

  const fileToText = (f) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      let t = r.result;
      if (t.length > MAX_TEXT_SIZE) t = t.slice(0, MAX_TEXT_SIZE) + '\n[truncated — file exceeds 100 KB]';
      resolve(t);
    };
    r.onerror = () => reject(r.error);
    r.readAsText(f);
  });

  const isTextFile = (f) => TEXT_EXTS_CHAT.some(ext => f.name.toLowerCase().endsWith(ext));
  const isBinaryDoc = (f) => f.name.toLowerCase().endsWith('.pdf') || f.name.toLowerCase().endsWith('.docx');

  const onPickFiles = async (filesLike) => {
    for (const f of [...filesLike]) {
      if (f.type.startsWith('image/')) {
        const dataUrl = await fileToDataUrl(f);
        setPendingImages(p => [...p, { name: f.name, dataUrl }]);
      } else if (isTextFile(f)) {
        const text = await fileToText(f);
        setPendingDocs(p => [...p, { name: f.name, text }]);
      } else if (isBinaryDoc(f)) {
        setPendingDocs(p => [...p, { name: f.name, text: null }]);
      }
    }
  };

  // Paste images directly into the input — works for screenshots and copied images.
  const onPaste = async (e) => {
    const items = [...(e.clipboardData?.items ?? [])].filter(i => i.type.startsWith('image/'));
    if (items.length === 0) return;
    e.preventDefault();
    const files = items.map(i => i.getAsFile()).filter(Boolean);
    onPickFiles(files);
  };

  // Send a message — POST to /api/chat, parse SSE manually with fetch+ReadableStream.
  const send = async () => {
    const text = draft.trim();

    if (text === '/stop') {
      if (activeSession) {
        fetch('/api/chat/stop', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: activeSession }),
        }).catch(() => {});
        abortRef.current?.abort();
      }
      setDraft('');
      return;
    }

    if (text.startsWith('/agent')) {
      const name = text.slice(6).trim();
      if (!name) {
        setMessages(m => [...m, { kind: 'event', tone: 'warn', text: '// usage: /agent [name]' }]);
        setDraft('');
        return;
      }
      const found = (window.NC_DATA.AGENTS || []).find(a => a.name.toLowerCase() === name.toLowerCase());
      if (!found) {
        setMessages(m => [...m, { kind: 'event', tone: 'err', text: `// no agent named '${name}'` }]);
        setDraft('');
        return;
      }
      setActiveAgent(found.id);
      setMessages(m => [...m, { kind: 'event', tone: 'ok', text: `// switched to ${found.name}` }]);
      setDraft('');
      return;
    }

    if ((!text && pendingImages.length === 0 && pendingDocs.length === 0) || streaming) return;
    const attachments = pendingImages.map(p => ({ url: p.dataUrl, name: p.name }));

    // Build doc prefix — text files are inlined as fenced blocks; binary files get a placeholder.
    let docPrefix = '';
    for (const d of pendingDocs) {
      docPrefix += d.text !== null
        ? `[file: ${d.name}]\n\`\`\`\n${d.text}\n\`\`\`\n\n`
        : `[file: ${d.name} — binary content not extracted]\n\n`;
    }

    setDraft('');
    setPendingImages([]);
    setPendingDocs([]);
    setError(null);

    const fullText = docPrefix + (text || '');
    const sentText = fullText.startsWith('/') ? expandSlashCommand(fullText) : fullText;
    const slashSkill = (text.startsWith('/') && sentText !== text)
      ? text.slice(1).split(/\s+/)[0]
      : null;

    const userMsg = {
      kind: 'user', who: 'You',
      t: new Date().toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour12: true }),
      body: text || (attachments.length > 0 ? `[${attachments.length} image${attachments.length === 1 ? '' : 's'}]` : pendingDocs.length > 0 ? '[file attached]' : ''),
      attachments,
      docs: pendingDocs.map(d => d.name),
      slashSkill,
    };
    setMessages(m => [...m, userMsg]);
    setStreaming(true);

    // Reserve a "live" assistant bubble we'll append chunks to.
    const liveIdx = -1;  // placeholder
    let assistantBuffer = '';
    let assistantAgent = null;
    let assistantModel = '';
    setMessages(m => {
      const idx = m.length;
      liveRef.current = idx;
      return [...m, { kind: 'agent', agent: '...', model: '', provider: '', mem: 0, t: '...', body: '', streaming: true, activityLog: [{ label: 'connecting', done: false }] }];
    });

    const updateLive = () => {
      setMessages(m => m.map((msg, i) => i === liveRef.current ? {
        ...msg,
        agent: assistantAgent || msg.agent,
        model: assistantModel || msg.model,
        body:  assistantBuffer,
      } : msg));
    };
    const pushLog = (label, asDone = false) => {
      setMessages(m => m.map((msg, i) => i === liveRef.current ? {
        ...msg,
        activityLog: [
          ...(msg.activityLog || []).map(e => ({ ...e, done: true })),
          { label, done: asDone },
        ],
      } : msg));
    };
    const pushEvent = (tone, text) => {
      setMessages(m => [...m, { kind: 'event', tone, text }]);
    };

    try {
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const r = await fetch('/api/chat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          message: sentText,
          sessionId: activeSession,
          agentId: activeAgent,
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
      });
      if (!r.body) throw new Error('no SSE stream');
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        // SSE: each event is "data: {...}\n\n"
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = chunk.split('\n').find(l => l.startsWith('data: '));
          if (!line) continue;
          let evt;
          try { evt = JSON.parse(line.slice(6)); } catch { continue; }
          if (evt.type === 'session') {
            if (!activeSession) {
              // Tell the useEffect to skip the DB reload — streaming bubbles
              // are already in state and must not be overwritten mid-stream.
              skipSessionReloadRef.current = evt.sessionId;
              setActiveSession(evt.sessionId);
            }
          } else if (evt.type === 'agent') {
            assistantAgent = evt.name;
            updateLive();
            pushLog('processing');
          } else if (evt.type === 'route') {
            setRoute({ winner: evt.winner || evt.agentName, confidence: evt.confidence, reason: evt.reason });
            pushEvent('blue', `Routed to ${evt.winner || evt.agentName} · confidence ${(evt.confidence || 0).toFixed(2)}`);
            pushLog('routed → @' + (evt.winner || evt.agentName), true);
          } else if (evt.type === 'chunk') {
            assistantBuffer += evt.content;
            updateLive();
          } else if (evt.type === 'spawn' || evt.type === 'spawn_started') {
            setSpawned(s => [...s, evt.agentName]);
            pushEvent('violet', `Temp agent spawned: ${evt.agentName}`);
          } else if (evt.type === 'spawn_chunk') {
            // Suppress per-token noise; could render in a side panel if needed.
          } else if (evt.type === 'spawn_done') {
            pushEvent('violet', `${evt.agentName} finished`);
          } else if (evt.type === 'spawn_eval') {
            pushEvent(evt.shouldSpawn ? 'violet' : 'amber', `Spawn ${evt.shouldSpawn ? 'approved' : 'denied'}: ${evt.task} — ${evt.reason}`);
          } else if (evt.type === 'plan') {
            pushEvent('cyan', `Decomposed into ${evt.steps?.length || 0} steps`);
            pushLog('planned · ' + (evt.steps?.length || 0) + ' steps', true);
          } else if (evt.type === 'step_start') {
            pushEvent('cyan', `Step ${evt.stepIndex + 1}: ${evt.agentName} · ${evt.task}`);
            pushLog('step ' + (evt.stepIndex + 1) + ' · @' + evt.agentName);
          } else if (evt.type === 'agent_message') {
            pushEvent('blue', `${evt.fromName} → ${evt.toName}: "${(evt.preview || '').slice(0, 80)}"`);
          } else if (evt.type === 'agent_task_assigned') {
            pushEvent('blue', `${evt.fromName} assigned T-${(evt.taskId || '').slice(0, 6)}: ${evt.title}`);
          } else if (evt.type === 'tool') {
            setTools(t => [...t, { name: evt.name, input: evt.input, ms: evt.ms, status: evt.status }]);
            pushLog('tool · ' + evt.name, true);
          } else if (evt.type === 'done') {
            // mark live message non-streaming
            setMessages(m => m.map((msg, i) => i === liveRef.current ? { ...msg, streaming: false } : msg));
          } else if (evt.type === 'error') {
            setError(evt.message);
            pushEvent('amber', 'Error: ' + evt.message);
          }
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') setError(err.message);
      setMessages(m => m.map((msg, i) => i === liveRef.current ? { ...msg, streaming: false } : msg));
    } finally {
      abortRef.current = null;
      setStreaming(false);
    }
  };

  const session = SESSIONS.find(s => s.id === activeSession) || (activeSession ? { id: activeSession, title: activeSession.slice(0, 8), msgs: messages.length, agents: [] } : null);
  const [mobSessionsOpen, setMobSessionsOpen] = React.useState(false);

  return (
    <div className="chat-layout" style={{ height: 'var(--chat-h)', minHeight: 'var(--chat-min-h)' }}>
      {/* Mobile toggle for sessions panel */}
      <button className="nc-btn ghost show-mobile" onClick={() => setMobSessionsOpen(!mobSessionsOpen)} 
              style={{ position: 'absolute', top: 70, left: 12, zIndex: 110 }}>
        <Icon name="sessions" size={14}/> Sessions
      </button>

      {/* Session list */}
      <div className={`nc-panel glow chat-sessions ${mobSessionsOpen ? 'mob-open' : ''}`} style={{ padding: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--line-soft)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="label-tiny neonc">SESSIONS</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <button className="nc-btn ghost show-mobile" onClick={() => setMobSessionsOpen(false)} style={{ padding: '4px 6px' }}><Icon name="close" size={12}/></button>
            <button className="nc-btn ghost" onClick={() => {
              const agents = window.NC_DATA.AGENTS || [];
              const alfredId = (agents.find(a => a.name === 'A.S.A.G.I') || agents.find(a => a.name === 'Alfred') || agents[0])?.id || null;
              setActiveAgent(alfredId);
              setActiveSession(null);
            }} style={{ padding: '4px 6px' }} title="New chat"><Icon name="plus" size={12}/></button>
          </div>
        </div>
        <div style={{ flex: 1, overflow: 'auto' }}>
          {SESSIONS.map(s => (
            <div key={s.id} onClick={() => setActiveSession(s.id)} style={{
              padding: '10px 14px',
              borderLeft: `2px solid ${activeSession === s.id ? 'var(--neon)' : 'transparent'}`,
              background: activeSession === s.id ? 'rgba(0,183,255,0.08)' : 'transparent',
              borderBottom: '1px dashed rgba(0,183,255,0.06)',
              cursor: 'pointer',
            }}>
              <div className="mono" style={{ fontSize: 11, color: activeSession === s.id ? '#fff' : 'var(--text-soft)', display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.title}</span>
                {s.active && <span className="dot cyan pulse"/>}
              </div>
              <div className="mono muted" style={{ fontSize: 10, marginTop: 2 }}>
                {s.last}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Main thread */}
      <div className="nc-panel glow" style={{ padding: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line-soft)', display: 'flex', alignItems: 'center', gap: 12 }}>
          <div style={{ flex: 1 }}>
            <div className="mono" style={{ fontSize: 12, color: '#fff' }}>{session?.title || 'New chat'}</div>
            <div className="mono muted" style={{ fontSize: 10, marginTop: 2, display: 'flex', gap: 10 }}>
              <span>{messages.length} msgs</span>
              <span>·</span>
              <span style={{ color: streaming ? 'var(--amber)' : 'var(--neon-2)' }}>{streaming ? '● streaming' : '● live'}</span>
            </div>
          </div>
          <select className="nc-select" value={activeAgent || ''} onChange={e => setActiveAgent(e.target.value)} style={{ width: 160 }}>
            {AGENTS.map(a => <option key={a.id} value={a.id}>@{a.name}</option>)}
          </select>
          <button
            className="nc-btn ghost"
            style={{ padding: '5px 11px', fontSize: 11, whiteSpace: 'nowrap' }}
            title="Open Chat Mode in new tab"
            onClick={() => {
              const t = window.NC_API?.token || new URLSearchParams(location.search).get('token') || '';
              window.open('/chat-mode' + (t ? '?token=' + t : ''), '_blank');
            }}
          >
            ⚡ Chat Mode
          </button>
        </div>

        <div ref={scrollRef} style={{ flex: 1, overflow: 'auto', padding: '16px 20px' }}>
          {messages.length === 0 && (
            <div className="mono muted" style={{ textAlign: 'center', padding: '40px 20px', fontSize: 12 }}>
              {activeSession ? '// no messages yet — send one to start' : '// pick a session or send a message to start a new one'}
            </div>
          )}
          {messages.map((m, i) => {
            if (m.kind === 'event') {
              const toneCls = m.tone === 'blue' ? 'blue' : m.tone === 'violet' ? 'violet' : m.tone === 'amber' ? 'amber' : 'cyan';
              return (
                <div key={i} style={{ display: 'flex', justifyContent: 'center', margin: '14px 0' }}>
                  <div className={`tag ${toneCls}`} style={{ fontFamily: 'var(--mono)', fontSize: 10, letterSpacing: '0.1em' }}>
                    <span className="blink">▸</span> {m.text}
                  </div>
                </div>
              );
            }
            if (m.kind === 'user') {
              return (
                <div key={i} style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 14 }}>
                  <div style={{ maxWidth: '70%', padding: '10px 14px', background: 'linear-gradient(180deg, rgba(0,183,255,0.18), rgba(0,183,255,0.08))', border: '1px solid rgba(0,183,255,0.4)', borderRadius: '8px 8px 2px 8px' }}>
                    <div style={{ display: 'flex', gap: 8, fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--neon-2)', marginBottom: 4, alignItems: 'center' }}>
                      <span>@{m.who}</span><span className="muted">·</span><span className="muted">{m.t}</span>
                      {m.slashSkill && <span className="tag cyan" style={{ fontSize: 9, padding: '1px 5px' }}>/{m.slashSkill}</span>}
                    </div>
                    {((m.attachments?.length || 0) + (m.docs?.length || 0)) > 0 && (
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                        {(m.attachments || []).map((a, ai) => (
                          <img key={ai} src={a.url} alt={a.name} style={{ height: 48, borderRadius: 4, border: '1px solid rgba(0,183,255,0.3)' }} />
                        ))}
                        {(m.docs || []).map((d, di) => (
                          <span key={di} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(0,183,255,0.2)', borderRadius: 4, padding: '2px 6px', fontFamily: 'var(--mono)', fontSize: 10, color: 'var(--neon-2)' }}>
                            📄 {d}
                          </span>
                        ))}
                      </div>
                    )}
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 13, color: '#fff', lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{m.body}</div>
                  </div>
                </div>
              );
            }
            const isTemp = (m.agent || '').includes('-');
            const agentRecord = (window.NC_DATA.AGENTS || []).find(a => a.name === m.agent);
            const agentAvatarUrl = agentRecord?._raw?.avatar_url || null;
            return (
              <div key={i} style={{ display: 'flex', gap: 10, marginBottom: 14 }}>
                <div style={{ width: 32, height: 32, flex: 'none', borderRadius: 6, background: isTemp ? 'radial-gradient(circle, rgba(139,92,246,0.55), rgba(139,92,246,0.1))' : 'radial-gradient(circle, rgba(0,183,255,0.55), rgba(0,183,255,0.05))', border: `1px solid ${isTemp ? 'rgba(139,92,246,0.6)' : 'var(--line-hard)'}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'var(--mono)', fontSize: 12, fontWeight: 700, overflow: 'hidden' }}>
                  {agentAvatarUrl
                    ? <img src={agentAvatarUrl} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    : (m.agent || '?')[0].toUpperCase()}
                </div>
                <div style={{ maxWidth: '78%', padding: '10px 14px', background: 'linear-gradient(180deg, rgba(7,17,31,0.9), rgba(2,6,23,0.6))', border: '1px solid var(--line)', borderRadius: '8px 8px 8px 2px' }}>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' }}>
                    <span className="mono" style={{ color: isTemp ? 'var(--violet)' : 'var(--neon)', fontSize: 11 }}>@{m.agent}</span>
                    {m.model && <span className="tag muted" style={{ fontSize: 9, padding: '1px 5px' }}>{m.model}</span>}
                    <span className="mono muted" style={{ fontSize: 10, marginLeft: 'auto' }}>{m.t}</span>
                    {m.body && !m.streaming && (
                      <button className="nc-btn ghost" onClick={() => speakMessage(m, i)}
                              title={playingIdx === i ? 'Stop' : 'Speak this message'}
                              style={{ padding: '2px 6px', fontSize: 11 }}>
                        {playingIdx === i ? '■' : '🔊'}
                      </button>
                    )}
                  </div>
                  {m.body === '' && m.streaming && (m.activityLog?.length ?? 0) > 0 && (
                    <div style={{ borderLeft: '2px solid rgba(0,183,255,0.2)', paddingLeft: 8, marginBottom: 4 }}>
                      {m.activityLog.map((entry, ei) => (
                        <div key={ei} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '2px 0', fontFamily: 'var(--mono)', fontSize: 10, color: entry.done ? 'rgba(255,255,255,0.25)' : 'var(--neon)' }}>
                          <span style={{ width: 14, textAlign: 'center', display: 'inline-block', animation: entry.done ? 'none' : 'spin 0.8s linear infinite' }}>
                            {entry.done ? '✓' : '◌'}
                          </span>
                          <span>{entry.label}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--text-soft)', lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
                    {m.body}{m.streaming && <span className="blink neonc">▌</span>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Composer */}
        <div style={{ padding: 12, borderTop: '1px solid var(--line-soft)', background: 'rgba(0,8,20,0.6)' }}>
          {error && <div className="mono" style={{ color: 'var(--danger)', fontSize: 11, marginBottom: 6 }}>// {error}</div>}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
            <span className="tag cyan">@{AGENTS.find(a => a.id === activeAgent)?.name || 'auto'}</span>
            <span className="tag muted">{streaming ? 'streaming' : 'idle'}</span>
            <span style={{ flex: 1 }}/>
          </div>
          {(pendingImages.length > 0 || pendingDocs.length > 0) && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              {pendingImages.map((p, i) => (
                <div key={i} style={{ position: 'relative', display: 'inline-block' }}>
                  <img src={p.dataUrl} alt={p.name} style={{ height: 56, borderRadius: 4, border: '1px solid var(--line)' }}/>
                  <button onClick={() => setPendingImages(prev => prev.filter((_, j) => j !== i))}
                          title={`Remove ${p.name}`}
                          style={{ position: 'absolute', top: -6, right: -6, background: 'var(--danger)', color: '#fff', border: 0, borderRadius: '50%', width: 18, height: 18, fontSize: 11, cursor: 'pointer' }}>×</button>
                </div>
              ))}
              {pendingDocs.map((d, i) => (
                <div key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: 'rgba(255,255,255,0.06)', border: '1px solid var(--line)', borderRadius: 4, padding: '4px 8px', fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--text-soft)' }}>
                  📄 {d.name}
                  <button onClick={() => setPendingDocs(prev => prev.filter((_, j) => j !== i))}
                          title={`Remove ${d.name}`}
                          style={{ background: 'none', border: 'none', color: 'var(--text-soft)', cursor: 'pointer', fontSize: 13, padding: '0 2px', marginLeft: 2 }}>×</button>
                </div>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', background: 'rgba(2,6,23,0.85)', border: '1px solid var(--line)', borderRadius: 2, padding: '6px 10px' }}>
            <span className="neonc mono" style={{ fontSize: 14 }}>▸</span>
            <div style={{ flex: 1, position: 'relative' }}>
              {slashState.open && (
                <div className="nc-panel" style={{ position: 'absolute', bottom: 'calc(100% + 6px)', left: 0, right: 0, padding: 4, maxHeight: 280, overflow: 'auto', boxShadow: '0 6px 20px rgba(0,0,0,0.5)', zIndex: 5 }}>
                  {slashState.cmdMatches.length > 0 && (
                    <>
                      <div className="label-tiny" style={{ padding: '4px 8px', color: 'var(--neon)' }}>COMMANDS · tab/enter to insert</div>
                      {slashState.cmdMatches.map(c => (
                        <div key={c.name}
                             onMouseDown={e => { e.preventDefault(); acceptSlash(c.name); }}
                             className="mono"
                             style={{ padding: '6px 10px', fontSize: 11, cursor: 'pointer', borderRadius: 2, display: 'flex', justifyContent: 'space-between', gap: 12 }}
                             onMouseOver={e => e.currentTarget.style.background = 'rgba(0,183,255,0.10)'}
                             onMouseOut={e => e.currentTarget.style.background = 'transparent'}>
                          <span><span style={{ color: 'var(--accent, #7c7cff)' }}>/{c.name}</span>{c.description && <span className="muted" style={{ fontSize: 10, marginLeft: 6 }}>— {c.description}</span>}</span>
                          <span className="muted" style={{ fontSize: 10 }}>built-in</span>
                        </div>
                      ))}
                    </>
                  )}
                  {slashState.skillMatches.length > 0 && (
                    <>
                      <div className="label-tiny" style={{ padding: '4px 8px', color: 'var(--neon)', borderTop: slashState.cmdMatches.length > 0 ? '1px solid var(--line)' : 'none', marginTop: slashState.cmdMatches.length > 0 ? 4 : 0 }}>SKILLS · tab/enter to insert</div>
                      {slashState.skillMatches.map(s => (
                        <div key={s.name}
                             onMouseDown={e => { e.preventDefault(); acceptSlash(s.name); }}
                             className="mono"
                             style={{ padding: '6px 10px', fontSize: 11, cursor: 'pointer', borderRadius: 2, display: 'flex', justifyContent: 'space-between', gap: 12 }}
                             onMouseOver={e => e.currentTarget.style.background = 'rgba(0,183,255,0.10)'}
                             onMouseOut={e => e.currentTarget.style.background = 'transparent'}>
                          <span><span className="neonc">/{s.name}</span>{s.description && <span className="muted" style={{ fontSize: 10, marginLeft: 6 }}>— {s.description}</span>}</span>
                          <span className="muted" style={{ fontSize: 10 }}>{s.source}</span>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
              <textarea
                ref={textareaRef}
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onPaste={onPaste}
                onKeyDown={e => {
                  if (slashState.open && (e.key === 'Tab' || (e.key === 'Enter' && [...slashState.cmdMatches, ...slashState.skillMatches][0]?.name !== slashState.firstWord))) {
                    e.preventDefault();
                    acceptSlash([...slashState.cmdMatches, ...slashState.skillMatches][0].name);
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
                }}
                placeholder={
                  pendingImages.length > 0
                    ? `${pendingImages.length} image${pendingImages.length === 1 ? '' : 's'} attached — add a message or press Enter to send`
                    : pendingDocs.length > 0
                    ? 'Files attached — add a message or press Enter to send'
                    : 'Send command — / for commands & skills, @ for agents. Paste images for vision. Shift+Enter for newline.'
                }
                disabled={streaming}
                rows={1}
                style={{
                  width: '100%', background: 'transparent', border: 0, outline: 0,
                  color: '#fff', fontFamily: 'var(--mono)', fontSize: 13,
                  opacity: streaming ? 0.5 : 1, resize: 'none', lineHeight: 1.5,
                  minHeight: 36, maxHeight: 140, overflowY: 'auto',
                }}
              />
            </div>
            <input ref={fileInputRef} type="file" accept="image/*,.txt,.md,.csv,.json,.yaml,.yml,.xml,.py,.js,.ts,.html,.css,.sh,.sql,.pdf,.docx" multiple style={{ display: 'none' }} onChange={e => { onPickFiles(e.target.files); e.target.value = ''; }}/>
            <button className="nc-btn ghost" onClick={() => fileInputRef.current?.click()} disabled={streaming} title="Attach image" style={{ padding: '4px 8px', fontSize: 11 }}>📎</button>
            <button className="nc-btn ghost" onClick={toggleRecording} disabled={streaming || transcribing}
                    title={recording ? 'Stop recording' : transcribing ? 'Transcribing…' : 'Voice input'}
                    style={{ padding: '4px 8px', fontSize: 11, color: recording ? 'var(--danger)' : undefined }}>
              {recording ? '● REC' : transcribing ? '…' : '🎤'}
            </button>
            {streaming && <span className="blink neonc">▌</span>}
            {streaming && (
              <button className="nc-btn ghost" onClick={() => {
                abortRef.current?.abort();
                if (activeSession) {
                  fetch('/api/chat/stop', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ sessionId: activeSession }),
                  }).catch(() => {});
                }
              }} style={{ marginLeft: 6, color: 'var(--danger)', borderColor: 'var(--danger)' }}>
                ■ STOP
              </button>
            )}
            <button className="nc-btn primary" onClick={send} disabled={streaming} style={{ marginLeft: 6, opacity: streaming ? 0.5 : 1 }}><Icon name="send" size={12}/> {streaming ? 'STREAMING' : 'SEND'}</button>
          </div>
        </div>
      </div>

      {/* Inspector */}
      <div className="nc-panel glow chat-inspector" style={{ padding: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ padding: '12px 14px', borderBottom: '1px solid var(--line-soft)' }}>
          <div className="label-tiny neonc">INSPECTOR · ROUTE TRACE</div>
        </div>
        <div style={{ padding: 14, flex: 1, overflow: 'auto' }}>
          <div className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', lineHeight: 1.7 }}>
            <div style={{ color: 'var(--neon)' }}># last route</div>
            {route ? (
              <>
                <div>winner: <span className="neonc">{route.winner || '—'}</span></div>
                {typeof route.confidence === 'number' && <div>confidence: <span className="greenc">{route.confidence.toFixed(2)}</span></div>}
                {route.reason && <div>reason: <span className="amberc">{route.reason}</span></div>}
              </>
            ) : <div className="muted">— no route yet —</div>}
          </div>
          <hr className="nc-hr" style={{ margin: '14px 0' }}/>
          <div className="label-tiny" style={{ marginBottom: 8 }}>TOOL CALLS</div>
          {tools.length === 0 && <div className="mono muted" style={{ fontSize: 10 }}>// none in this turn</div>}
          {tools.map((t, i) => (
            <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px dashed rgba(0,183,255,0.08)' }}>
              <div className="mono" style={{ fontSize: 11 }}>
                <div className="neonc">{t.name}</div>
                <div className="muted" style={{ fontSize: 10 }}>{(t.input || '').slice(0, 40)}</div>
              </div>
              <div className="mono" style={{ fontSize: 10, textAlign: 'right' }}>
                <div className={t.status === 'ok' ? 'greenc' : 'amberc'}>{t.status || 'ok'}</div>
                <div className="muted">{t.ms || 0}ms</div>
              </div>
            </div>
          ))}
          <hr className="nc-hr" style={{ margin: '14px 0' }}/>
          <div className="label-tiny" style={{ marginBottom: 8 }}>SPAWNED</div>
          {spawned.length === 0 && <div className="mono muted" style={{ fontSize: 10 }}>// none</div>}
          {spawned.map((s, i) => (
            <div key={i} className="mono violetc" style={{ fontSize: 11 }}>· {s}</div>
          ))}
        </div>
      </div>
    </div>
  );
};

window.Chat = Chat;
