/* Traces — per-tool-call span waterfall (Langfuse replacement, Phase A).
 * Run list (left) → waterfall (right). Spec: 2026-09-28-traces-tab-run-steps.
 *
 * COVERAGE CAVEAT (spec §1.3 — must be visible in the tab itself, not just in
 * a doc): this waterfall only shows REGISTRY tool calls — the ones that route
 * through invokeTool (tool-middleware.ts). Composio calls (Gmail/Slack/Notion/
 * Sheets/YouTube/…) and native CLI built-ins (Bash/Read/Write/Edit on
 * exec-enabled agents) are NOT traced yet. A run that "did 20 things" may show
 * far fewer bars — that is a known gap, not a bug, until Composio wrapping
 * (Phase B) lands. Native CLI spans are permanently out of scope (subprocess
 * boundary).
 */
const Traces = () => {
  const [runs, setRuns]       = React.useState(null); // null = loading
  const [err, setErr]         = React.useState('');
  const [selected, setSelected] = React.useState(null); // run id
  const [steps, setSteps]     = React.useState(null);
  const [stepsErr, setStepsErr] = React.useState('');
  const [expanded, setExpanded] = React.useState(null); // step id
  const [statusFilter, setStatusFilter] = React.useState('');

  const loadRuns = React.useCallback(async () => {
    setErr('');
    try {
      const q = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '';
      const r = await fetch(`/api/traces${q}`, { credentials: 'same-origin' });
      const j = await r.json();
      setRuns(j.runs ?? []);
    } catch (e) { setErr(e.message); setRuns([]); }
  }, [statusFilter]);

  React.useEffect(() => { loadRuns(); }, [loadRuns]);

  const openRun = async (runId) => {
    setSelected(runId);
    setSteps(null);
    setStepsErr('');
    setExpanded(null);
    try {
      const r = await fetch(`/api/runs/${encodeURIComponent(runId)}/steps`, { credentials: 'same-origin' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'failed to load steps');
      setSteps(j.steps ?? []);
    } catch (e) { setStepsErr(e.message); setSteps([]); }
  };

  const statusColor = (s) => ({
    success:      'var(--ok, #2ecc71)',
    error:        'var(--danger)',
    rate_limited: 'var(--warn, #e6a23c)',
    blocked:      'var(--muted)',
    running:      'var(--accent-2)',
  }[s] || 'var(--muted)');

  const fmtMs = (ms) => ms == null ? '—' : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;

  const selectedRun = runs?.find(r => r.id === selected);
  const runStartMs = selectedRun ? new Date(selectedRun.started_at + 'Z').getTime() : null;
  // Guard against a bad Date parse poisoning every bar's offset.
  const validRunStart = Number.isFinite(runStartMs) ? runStartMs : null;

  return (
    <div>
      <PageHeader title="Traces" subtitle="// per-tool-call span waterfall — registry tools only" right={
        <button className="nc-btn" onClick={loadRuns}><Icon name="refresh" size={12}/> Refresh</button>
      }/>

      <div className="mono" style={{
        fontSize: 11, color: 'var(--warn, #e6a23c)', border: '1px solid var(--line-soft)',
        borderRadius: 6, padding: '8px 12px', marginBottom: 14, background: 'rgba(230,162,60,0.06)',
      }}>
        ⚠ Coverage: registry-dispatched tool calls only. Composio calls (Gmail, Slack,
        Notion, Sheets, YouTube, …) and native CLI tools (Bash/Read/Write/Edit on
        exec-enabled agents) are not traced yet — a turn that did 20 things may show
        far fewer bars here. See spec §1.3.
      </div>

      {err && <div className="mono" style={{ color: 'var(--danger)', fontSize: 11, marginBottom: 10 }}>{err}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: '320px 1fr', gap: 12 }}>
        <Section title="RUNS" right={
          <select className="nc-select" value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={{ fontSize: 11 }}>
            <option value="">all</option>
            <option value="done">done</option>
            <option value="error">error</option>
            <option value="running">running</option>
          </select>
        }>
          {runs === null && <div className="mono muted" style={{ fontSize: 11 }}>Loading…</div>}
          {runs?.length === 0 && (
            <div className="mono muted" style={{ fontSize: 11 }}>
              No runs yet. Tracing began when this tab shipped — earlier runs have no spans (spec §6.1).
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 560, overflowY: 'auto' }}>
            {runs?.map(r => (
              <div key={r.id} onClick={() => openRun(r.id)}
                className="sec-card"
                style={{
                  padding: '8px 10px', cursor: 'pointer',
                  border: selected === r.id ? '1px solid var(--accent)' : '1px solid var(--line-soft)',
                }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--accent)' }}>{r.agent_name || r.origin || '—'}</span>
                  <span className="mono" style={{ fontSize: 10, color: statusColor(r.status) }}>{r.status}</span>
                </div>
                <div className="mono muted" style={{ fontSize: 10, marginTop: 2 }}>
                  {r.step_count} step{r.step_count === 1 ? '' : 's'}
                  {r.error_count > 0 && <span style={{ color: 'var(--danger)' }}> · {r.error_count} error{r.error_count === 1 ? '' : 's'}</span>}
                  {' · '}{fmtMs(r.duration_ms)}
                </div>
                <div className="mono muted" style={{ fontSize: 9, marginTop: 1 }}>{r.started_at}</div>
              </div>
            ))}
          </div>
        </Section>

        <Section title="WATERFALL">
          {!selected && <div className="mono muted" style={{ fontSize: 11 }}>Select a run to see its tool-call spans.</div>}
          {stepsErr && <div className="mono" style={{ color: 'var(--danger)', fontSize: 11 }}>{stepsErr}</div>}
          {selected && steps === null && !stepsErr && <div className="mono muted" style={{ fontSize: 11 }}>Loading…</div>}
          {selected && steps?.length === 0 && (
            <div className="mono muted" style={{ fontSize: 11 }}>
              No registry-tool spans recorded for this run — either it predates tracing,
              or every tool call it made was Composio/native-CLI (see coverage caveat above).
            </div>
          )}
          {steps && steps.length > 0 && (() => {
            const maxDur = Math.max(...steps.map(s => s.duration_ms ?? (Date.now() - s.started_at_ms)), 1);
            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {steps.map(s => {
                  const offsetMs = validRunStart != null ? Math.max(0, s.started_at_ms - validRunStart) : 0;
                  const widthMs = s.duration_ms ?? Math.max(1, Date.now() - s.started_at_ms);
                  const incomplete = s.status === 'running';
                  return (
                    <div key={s.id}>
                      <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11 }}>
                        <span style={{ width: 28, textAlign: 'right', color: 'var(--muted)' }}>#{s.seq}</span>
                        <span style={{ width: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.tool_name}</span>
                        <div style={{ flex: 1, position: 'relative', height: 16, background: 'var(--line-soft)', borderRadius: 3 }}>
                          <div style={{
                            position: 'absolute', left: `${(offsetMs / maxDur) * 100}%`,
                            width: `${Math.max(1, (widthMs / maxDur) * 100)}%`, height: '100%',
                            borderRadius: 3, background: statusColor(s.status),
                            opacity: incomplete ? 0.5 : 1,
                          }}/>
                        </div>
                        <span style={{ width: 70, textAlign: 'right', color: incomplete ? 'var(--warn, #e6a23c)' : 'var(--muted)' }}>
                          {incomplete ? 'incomplete' : fmtMs(s.duration_ms)}
                        </span>
                        <button className="nc-btn" style={{ padding: '2px 8px', fontSize: 10 }}
                          onClick={() => setExpanded(expanded === s.id ? null : s.id)}>
                          {expanded === s.id ? '▲' : '▼'}
                        </button>
                      </div>
                      {s.status === 'error' && s.error_text && (
                        <div className="mono" style={{ fontSize: 10, color: 'var(--danger)', marginLeft: 36, marginTop: 2 }}>
                          {s.error_text}
                        </div>
                      )}
                      {expanded === s.id && (
                        <div className="mono" style={{ fontSize: 10, marginLeft: 36, marginTop: 4, padding: 8, background: 'var(--line-soft)', borderRadius: 4 }}>
                          <div style={{ color: 'var(--muted)' }}>attempts: {s.attempts}{s.retried_internally ? ' (provider-retried)' : ''} · category: {s.category || '—'}</div>
                          <div style={{ marginTop: 4 }}><b>input:</b> {s.input_preview || '—'}</div>
                          <div style={{ marginTop: 4 }}><b>output:</b> {s.output_preview || '—'}</div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </Section>
      </div>
    </div>
  );
};

window.Traces = Traces;
