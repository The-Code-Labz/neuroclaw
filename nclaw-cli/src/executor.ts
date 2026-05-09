import fs from 'fs';
import path from 'path';
import { execFile, spawn } from 'child_process';
import type { ConfirmResult } from './confirm';

const CWD = process.cwd();
const sessionApproved = new Set<string>();

function safePath(p: string): string {
  const resolved = path.resolve(CWD, p);
  if (!resolved.startsWith(CWD + path.sep) && resolved !== CWD) {
    throw new Error(`Path escape blocked: ${p}`);
  }
  return resolved;
}

export async function executeToolCall(
  tool:      string,
  args:      Record<string, unknown>,
  onConfirm: (command: string) => Promise<ConfirmResult>,
): Promise<string> {
  switch (tool) {
    case 'fs_read': {
      const p = safePath(args['path'] as string);
      return fs.readFileSync(p, 'utf8');
    }

    case 'fs_write': {
      const p = safePath(args['path'] as string);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, args['content'] as string, 'utf8');
      return 'ok';
    }

    case 'fs_list': {
      const p = safePath((args['path'] as string | undefined) ?? '.');
      const entries = fs.readdirSync(p, { withFileTypes: true });
      return entries.map(e => e.isDirectory() ? `${e.name}/` : e.name).join('\n');
    }

    case 'bash_run': {
      const cmd        = args['command'] as string;
      const isBackground = /&\s*$/.test(cmd);
      if (!sessionApproved.has('bash_run')) {
        const answer = await onConfirm(cmd);
        if (answer === 'always') sessionApproved.add('bash_run');
        else if (answer === 'no') return JSON.stringify({ error: 'user denied' });
      }
      if (isBackground) {
        const child = spawn('bash', ['-c', cmd], { cwd: CWD, stdio: 'ignore', detached: true });
        child.unref();
        return JSON.stringify({ stdout: '[started in background]', stderr: '', exit_code: 0 });
      }
      return new Promise((resolve) => {
        execFile('bash', ['-c', cmd], { cwd: CWD, timeout: 120_000 }, (err, stdout, stderr) => {
          resolve(JSON.stringify({ stdout, stderr, exit_code: err?.code ?? 0 }));
        });
      });
    }

    default:
      return JSON.stringify({ error: `unknown relay tool: ${tool}` });
  }
}
