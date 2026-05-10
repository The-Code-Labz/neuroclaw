# Chat Composer: Shift+Enter Newlines & Expanded File Attachments

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Shift+Enter newline support to the dashboard chat tab, and expand file attachment types in both the chat tab and Chat Mode to include `.yaml .yml .xml .py .js .ts .html .css .sh .sql .docx` (plus existing `.txt .md .csv .json .pdf`).

**Architecture:** Two files change — `chat-mode.html` gets an extended `TEXT_EXTS` array, a new `isDoc` helper, and an updated file `accept` attribute; `page-chat.jsx` gets its `<input>` replaced with an auto-resizing `<textarea>`, a new `pendingDocs` React state, file-reading helpers, doc badges in the composer, doc names in the outgoing bubble, and doc content prepended in `send()`.

**Tech Stack:** React 18 (UMD via CDN in chat-mode.html; project bundle in page-chat.jsx), FileReader API, plain HTML/CSS.

---

## Files

| File | Change |
|---|---|
| `src/dashboard/chat-mode.html` | Extend `TEXT_EXTS`, add `isDoc`, update `pickFiles`, update file `<input> accept` |
| `src/dashboard/v2/src/page-chat.jsx` | `<input>` → auto-resizing `<textarea>`, `pendingDocs` state, file helpers, doc badges UI, `send()` doc prefix, outgoing bubble doc tags |

---

### Task 1: chat-mode.html — expand accepted file types

**Files:**
- Modify: `src/dashboard/chat-mode.html` (lines 267–268 and 384–396 and 718)

- [ ] **Step 1: Extend `TEXT_EXTS` and add `isDoc` helper**

Locate the block starting at line 267 in `src/dashboard/chat-mode.html`:

```js
const TEXT_EXTS = ['.txt', '.md', '.csv', '.json'];
const isText = f => TEXT_EXTS.some(e => f.name.toLowerCase().endsWith(e));
const isImage = f => f.type.startsWith('image/');
const isPdf = f => f.name.toLowerCase().endsWith('.pdf');
```

Replace with:

```js
const TEXT_EXTS = ['.txt', '.md', '.csv', '.json', '.yaml', '.yml', '.xml', '.py', '.js', '.ts', '.html', '.css', '.sh', '.sql'];
const isText = f => TEXT_EXTS.some(e => f.name.toLowerCase().endsWith(e));
const isImage = f => f.type.startsWith('image/');
const isPdf = f => f.name.toLowerCase().endsWith('.pdf');
const isDoc = f => f.name.toLowerCase().endsWith('.docx');
```

- [ ] **Step 2: Update `pickFiles` to handle `.docx`**

Locate the `pickFiles` function (around line 384):

```js
  const pickFiles = async files => {
    for (const f of [...files]) {
      if (isImage(f)) {
        const dataUrl = await fileToDataUrl(f);
        setPendingImgs(p => [...p, { name: f.name, dataUrl }]);
      } else if (isText(f)) {
        const text = await fileToText(f);
        setPendingDocs(p => [...p, { name: f.name, text }]);
      } else if (isPdf(f)) {
        setPendingDocs(p => [...p, { name: f.name, text: null }]);
      }
    }
  };
```

Replace with:

```js
  const pickFiles = async files => {
    for (const f of [...files]) {
      if (isImage(f)) {
        const dataUrl = await fileToDataUrl(f);
        setPendingImgs(p => [...p, { name: f.name, dataUrl }]);
      } else if (isText(f)) {
        const text = await fileToText(f);
        setPendingDocs(p => [...p, { name: f.name, text }]);
      } else if (isPdf(f) || isDoc(f)) {
        setPendingDocs(p => [...p, { name: f.name, text: null }]);
      }
    }
  };
```

- [ ] **Step 3: Update the file `<input>` accept attribute**

Locate the file input around line 718:

```jsx
<input ref={fileRef} type="file" accept="image/*,.txt,.md,.csv,.json,.pdf" multiple
       style={{display:'none'}} onChange={e=>{pickFiles(e.target.files);e.target.value='';}}/>
```

Replace with:

```jsx
<input ref={fileRef} type="file" accept="image/*,.txt,.md,.csv,.json,.yaml,.yml,.xml,.py,.js,.ts,.html,.css,.sh,.sql,.pdf,.docx" multiple
       style={{display:'none'}} onChange={e=>{pickFiles(e.target.files);e.target.value='';}}/>
```

- [ ] **Step 4: Verify chat-mode.html in browser**

Start the dashboard server if not running:
```bash
npm run dashboard
```
Open `http://localhost:3141/chat-mode?token=<DASHBOARD_TOKEN>`. Click the 📎 Attach button. Confirm the file picker now shows All Files / the new extensions. Attach a `.py` file and confirm a `📄 filename.py` badge appears. Attach a `.docx` file and confirm a badge appears without crashing.

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/chat-mode.html
git commit -m "feat(chat-mode): expand file attachment types to include yaml/xml/py/js/ts/html/css/sh/sql/docx"
```

---

### Task 2: page-chat.jsx — replace `<input>` with auto-resizing `<textarea>`

**Files:**
- Modify: `src/dashboard/v2/src/page-chat.jsx` (around lines 19–21 and 628–642)

- [ ] **Step 1: Add `textareaRef` and auto-resize effect**

At the top of the `Chat` component, after the existing `audioRef` line (around line 40), add:

```js
  const textareaRef = React.useRef(null);
