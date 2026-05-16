import { input, select, confirm } from '@inquirer/prompts';
import chalk from 'chalk';

// Variables that should NOT be collected (secrets)
const SECRET_PATTERNS = [
  /password/i,
  /secret/i,
  /token/i,
  /api[_-]?key/i,
  /private[_-]?key/i,
  /credential/i,
  /auth/i,
  /jwt/i,
  /bearer/i,
  /access[_-]?key/i,
  /client[_-]?secret/i,
  /encryption[_-]?key/i,
  /signing[_-]?key/i,
  /cert/i,
  /ssl/i,
  /tls[_-]?key/i,
];

// Common deployment variables with their defaults and descriptions
export interface DeployVariable {
  name: string;
  description: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  default?: string | number | boolean;
  options?: string[];  // For select type
  category: 'general' | 'network' | 'traefik' | 'storage' | 'resources';
}

export const COMMON_VARIABLES: DeployVariable[] = [
  // General
  {
    name: 'service_name',
    description: 'Name for the service/container',
    type: 'string',
    category: 'general',
  },
  {
    name: 'container_timezone',
    description: 'Timezone for the container',
    type: 'string',
    default: 'UTC',
    category: 'general',
  },
  {
    name: 'restart_policy',
    description: 'Container restart policy',
    type: 'select',
    options: ['unless-stopped', 'always', 'on-failure', 'no'],
    default: 'unless-stopped',
    category: 'general',
  },
  {
    name: 'image_tag',
    description: 'Docker image tag/version',
    type: 'string',
    default: 'latest',
    category: 'general',
  },
  {
    name: 'pull_policy',
    description: 'Image pull policy',
    type: 'select',
    options: ['always', 'missing', 'never'],
    default: 'missing',
    category: 'general',
  },

  // Network
  {
    name: 'network_mode',
    description: 'Docker network mode',
    type: 'select',
    options: ['bridge', 'host', 'none', 'custom'],
    default: 'bridge',
    category: 'network',
  },
  {
    name: 'network_name',
    description: 'Custom network name (if using custom mode)',
    type: 'string',
    category: 'network',
  },
  {
    name: 'expose_ports',
    description: 'Expose ports to host',
    type: 'boolean',
    default: true,
    category: 'network',
  },
  {
    name: 'host_port',
    description: 'Host port to map to',
    type: 'number',
    category: 'network',
  },

  // Traefik
  {
    name: 'traefik_enabled',
    description: 'Enable Traefik reverse proxy',
    type: 'boolean',
    default: false,
    category: 'traefik',
  },
  {
    name: 'traefik_network',
    description: 'Traefik network name',
    type: 'string',
    default: 'traefik',
    category: 'traefik',
  },
  {
    name: 'traefik_domain',
    description: 'Domain for Traefik routing (e.g., example.com)',
    type: 'string',
    category: 'traefik',
  },
  {
    name: 'traefik_subdomain',
    description: 'Subdomain for Traefik routing',
    type: 'string',
    category: 'traefik',
  },
  {
    name: 'traefik_tls_enabled',
    description: 'Enable TLS/HTTPS',
    type: 'boolean',
    default: true,
    category: 'traefik',
  },
  {
    name: 'traefik_certresolver',
    description: 'Certificate resolver name',
    type: 'string',
    default: 'letsencrypt',
    category: 'traefik',
  },
  {
    name: 'traefik_entrypoint',
    description: 'Traefik entrypoint',
    type: 'select',
    options: ['web', 'websecure', 'both'],
    default: 'websecure',
    category: 'traefik',
  },

  // Storage
  {
    name: 'volume_mode',
    description: 'Volume storage mode',
    type: 'select',
    options: ['local', 'named', 'bind', 'nfs'],
    default: 'named',
    category: 'storage',
  },
  {
    name: 'volume_path',
    description: 'Host path for bind mounts',
    type: 'string',
    default: './data',
    category: 'storage',
  },
  {
    name: 'volume_driver',
    description: 'Volume driver',
    type: 'string',
    default: 'local',
    category: 'storage',
  },

  // Resources
  {
    name: 'memory_limit',
    description: 'Memory limit (e.g., 512m, 1g)',
    type: 'string',
    category: 'resources',
  },
  {
    name: 'cpu_limit',
    description: 'CPU limit (e.g., 0.5, 1, 2)',
    type: 'string',
    category: 'resources',
  },
];

export function isSecretVariable(name: string): boolean {
  return SECRET_PATTERNS.some(pattern => pattern.test(name));
}

export interface CollectedVariables {
  general: Record<string, string | number | boolean>;
  network: Record<string, string | number | boolean>;
  traefik: Record<string, string | number | boolean>;
  storage: Record<string, string | number | boolean>;
  resources: Record<string, string | number | boolean>;
  custom: Record<string, string>;
}

