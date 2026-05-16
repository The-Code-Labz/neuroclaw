import { Command } from 'commander';
import chalk from 'chalk';
import { getConfig, isConfigured } from '../config.js';
import { NClawClient } from '../client.js';

export const listCommand = new Command('list')
  .description('List available application templates')
  .action(async () => {
    if (!isConfigured()) {
      console.error(chalk.red('Not configured. Run "nclaw-docker config init" first.'));
      process.exit(1);
    }

    const cfg = getConfig();
    const client = new NClawClient(cfg);

    try {
      // Verify connection first
      await client.getStatus();

      const templates = await client.listTemplates();
      
      console.log(`\n${chalk.bold('Available Templates')} (${templates.length}):\n`);
      
      // Group by category based on tags
      const categories: Record<string, typeof templates> = {};
      
      for (const t of templates) {
        const category = t.tags[0] || 'other';
        if (!categories[category]) {
          categories[category] = [];
        }
        categories[category].push(t);
      }

      for (const [category, items] of Object.entries(categories).sort()) {
        console.log(chalk.cyan(`  ${category.toUpperCase()}`));
        for (const t of items) {
          const traefik = t.hasTraefik ? chalk.dim(' [traefik]') : '';
          console.log(`    ${chalk.bold(t.name.padEnd(18))} ${t.description}${traefik}`);
        }
        console.log();
      }

      console.log(chalk.dim('Use "nclaw-docker deploy <app>" to generate deployment files.'));
    } catch (error) {
      console.error(chalk.red(`Error: ${error instanceof Error ? error.message : error}`));
      process.exit(1);
    }
  });
