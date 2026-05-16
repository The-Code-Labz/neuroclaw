#!/usr/bin/env node
import { Command } from 'commander';
import { configCommand } from './commands/config.js';
import { statusCommand } from './commands/status.js';
import { deployCommand } from './commands/deploy.js';
import { listCommand } from './commands/list.js';
import { chatCommand } from './commands/chat.js';

const program = new Command();

program
  .name('nclaw-docker')
  .description('NeuroClaw Docker CLI - Deploy apps with AI assistance')
  .version('0.1.0');

// Register commands
program.addCommand(configCommand);
program.addCommand(statusCommand);
program.addCommand(deployCommand);
program.addCommand(listCommand);
program.addCommand(chatCommand);

program.parse();
