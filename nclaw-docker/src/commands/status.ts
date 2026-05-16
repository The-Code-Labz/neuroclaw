import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { getConfig, isConfigured } from '../config.js';
import { NClawClient } from '../client.js';

export const statusCommand = new Command('status')
  .description('Check connection to NeuroClaw server')
  .action(async () => {
    if (!isConfigured()) {
      console.error(chalk.red('Not configured. Run "nclaw-docker config init" first.'));
      process.exit(1);
    }

    const cfg = getConfig();
    const client = new NClawClient(cfg);

    const spinner = ora(`Connecting to ${cfg.serverUrl}...`).start();

    try {
      const status = await client.getStatus();
      spinner.succeed('Connected to NeuroClaw');
      
      console.log(`  Status: ${chalk.green(status.status)}`);
      if (status.version) {
        console.log(`  Version: ${status.version}`);
      }

      // List agents
      spinner.start('Fetching agents...');
      const agents = await client.listAgents();
      spinner.stop();

      console.log(`\n${chalk.bold('Agents')} (${agents.length}):`);
      for (const agent of agents) {
        const icon = agent.status === 'active' ? chalk.green('●') : chalk.gray('○');
        console.log(`  ${icon} ${agent.name} (${chalk.dim(agent.id.slice(0, 8))}) - ${agent.role}`);
      }
    } catch (error) {
      spinner.fail('Connection failed');
      console.error(chalk.red(`  ${error instanceof Error ? error.message : error}`));
      process.exit(1);
    }
  });
