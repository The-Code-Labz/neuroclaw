import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import type { HttpBindings } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { config } from '../config';
import { logger } from '../utils/logger';
import { getDashboardHTML } from './html';
import { registerApiRoutes } from './routes';
import { handleMcpRequest } from './mcp-route';
import { ensureCodexMcpRegistered } from '../system/codex-config-writer';
import { ensureGeminiMcpRegistered } from '../system/gemini-config-writer';
import { syncSkillExports } from '../skills/exporters';
import { startDiscordBotManager } from '../integrations/discord-bot';
import { startConfigWatcher } from '../system/config-watcher';
import { startCleanupScheduler } from '../system/cleanup';
import { startCatalogRefresh } from '../system/model-catalog';
import { seedDefaultAreas } from '../db';
import { startDreamScheduler } from '../memory/dream-cycle';
import { startHeartbeatScheduler } from '../system/heartbeat';
import { startSentinel } from '../system/sentinel';
import { startCronScheduler } from '../system/cron-scheduler';
import { probeAll as probeMcpServers } from '../mcp/mcp-registry';

// TODO [Discord bot]: Replace or augment this server with a Discord.js client
// TODO [MCP bridge]: Mount an MCP server alongside Hono for IDE tool integration
// TODO [LiveKit]: Initialise a LiveKit room server connection here

const app = new Hono<{ Bindings: HttpBindings }>();

// Public PWA assets — no auth required
app.get('/manifest.json', (c) => {
  return c.json({
    name: 'NeuroClaw',
    short_name: 'NeuroClaw',
    description: 'AI Command OS',
    start_url: '/dashboard',
    scope: '/',
    display: 'standalone',
    background_color: '#0d1117',
    theme_color: '#58a6ff',
    icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
  });
});

const NEUROCLAW_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <defs>
    <linearGradient id="cg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#00e0ff"/>
      <stop offset="55%" stop-color="#4da8ff"/>
      <stop offset="100%" stop-color="#a855f7"/>
    </linearGradient>
    <radialGradient id="bg" cx="50%" cy="40%" r="65%">
      <stop offset="0%" stop-color="#0a1a2e"/>
      <stop offset="100%" stop-color="#050a12"/>
    </radialGradient>
    <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur in="SourceGraphic" stdDeviation="2.8" result="blur"/>
      <feColorMatrix in="blur" type="matrix"
        values="0 0 0 0 0
                0 0.72 0.95 0 0
                0 0 1 0 0
                0 0 0 1.6 0" result="coloredBlur"/>
      <feMerge>
        <feMergeNode in="coloredBlur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <filter id="dotglow" x="-100%" y="-100%" width="300%" height="300%">
      <feGaussianBlur in="SourceGraphic" stdDeviation="1.8" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
  </defs>
  <!-- Background -->
  <rect width="100" height="100" rx="20" fill="url(#bg)"/>
  <!-- Subtle cyan border -->
  <rect x="1.5" y="1.5" width="97" height="97" rx="19" fill="none" stroke="#00b7ff" stroke-width="1" opacity="0.22"/>
  <!-- Three claw slashes -->
  <g filter="url(#glow)" fill="none" stroke="url(#cg)" stroke-linecap="round" stroke-width="7.5">
    <line x1="24" y1="21" x2="32" y2="81"/>
    <line x1="44.5" y1="18" x2="52.5" y2="82"/>
    <line x1="65" y1="21" x2="72" y2="81"/>
  </g>
  <!-- Terminal node dots — top of each slash -->
  <g filter="url(#dotglow)">
    <circle cx="24" cy="21" r="4.5" fill="#00e0ff"/>
    <circle cx="44.5" cy="18" r="4.5" fill="#00e0ff"/>
    <circle cx="65" cy="21" r="4.5" fill="#00e0ff"/>
  </g>
  <!-- Tiny connecting bar at top for the "claw" silhouette -->
  <line x1="24" y1="21" x2="65" y2="21" stroke="#00b7ff" stroke-width="1.2" opacity="0.35" stroke-linecap="round"/>
</svg>`;

app.get('/favicon.svg', (c) => {
  c.header('Content-Type', 'image/svg+xml');
  c.header('Cache-Control', 'public, max-age=86400');
  return c.body(NEUROCLAW_SVG);
});

app.get('/icon.svg', (c) => {
  c.header('Content-Type', 'image/svg+xml');
  c.header('Cache-Control', 'public, max-age=86400');
  return c.body(NEUROCLAW_SVG);
});

app.get('/sw.js', (c) => {
  c.header('Content-Type', 'application/javascript; charset=utf-8');
  c.header('Cache-Control', 'no-cache');
  return c.body(`const CACHE='neuroclaw-v1';const SHELL=['/manifest.json','/icon.svg','/favicon.svg'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL)));self.skipWaiting();});