export async function collectVariables(
  appName: string,
  withTraefik: boolean
): Promise<CollectedVariables> {
  const collected: CollectedVariables = {
    general: {},
    network: {},
    traefik: {},
    storage: {},
    resources: {},
    custom: {},
  };

  console.log(chalk.bold('\nConfiguration for ' + chalk.cyan(appName) + '\n'));
  console.log(chalk.dim('Press Enter to accept defaults. Secrets will be placeholders in .env\n'));

  // General settings
  console.log(chalk.bold.underline('General Settings'));
  
  collected.general.service_name = await input({
    message: 'Service name:',
    default: appName,
  });

  collected.general.container_timezone = await input({
    message: 'Timezone:',
    default: 'UTC',
  });

  collected.general.restart_policy = await select({
    message: 'Restart policy:',
    choices: [
      { name: 'unless-stopped (Recommended)', value: 'unless-stopped' },
      { name: 'always', value: 'always' },
      { name: 'on-failure', value: 'on-failure' },
      { name: 'no', value: 'no' },
    ],
    default: 'unless-stopped',
  });

  collected.general.image_tag = await input({
    message: 'Image tag/version:',
    default: 'latest',
  });

  collected.general.pull_policy = await select({
    message: 'Pull policy:',
    choices: [
      { name: 'missing (pull if not present)', value: 'missing' },
      { name: 'always', value: 'always' },
      { name: 'never', value: 'never' },
    ],
    default: 'missing',
  });

  // Network settings
  console.log(chalk.bold.underline('\nNetwork Settings'));

  const exposePortsChoice = await confirm({
    message: 'Expose ports to host?',
    default: !withTraefik, // Don't expose if using Traefik
  });
  collected.network.expose_ports = exposePortsChoice;

  if (exposePortsChoice) {
    const portInput = await input({
      message: 'Host port (leave empty for app default):',
      default: '',
    });
    if (portInput) {
      collected.network.host_port = parseInt(portInput, 10);
    }
  }

  const useCustomNetwork = await confirm({
    message: 'Use custom Docker network?',
    default: withTraefik,
  });

  if (useCustomNetwork) {
    collected.network.network_name = await input({
      message: 'Network name:',
      default: withTraefik ? 'traefik' : 'app-network',
    });
  }

  // Traefik settings (if enabled)
  if (withTraefik) {
    console.log(chalk.bold.underline('\nTraefik Settings'));
    
    collected.traefik.traefik_enabled = true;

    collected.traefik.traefik_network = await input({
      message: 'Traefik network name:',
      default: 'traefik',
    });

    collected.traefik.traefik_domain = await input({
      message: 'Domain (e.g., example.com):',
      validate: (val) => val.length > 0 || 'Domain is required for Traefik',
    });

    collected.traefik.traefik_subdomain = await input({
      message: 'Subdomain:',
      default: appName,
    });

    collected.traefik.traefik_tls_enabled = await confirm({
      message: 'Enable TLS/HTTPS?',
      default: true,
    });

    if (collected.traefik.traefik_tls_enabled) {
      collected.traefik.traefik_certresolver = await input({
        message: 'Certificate resolver name:',
        default: 'letsencrypt',
      });
    }

    collected.traefik.traefik_entrypoint = await select({
      message: 'Entrypoint:',
      choices: [
        { name: 'websecure (HTTPS only)', value: 'websecure' },
        { name: 'web (HTTP only)', value: 'web' },
        { name: 'both (HTTP + HTTPS)', value: 'both' },
      ],
      default: 'websecure',
    });
  }

  // Storage settings
  console.log(chalk.bold.underline('\nStorage Settings'));

  collected.storage.volume_mode = await select({
    message: 'Volume mode:',
    choices: [
      { name: 'named (Docker managed volumes)', value: 'named' },
      { name: 'bind (host directory)', value: 'bind' },
      { name: 'local (anonymous)', value: 'local' },
    ],
    default: 'named',
  });

  if (collected.storage.volume_mode === 'bind') {
    collected.storage.volume_path = await input({
      message: 'Host path for data:',
      default: `./data/${appName}`,
    });
  }

  // Resource limits (optional)
  console.log(chalk.bold.underline('\nResource Limits (optional)'));

  const setLimits = await confirm({
    message: 'Set resource limits?',
    default: false,
  });

  if (setLimits) {
    const memLimit = await input({
      message: 'Memory limit (e.g., 512m, 1g):',
      default: '',
    });
    if (memLimit) {
      collected.resources.memory_limit = memLimit;
    }

    const cpuLimit = await input({
      message: 'CPU limit (e.g., 0.5, 1):',
      default: '',
    });
    if (cpuLimit) {
      collected.resources.cpu_limit = cpuLimit;
    }
  }

  return collected;
}

export function formatVariablesForPrompt(vars: CollectedVariables): string {
  const lines: string[] = [];

  const addSection = (title: string, data: Record<string, string | number | boolean>) => {
    const entries = Object.entries(data).filter(([_, v]) => v !== '' && v !== undefined);
    if (entries.length > 0) {
      lines.push(`\n${title}:`);
      for (const [key, value] of entries) {
        lines.push(`  ${key}: ${value}`);
      }
    }
  };

  addSection('General', vars.general);
  addSection('Network', vars.network);
  addSection('Traefik', vars.traefik);
  addSection('Storage', vars.storage);
  addSection('Resources', vars.resources);

  return lines.join('\n');
}
