import { Command } from 'commander';
import { select, confirm } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import * as fs from 'fs';
import * as path from 'path';
import { getConfig, isConfigured } from '../config.js';
import { NClawClient, Template } from '../client.js';
import { collectVariables, formatVariablesForPrompt, CollectedVariables } from '../variables.js';

export const deployCommand = new Command('deploy')
  .description('Generate Docker Compose deployment files')
  .argument('[app]', 'Application name (interactive if not specified)')
  .option('-o, --output <dir>', 'Output directory (default: ./<app-name>)')
  .option('-t, --traefik', 'Include Traefik labels', false)
  .option('-i, --interactive', 'Force interactive template selection', false)
  .option('-g, --guided', 'Guided mode: prompt for all configuration variables', false)
  .option('-q, --quick', 'Quick mode: use defaults, minimal prompts', false)
  .action(async (app: string | undefined, options) => {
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

    // Get app name
    let appName = app;
    if (!appName || options.interactive) {
      const templates = await client.listTemplates();
      appName = await selectTemplate(templates);
    }

    // Determine if we should use guided mode
    let useGuided = options.guided;
    if (!options.quick && !options.guided && !app) {
      // If no flags and interactive selection, ask about guided mode
      useGuided = await confirm({
        message: 'Use guided mode to configure variables?',
        default: true,
      });
    }

    // Check for Traefik
    let withTraefik = options.traefik;
    if (!options.quick && !options.traefik && useGuided) {
      withTraefik = await confirm({
        message: 'Include Traefik reverse proxy labels?',
        default: false,
      });
    }

    // Collect variables in guided mode
    let collectedVars: CollectedVariables | null = null;
    if (useGuided) {
      collectedVars = await collectVariables(appName, withTraefik);
    }

    // Determine output directory
    const outputDir = options.output || `./${appName}`;
    
    // Confirm overwrite if exists
    if (fs.existsSync(outputDir)) {
      const overwrite = await confirm({
        message: `Directory ${outputDir} exists. Overwrite?`,
        default: false,
      });
      if (!overwrite) {
        console.log('Aborted.');
        process.exit(0);
      }
    }

    // Create output directory
    fs.mkdirSync(outputDir, { recursive: true });

    console.log();
    console.log(chalk.bold('Generating deployment for:'), chalk.cyan(appName));
    console.log(chalk.dim(`Output: ${outputDir}`));
    console.log(chalk.dim(`Traefik: ${withTraefik ? 'yes' : 'no'}`));
    console.log(chalk.dim(`Mode: ${useGuided ? 'guided' : 'quick'}`));
    console.log();

    // Build prompt
    const prompt = buildDeployPrompt(appName, withTraefik, cfg.boilerplatesRepo, collectedVars);

    // Stream response from agent
    let fullResponse = '';
    process.stdout.write(chalk.dim('Agent: '));
    
    try {
      await client.sendMessage(prompt, (chunk) => {
        process.stdout.write(chunk);
        fullResponse += chunk;
      });
      console.log('\n');
    } catch (error) {
      console.error(chalk.red(`\nAgent error: ${error instanceof Error ? error.message : error}`));
      process.exit(1);
    }

    // Extract and save files
    const files = extractFiles(fullResponse);
    
    if (Object.keys(files).length === 0) {
      console.log(chalk.yellow('No file markers found in response. Saving full response as output.txt'));
      fs.writeFileSync(path.join(outputDir, 'output.txt'), fullResponse);
    } else {
      console.log(chalk.bold(`Extracting ${Object.keys(files).length} files...`));
      
      for (const [filename, content] of Object.entries(files)) {
        const filePath = path.join(outputDir, filename);
        const dir = path.dirname(filePath);
        
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        
        fs.writeFileSync(filePath, content);
        console.log(chalk.green(`  ✓ ${filename}`));
      }
    }

    console.log();
    console.log(chalk.green.bold(`Deployment files generated in ${outputDir}/`));
    console.log(chalk.dim('Check README.md for deployment instructions.'));
    
    // Show secrets reminder
    console.log();
    console.log(chalk.yellow('Remember to update secrets in .env:'));
    console.log(chalk.dim('  - Passwords, API keys, tokens'));
    console.log(chalk.dim('  - Any values marked as YOUR_*_HERE'));
  });

