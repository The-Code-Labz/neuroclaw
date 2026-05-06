import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';

type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface ParsedLogLine {
  t:   string;
  lvl: string;
  src: string;
  msg: string;
}

export const logEvents = new EventEmitter();
logEvents.setMaxListeners(50);

const COLORS: Record<LogLevel, string> = {
  info:  '\x1b[36m',  // cyan
  warn:  '\x1b[33m',  // yellow
  error: '\x1b[31m',  // red
  debug: '\x1b[90m',  // grey
};
const RESET = '\x1b[0m';

const LOG_DIR  = path.join(process.cwd(), 'logs');
const LOG_FILE = path.join(LOG_DIR, 'neuroclaw.log');

let logDirReady = false;
function ensureLogDir() {
  if (logDirReady) return;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    logDirReady = true;
  } catch { /* non-fatal */ }
}

function laTimestamp(): string {
  return new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour12: true });
}

function extractSrc(msg: string): string {
  const m = msg.match(/^([a-z][a-z0-9\-/]+):/i);
  return m ? m[1].slice(0, 18) : 'system';
}

function parseLine(line: string): ParsedLogLine {
  // Format: [2026-05-05 18:08:15] [INFO] task-monitor: message {...}
  const m = line.match(/^\[([^\]]+)\]\s+\[([A-Z]+)\]\s+(.*)$/);
  if (!m) return { t: '—', lvl: 'INFO', src: 'system', msg: line };
  const [, t, lvl, rest] = m;
  return { t: t.trim(), lvl, src: extractSrc(rest), msg: rest };
}

function log(level: LogLevel, message: string, data?: unknown): void {
  const t       = laTimestamp();
  const dataStr = data !== undefined ? ' ' + JSON.stringify(data) : '';
  const plain   = `[${t}] [${level.toUpperCase()}] ${message}${dataStr}`;

  const isError = level === 'error' || level === 'warn';
  const stream  = isError ? process.stderr : process.stdout;
  const isTTY   = stream.isTTY ?? false;
  if (isTTY) {
    stream.write(`${COLORS[level]}${plain}${RESET}\n`);
  } else {
    stream.write(plain + '\n');
  }

  ensureLogDir();
  if (logDirReady) {
    try { fs.appendFileSync(LOG_FILE, plain + '\n'); } catch { /* non-fatal */ }
  }

  try {
    logEvents.emit('line', {
      t,
      lvl: level.toUpperCase(),
      src: extractSrc(message),
      msg: message + dataStr,
    } satisfies ParsedLogLine);
  } catch { /* never crash on emit */ }
}

export function readRecentLogLines(n: number): ParsedLogLine[] {
  try {
    if (!fs.existsSync(LOG_FILE)) return [];
    const content = fs.readFileSync(LOG_FILE, 'utf8');
    const lines   = content.split('\n').filter(Boolean);
    return lines.slice(-n).map(parseLine);
  } catch {
    return [];
  }
}

export const logger = {
  info:  (msg: string, data?: unknown) => log('info',  msg, data),
  warn:  (msg: string, data?: unknown) => log('warn',  msg, data),
  error: (msg: string, data?: unknown) => log('error', msg, data),
  debug: (msg: string, data?: unknown) => log('debug', msg, data),

  /** Return the path of the active log file. */
  logFilePath: () => LOG_FILE,
};
