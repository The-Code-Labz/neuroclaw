// Idempotently maintain NeuroClaw MCP entries in ~/.kimi/settings.json so
// Kimi CLI sessions can call the same HTTP MCP tools as Codex.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { logger } from '../utils/logger';

const SERVER_NAME = 'neuroclaw';
const COMPOSIO_NAME = 'composio';

export interface KimiMcpRegistration {
  url:      string;
  headers?: Record<string, string>;
}

export interface KimiComposioRegistration {
  url:     string;
  headers: Record<string, string>;
}

interface KimiSettings {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

function configPath(): string {
  return path.join(os.homedir(), '.kimi', 'settings.json');
}

function readSettings(target: string): KimiSettings | null {
  if (!fs.existsSync(target)) return {};
  try {
    return JSON.parse(fs.readFileSync(target, 'utf-8')) as KimiSettings;
  } catch (err) {
    logger.warn('kimi settings parse failed, skipping MCP registration', { path: target, err: (err as Error).message });
    return null;
  }
}

function serverBlock(reg: KimiMcpRegistration | KimiComposioRegistration): Record<string, unknown> {
  return {
    httpUrl: reg.url,
    ...(Object.keys(reg.headers ?? {}).length > 0 ? { headers: reg.headers } : {}),
    timeout: 30000,
    trust: true,
  };
}

function writeIfChanged(target: string, before: string, settings: KimiSettings): { written: boolean; path: string } {
  const after = JSON.stringify(settings, null, 2) + '\n';
  if (before === after) return { written: false, path: target };
  fs.writeFileSync(target, after, 'utf-8');
  return { written: true, path: target };
}

export async function ensureKimiMcpRegistered(reg: KimiMcpRegistration): Promise<{ written: boolean; path: string }> {
  const target = configPath();
  const dir = path.dirname(target);

  if (!fs.existsSync(dir)) {
    logger.info('kimi config dir absent, skipping MCP registration', { dir });
    return { written: false, path: target };
  }

  const before = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : '';
  const settings = readSettings(target);
  if (!settings) return { written: false, path: target };

  const mcpServers = { ...(settings.mcpServers ?? {}) };
  mcpServers[SERVER_NAME] = serverBlock(reg);
  settings.mcpServers = mcpServers;

  const result = writeIfChanged(target, before, settings);
  if (result.written) logger.info('kimi MCP server registered', { path: target, name: SERVER_NAME, url: reg.url });
  return result;
}

export function syncComposioInKimiConfig(reg: KimiComposioRegistration | null): { written: boolean; path: string } {
  const target = configPath();
  const dir = path.dirname(target);

  if (!fs.existsSync(dir)) return { written: false, path: target };

  const before = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : '';
  const settings = readSettings(target);
  if (!settings) return { written: false, path: target };

  const mcpServers = { ...(settings.mcpServers ?? {}) };
  if (reg) {
    mcpServers[COMPOSIO_NAME] = serverBlock(reg);
  } else {
    delete mcpServers[COMPOSIO_NAME];
  }
  settings.mcpServers = mcpServers;

  return writeIfChanged(target, before, settings);
}