async function selectTemplate(templates: Template[]): Promise<string> {
  const choices = templates.map((t) => ({
    name: `${t.name.padEnd(18)} ${t.description}`,
    value: t.name,
  }));

  return select({
    message: 'Select an application to deploy:',
    choices,
    pageSize: 15,
  });
}

function buildDeployPrompt(
  appName: string, 
  traefik: boolean, 
  repoUrl: string,
  vars: CollectedVariables | null
): string {
  const traefikNote = traefik 
    ? ' Include Traefik labels for reverse proxy integration with HTTPS support.'
    : '';

  let configSection = '';
  if (vars) {
    configSection = `

Use these specific configuration values:
${formatVariablesForPrompt(vars)}

Apply these settings to the generated files.`;
  }

  return `Generate a complete Docker Compose deployment for ${appName}.${traefikNote}
${configSection}

Please create the following files:
1. docker-compose.yml - The main compose file with all services configured
2. .env.example - Template for environment variables with:
   - All configurable values
   - SECRET values as placeholders (e.g., YOUR_PASSWORD_HERE, YOUR_API_KEY_HERE)
   - Comments explaining each variable
3. README.md - Deployment guide including:
   - Prerequisites
   - Quick start steps
   - Environment variables explanation:
     - Which are REQUIRED (especially secrets that must be changed)
     - Which are optional with their defaults
     - What each variable does
   - Common operations (start, stop, logs, update)
   - Backup instructions if applicable

Use the templates repository at ${repoUrl} as reference for best practices.

IMPORTANT RULES:
- For ALL secrets (passwords, API keys, tokens, private keys, etc.), use placeholder values like:
  - YOUR_PASSWORD_HERE
  - YOUR_API_KEY_HERE  
  - YOUR_SECRET_HERE
  - CHANGE_ME_SECURE_PASSWORD
- Document ALL secrets clearly in the README as REQUIRED to change
- Never generate actual passwords or secrets

Output each file with clear markers:
===FILE: filename.ext===
<file content here>
===END FILE===

Start generating the files now.`;
}

function extractFiles(response: string): Record<string, string> {
  const files: Record<string, string> = {};

  // Pattern 1: ===FILE: name=== ... ===END FILE===
  const fileMarkerRegex = /===FILE:\s*([^\s=]+)\s*===\s*\n([\s\S]*?)\n===END FILE===/g;
  let match;
  
  while ((match = fileMarkerRegex.exec(response)) !== null) {
    const filename = match[1].trim();
    const content = match[2].trim();
    files[filename] = content;
  }

  // Pattern 2: Look for markdown code blocks with filenames
  const codeBlockRegex = /```(?:yaml|yml|dockerfile|toml|json|bash|sh|env|markdown|md)?\s+([\w./-]+)\s*\n([\s\S]*?)```/g;
  
  while ((match = codeBlockRegex.exec(response)) !== null) {
    const filename = match[1].trim();
    const content = match[2].trim();
    if (!files[filename]) {
      files[filename] = content;
    }
  }

  // Pattern 3: **filename.ext** or ### filename.ext followed by code block
  const headerCodeRegex = /(?:\*\*|###\s*)([\w./-]+)(?:\*\*)?:?\s*\n```(?:[a-z]*)\n([\s\S]*?)```/g;
  
  while ((match = headerCodeRegex.exec(response)) !== null) {
    const filename = match[1].trim();
    const content = match[2].trim();
    if (!files[filename]) {
      files[filename] = content;
    }
  }

  return files;
}
