import { useState, useCallback, useRef, useEffect } from 'react';
import { Box, useApp } from 'ink';
import { chat, listAgents, RemoteAgent, DisplayEvent } from '../remote';
import type { NclawConfig } from '../config';
import { scanTree } from '../tree';
import ConversationPane from './ConversationPane';
import Sidebar, { ToolEntry } from './Sidebar';
import InputBar, { ConfirmRequest } from './InputBar';
import type { Message, MessageItem } from './MessageBubble';
import type { ConfirmResult } from '../confirm';

interface Props {
  cfg:    NclawConfig;
  agents: RemoteAgent[];
}

function getHost(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

function toolLabel(args: Record<string, unknown>): string {
  return String(args['path'] ?? args['command'] ?? '').slice(0, 25);
}

export default function App({ cfg, agents: initialAgents }: Props) {
  const { exit } = useApp();

  const [agents,           setAgents]           = useState<RemoteAgent[]>(initialAgents);
  const [currentAgent,     setCurrentAgent]     = useState<RemoteAgent>(
    () => initialAgents.find(a => a.status === 'active') ?? initialAgents[0]!,
  );
  const [messages,         setMessages]         = useState<Message[]>([]);
  const [toolLog,          setToolLog]          = useState<ToolEntry[]>([]);
  const [sessionId,        setSessionId]        = useState<string | undefined>();
  const [streaming,        setStreaming]        = useState(false);
  const [scrollOffset,     setScrollOffset]     = useState(0);
  const [pendingConfirm,   setPendingConfirm]   = useState<ConfirmRequest | null>(null);
  const [pendingAgentPick, setPendingAgentPick] = useState(false);
  const [error,            setError]            = useState<string | null>(null);
  const [context]                               = useState(() => scanTree(process.cwd()));
  const [termRows, setTermRows]                 = useState(process.stdout.rows ?? 24);
  const toolTimers                              = useRef(new Map<string, number>());
  const chunkBuffer                             = useRef('');
  const batchScheduled                          = useRef(false);

  useEffect(() => {
    const onResize = () => setTermRows(process.stdout.rows ?? 24);
    process.stdout.on('resize', onResize);
    return () => { process.stdout.off('resize', onResize); };
  }, []);

  const handleConfirm = useCallback((command: string): Promise<ConfirmResult> => {
    return new Promise(resolve => setPendingConfirm({ command, resolve }));
  }, []);

  const appendItem = useCallback((item: MessageItem) => {
    setMessages(prev => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (!last || last.role !== 'agent') return prev;
      return [...next.slice(0, -1), { ...last, items: [...last.items, item] }];
    });
  }, []);

  // Batch chunk updates with setImmediate so the event loop can process
  // stdin between renders instead of re-rendering on every SSE token.
  const appendChunk = useCallback((chunk: string) => {
    chunkBuffer.current += chunk;
    if (!batchScheduled.current) {
      batchScheduled.current = true;
      setImmediate(() => {
        batchScheduled.current = false;
        const buffered = chunkBuffer.current;
        chunkBuffer.current = '';
        if (!buffered) return;
        setMessages(prev => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (!last || last.role !== 'agent') return prev;
          const items = [...last.items];
          const lastItem = items[items.length - 1];
          if (lastItem?.kind === 'text') {
            items[items.length - 1] = { kind: 'text', content: lastItem.content + buffered };
          } else {
            items.push({ kind: 'text', content: buffered });
          }
          return [...next.slice(0, -1), { ...last, items }];
        });
      });
    }
  }, []);

  const handleSubmit = useCallback(async (text: string) => {
    if (streaming) return;
    setError(null);
    setScrollOffset(0);

    setMessages(prev => [
      ...prev,
      { role: 'user',  items: [{ kind: 'text', content: text }] },
      { role: 'agent', agentName: currentAgent.name, items: [] },
    ]);
    setStreaming(true);

    try {
      await chat({
        url:       cfg.url,
        token:     cfg.token,
        message:   text,
        sessionId,
        agentId:   currentAgent.id,
        context,
        onConfirm: handleConfirm,
        onSession: (id) => setSessionId(id),
        onChunk:   appendChunk,
        onDisplay: (e: DisplayEvent) => {
          if (e.type === 'tool_call' && e.tool) {
            const label   = toolLabel(e.args ?? {});
            const key     = e.toolCallId ?? e.tool;
            toolTimers.current.set(key, Date.now());
            const entry: ToolEntry = { tool: e.tool, toolCallId: e.toolCallId, label, status: 'running' };
            setToolLog(prev => [...prev.slice(-7), entry]);
            appendItem({ kind: 'tool_call', tool: e.tool, label });
          } else if (e.type === 'tool_done' && e.tool) {
            const key        = e.toolCallId ?? e.tool;
            const started    = toolTimers.current.get(key);
            const durationMs = started != null ? Date.now() - started : undefined;
            toolTimers.current.delete(key);
            setToolLog(prev => prev.map(t =>
              (e.toolCallId ? t.toolCallId === e.toolCallId : t.tool === e.tool) && t.status === 'running'
                ? { ...t, status: 'done', durationMs } : t,
            ));
            appendItem({ kind: 'tool_done', tool: e.tool, durationMs });
          }
        },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      if (msg === 'INVALID_TOKEN') { exit(); return; }
    } finally {
      setStreaming(false);
      setPendingConfirm(prev => { prev?.resolve('no'); return null; });
    }
  }, [streaming, sessionId, currentAgent, cfg, context, handleConfirm, appendChunk, appendItem, exit]);

  const handleAgentPick = useCallback(async () => {
    setPendingAgentPick(true);
    try {
      const fresh = await listAgents(cfg.url, cfg.token);
      setAgents(fresh);
    } catch { /* keep stale list */ }
  }, [cfg]);

  const handleAgentSelected = useCallback((n: number) => {
    const active = agents.filter(a => a.status === 'active');
    const picked = active[n - 1];
    if (picked) setCurrentAgent(picked);
    setPendingAgentPick(false);
  }, [agents]);

  const handleScroll = useCallback((dir: 'up' | 'down') => {
    setScrollOffset(prev => Math.max(0, dir === 'up' ? prev + 1 : prev - 1));
  }, []);

  const handleConfirmResolve = useCallback((r: ConfirmResult) => {
    pendingConfirm?.resolve(r);
    setPendingConfirm(null);
  }, [pendingConfirm]);

  return (
    <Box flexDirection="column" height={termRows}>
      <Box flexDirection="row" flexGrow={1}>
        <ConversationPane
          messages={messages}
          scrollOffset={scrollOffset}
          pendingAgentPick={pendingAgentPick}
          agents={agents.filter(a => a.status === 'active')}
          cwd={process.cwd()}
          agentName={currentAgent.name}
        />
        <Sidebar
          currentAgent={currentAgent}
          toolLog={toolLog}
          agents={agents}
          sessionId={sessionId}
          host={getHost(cfg.url)}
        />
      </Box>
      <InputBar
        streaming={streaming}
        pendingConfirm={pendingConfirm}
        pendingAgentPick={pendingAgentPick}
        agentCount={agents.filter(a => a.status === 'active').length}
        error={error}
        onSubmit={handleSubmit}
        onConfirmResolve={handleConfirmResolve}
        onAgentPick={handleAgentPick}
        onAgentSelected={handleAgentSelected}
        onScroll={handleScroll}
        onExit={exit}
      />
    </Box>
  );
}
