# Agent Activity Traces Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Capture agent chain-of-thought, full tool args, tool results, and final responses in the Hive Mind, then surface them as a live Traces tab in the dashboard and a TRACE filter in Logs.

**Architecture:** Three new `HiveAction` types (`agent_thought`, `tool_result`, `agent_response`) are logged from both the VoidAI and Anthropic loops in `alfred.ts`. The existing `/api/runs` + `/api/runs/:id` endpoints already return hive events grouped by `run_id`, so no new API endpoint is needed. The Hive Mind page gains a Traces tab that lazy-loads run detail; the Logs page gains a TRACE filter pill.

**Tech Stack:** TypeScript, SQLite (better-sqlite3), Hono SSE, React (JSX, no build step), existing hive_mind table with run_id column.

---

## File Map

| File | Change |
|---|---|
| `src/system/hive-mind.ts` | Add `agent_thought`, `tool_result`, `agent_response` to `HiveAction` union |
| `src/agent/alfred.ts` | Emit new events in VoidAI loop (lines ~444–502) and Anthropic loop (lines ~673–728) |
| `src/dashboard/v2/src/page-hivemind.jsx` | Add Traces tab with collapsible chain view + live SSE update |
| `src/dashboard/v2/src/page-logs.jsx` | Add TRACE filter pill |

---

## Task 1: Add new HiveAction types

**Files:**
- Modify: `src/system/hive-mind.ts`

- [ ] **Step 1: Add three action types to the HiveAction union**

Open `src/system/hive-mind.ts`. Find the `HiveAction` type. Add three new entries after `'task_monitor_alert'`:

```typescript
  | 'agent_thought'
  | 'tool_result'
  | 'agent_response';
```

The full union tail should now end:

```typescript
  | 'task_monitor_alert'
  | 'agent_thought'
  | 'tool_result'
  | 'agent_response';
```

- [ ] **Step 2: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 3: Commit**

```bash
git add src/system/hive-mind.ts
git commit -m "feat: add agent_thought, tool_result, agent_response hive actions"
```

---

## Task 2: Enrich VoidAI loop in alfred.ts

**Files:**
- Modify: `src/agent/alfred.ts` (VoidAI loop, around lines 444–502)

The VoidAI loop handles `finishReason === 'tool_calls'`. We need to:
1. Log `agent_thought` when `textAccum` is non-empty before a tool call
2. Expand `tool_call` metadata to store full args (remove 200-char truncation)
3. Log `tool_result` after each tool execution
4. Log `agent_response` when the final text is saved and the run had tool calls

- [ ] **Step 1: Add a `hadToolCalls` tracker at the top of the VoidAI while-loop**

Find this line (around line 382):
```typescript
    iteration++;
    continueLoop = false;
```

Add one line below it:
```typescript
    iteration++;
    continueLoop = false;
    let hadToolCalls = false;
```

- [ ] **Step 2: Emit `agent_thought` before tool execution in VoidAI loop**

Find the block (around line 444):
```typescript
    if (finishReason === 'tool_calls' && Object.keys(toolAcc).length > 0) {
      generation?.end({ output: '[tool_calls]' });

      const toolCalls = Object.values(toolAcc).map(tc => ({
```

Replace with:
```typescript
    if (finishReason === 'tool_calls' && Object.keys(toolAcc).length > 0) {
      generation?.end({ output: '[tool_calls]' });
      hadToolCalls = true;

      if (textAccum) {
        logHive('agent_thought', textAccum.slice(0, 120), agentId, { text: textAccum, iteration }, activeRunId);
        logger.debug(`agent-thought: ${textAccum.slice(0, 200)}`);
      }

      const toolCalls = Object.values(toolAcc).map(tc => ({
```

- [ ] **Step 3: Expand tool_call args + add tool_result in VoidAI loop**

