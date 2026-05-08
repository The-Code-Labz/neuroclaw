import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import readline from 'readline';
import { askConfirm } from './confirm';

const CWD = process.cwd();

function safePath(p: string): string {
  const resolved = path.resolve(CWD, p);
  if (!resolved.startsWith(CWD + path.sep) && resolved !== CWD) {
    throw new Error(`Path escape blocked: ${p}`);
  }
  return resolved;
}

export async function executeToolCall(
  tool:  string,
  args:  Record<string, unknown>,
  rl:    readline.Interface,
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
      const cmd = args['command'] as string;
      const ok  = await askConfirm(`\n  [bash] ${cmd}\n  Run? [y/N] `, rl);
      if (!ok) return JSON.stringify({ error: 'user denied' });
      return new Promise((resolve) => {
        execFile('bash', ['-c', cmd], { cwd: CWD, timeout: 30_000 }, (err, stdout, stderr) => {
          resolve(JSON.stringify({ stdout, stderr, exit_code: err?.code ?? 0 }));
        });
      });
    }

    default:
      return JSON.stringify({ error: `unknown relay tool: ${tool}` });
  }
}
