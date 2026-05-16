import Conf from 'conf';

export interface NClawConfig {
  serverUrl: string;
  token: string;
  defaultAgent?: string;
  boilerplatesRepo: string;
  sessionId?: string;
}

const defaults: NClawConfig = {
  serverUrl: 'http://localhost:3141',
  token: '',
  boilerplatesRepo: 'https://github.com/The-Code-Labz/templates',
};

const config = new Conf<NClawConfig>({
  projectName: 'nclaw-docker',
  defaults,
});

export function getConfig(): NClawConfig {
  return {
    serverUrl: process.env.NCLAW_SERVER || config.get('serverUrl'),
    token: process.env.NCLAW_TOKEN || config.get('token'),
    defaultAgent: process.env.NCLAW_AGENT || config.get('defaultAgent'),
    boilerplatesRepo: process.env.NCLAW_BOILERPLATES || config.get('boilerplatesRepo'),
    sessionId: config.get('sessionId'),
  };
}

export function setConfig(key: keyof NClawConfig, value: string): void {
  config.set(key, value);
}

export function getConfigPath(): string {
  return config.path;
}

export function isConfigured(): boolean {
  const cfg = getConfig();
  return Boolean(cfg.serverUrl && cfg.token);
}
