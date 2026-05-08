import https from 'https';
import http from 'http';
import { URL } from 'url';
import readline from 'readline';
import { executeToolCall } from './executor';

export interface RemoteAgent {
  id:     string;
  name:   string;
  role:   string;
  status: string;
}

export interface ChatOptions {
  url:        string;
  token:      string;
  message:    string;
  sessionId?: string;
  agentId?:   string;
  context?:   string;
  rl:         readline.Interface;
  onChunk:    (chunk: string) => void;
  onSession:  (sessionId: string) => void;
}

type SSEEvent = {
  type:        string;
  content?:    string;
  sessionId?:  string;
  message?:    string;
  toolCallId?: string;
  tool?:       string;
  args?:       Record<string, unknown>;
};

function httpLib(parsed: URL): typeof http | typeof https {
  return parsed.protocol === 'https:' ? https : http;
}

function makeOpts(
  parsed:  URL,
  method:  string,
  headers: Record<string, string | number> = {},
): http.RequestOptions {
  return {
    method,
    hostname: parsed.hostname,
    port:     parsed.port || (parsed.protocol === 'https:' ? '443' : '80'),
    path:     parsed.pathname + parsed.search,
    headers,
  };
}

function postToolResult(
  url:        string,
  token:      string,
  sessionId:  string,
  toolCallId: string,
  result:     string,
): Promise<void> {
  const parsed = new URL(`${url.replace(/\/$/, '')}/api/chat/tool-result`);
  const body   = JSON.stringify({ toolCallId, result, sessionId });
  const opts   = makeOpts(parsed, 'POST', {
    'Content-Type':      'application/json',
    'Content-Length':    Buffer.byteLength(body),
    'x-dashboard-token': token,
  });

  return new Promise((resolve, reject) => {
    const req = httpLib(parsed).request(opts, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

export function chat(opts: ChatOptions): Promise<void> {
  const parsed = new URL(`${opts.url.replace(/\/$/, '')}/api/chat`);
  const body   = JSON.stringify({
    message:   opts.message,
    sessionId: opts.sessionId,
    agentId:   opts.agentId,
    context:   opts.context,
  });

  const reqOpts = makeOpts(parsed, 'POST', {
    'Content-Type':      'application/json',
    'Content-Length':    Buffer.byteLength(body),
    'x-dashboard-token': opts.token,
    'x-tool-relay':      'true',
  });

  return new Promise((resolve, reject) => {
    const req = httpLib(parsed).request(reqOpts, (res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        reject(new Error('INVALID_TOKEN')); res.resume(); return;
      }
      if (res.statusCode !== 200) {
        reject(new Error(`HTTP_${res.statusCode}`)); res.resume(); return;
      }

      let buf             = '';
      let currentSession  = opts.sessionId ?? '';
      const eventQueue:     SSEEvent[] = [];
      let processing      = false;

      // Process events sequentially so tool calls (which need await) don't race.
      async function drain(): Promise<void> {
        if (processing) return;
        processing = true;
        while (eventQueue.length > 0) {
          const ev = eventQueue.shift()!;
          if (ev.type === 'session' && ev.sessionId) {
            currentSession = ev.sessionId;
            opts.onSession(ev.sessionId);
          } else if (ev.type === 'chunk' && ev.content) {
            opts.onChunk(ev.content);
          } else if (ev.type === 'done') {
            resolve(); processing = false; return;
          } else if (ev.type === 'error') {
            reject(new Error(ev.message ?? 'agent error')); processing = false; return;
          } else if (ev.type === 'tool_call' && ev.toolCallId && ev.tool) {
            try {
              const result = await executeToolCall(ev.tool, ev.args ?? {}, opts.rl);
              await postToolResult(opts.url, opts.token, currentSession, ev.toolCallId, result);
            } catch (e) {
              const errMsg = e instanceof Error ? e.message : String(e);
              await postToolResult(opts.url, opts.token, currentSession, ev.toolCallId, JSON.stringify({ error: errMsg }));
            }
          }
        }
        processing = false;
      }

      res.setEncoding('utf8');
      res.on('data', (raw: string) => {
        buf += raw;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data: ')) continue;
          const data = trimmed.slice(6);
          if (data === '[DONE]') { resolve(); return; }
          try { eventQueue.push(JSON.parse(data) as SSEEvent); drain(); }
          catch { /* skip malformed */ }
        }
      });

      res.on('end',   () => resolve());
      res.on('error', (e) => reject(new Error(`(connection lost) ${e.message}`)));
    });

    req.on('error', (e) => reject(new Error(`(connection failed) ${e.message}`)));
    req.write(body);
    req.end();
  });
}

export function listAgents(url: string, token: string): Promise<RemoteAgent[]> {
  const parsed  = new URL(`${url.replace(/\/$/, '')}/api/agents`);
  const reqOpts = makeOpts(parsed, 'GET', { 'x-dashboard-token': token });

  return new Promise((resolve, reject) => {
    const req = httpLib(parsed).request(reqOpts, (res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        reject(new Error('INVALID_TOKEN')); res.resume(); return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { data += c; });
      res.on('end', () => {
        try   { resolve(JSON.parse(data) as RemoteAgent[]); }
        catch { reject(new Error('Failed to parse agents response')); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

export function checkConnection(url: string, token: string): Promise<void> {
  const parsed  = new URL(`${url.replace(/\/$/, '')}/api/status`);
  const reqOpts = makeOpts(parsed, 'GET', { 'x-dashboard-token': token });

  return new Promise((resolve, reject) => {
    const req = httpLib(parsed).request(reqOpts, (res) => {
      if (res.statusCode === 401 || res.statusCode === 403) {
        reject(new Error('Invalid token — check your dashboard token.')); res.resume(); return;
      }
      if (res.statusCode && res.statusCode >= 400) {
        reject(new Error(`Server returned HTTP ${res.statusCode}`)); res.resume(); return;
      }
      res.resume(); resolve();
    });
    req.on('error', (e) => reject(new Error(`Cannot reach ${url} — ${e.message}`)));
    req.end();
  });
}