```

Then, after the existing auto-scroll `useEffect` (around line 209), add the auto-resize effect:

```js
  // Auto-resize textarea as draft content grows.
  React.useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
  }, [draft]);
```

- [ ] **Step 2: Replace `<input>` with `<textarea>`**

Locate the `<input>` element inside the composer (around line 628):

```jsx
              <input value={draft}
                     onChange={e => setDraft(e.target.value)}
                     onPaste={onPaste}
                     onKeyDown={e => {
                       // Accept top slash match on Tab (or Enter when popup open and exact-match isn't already typed).
                       if (slashState.open && (e.key === 'Tab' || (e.key === 'Enter' && [...slashState.cmdMatches, ...slashState.skillMatches][0]?.name !== slashState.firstWord))) {
                         e.preventDefault();
                         acceptSlash([...slashState.cmdMatches, ...slashState.skillMatches][0].name);
                         return;
                       }
                       if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
                     }}
                     placeholder={pendingImages.length > 0 ? `${pendingImages.length} image${pendingImages.length === 1 ? '' : 's'} attached — press Enter to send` : 'Send command — / for commands & skills, @ for agents. Paste images for vision.'}
                     disabled={streaming}
                     style={{ width: '100%', background: 'transparent', border: 0, outline: 0, color: '#fff', fontFamily: 'var(--mono)', fontSize: 13, opacity: streaming ? 0.5 : 1 }}/>
```

Replace with:

```jsx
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
                placeholder={pendingImages.length > 0 ? `${pendingImages.length} image${pendingImages.length === 1 ? '' : 's'} attached — press Enter to send` : 'Send command — / for commands & skills, @ for agents. Paste images for vision. Shift+Enter for newline.'}
                disabled={streaming}
                rows={1}
                style={{
                  width: '100%', background: 'transparent', border: 0, outline: 0,
                  color: '#fff', fontFamily: 'var(--mono)', fontSize: 13,
                  opacity: streaming ? 0.5 : 1, resize: 'none', lineHeight: 1.5,
                  minHeight: 36, maxHeight: 140, overflowY: 'auto',
                }}
              />
```

- [ ] **Step 3: Verify Shift+Enter in browser**

Open the dashboard, go to the Chat tab. Type a line, press Shift+Enter — a newline should appear in the textarea. Press Enter alone — the message should send. Confirm the textarea grows as you type past one line and stops growing at around 140 px.

- [ ] **Step 4: Commit**

```bash
git add src/dashboard/v2/src/page-chat.jsx
git commit -m "feat(page-chat): replace input with auto-resizing textarea for shift+enter newlines"
```

---

### Task 3: page-chat.jsx — pendingDocs state and file-reading helpers

**Files:**
- Modify: `src/dashboard/v2/src/page-chat.jsx`

- [ ] **Step 1: Add `pendingDocs` state**

After the `pendingImages` state line (around line 20):

```js
  const [pendingImages, setPendingImages] = React.useState([]);   // [{name, dataUrl}]
```

Add:

```js
  const [pendingDocs, setPendingDocs] = React.useState([]);        // [{name, text|null}]
```

- [ ] **Step 2: Add file-reading helpers**

After the `fileToDataUrl` function (around line 213), add:

```js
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
```

- [ ] **Step 3: Update `onPickFiles` to route text and binary files**

Locate the current `onPickFiles` function (around line 220):

```js
  const onPickFiles = async (filesLike) => {
    const files = [...filesLike].filter(f => f.type.startsWith('image/'));
    if (files.length === 0) return;
    const items = await Promise.all(files.map(async (f) => ({
      name: f.name, dataUrl: await fileToDataUrl(f),
    })));
    setPendingImages(p => [...p, ...items]);
  };
```

Replace with:

```js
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
```

- [ ] **Step 4: Update the hidden file `<input>` accept attribute**

Locate (around line 644):

```jsx
            <input ref={fileInputRef} type="file" accept="image/*" multiple style={{ display: 'none' }} onChange={e => onPickFiles(e.target.files)}/>
```

Replace with:

```jsx
            <input ref={fileInputRef} type="file" accept="image/*,.txt,.md,.csv,.json,.yaml,.yml,.xml,.py,.js,.ts,.html,.css,.sh,.sql,.pdf,.docx" multiple style={{ display: 'none' }} onChange={e => { onPickFiles(e.target.files); e.target.value = ''; }}/>
