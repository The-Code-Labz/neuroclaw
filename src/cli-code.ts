#!/usr/bin/env node
// Load .env from the package root so nclaw works when invoked from any directory.
import path from 'path';
import { config as dotenvLoad } from 'dotenv';
dotenvLoad({ path: path.join(__dirname, '..', '.env') });

// Must be set before config.exec.* is read — config uses live process.env getters.
const CWD = process.cwd();
process.env.EXEC_ROOT       = CWD;
process.env.EXEC_DEFAULT_CWD = CWD;

import readline from 'readline';
import { chatStream } from './agent/alfred';
import {
  createSession, getAgentByName, getAllAgents, logAudit,
  updateAgentRecord, startRun, endRun,
} from './db';
import { logger, setCliMode } from './utils/logger';
import { config } from './config';
import { dispatchSlash } from './system/slash-registry';
import { scanTree } from './system/tree-scanner';
import { installConfirmGate } from './system/confirm-gate';

async function main(): Promise<void> {
  setCliMode(true);
  const DIM       = '\x1b[2m';
  const BOLD      = '\x1b[1m';
  const CYAN      = '\x1b[36m';
  const GREEN     = '\x1b[32m';
  const RESET_CLR = '\x1b[0m';

  const printBanner = (agentName: string, remote?: string): void => {
    console.log('');
    console.log(`  ${BOLD}${CYAN}nclaw${RESET_CLR}  ${DIM}·  code agent${RESET_CLR}`);
    console.log('');
    console.log(`  ${DIM}Working in:${RESET_CLR}  ${CWD}`);
    if (remote) console.log(`  ${DIM}Remote:${RESET_CLR}      ${remote}`);
    console.log(`  ${DIM}Agent:${RESET_CLR}       ${GREEN}${agentName}${RESET_CLR}`);
    console.log('');
    console.log(`  ${DIM}Type a task · /agent to switch · Ctrl+C to exit${RESET_CLR}`);
    console.log('');
  };

  if (!config.voidai.apiKey) {
    logger.error('VOIDAI_API_KEY is not set. Copy .env.example → .env and add your key.');
    process.exit(1);
  }

  const alfred = getAgentByName('Alfred');
  if (!alfred) {
    logger.error('Alfred agent not found — schema seed may have failed.');
    process.exit(1);
  }

  let currentAgent = alfred;

  // Enable exec tools for Alfred in code CLI mode.
  if (!alfred.exec_enabled) {
    updateAgentRecord(alfred.id, { exec_enabled: true });
  }

  const tree = scanTree(CWD);
  const extraSystemContext = [
    '```',
    tree,
    '```',
    '',
    'You are operating as a coding agent. The user is working in the directory shown above.',
    'Use fs_read, fs_write, fs_list, fs_search, and bash_run to complete their coding tasks.',
    'All file operations are sandboxed to this directory.',
    'When writing files, prefer targeted edits over full rewrites.',
  ].join('\n');

  const sessionId = createSession(alfred.id, `Code CLI — ${CWD}`);
  logAudit('session_started', 'session', sessionId);

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  installConfirmGate(rl);

  printBanner(currentAgent.name);

  const prompt = (): void => {
    rl.question(`${DIM}›${RESET_CLR} `, (input) => {
      const message = input.trim();
      if (!message) { prompt(); return; }

      if (message === '/agent') {
        const agents = getAllAgents().filter(a => a.status === 'active' && !a.temporary);
        if (agents.length === 0) {
          console.log('  No active agents found.');
          prompt();
          return;
        }
        console.log('');
        agents.forEach((a, i) => {
          const marker = a.id === currentAgent.id ? `${GREEN}▶${RESET_CLR}` : ' ';
          console.log(`  ${marker} ${i + 1}. ${a.name}  ${DIM}(${a.role})${RESET_CLR}`);
        });
        console.log('');
        rl.question(`  Select [1-${agents.length}]: `, (ans) => {
          const idx = parseInt(ans.trim(), 10) - 1;
          if (idx >= 0 && idx < agents.length) {
            currentAgent = agents[idx];
            console.log(`\n  Switched to: ${GREEN}${currentAgent.name}${RESET_CLR}\n`);
          } else {
            console.log('  Cancelled.\n');
          }
          prompt();
        });
        return;
      }

      dispatchSlash(message, {
        sessionId,
        surface: 'cli',
        reply: (text) => console.log(text),
      })
        .then((slashHandled) => {
          if (slashHandled) { prompt(); return; }

          const runId = startRun({
            origin:            'code_cli',
            sessionId,
            initiatingAgentId: currentAgent.id,
            userMessage:       message,
          });

          process.stdout.write(`\n${GREEN}${currentAgent.name}${RESET_CLR} › `);
          let finalText = '';

          chatStream(
            message,
            sessionId,
            (chunk) => {
              finalText += chunk;
              process.stdout.write(chunk);
            },
            currentAgent.system_prompt ?? '',
            currentAgent.id,
            undefined,
            undefined,
            extraSystemContext,
            runId,
          )
            .then(() => {
              endRun(runId, { status: 'done', final_output: finalText });
              process.stdout.write('\n\n');
              prompt();
            })
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              endRun(runId, { status: 'error', error_text: msg });
              process.stdout.write('\n\n');
              if (/api.?key/i.test(msg)) {
                logger.error('Invalid API key — check VOIDAI_API_KEY in .env');
              } else if (msg.includes('500')) {
                logger.error('VoidAI returned HTTP 500 — check API key or IP bans.');
              } else {
                logger.error('Chat error', { msg });
              }
              prompt();
            });
        })
        .catch(() => prompt());
    });
  };

  rl.on('close', () => {
    logAudit('session_ended', 'session', sessionId);
    console.log('\n  Goodbye.');
    process.exit(0);
  });

  prompt();
}

main().catch((err) => {
  logger.error('Fatal startup error', err);
  process.exit(1);
});