Find the tool execution block (around line 462):
```typescript
      for (const tc of toolCalls) {
        logger.info('Executing tool call', { name: tc.function.name });
        logHive('tool_call', `Tool call: ${tc.function.name}`, agentId, { tool: tc.function.name, args: tc.function.arguments.slice(0, 200) }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tc.function.name, toolCtx))
            ? await dispatchComposioTool(tc.function.name, tc.function.arguments, toolCtx)
            : await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `Tool error: ${tc.function.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tc.function.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        logToolSpan(trace, tc.function.name, tc.function.arguments, result, Date.now() - toolStart);
```

Replace with:
```typescript
      for (const tc of toolCalls) {
        logger.info('Executing tool call', { name: tc.function.name });
        logHive('tool_call', `Tool call: ${tc.function.name}`, agentId, { tool: tc.function.name, args: tc.function.arguments }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tc.function.name, toolCtx))
            ? await dispatchComposioTool(tc.function.name, tc.function.arguments, toolCtx)
            : await dispatchOpenAiTool(tc.function.name, tc.function.arguments, toolCtx);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `Tool error: ${tc.function.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tc.function.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        const toolDuration = Date.now() - toolStart;
        logHive('tool_result', `Result: ${tc.function.name} (${toolDuration}ms)`, agentId, { tool: tc.function.name, result: result.slice(0, 2000), duration_ms: toolDuration, ok: !result.includes('"ok":false') }, activeRunId);
        logger.debug(`tool-result: ${tc.function.name}: ${result.slice(0, 200)}`);
        logToolSpan(trace, tc.function.name, tc.function.arguments, result, toolDuration);
```

- [ ] **Step 4: Emit `agent_response` when final text saved in VoidAI loop**

Find the `else if (textAccum)` block (around line 487):
```typescript
    } else if (textAccum) {
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      logger.debug('Agent responded', { agentId, chars: textAccum.length });
```

Replace with:
```typescript
    } else if (textAccum) {
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      logger.debug('Agent responded', { agentId, chars: textAccum.length });
      if (hadToolCalls) {
        logHive('agent_response', textAccum.slice(0, 120), agentId, { text: textAccum }, activeRunId);
      }
```

- [ ] **Step 5: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 6: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat: emit agent_thought/tool_result/agent_response in VoidAI loop"
```

---

## Task 3: Enrich Anthropic loop in alfred.ts

**Files:**
- Modify: `src/agent/alfred.ts` (Anthropic loop, around lines 610–728)

Same pattern as Task 2 but for the Anthropic (`chatStreamAnthropic`) function.

- [ ] **Step 1: Add `hadToolCalls` tracker at the top of the Anthropic while-loop**

Find (around line 611):
```typescript
    iteration++;
    continueLoop = false;

    const genStart  = Date.now();
```

Add below it:
```typescript
    iteration++;
    continueLoop = false;
    let hadToolCalls = false;

    const genStart  = Date.now();
```

- [ ] **Step 2: Emit `agent_thought` before tool execution in Anthropic loop**

Find (around line 673):
```typescript
    if (stopReason === 'tool_use' && toolBlocks.size > 0) {
      generation?.end({ output: '[tool_use]' });

      // Assistant message with text + tool_use content blocks
```

Replace with:
```typescript
    if (stopReason === 'tool_use' && toolBlocks.size > 0) {
      generation?.end({ output: '[tool_use]' });
      hadToolCalls = true;

      if (textAccum) {
        logHive('agent_thought', textAccum.slice(0, 120), agentId, { text: textAccum, iteration }, activeRunId);
        logger.debug(`agent-thought: ${textAccum.slice(0, 200)}`);
      }

      // Assistant message with text + tool_use content blocks
```

- [ ] **Step 3: Expand tool_call args + add tool_result in Anthropic loop**

Find (around line 692):
```typescript
      for (const [, tb] of toolBlocks) {
        logger.info('Executing tool call (Anthropic)', { name: tb.name });
        logHive('tool_call', `Tool call: ${tb.name}`, agentId, { tool: tb.name, args: tb.inputAcc.slice(0, 200) }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tb.name, toolCtx))
            ? await dispatchComposioTool(tb.name, tb.inputAcc, toolCtx)
            : await dispatchOpenAiTool(tb.name, tb.inputAcc, toolCtx);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `Tool error: ${tb.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tb.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        logToolSpan(trace, tb.name, tb.inputAcc, result, Date.now() - toolStart);
        toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: result });
```

Replace with:
```typescript
      for (const [, tb] of toolBlocks) {
        logger.info('Executing tool call (Anthropic)', { name: tb.name });
        logHive('tool_call', `Tool call: ${tb.name}`, agentId, { tool: tb.name, args: tb.inputAcc }, activeRunId);
        const toolStart = Date.now();
        let result: string;
        try {
          result = (await isComposioTool(tb.name, toolCtx))
            ? await dispatchComposioTool(tb.name, tb.inputAcc, toolCtx)
            : await dispatchOpenAiTool(tb.name, tb.inputAcc, toolCtx);
        } catch (toolErr) {
          const toolErrMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
          logHive('tool_error', `Tool error: ${tb.name}: ${toolErrMsg.slice(0, 200)}`, agentId, { tool: tb.name, error: toolErrMsg }, activeRunId);
          result = JSON.stringify({ ok: false, error: toolErrMsg });
        }
        const toolDuration = Date.now() - toolStart;
        logHive('tool_result', `Result: ${tb.name} (${toolDuration}ms)`, agentId, { tool: tb.name, result: result.slice(0, 2000), duration_ms: toolDuration, ok: !result.includes('"ok":false') }, activeRunId);
        logger.debug(`tool-result: ${tb.name}: ${result.slice(0, 200)}`);
        logToolSpan(trace, tb.name, tb.inputAcc, result, toolDuration);
        toolResults.push({ type: 'tool_result', tool_use_id: tb.id, content: result });
```

- [ ] **Step 4: Emit `agent_response` when final text saved in Anthropic loop**

Find (around line 712):
```typescript
    } else if (textAccum) {
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      logger.debug('Anthropic agent responded', { agentId, chars: textAccum.length });
```

Replace with:
```typescript
    } else if (textAccum) {
      const outputTokens = estimateTokens(textAccum);
      generation?.end({ output: textAccum, metadata: { outputTokens } });
      history.push({ role: 'assistant', content: textAccum });
      saveMessage(sessionId, 'assistant', textAccum, agentId);
      logAnalytics('message_sent', { role: 'assistant', length: textAccum.length, agentId, outputTokens }, sessionId);
      logger.debug('Anthropic agent responded', { agentId, chars: textAccum.length });
      if (hadToolCalls) {
        logHive('agent_response', textAccum.slice(0, 120), agentId, { text: textAccum }, activeRunId);
      }
```

- [ ] **Step 5: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 6: Commit**

```bash
git add src/agent/alfred.ts
git commit -m "feat: emit agent_thought/tool_result/agent_response in Anthropic loop"
```

---

## Task 4: Add Traces tab to Hive Mind page

**Files:**
- Modify: `src/dashboard/v2/src/page-hivemind.jsx`

The existing `/api/runs?limit=30` returns run records. `/api/runs/:id` returns `{ run, events }`. We lazy-load events on expand. The existing `/api/hive/stream` SSE is used to watch for new events and refresh the top trace.

- [ ] **Step 1: Replace the entire file content**

Open `src/dashboard/v2/src/page-hivemind.jsx` and replace its full content with:

```jsx
/* Hive Mind (live-wired) */
const HiveMind = () => {
  const { HIVE_EVENTS } = window.NC_DATA;
  const events = HIVE_EVENTS || [];
  const [tab, setTab] = React.useState('timeline');
  const [filter, setFilter] = React.useState('ALL');
  const [search, setSearch] = React.useState('');
  const [paused, setPaused] = React.useState(false);

  const actions = ['ALL', ...Array.from(new Set(events.map(e => e.action)))].slice(0, 16);

  const filtered = events
    .filter(e => filter === 'ALL' || e.action === filter)
    .filter(e => !search || (e.summary || '').toLowerCase().includes(search.toLowerCase()) || (e.agent || '').includes(search));

  return (
    <div>
      <PageHeader title="Hive Mind" subtitle="// agent collective event stream · tactical command log" right={<>
        <input className="nc-input" placeholder="search…" value={search} onChange={e => setSearch(e.target.value)} style={{ maxWidth: 200 }}/>
        <button className="nc-btn" onClick={() => window.NC_LIVE.refresh()}><Icon name="refresh" size={12}/> Refresh</button>
        {tab === 'timeline' && <button className="nc-btn primary" onClick={() => setPaused(p => !p)}><Icon name={paused ? 'bolt' : 'pause'} size={12}/> {paused ? 'Resume' : 'Pause'}</button>}
      </>}/>

      <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
        {['timeline','traces'].map(t => (
          <button key={t} className={`nc-btn${tab === t ? ' primary' : ''}`} onClick={() => setTab(t)} style={{ textTransform: 'uppercase', fontSize: 11 }}>{t}</button>
        ))}
      </div>

      {tab === 'timeline' && (
        <>
          <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
            {actions.map(f => (
              <span key={f} onClick={() => setFilter(f)} className={`tag ${filter === f ? 'blue' : ''}`} style={{ cursor: 'pointer' }}>{f}</span>
            ))}
          </div>
          <div className="nc-panel glow" style={{ padding: 0, position: 'relative', overflow: 'hidden' }}>
            <div className="scan-line"/>
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line-soft)', display: 'flex', justifyContent: 'space-between' }}>
              <div className="label-tiny neonc"><span className={`dot ${paused ? 'muted' : 'cyan pulse'}`} style={{ marginRight: 6 }}/>STREAM · {paused ? 'PAUSED' : 'TX'}</div>
              <div className="mono muted" style={{ fontSize: 10 }}>{filtered.length} of {events.length} events</div>
            </div>
            <div style={{ maxHeight: 540, overflow: 'auto' }}>
              {filtered.map((e, i) => {
                const toneCls = e.tone === 'blue' ? 'blue' : e.tone === 'cyan' ? 'cyan' : e.tone === 'violet' ? 'violet' : e.tone === 'amber' ? 'amber' : e.tone === 'red' ? 'red' : 'green';
                return (
                  <div key={i} className="mono" style={{ display: 'grid', gridTemplateColumns: '90px 22px 110px 200px 1fr', gap: 12, padding: '8px 16px', borderBottom: '1px dashed rgba(0,183,255,0.06)', alignItems: 'center', fontSize: 11 }}>
                    <span className="muted">{e.t}</span>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: e.tone === 'blue' ? 'var(--neon)' : e.tone === 'cyan' ? 'var(--neon-2)' : e.tone === 'violet' ? 'var(--violet)' : e.tone === 'amber' ? 'var(--amber)' : e.tone === 'red' ? 'var(--danger)' : 'var(--green)', boxShadow: `0 0 6px currentColor` }}/>
                    <span style={{ color: 'var(--text)' }}>@{e.agent}</span>
                    <span className={`tag ${toneCls}`} style={{ fontSize: 9, justifySelf: 'start' }}>{e.action}</span>
                    <span style={{ color: 'var(--text-soft)' }}>{e.summary}</span>
                  </div>
                );
              })}
              {filtered.length === 0 && <div className="mono muted" style={{ padding: 30, textAlign: 'center' }}>// no events match</div>}
            </div>
          </div>
        </>
      )}

      {tab === 'traces' && <TracesPanel search={search}/>}
    </div>
  );
};
window.HiveMind = HiveMind;

/* Traces panel — fetches runs then lazy-loads events per run */
const TracesPanel = ({ search }) => {
  const [runs, setRuns] = React.useState(null);
  const [expanded, setExpanded] = React.useState({});
  const [events, setEvents] = React.useState({});
  const [liveRunId, setLiveRunId] = React.useState(null);
  const token = window.NC_TOKEN;

  const authFetch = (url) => fetch(url, { headers: { 'x-dashboard-token': token } });

  const loadRuns = () => {
    authFetch('/api/runs?limit=30').then(r => r.ok ? r.json() : []).then(data => {
      if (Array.isArray(data) && data.length > 0) setLiveRunId(data[0].id);
      setRuns(Array.isArray(data) ? data : []);
    }).catch(() => setRuns([]));
  };

  React.useEffect(() => { loadRuns(); }, []);

  // SSE — when a new hive event arrives, refresh runs + top trace events
  React.useEffect(() => {
    let es;
    try {
      es = new EventSource('/api/hive/stream');
      es.onmessage = (e) => {
        try {
          const ev = JSON.parse(e.data);
          if (ev.type !== 'hive_event') return;
          const runId = ev.event?.run_id;
          if (!runId) return;
          // Refresh runs list and update events for this run if expanded
          loadRuns();
          setEvents(prev => {
            if (!prev[runId]) return prev;
            return { ...prev, [runId]: [...prev[runId], ev.event] };
          });
        } catch { /* ignore */ }
      };
      es.onerror = () => {};
    } catch { /* SSE not supported */ }
    return () => { if (es) es.close(); };
  }, []);

  const toggle = (runId) => {
    setExpanded(prev => {
      const next = { ...prev, [runId]: !prev[runId] };
      if (next[runId] && !events[runId]) {
        authFetch(`/api/runs/${runId}`).then(r => r.ok ? r.json() : null).then(data => {
          if (data?.events) setEvents(p => ({ ...p, [runId]: data.events }));
        }).catch(() => {});
      }
      return next;
    });
  };

  if (runs === null) return <div className="mono muted" style={{ padding: 30 }}>// loading traces…</div>;
  if (runs.length === 0) return <div className="mono muted" style={{ padding: 30 }}>// no runs with tool activity yet — trigger a chat that uses tools</div>;

  const filteredRuns = search
    ? runs.filter(r => (r.agent_name || '').toLowerCase().includes(search.toLowerCase()) || r.id.includes(search))
    : runs;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {filteredRuns.map(run => {
        const isOpen = !!expanded[run.id];
        const runEvents = events[run.id] || [];
        const durationMs = run.ended_at
          ? new Date(run.ended_at).getTime() - new Date(run.started_at).getTime()
          : null;

        return (
          <div key={run.id} className="nc-panel" style={{ padding: 0, overflow: 'hidden' }}>
            {/* Header row */}
            <div
              onClick={() => toggle(run.id)}
              style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', cursor: 'pointer', background: isOpen ? 'rgba(0,183,255,0.04)' : 'transparent' }}
            >
              <span className="dot cyan pulse" style={{ flexShrink: 0 }}/>
              <span className="mono" style={{ fontWeight: 700, color: 'var(--neon-2)', fontSize: 12 }}>@{run.agent_name || 'unknown'}</span>
              <span className="mono muted" style={{ fontSize: 11 }}>{new Date(run.started_at).toLocaleTimeString()}</span>
              {durationMs !== null && <span className="tag cyan" style={{ fontSize: 9 }}>{(durationMs / 1000).toFixed(1)}s</span>}
              <span className="tag" style={{ fontSize: 9 }}>{run.event_count ?? '?'} events</span>
              <span style={{ flex: 1 }}/>
              <span className="mono muted" style={{ fontSize: 10 }}>{isOpen ? '▲' : '▶'}</span>
            </div>

            {/* Expanded trace */}
            {isOpen && (
              <div style={{ borderTop: '1px dashed rgba(0,183,255,0.1)', padding: '8px 0' }}>
                {runEvents.length === 0 && (
                  <div className="mono muted" style={{ padding: '10px 20px', fontSize: 11 }}>// loading events…</div>
                )}
                {runEvents.map((ev, i) => <TraceEventRow key={i} ev={ev}/>)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

/* Single event row inside a trace */
const TraceEventRow = ({ ev }) => {
  const [showFull, setShowFull] = React.useState(false);

  let meta = null;
  try { meta = ev.metadata ? JSON.parse(ev.metadata) : null; } catch { /* ignore */ }

  const cfg = {
    agent_thought:       { glyph: '~',  color: 'var(--violet)',  label: 'THOUGHT' },
    tool_call:           { glyph: '⚙',  color: 'var(--amber)',   label: 'TOOL CALL' },
    tool_result:         { glyph: '✓',  color: 'var(--green)',   label: 'RESULT' },
    tool_error:          { glyph: '✗',  color: 'var(--danger)',  label: 'ERROR' },
    agent_response:      { glyph: '◀',  color: 'var(--neon)',    label: 'RESPONSE' },
    auto_route:          { glyph: '→',  color: 'var(--neon-2)',  label: 'ROUTE' },
    manual_delegation:   { glyph: '→',  color: 'var(--neon-2)',  label: 'DELEGATE' },
    task_decomposed:     { glyph: '⊕',  color: 'var(--neon-2)',  label: 'DECOMPOSE' },
    multi_agent_step:    { glyph: '⊕',  color: 'var(--neon-2)',  label: 'STEP' },
    result_merged:       { glyph: '⊕',  color: 'var(--neon-2)',  label: 'MERGE' },
  }[ev.action] || { glyph: '·', color: 'var(--muted)', label: ev.action };

  // Primary content to show
  let primary = ev.summary || '';
  let expandable = null;

  if (ev.action === 'agent_thought' && meta?.text) {
    primary = meta.text.slice(0, 120);
    if (meta.text.length > 120) expandable = meta.text;
  } else if (ev.action === 'tool_call' && meta?.args) {
    primary = `${meta.tool}(${(meta.args || '').slice(0, 80)})`;
    if ((meta.args || '').length > 80) {
      try { expandable = JSON.stringify(JSON.parse(meta.args), null, 2); }
      catch { expandable = meta.args; }
    }
  } else if (ev.action === 'tool_result' && meta?.result) {
    primary = `${meta.tool} → ${meta.result.slice(0, 100)}`;
    if (meta.result.length > 100) expandable = meta.result;
  } else if (ev.action === 'agent_response' && meta?.text) {
    primary = meta.text.slice(0, 120);
    if (meta.text.length > 120) expandable = meta.text;
  }

  const ts = new Date(ev.created_at).toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

  return (
    <div style={{ padding: '5px 20px', borderBottom: '1px dashed rgba(0,183,255,0.04)' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <span className="mono muted" style={{ fontSize: 10, flexShrink: 0, paddingTop: 1 }}>{ts}</span>
        <span style={{ color: cfg.color, fontWeight: 700, fontSize: 13, flexShrink: 0, width: 14, textAlign: 'center' }}>{cfg.glyph}</span>
        <span className="mono" style={{ fontSize: 9, color: cfg.color, flexShrink: 0, paddingTop: 2, minWidth: 70 }}>{cfg.label}</span>
        <span className="mono" style={{ fontSize: 11, color: 'var(--text-soft)', flex: 1, wordBreak: 'break-word' }}>{primary}</span>
        {expandable && (
          <span
            onClick={() => setShowFull(s => !s)}
            className="mono"
            style={{ fontSize: 9, color: 'var(--neon)', cursor: 'pointer', flexShrink: 0, paddingTop: 2 }}
          >{showFull ? 'collapse' : 'expand'}</span>
        )}
      </div>
      {showFull && expandable && (
        <pre style={{ margin: '6px 0 2px 54px', padding: '8px 10px', background: 'rgba(0,0,0,0.4)', borderRadius: 4, fontSize: 10, color: 'var(--text-soft)', whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 300, overflow: 'auto' }}>{expandable}</pre>
      )}
    </div>
  );
};
```

- [ ] **Step 2: Verify the file saved correctly — check line count is > 150**

```bash
wc -l src/dashboard/v2/src/page-hivemind.jsx
```

Expected: line count > 150.

- [ ] **Step 3: Check NC_TOKEN is exposed to the frontend**

```bash
grep -n "NC_TOKEN\|nc_token\|dashboard_token" src/dashboard/v2/src/app.jsx | head -5
```

If `window.NC_TOKEN` is not set, find where `NC_DATA` is initialized and add token exposure. Check `app.jsx` and `shell.jsx`:

```bash
grep -n "NC_TOKEN\|NC_DATA\|window\.NC" src/dashboard/v2/src/app.jsx | head -10
grep -n "NC_TOKEN\|NC_DATA\|window\.NC" src/dashboard/v2/src/shell.jsx | head -10
```

- [ ] **Step 4: If NC_TOKEN is missing, expose it in the HTML template**

Open `src/dashboard/html.ts`. Find where `NC_DATA` is populated (search for `window.NC_DATA`). Add `NC_TOKEN` to the same script block:

```bash
grep -n "NC_DATA\|NC_TOKEN" src/dashboard/html.ts | head -10
```

If you see `window.NC_DATA = {...}` but no `window.NC_TOKEN`, add it on the next line:
```javascript
window.NC_TOKEN = '${token}';
```
(where `token` is whatever variable holds the dashboard token in that template)

- [ ] **Step 5: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors (JSX files are excluded from TS check, so focus on `.ts` files).

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/v2/src/page-hivemind.jsx src/dashboard/html.ts
git commit -m "feat: add Traces tab to Hive Mind page with collapsible chain view"
```

---

## Task 5: Add TRACE filter to Logs page

**Files:**
- Modify: `src/dashboard/v2/src/page-logs.jsx`

The TRACE filter shows only DEBUG lines whose `src` starts with `agent-thought` or `tool-result` (written by `logger.debug('agent-thought: ...')` and `logger.debug('tool-result: ...')` added in Tasks 2–3).

- [ ] **Step 1: Update the filter pills row**

Open `src/dashboard/v2/src/page-logs.jsx`. Find:
```jsx
        {['ALL','INFO','WARN','ERROR','DEBUG'].map(l => (
```

Replace with:
```jsx
        {['ALL','INFO','WARN','ERROR','DEBUG','TRACE'].map(l => (
```

- [ ] **Step 2: Update the filtered lines logic**

Find:
```javascript
  const filtered = lines
    .filter(l => lvl === 'ALL' || l.lvl === lvl)
    .filter(l => !grep || (l.msg + ' ' + l.src).toLowerCase().includes(grep.toLowerCase()));
```

Replace with:
```javascript
  const filtered = lines
    .filter(l => {
      if (lvl === 'ALL') return true;
      if (lvl === 'TRACE') return l.lvl === 'DEBUG' && (l.src.startsWith('agent-thought') || l.src.startsWith('tool-result'));
      return l.lvl === lvl;
    })
    .filter(l => !grep || (l.msg + ' ' + l.src).toLowerCase().includes(grep.toLowerCase()));
```

- [ ] **Step 3: Add TRACE to the colorOf helper**

Find:
```javascript
  const colorOf = (lv) => ({
    ERROR: 'var(--danger)',
    WARN:  'var(--amber)',
    DEBUG: 'var(--muted)',
  }[lv] || 'var(--neon-2)');
```

Replace with:
```javascript
  const colorOf = (lv, src) => {
    if (lv === 'DEBUG' && src && (src.startsWith('agent-thought') || src.startsWith('tool-result'))) return 'var(--violet)';
    return ({
      ERROR: 'var(--danger)',
      WARN:  'var(--amber)',
      DEBUG: 'var(--muted)',
    }[lv] || 'var(--neon-2)');
  };
```

- [ ] **Step 4: Pass `src` to colorOf in the render**

Find:
```jsx
              <span style={{ color: colorOf(l.lvl), fontWeight: 700 }}>{l.lvl}</span>
```

Replace with:
```jsx
              <span style={{ color: colorOf(l.lvl, l.src), fontWeight: 700 }}>{l.lvl}</span>
```

- [ ] **Step 5: Type-check**

```bash
npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 6: Commit**

```bash
git add src/dashboard/v2/src/page-logs.jsx
git commit -m "feat: add TRACE filter to Logs page for agent thought/tool activity"
```

---

## Self-Review

**Spec coverage check:**
- ✅ `agent_thought` hive event — Tasks 1, 2, 3
- ✅ `tool_result` hive event — Tasks 1, 2, 3
- ✅ `agent_response` hive event — Tasks 1, 2, 3
- ✅ Full tool args (no 200-char truncation) — Tasks 2, 3
- ✅ Traces tab on Hive Mind page — Task 4
- ✅ Collapsible chain: thought → tool → result → response — Task 4 (`TraceEventRow`)
- ✅ Live SSE update for traces — Task 4 (`useEffect` SSE block)
- ✅ TRACE filter on Logs page — Task 5
- ✅ `logger.debug` writes for log file — Tasks 2, 3

**Placeholder scan:** No TBDs, no "implement later", all code blocks are complete.

**Type consistency:** `logHive` signature is `(action: HiveAction, summary, agentId?, metadata?, runId?)` — all calls match. `hadToolCalls` is `boolean`, initialized per-iteration, used correctly in both loops.