```

- [ ] **Step 5: Commit**

```bash
git add src/dashboard/v2/src/page-chat.jsx
git commit -m "feat(page-chat): add pendingDocs state, text/binary file reading helpers, expanded file input"
```

---

### Task 4: page-chat.jsx — doc badges in the composer UI

**Files:**
- Modify: `src/dashboard/v2/src/page-chat.jsx` (pending attachments area, around line 577)

- [ ] **Step 1: Add doc badges alongside image thumbnails**

Locate the pending images block (around line 577):

```jsx
          {pendingImages.length > 0 && (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              {pendingImages.map((p, i) => (
                <div key={i} style={{ position: 'relative', display: 'inline-block' }}>
                  <img src={p.dataUrl} alt={p.name} style={{ height: 56, borderRadius: 4, border: '1px solid var(--line)' }}/>
                  <button onClick={() => setPendingImages(prev => prev.filter((_, j) => j !== i))}
                          title={`Remove ${p.name}`}
                          style={{ position: 'absolute', top: -6, right: -6, background: 'var(--danger)', color: '#fff', border: 0, borderRadius: '50%', width: 18, height: 18, fontSize: 11, cursor: 'pointer' }}>×</button>
                </div>
              ))}
            </div>
          )}
```

Replace with:

```jsx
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
                          style={{ background: 'none', border: 'none', color: 'var(--text-soft)', cursor: 'pointer', fontSize: 13, padding: '0 2px', marginLeft: 2 }}>×</button>
                </div>
              ))}
            </div>
          )}
```

- [ ] **Step 2: Verify doc badges render and dismiss**

Open the dashboard Chat tab. Click the 📎 button, attach a `.py` or `.md` file. Confirm a `📄 filename` badge appears above the textarea. Click the `×` on the badge — it should disappear.

- [ ] **Step 3: Commit**

```bash
git add src/dashboard/v2/src/page-chat.jsx
git commit -m "feat(page-chat): show pending doc badges in composer with remove button"
```

---

### Task 5: page-chat.jsx — wire `send()` to include doc content, update user bubble

**Files:**
- Modify: `src/dashboard/v2/src/page-chat.jsx` (`send` function around line 239, user bubble render around line 512)

- [ ] **Step 1: Update the send-guard and doc prefix in `send()`**

Locate the beginning of `send()` (around line 239):

```js
    if ((!text && pendingImages.length === 0) || streaming) return;
    const attachments = pendingImages.map(p => ({ url: p.dataUrl, name: p.name }));
    setDraft('');
    setPendingImages([]);
    setError(null);

    // Slash-command expansion: client-side prompt rewrite. The display bubble
    // keeps the user's literal `/foo bar` so the thread is readable, but the
    // payload sent to /api/chat carries the full skill body. Works regardless
    // of which provider the chosen agent ends up routing through.
    const sentText = text.startsWith('/') ? expandSlashCommand(text) : text;
    const slashSkill = (text.startsWith('/') && sentText !== text)
      ? text.slice(1).split(/\s+/)[0]
      : null;

    const userMsg = {
      kind: 'user', who: 'You',
      t: new Date().toLocaleTimeString('en-US', { timeZone: 'America/Los_Angeles', hour12: true }),
      body: text || (attachments.length > 0 ? `[${attachments.length} image${attachments.length === 1 ? '' : 's'}]` : ''),
      attachments,
      slashSkill,
    };
```

Replace with:

```js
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
```

- [ ] **Step 2: Add doc name tags to the outgoing user message bubble**

Locate the user message render block (around line 512):

```jsx
            if (m.kind === 'user') {
              return (
                <div key={i} style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 14 }}>
                  <div style={{ maxWidth: '70%', padding: '10px 14px', background: 'linear-gradient(180deg, rgba(0,183,255,0.18), rgba(0,183,255,0.08))', border: '1px solid rgba(0,183,255,0.4)', borderRadius: '8px 8px 2px 8px' }}>
                    <div style={{ display: 'flex', gap: 8, fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--neon-2)', marginBottom: 4, alignItems: 'center' }}>
                      <span>@{m.who}</span><span className="muted">·</span><span className="muted">{m.t}</span>
                      {m.slashSkill && <span className="tag cyan" style={{ fontSize: 9, padding: '1px 5px' }}>/{m.slashSkill}</span>}
                    </div>
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 13, color: '#fff', lineHeight: 1.55, whiteSpace: 'pre-wrap' }}>{m.body}</div>
                  </div>
                </div>
              );
            }
```

Replace with:

```jsx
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
```

- [ ] **Step 3: End-to-end verify in browser**

Open the dashboard Chat tab:
1. Attach a `.md` file and type a question. Press Enter. The user bubble should show the `📄 filename.md` tag and the typed text. The agent should receive the file contents prepended.
2. Attach a `.docx` file. The user bubble should show `📄 filename.docx`. The agent payload should include `[file: filename.docx — binary content not extracted]`.
3. Attach both an image and a text file together. Both should appear in the bubble.
4. Send an empty message with only a doc attached — should work (no text required when a doc is pending).

- [ ] **Step 4: Final commit**

```bash
git add src/dashboard/v2/src/page-chat.jsx
git commit -m "feat(page-chat): wire send() for doc content prefix and show doc names in user message bubble"
```
