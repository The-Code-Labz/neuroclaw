// Persistent tmux session manager for the agy (Antigravity CLI) provider.
// One tmux session per sessionId::agentId pair. Sessions are reused across
// turns so agy maintains native conversation context without history re-injection.
//
// agy has NO `--append-system-prompt` and NO hooks (unlike claude). So:
//   • Persona is injected by folding it into the FIRST interactive prompt,
//     launched with `agy -i "<persona + respond-protocol + first message>"`.
//     `-i` ("--prompt-interactive") runs that initial prompt and keeps the
//     session alive as a REPL — verified against agy 1.0.5.
//   • Follow-up turns are pasted into the live REPL (bracketed paste handles the
//     multi-line [run_id]/[context] envelope without premature submission).
//   • Completion is signalled by agy calling the neuroclaw `respond` MCP tool,
//     which resolves waitForRespond(runId) on the respond bus. No hooks needed.

import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { writeFile, unlink } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash, randomUUID } from 'crypto';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { ensureAntigravityMcpRegistered } from '../system/antigravity-config-writer';
import { resolveCliBinary, MODEL_DISPLAY_NAMES } from './antigravity';
import { logger } from '../utils/logger';
import { config } from '../config';

const execFileAsync = promisify(execFile);

// Folded into the FIRST interactive prompt (and thus the persona). Instructs agy
// to call respond as its final action every turn, carrying run_id from the
// [run_id: ...] line so the respond bus can route the reply to the right caller.
export const RESPOND_INSTRUCTION = `

## Response Protocol
At the end of EVERY response — no exceptions — call the \`respond\` MCP tool
(neuroclaw/respond) with:
  - content: your complete response text
  - run_id: the value from the [run_id: ...] line in the user's message
Do not rely on a plain-text reply reaching the user. The respond tool is your
only delivery channel back to NeuroClaw.
`;

function tmuxName(key: string): string {
  return 'nclaw-agy-' + createHash('sha1').update(key).digest('hex').slice(0, 12);
}

