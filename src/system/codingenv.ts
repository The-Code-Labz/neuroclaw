// system/codingenv.ts — client for the "Forge" coding-environment API
// (https://github.com/The-Code-Labz/coding-environment.git, deployed at
// forge-backend.neurolearninglabs.com). Gives agents an ISOLATED sandbox:
// per-project Docker container, persistent tmux terminal, file API, and a
// wildcard-subdomain preview URL — so agents build/run/test on the Forge box
// instead of the NeuroClaw host.
//
// Auth: a single long-lived API key (CODINGENV_API_KEY), minted once via
// POST /auth/api-keys and stored in .env — never the JWT+refresh dance (the
// API docs explicitly recommend this for non-browser callers).

import { logger } from '../utils/logger';

export interface CodingEnvResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

function baseUrl(): string {
  return (process.env['CODINGENV_BASE_URL'] || 'https://forge-backend.neurolearninglabs.com').replace(/\/+$/, '');
}

function apiKey(): string | null {
  const k = process.env['CODINGENV_API_KEY'];
  return k && k.trim() ? k.trim() : null;
}

export function codingenvEnabled(): boolean {
  return !!apiKey();
}

export function codingenvDefaultTeamId(): number | null {
  const v = process.env['CODINGENV_DEFAULT_TEAM_ID'];
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) ? n : null;
}

async function request<T = unknown>(
  method: string,
  path: string,
  opts: { body?: unknown; timeoutMs?: number } = {},
): Promise<CodingEnvResult<T>> {
  const key = apiKey();
  if (!key) return { ok: false, status: 0, error: 'CODINGENV_API_KEY not configured' };
  const url = `${baseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, Accept: 'application/json' };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
  try {
    const res = await fetch(url, { method, headers, body, signal: controller.signal });
    const status = res.status;
    const text = await res.text();
    let parsed: unknown = text;
    if (text) { try { parsed = JSON.parse(text); } catch { /* leave as text */ } }
    if (status === 204) return { ok: true, status, data: undefined };
    if (status >= 200 && status < 300) return { ok: true, status, data: parsed as T };
    const errMsg = typeof parsed === 'object' && parsed && 'detail' in (parsed as Record<string, unknown>)
      ? String((parsed as Record<string, unknown>)['detail'])
      : typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    return { ok: false, status, error: errMsg || `HTTP ${status}`, data: parsed as T };
  } catch (err) {
    const msg = (err as Error)?.name === 'AbortError' ? 'request timed out' : (err as Error).message;
    logger.warn('codingenv: request failed', { method, path, error: msg });
    return { ok: false, status: 0, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

// ── Projects ─────────────────────────────────────────────────────────────
export interface CodingEnvProject {
  id: number; team_id: number; name: string; path: string; runtime: string;
  container_id: string | null; container_port: number | null;
}

export const listProjects = () => request<CodingEnvProject[]>('GET', '/projects');
export const getProject = (id: number) => request<CodingEnvProject>('GET', `/projects/${id}`);
export const listRuntimes = () => request<{ key: string; image: string }[]>('GET', '/projects/runtimes');
export const createProject = (args: { team_id: number; name: string; runtime?: string }) =>
  request<CodingEnvProject>('POST', '/projects', { body: args });
export const deleteProject = (id: number) => request<void>('DELETE', `/projects/${id}`);

// ── Containers ───────────────────────────────────────────────────────────
export interface ContainerStartResult {
  project_id: number; container_id: string; container_port: number;
  preview_url: string; runtime: string; status: string;
}
export const containerStart = (id: number, runtime?: string) =>
  request<ContainerStartResult>('POST', `/projects/${id}/container/start`, { body: runtime ? { runtime } : {} });
export const containerStop = (id: number) => request<{ detail: string }>('POST', `/projects/${id}/container/stop`);
export const containerDelete = (id: number) => request<void>('DELETE', `/projects/${id}/container`);
export const containerStatus = (id: number) =>
  request<{ project_id: number; exists: boolean; status: string }>('GET', `/projects/${id}/container`);
export interface ContainerHealth {
  project_id: number; ready: boolean; internal_port?: number; preview_url?: string; detail?: string;
}
// Live TCP readiness probe for the dev server — distinct from containerStatus,
// which only reports Docker's "running" state. A container can be "running" for
// 10-60s+ before npm/bundle install finishes and the dev server actually binds
// its port. Poll this after containerStart instead of guessing with a sleep.
export const containerHealth = (id: number) =>
  request<ContainerHealth>('GET', `/projects/${id}/container/health`);

// ── Files ────────────────────────────────────────────────────────────────
export interface FileNode { name: string; path: string; is_dir: boolean; children: FileNode[] }

export const filesTree = (id: number) => request<FileNode[]>('GET', `/projects/${id}/files`);
export const fileRead = (id: number, filePath: string, encoding: 'utf-8' | 'base64' = 'utf-8') =>
  request<string | { path: string; encoding: string; content: string }>(
    'GET', `/projects/${id}/files/${filePath.replace(/^\/+/, '')}?encoding=${encoding}`,
  );
export const fileWrite = (id: number, filePath: string, content: string, encoding: 'utf-8' | 'base64' = 'utf-8') =>
  request<{ path: string }>('PUT', `/projects/${id}/files/${filePath.replace(/^\/+/, '')}`, { body: { content, encoding } });
export const filesBulkWrite = (id: number, files: { path: string; content: string; encoding?: 'utf-8' | 'base64' }[]) =>
  request<{ path: string; status: string; detail?: string }[]>('POST', `/projects/${id}/files/bulk`, { body: { files } });
export const fileMove = (id: number, src: string, dst: string) =>
  request<unknown>('POST', `/projects/${id}/files/move`, { body: { src, dst } });
export const fileDelete = (id: number, filePath: string) =>
  request<{ deleted: string }>('DELETE', `/projects/${id}/files/${filePath.replace(/^\/+/, '')}`);

// ── Exec ─────────────────────────────────────────────────────────────────
export interface ExecResult { stdout: string; stderr: string; exit_code: number; ran_in: string }
export const execCommand = (id: number, command: string, timeoutSec = 30) =>
  request<ExecResult>('POST', `/projects/${id}/exec`, { body: { command, timeout: timeoutSec }, timeoutMs: (timeoutSec + 15) * 1000 });

// Fire-and-poll variant for anything that can legitimately run past the
// caller's own idle-timeout (npm install, a build, a test suite) — returns a
// job_id immediately (202) instead of blocking the HTTP connection. Poll with
// execJobStatus. This is the fix for the class of bug already seen with the
// grok/gemini MCP idle-timeout incidents.
export interface ExecJobStarted { job_id: string; status: string }
export const execCommandBackground = (id: number, command: string) =>
  request<ExecJobStarted>('POST', `/projects/${id}/exec`, { body: { command, background: true } });

export interface ExecJobStatus {
  job_id: string; status: 'running' | 'done' | 'error';
  stdout?: string; stderr?: string; exit_code?: number | null; error?: string | null;
}
export const execJobStatus = (id: number, jobId: string) =>
  request<ExecJobStatus>('GET', `/projects/${id}/exec/jobs/${jobId}`);

// ── Terminal ─────────────────────────────────────────────────────────────
export const terminalSessions = (id: number) => request<{ sessions: string[] }>('GET', `/projects/${id}/terminal/sessions`);
