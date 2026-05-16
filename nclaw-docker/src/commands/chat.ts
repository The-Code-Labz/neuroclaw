import { Command } from 'commander';
import { input } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import * as readline from 'readline';
import { getConfig, isConfigured, setConfig } from '../config.js';
import { NClawClient } from '../client.js';

export const chatCommand = new Command('chat')
  .description('Chat with NeuroClaw agent')
  .argument('[message]', 'Message to send (interactive if not specified)')
  .action(async (message: string | undefined) => {
    if (!isConfigured()) {
      console.error(chalk.red('Not configured. Run "nclaw-docker config init" first.'));
      process.exit(1);
    }

    const cfg = getConfig();
    const client = new NClawClient(cfg);

    // Verify connection
    const spinner = ora('Connecting to NeuroClaw...').start();
    try {
      await client.getStatus();
      spinner.succeed('Connected');
    } catch (error) {
      spinner.fail('Connection failed');
      console.error(chalk.red(`  ${error instanceof Error ? error.message : error}`));
      process.exit(1);
    }

    // Single message mode
    if (message) {
      console.log();
      process.stdout.write(chalk.cyan('Agent: '));
      
      try {
        await client.sendMessage(message, (chunk) => {
          process.stdout.write(chunk);
        });
        console.log('\n');
        
        // Save session for continuity
        const sessionId = client.getSession();
        if (sessionId) {
          setConfig('sessionId', sessionId);
        }
      } catch (error) {
        console.error(chalk.red(`\nError: ${error instanceof Error ? error.message : error}`));
        process.exit(1);
      }
      return;
    }

    // Interactive chat mode
    console.log();
    console.log(chalk.bold('NeuroClaw Chat'));
    console.log(chalk.dim('Type your message and press Enter. Type "exit" or press Ctrl+C to quit.\n'));

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const promptUser = (): void => {
      rl.question(chalk.green('You: '), async (userInput) => {
        const trimmed = userInput.trim();
        
        if (trimmed.toLowerCase() === 'exit' || trimmed.toLowerCase() === 'quit') {
          console.log(chalk.dim('\nGoodbye!'));
          rl.close();
          process.exit(0);
        }

        if (!trimmed) {
          promptUser();
          return;
        }

        process.stdout.write(chalk.cyan('\nAgent: '));
        
        try {
          await client.sendMessage(trimmed, (chunk) => {
            process.stdout.write(chunk);
          });
          console.log('\n');
          
          // Save session
          const sessionId = client.getSession();
          if (sessionId) {
            setConfig('sessionId', sessionId);
          }
        } catch (error) {
          console.error(chalk.red(`\nError: ${error instanceof Error ? error.message : error}\n`));
        }

        promptUser();
      });
    };

    rl.on('close', () => {
      console.log(chalk.dim('\nGoodbye!'));
      process.exit(0);
    });

    promptUser();
  });