// Single-quote a string for safe embedding in a `sh -c` command line.
function sh(s: string): string { return `'${s.replace(/'/g, `'\\''`)}'`; }

// agy's --model flag takes the human display name ("Gemini 3.5 Flash (Medium)").
// Map the internal model id; if it is unknown, omit --model so agy falls back to
// its configured default rather than exiting on an unrecognised value (mirrors
// the defensive omit in claude-interactive).
function modelArgs(modelId: string | undefined): string[] {
  const display = modelId ? MODEL_DISPLAY_NAMES[modelId] : undefined;
  if (!display) {
    if (modelId) logger.warn('agy: unknown model id — launching with agy default', { modelId });
    return [];
  }
  return ['--model', sh(display)];
}

// Build the [run_id]/[context]/body envelope agy parses each turn.
function buildEnvelope(runId: string, memoryBlock: string | undefined, userMessage: string): string {
  const parts: string[] = [`[run_id: ${runId}]`];
  if (memoryBlock) parts.push(`[context]\n${memoryBlock}\n[/context]`);
  parts.push('', userMessage);
  return parts.join('\n');
}

interface AgySession {
  name:       string;
  agentId:    string;
  sessionId:  string;
  lastUsedAt: number;
}

export interface SendOpts {
  key:          string;
  agentId:      string;
  sessionId:    string;
  userMessage:  string;
  systemPrompt: string;
  runId:        string;
  model?:       string;
  memoryBlock?: string;
}

class AgySessionManager {
  private sessions  = new Map<string, AgySession>();
  private ttlTimer: ReturnType<typeof setInterval> | null = null;

  async send(opts: SendOpts): Promise<void> {
    await ensureAntigravityMcpRegistered();

    const existing = this.sessions.get(opts.key);
    const alive = existing ? await this.isAlive(existing.name) : false;
    if (!existing || !alive) {
      // Fresh session: the first turn's message is delivered via `agy -i`, so we
      // do NOT also paste it — that would double-send the turn.
      const session = await this.spawn(opts);
      session.lastUsedAt = Date.now();
      return;
    }
    // Reused session: REPL is already alive; paste the next turn into it.
    await this.sendMessage(existing.name, opts.runId, opts.memoryBlock, opts.userMessage);
    existing.lastUsedAt = Date.now();
  }

  async kill(key: string): Promise<void> {
    const session = this.sessions.get(key);
    if (!session) return;
    this.sessions.delete(key);
    try { execFileSync('tmux', ['kill-session', '-t', session.name]); } catch { /* already dead */ }
  }

  async killAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(k => this.kill(k)));
  }

  private async spawn(opts: SendOpts): Promise<AgySession> {
    const name = tmuxName(opts.key);
    try { execFileSync('tmux', ['kill-session', '-t', name]); } catch { /* ok if not found */ }

    // The first interactive prompt = persona + respond protocol + first turn.
    const initialPrompt =
      opts.systemPrompt + RESPOND_INSTRUCTION + '\n\n' +
      buildEnvelope(opts.runId, opts.memoryBlock, opts.userMessage);
    const sysFile = join(tmpdir(), `nclaw-agy-sys-${name}.txt`);
    await writeFile(sysFile, initialPrompt, 'utf-8');

    // Broker-scoped secrets are injected as tmux session env (-e KEY=VALUE), so
    // they reach the agy process via the pane's shell without appearing in logs.
    const { resolved } = await buildAgentScopedEnv(opts.agentId, 'antigravity', process.env as Record<string, string>);
    const envArgs: string[] = [];
    for (const [k, v] of Object.entries(resolved)) {
      if (v) envArgs.push('-e', `${k}=${v}`);
    }

    const agyCli = resolveCliBinary() ?? 'agy';
    // The prompt is large; pass it via shell `"$(cat file)"` expansion so the
    // send-keys argument stays tiny (avoids the tmux per-arg "command too long"
    // limit — the same fix proven in claude-interactive). Command substitution
    // inside double quotes is not re-parsed, so any prompt content is verbatim.
    const launchCmd = [
      agyCli,
      '--dangerously-skip-permissions',
      ...modelArgs(opts.model),
      '-i', `"$(cat ${sh(sysFile)})"`,
    ].join(' ');

    // Bare detached session (with secret env), then run the launch line through
    // the pane's shell — this is the proven claude-tmux pattern for $(cat …).
    await execFileAsync('tmux', [
      'new-session', '-d', '-s', name, '-x', '220', '-y', '50', '-c', process.cwd(),
      ...envArgs,
    ]);
    await execFileAsync('tmux', ['set-option', '-t', name, 'history-limit', '4000']).catch(() => {});
    await execFileAsync('tmux', ['send-keys', '-t', name, '-l', '--', launchCmd]);
    await execFileAsync('tmux', ['send-keys', '-t', name, 'Enter']);

    // Remove the prompt file once the shell has had time to read it via $(cat).
    setTimeout(() => unlink(sysFile).catch(() => {}), 15_000);

    await this.waitForReady(name);

    const session: AgySession = { name, agentId: opts.agentId, sessionId: opts.sessionId, lastUsedAt: Date.now() };
    this.sessions.set(opts.key, session);
    this.startTtlCleanup();
    logger.info('agy: tmux session spawned', { name, key: opts.key });
    return session;
  }

  private async sendMessage(
    sessionName: string,
    runId:       string,
    memoryBlock: string | undefined,
    userMessage: string,
  ): Promise<void> {
    // Wait until the REPL is idle so the paste lands on an empty prompt rather
    // than mid-generation of the previous turn.
    await this.waitForIdle(sessionName);

    const envelope = buildEnvelope(runId, memoryBlock, userMessage);
    const msgFile  = join(tmpdir(), `nclaw-agy-msg-${sessionName}-${randomUUID().slice(0, 8)}.txt`);
    const buf      = `nclawagy-${createHash('sha1').update(sessionName).digest('hex').slice(0, 8)}`;
    await writeFile(msgFile, envelope, 'utf-8');
    try {
      // load-buffer + paste-buffer -p (bracketed paste) submits the whole
      // multi-line envelope as ONE message; the explicit Enter then sends it. A
      // per-session named buffer (-b) avoids cross-session paste races. -d frees
      // the buffer after pasting.
      await execFileAsync('tmux', ['load-buffer', '-b', buf, msgFile]);
      await execFileAsync('tmux', ['paste-buffer', '-b', buf, '-t', sessionName, '-p', '-d']);
      await execFileAsync('tmux', ['send-keys', '-t', sessionName, 'Enter']);
    } finally {
      unlink(msgFile).catch(() => {});
    }
  }

  private async isAlive(sessionName: string): Promise<boolean> {
    try {
      await execFileAsync('tmux', ['has-session', '-t', sessionName]);
      return true;
    } catch { return false; }
  }

  private async capture(sessionName: string): Promise<string> {
    const r = await execFileAsync('tmux', ['capture-pane', '-t', sessionName, '-p']).catch(() => ({ stdout: '' }));
    return (r.stdout as string) ?? '';
  }

  // Wait until agy's TUI has come up (banner / prompt box / generating spinner).
  // Best-effort: proceeds on timeout so a slow boot never hard-fails the turn.
  private async waitForReady(sessionName: string, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pane = await this.capture(sessionName);
      if (/Antigravity CLI|\? for shortcuts|esc to cancel|Generating/i.test(pane)) return;
      await new Promise<void>(r => setTimeout(r, 500));
    }
    logger.warn('agy: session did not show a ready TUI in time — proceeding', { name: sessionName });
  }

  // Wait until the REPL is idle (status line shows "? for shortcuts" and is not
  // mid-generation "esc to cancel"). Best-effort: proceeds on timeout.
  private async waitForIdle(sessionName: string, timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pane = await this.capture(sessionName);
      const generating = /esc to cancel|Generating/i.test(pane);
      const idle       = /\? for shortcuts/i.test(pane);
      if (idle && !generating) return;
      await new Promise<void>(r => setTimeout(r, 500));
    }
    logger.warn('agy: REPL did not return to idle before paste — pasting anyway', { name: sessionName });
  }

  private startTtlCleanup(): void {
    if (this.ttlTimer) return;
    const ttlMs = config.antigravity.sessionTtlMinutes * 60_000;
    this.ttlTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, session] of this.sessions) {
        if (now - session.lastUsedAt > ttlMs) {
          logger.info('agy: killing idle session', { name: session.name, key });
          void this.kill(key);
        }
      }
    }, 60_000);
    this.ttlTimer.unref();
  }
}

export const AgySessions = new AgySessionManager();
