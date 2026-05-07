import { stopStream } from './stream-control';

export interface SlashContext {
  sessionId: string;
  surface: 'cli' | 'dashboard' | 'discord';
  agentId?: string;
  reply: (text: string) => void | Promise<void>;
}

interface SlashCommand {
  description: string;
  handler: (ctx: SlashContext, args: string) => void | Promise<void>;
}

const builtins = new Map<string, SlashCommand>();

export function registerBuiltin(name: string, cmd: SlashCommand): void {
  builtins.set(name, cmd);
}

export function parseSlash(message: string): { name: string; args: string } | null {
  if (!message.startsWith('/')) return null;
  const rest = message.slice(1);
  const spaceIdx = rest.indexOf(' ');
  const name = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
  const args = spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1).trim();
  return builtins.has(name) ? { name, args } : null;
}

export async function dispatchSlash(message: string, ctx: SlashContext): Promise<boolean> {
  const parsed = parseSlash(message);
  if (!parsed) return false;
  const cmd = builtins.get(parsed.name)!;
  await cmd.handler(ctx, parsed.args);
  return true;
}

registerBuiltin('stop', {
  description: 'Stop the current streaming response',
  handler: async (ctx) => {
    const stopped = stopStream(ctx.sessionId);
    await ctx.reply(stopped ? '// stream stopped' : '// no active stream');
  },
});
