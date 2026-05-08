import readline from 'readline';
import { resolveConfig, NclawConfig } from './config';
import { checkConnection, listAgents, chat, RemoteAgent } from './remote';
import { scanTree } from './tree';

async function pickAgent(
  agents: RemoteAgent[],
  rl: readline.Interface,
): Promise<RemoteAgent | null> {
  const active = agents.filter(a => a.status === 'active');
  if (active.length === 0) {
    console.log('No active agents on server.');
    return null;
  }
  console.log('');
  active.forEach((a, i) => console.log(`  ${i + 1}. ${a.name} (${a.role})`));

  return new Promise((resolve) => {
    rl.question(`Select [1-${active.length}]: `, (answer) => {
      const n = parseInt(answer.trim(), 10);
      if (isNaN(n) || n < 1 || n > active.length) {
        console.log('Keeping current agent.');
        resolve(null);
      } else {
        resolve(active[n - 1]!);
      }
    });
  });
}

async function main(): Promise<void> {
  let cfg: NclawConfig;
  try {
    cfg = resolveConfig();
  } catch {
    console.error('No NeuroClaw config found.');
    console.error('Set NEUROCLAW_URL + NEUROCLAW_TOKEN env vars.');
    process.exit(1);
  }

  try {
    await checkConnection(cfg.url, cfg.token);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  let agents: RemoteAgent[];
  try {
    agents = await listAgents(cfg.url, cfg.token);
  } catch (e) {
    console.error(`Failed to fetch agents: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  const active = agents.filter(a => a.status === 'active');
  let currentAgent: RemoteAgent =
    (cfg.defaultAgent
      ? active.find(a => a.id === cfg.defaultAgent || a.name === cfg.defaultAgent)
      : undefined)
    ?? active[0]
    ?? (() => { console.error('No active agents on server.'); process.exit(1); })();

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('close', () => { process.stdout.write('\n'); process.exit(0); });

  const serverHost = (() => { try { return new URL(cfg.url).host; } catch { return cfg.url; } })();
  console.log(`\n  nclaw  ·  ${serverHost}`);
  console.log(`  ${'─'.repeat(serverHost.length + 8)}`);
  console.log(`  Agent: ${currentAgent.name}  ·  /agent to switch  ·  Ctrl+C to quit\n`);

  let sessionId: string | undefined;
  const context = scanTree(process.cwd());

  function loop(): void {
    rl.question(`[${currentAgent.name}] > `, async (raw) => {
      const line = raw.trim();
      if (!line) { loop(); return; }

      if (line === '/exit' || line === '/quit') {
        console.log('Bye.');
        rl.close();
        return;
      }

      if (line === '/help') {
        console.log('\n  /agent  — switch active agent');
        console.log('  /help   — show this help');
        console.log('  /exit   — quit\n');
        loop();
        return;
      }

      if (line === '/agent') {
        try { agents = await listAgents(cfg.url, cfg.token); } catch { /* use stale */ }
        const picked = await pickAgent(agents, rl);
        if (picked) {
          currentAgent = picked;
          console.log(`  Switched to: ${currentAgent.name}\n`);
        }
        loop();
        return;
      }

      process.stdout.write(`\n${currentAgent.name}: `);
      try {
        await chat({
          url:       cfg.url,
          token:     cfg.token,
          message:   line,
          sessionId,
          agentId:   currentAgent.id,
          context,
          rl,
          onChunk:   (c) => process.stdout.write(c),
          onSession: (id) => { sessionId = id; },
        });
        process.stdout.write('\n\n');
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg === 'INVALID_TOKEN') {
          console.error('\n  Invalid NEUROCLAW_TOKEN — check your credentials.');
          rl.close();
          process.exit(1);
        }
        process.stdout.write(`\n  ${msg}\n\n`);
      }

      loop();
    });
  }

  loop();
}

main();