self.addEventListener('activate',e=>{e.waitUntil(Promise.all([clients.claim(),caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k))))]));});
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(u.pathname.startsWith('/api/')||u.origin!==location.origin||u.pathname.endsWith('.jsx'))return;e.respondWith(caches.match(e.request).then(r=>r||fetch(e.request).catch(()=>new Response('',{status:503}))));});`);
});

// Token guard for /dashboard — accepts ?token query OR persistent cookie
app.use('/dashboard', async (c, next) => {
  const cookie = c.req.header('cookie') ?? '';
  const cookieToken = /(?:^|;\s*)dashboard-token=([^;]+)/.exec(cookie)?.[1];
  const token = c.req.query('token') ?? cookieToken ?? '';
  if (token !== config.dashboard.token) {
    return c.text('Unauthorized — append ?token=<your-token> to the URL', 401);
  }
  await next();
});

app.get('/dashboard', (c) => {
  // Set a long-lived cookie so PWA launches and cookie-only clients stay auth'd
  c.header('Set-Cookie', `dashboard-token=${config.dashboard.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`);
  return c.html(getDashboardHTML());
});

// ── v2 dashboard (design-driven, React + Babel via CDN) ──────────────────
// Token-guard accepts ?token query, x-dashboard-token header, OR a
// dashboard-token cookie set when the HTML is served. The cookie keeps
// script-tag fetches (relative .jsx imports) authenticated automatically.
const v2Guard = async (c: import('hono').Context, next: () => Promise<void>) => {
  const cookie = c.req.header('cookie') ?? '';
  const cookieToken = /(?:^|;\s*)dashboard-token=([^;]+)/.exec(cookie)?.[1];
  const token = c.req.query('token') ?? c.req.header('x-dashboard-token') ?? cookieToken ?? '';
  if (token !== config.dashboard.token) {
    return c.text('Unauthorized — append ?token=<your-token> to the URL', 401);
  }
  await next();
};
app.use('/dashboard-v2',   v2Guard);
app.use('/dashboard-v2/*', v2Guard);

const V2_ROOT = path.resolve(process.cwd(), 'src/dashboard/v2');

app.get('/dashboard-v2', (c) => {
  try {
    let html = fs.readFileSync(path.join(V2_ROOT, 'NeuroClaw.html'), 'utf-8');
    // Inject <base> so relative script srcs (src/icons.jsx, etc) resolve under /dashboard-v2/.
    html = html.replace('<head>', '<head>\n<base href="/dashboard-v2/">');
    // Set a session cookie so the .jsx fetches authenticate without ?token in the script tags.
    c.header('Set-Cookie', `dashboard-token=${config.dashboard.token}; Path=/; HttpOnly; SameSite=Strict`);
    return c.html(html);
  } catch (err) {
    return c.text(`v2 not found: ${(err as Error).message}`, 500);
  }
});

// Static assets for v2 — JSX + uploads. rewriteRequestPath strips the
// /dashboard-v2 prefix so serveStatic resolves files relative to V2_ROOT.
// onFound runs after serveStatic resolves the file, so our headers stick.
app.use('/dashboard-v2/*', serveStatic({
  root: 'src/dashboard/v2',
  rewriteRequestPath: (p) => p.replace(/^\/dashboard-v2/, ''),
  onFound: (filepath, c) => {
    if (filepath.endsWith('.jsx')) {
      // Disable caching for JSX so browser always picks up our latest edits.
      c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
      c.header('Pragma',        'no-cache');
      c.header('Content-Type',  'application/javascript; charset=utf-8');
    }
  },
}));

// Serve uploaded agent avatars
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
fs.mkdirSync(path.join(UPLOADS_DIR, 'avatars'), { recursive: true });
app.get('/uploads/*', (c) => {
  const rel = c.req.path.replace(/^\/uploads\//, '');
  const abs = path.join(UPLOADS_DIR, rel);
  if (!abs.startsWith(UPLOADS_DIR) || !fs.existsSync(abs)) return c.notFound();
  const ext = path.extname(abs).toLowerCase();
  const mime: Record<string, string> = { '.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp' };
  c.header('Content-Type', mime[ext] ?? 'application/octet-stream');
  c.header('Cache-Control', 'public, max-age=3600');
  return c.body(fs.readFileSync(abs) as unknown as ReadableStream);
});

registerApiRoutes(app);

// Streamable-HTTP MCP endpoint for external runtimes (Codex/Gemini CLI, etc).
// Both POST (RPC requests) and GET (SSE response stream) are handled by the
// same transport on the same path.
app.all('/mcp', handleMcpRequest);

// Redirect root → dashboard
app.get('/', (c) => c.redirect(`/dashboard?token=${config.dashboard.token}`));

serve({ fetch: app.fetch, port: config.dashboard.port, hostname: '127.0.0.1' }, (info) => {
  logger.info(`Dashboard → http://localhost:${info.port}/dashboard?token=${config.dashboard.token}`);
  logger.info(`MCP HTTP  → http://localhost:${info.port}/mcp`);
  startConfigWatcher();
  startCleanupScheduler();
  startCatalogRefresh();
  seedDefaultAreas();
  startDreamScheduler();
  startHeartbeatScheduler();
  startSentinel();
  startCronScheduler();
  // Idempotently register our MCP server in ~/.codex/config.toml so Codex
  // sessions can discover NeuroClaw tools.
  ensureCodexMcpRegistered({ url: `http://127.0.0.1:${info.port}/mcp` })
    .catch((err: unknown) => logger.warn('codex MCP registration failed', { err: (err as Error).message }));
  ensureGeminiMcpRegistered({ url: `http://127.0.0.1:${info.port}/mcp` })
    .catch((err: unknown) => logger.warn('gemini MCP registration failed', { err: (err as Error).message }));
  syncSkillExports({ refresh: true })
    .catch((err: unknown) => logger.warn('skill export sync failed', { err: (err as Error).message }));
  // Multi-bot Discord manager — reads `discord_bots` table, spawns one
  // gateway client per enabled row, polls every 30s for adds/removes.
  startDiscordBotManager()
    .catch((err: unknown) => logger.warn('discord-bot manager failed to start', { err: (err as Error).message }));
  // MCP server registry — probe every enabled server once on boot, then
  // periodically refresh so the dashboard sees up-to-date status. Probe
  // failures are logged but never propagate.
  probeMcpServers(true).catch((err: unknown) => logger.warn('mcp registry initial probe failed', { err: (err as Error).message }));
  setInterval(() => {
    probeMcpServers(false).catch((err: unknown) => logger.warn('mcp registry probe tick failed', { err: (err as Error).message }));
  }, 60_000);
});
