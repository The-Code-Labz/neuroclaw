// Persistent tmux session manager for the agy (Antigravity CLI) provider.
// One tmux session per sessionId::agentId pair. Sessions are reused across
// turns so agy maintains native conversation context without history re-injection.

import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { writeFile, unlink } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { buildAgentScopedEnv } from '../broker/subprocessSecrets';
import { ensureAntigravityMcpRegistered } from '../system/antigravity-config-writer';
import { resolveCliBinary } from './antigravity';
import { logger } from '../utils/logger';
import { config } from '../config';

const execFileAsync = promisify(execFile);

// Appended to the spawn-time system prompt. Instructs agy to call respond
// as its final action every turn, passing run_id from the message prefix.
export const RESPOND_INSTRUCTION = `

## Response Protocol
At the end of EVERY response — no exceptions — call the \`respond\` MCP tool
(neuroclaw/respond) with:
  - content: your complete response text
  - run_id: the value from the [run_id: ...] line in the user's message

Do not write a plain-text reply. Your only output channel is the respond tool.
`;

function tmuxName(key: string): string {
  return 'nclaw-agy-' + createHash('sha1').update(key).digest('hex').slice(0, 12);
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
  memoryBlock?: string;
}

class AgySessionManager {
  private sessions  = new Map<string, AgySession>();
  private ttlTimer: ReturnType<typeof setInterval> | null = null;

  async send(opts: SendOpts): Promise<void> {
    await ensureAntigravityMcpRegistered();

    let session = this.sessions.get(opts.key);
    if (!session || !(await this.isAlive(session.name))) {
      session = await this.spawn(opts);
    }
    session.lastUsedAt = Date.now();
    await this.sendMessage(session.name, opts.runId, opts.memoryBlock, opts.userMessage);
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

  private async spawn(opts: { key: string; agentId: string; sessionId: string; systemPrompt: string }): Promise<AgySession> {
    const name = tmuxName(opts.key);
    try { execFileSync('tmux', ['kill-session', '-t', name]); } catch { /* ok if not found */ }

    const sysFile = join(tmpdir(), `nclaw-agy-sys-${name}.txt`);
    await writeFile(sysFile, opts.systemPrompt + RESPOND_INSTRUCTION, 'utf-8');

    const { resolved } = await buildAgentScopedEnv(opts.agentId, 'antigravity', process.env as Record<string, string>);
    const envArgs: string[] = [];
    for (const [k, v] of Object.entries(resolved)) {
      if (v) envArgs.push('-e', `${k}=${v}`);
    }

    const agyCli = resolveCliBinary() ?? 'agy';
    // Read the (large) system prompt from a file via shell expansion so the
    // command line stays short — mirrors the claude-interactive fix that avoided
    // the tmux/argv "command too long" limit. tmux runs shell-command via $SHELL.
    const shellCmd = `${agyCli} --dangerously-skip-permissions --append-system-prompt "$(cat '${sysFile}')"`;

    await execFileAsync('tmux', [
      'new-session', '-d', '-s', name, '-x', '220', '-y', '50',
      ...envArgs,
      shellCmd,
    ]);

    // Remove prompt file after agy has had time to read it
    setTimeout(() => unlink(sysFile).catch(() => {}), 10_000);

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
    const parts: string[] = [`[run_id: ${runId}]`];
    if (memoryBlock) parts.push(`[context]\n${memoryBlock}\n[/context]`);
    parts.push('', userMessage);
    const fullMessage = parts.join('\n');

    const msgFile = join(tmpdir(), `nclaw-agy-msg-${sessionName}-${Date.now()}.txt`);
    await writeFile(msgFile, fullMessage, 'utf-8');
    try {
      // load-buffer + paste-buffer -p (bracketed paste) handles multi-line text
      // without newlines triggering premature submission in agy's TUI.
      await execFileAsync('tmux', ['load-buffer', msgFile]);
      await execFileAsync('tmux', ['paste-buffer', '-t', sessionName, '-p']);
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

  private async waitForReady(sessionName: string, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await execFileAsync('tmux', ['capture-pane', '-t', sessionName, '-p']).catch(() => ({ stdout: '' }));
      if ((result.stdout as string).trim().length > 0) return;
      await new Promise<void>(r => setTimeout(r, 500));
    }
    // Proceed anyway — agy may still be initializing; message queues in the pane
  }

  private startTtlCleanup(): void {
    if (this.ttlTimer) return;
    const ttlMs = config.antigravity.sessionTtlMinutes * 60_000;
    this.ttlTimer = setInterval(async () => {
      const now = Date.now();
      for (const [key, session] of this.sessions) {
        if (now - session.lastUsedAt > ttlMs) {
          logger.info('agy: killing idle session', { name: session.name, key });
          await this.kill(key);
        }
      }
    }, 60_000);
    this.ttlTimer.unref();
  }
}

export const AgySessions = new AgySessionManager();
