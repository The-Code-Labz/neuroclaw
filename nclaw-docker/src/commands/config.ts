import { Command } from 'commander';
import { input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import { getConfig, setConfig, getConfigPath } from '../config.js';
import { NClawClient } from '../client.js';

export const configCommand = new Command('config')
  .description('Manage CLI configuration');

configCommand
  .command('set <key> <value>')
  .description('Set a configuration value')
  .action((key: string, value: string) => {
    const validKeys = ['serverUrl', 'token', 'defaultAgent', 'templatesRepo'];
    if (!validKeys.includes(key)) {
      console.error(chalk.red(`Unknown config key: ${key}`));
      console.log(`Valid keys: ${validKeys.join(', ')}`);
      process.exit(1);
    }
    
    setConfig(key as keyof ReturnType<typeof getConfig>, value);
    console.log(chalk.green(`Set ${key} = ${key === 'token' ? maskToken(value) : value}`));
  });

configCommand
  .command('show')
  .description('Show current configuration')
  .action(() => {
    const cfg = getConfig();
    console.log(`Server URL:    ${cfg.serverUrl}`);
    console.log(`Token:         ${maskToken(cfg.token)}`);
    console.log(`Default Agent: ${cfg.defaultAgent || '(not set)'}`);
    console.log(`Templates:     ${cfg.boilerplatesRepo}`);
    console.log(`Config File:   ${getConfigPath()}`);
  });

configCommand
  .command('init')
  .description('Initialize configuration interactively')
  .action(async () => {
    console.log(chalk.bold('\nNeuroClaw Docker CLI Configuration\n'));

    const serverUrl = await input({
      message: 'NeuroClaw server URL:',
      default: 'http://localhost:3141',
    });

    const token = await input({
      message: 'Dashboard token:',
      validate: (val) => val.length > 0 || 'Token is required',
    });

    setConfig('serverUrl', serverUrl);
    setConfig('token', token);

    // Try to fetch agents for selection
    const spinner = ora('Connecting to server...').start();
    try {
      const client = new NClawClient({ serverUrl, token, boilerplatesRepo: '' });
      const agents = await client.listAgents();
      spinner.stop();

      if (agents.length > 0) {
        const activeAgents = agents.filter(a => a.status === 'active');
        
        if (activeAgents.length > 0) {
          console.log();
          const agentChoice = await select({
            message: 'Select default agent for deployments:',
            choices: [
              { name: '(Auto - let orchestrator decide)', value: '' },
              ...activeAgents.map(a => ({
                name: `${a.name} (${a.role}) - ${a.description || 'No description'}`,
                value: a.id,
              })),
            ],
          });

          if (agentChoice) {
            setConfig('defaultAgent', agentChoice);
            const selected = activeAgents.find(a => a.id === agentChoice);
            console.log(chalk.dim(`Selected: ${selected?.name}`));
          }
        }
      }
    } catch (error) {
      spinner.stop();
      console.log(chalk.yellow('\nCould not fetch agents. You can set one later with:'));
      console.log(chalk.dim('  nclaw-docker config set defaultAgent <agent-id>'));
    }

    console.log(chalk.green(`\nConfiguration saved to ${getConfigPath()}`));
    console.log('\nNext steps:');
    console.log('  1. nclaw-docker status    # Verify connection');
    console.log('  2. nclaw-docker list      # View available templates');
    console.log('  3. nclaw-docker deploy    # Deploy an application');
  });

configCommand
  .command('agent')
  .description('Select default agent interactively')
  .action(async () => {
    const cfg = getConfig();
    
    if (!cfg.serverUrl || !cfg.token) {
      console.error(chalk.red('Not configured. Run "nclaw-docker config init" first.'));
      process.exit(1);
    }

    const spinner = ora('Fetching agents...').start();
    try {
      const client = new NClawClient(cfg);
      const agents = await client.listAgents();
      spinner.stop();

      const activeAgents = agents.filter(a => a.status === 'active');
      
      if (activeAgents.length === 0) {
        console.log(chalk.yellow('No active agents found.'));
        return;
      }

      const currentAgent = cfg.defaultAgent;
      const currentName = activeAgents.find(a => a.id === currentAgent)?.name;
      
      if (currentName) {
        console.log(chalk.dim(`Current agent: ${currentName}\n`));
      }

      const agentChoice = await select({
        message: 'Select default agent:',
        choices: [
          { name: '(Auto - let orchestrator decide)', value: '' },
          ...activeAgents.map(a => ({
            name: `${a.name} (${a.role})${a.id === currentAgent ? ' [current]' : ''}`,
            value: a.id,
            description: a.description || undefined,
          })),
        ],
      });

      setConfig('defaultAgent', agentChoice);
      
      if (agentChoice) {
        const selected = activeAgents.find(a => a.id === agentChoice);
        console.log(chalk.green(`\nDefault agent set to: ${selected?.name}`));
      } else {
        console.log(chalk.green('\nDefault agent cleared (auto mode).'));
      }
    } catch (error) {
      spinner.fail('Failed to fetch agents');
      console.error(chalk.red(`  ${error instanceof Error ? error.message : error}`));
      process.exit(1);
    }
  });

function maskToken(token: string): string {
  if (!token) return '(not set)';
  if (token.length <= 8) return '***';
  return token.slice(0, 4) + '...' + token.slice(-4);
}
