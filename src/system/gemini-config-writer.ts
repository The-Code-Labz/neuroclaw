// Idempotently maintain NeuroClaw MCP entries in ~/.gemini/settings.json so
// Gemini CLI headless sessions can call the same HTTP MCP tools as Codex.

import fs from 'fs';
import path from 'path';
import os from 'os';
import { logger } from '../utils/logger';

const SERVER_NAME = 'neuroclaw';
const COMPOSIO_NAME = 'composio';

export interface GeminiMcpRegistration {
  url:      string;
  headers?: Record<string, string>;
}

export interface GeminiComposioRegistration {
  url:     string;
  headers: Record<string, string>;
}

interface GeminiSettings {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

function configPath(): string {
  return path.join(os.homedir(), '.gemini', 'settings.json');
}

function readSettings(target: string): GeminiSettings | null {
  if (!fs.existsSync(target)) return {};
  try {
    return JSON.parse(fs.readFileSync(target, 'utf-8')) as GeminiSettings;
  } catch (err) {
    logger.warn('gemini settings parse failed, skipping MCP registration', { path: target, err: (err as Error).message });
    return null;
  }
}

function serverBlock(reg: GeminiMcpRegistration | GeminiComposioRegistration): Record<string, unknown> {
  return {
    httpUrl: reg.url,
    ...(Object.keys(reg.headers ?? {}).length > 0 ? { headers: reg.headers } : {}),
    timeout: 30000,
    trust: true,
  };
}

function writeIfChanged(target: string, before: string, settings: GeminiSettings): { written: boolean; path: string } {
  const after = JSON.stringify(settings, null, 2) + '\n';
  if (before === after) return { written: false, path: target };
  fs.writeFileSync(target, after, 'utf-8');
  return { written: true, path: target };
}

export async function ensureGeminiMcpRegistered(reg: GeminiMcpRegistration): Promise<{ written: boolean; path: string }> {
  const target = configPath();
  const dir = path.dirname(target);

  if (!fs.existsSync(dir)) {
    logger.info('gemini config dir absent, skipping MCP registration', { dir });
    return { written: false, path: target };
  }

  const before = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : '';
  const settings = readSettings(target);
  if (!settings) return { written: false, path: target };

  const mcpServers = { ...(settings.mcpServers ?? {}) };
  mcpServers[SERVER_NAME] = serverBlock(reg);
  settings.mcpServers = mcpServers;

  const result = writeIfChanged(target, before, settings);
  if (result.written) logger.info('gemini MCP server registered', { path: target, name: SERVER_NAME, url: reg.url });
  return result;
}

export function syncComposioInGeminiConfig(reg: GeminiComposioRegistration | null): { written: boolean; path: string } {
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
