import { createHash, randomUUID } from 'crypto';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  getAllAgents,
  getAgentByName,
  getOrCreateSessionByExternalId,
  type AgentRecord,
} from '../db';
import { chatStream } from '../agent/alfred';
import { config } from '../config';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Extract the bearer token from an Authorization header. */
function extractBearer(header: string | undefined): string | null {
  if (!header) return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/**
 * Derive a stable, opaque external session key for the DB.
 * Never returned to the client — only used internally to look up a session UUID.
 */
function deriveExtId(token: string, agentId: string, agentName: string, userSuffix?: string): string {
  const salt   = userSuffix ? `:${userSuffix}` : '';
  const hash   = createHash('sha256').update(`${token}:${agentName}${salt}`).digest('hex').slice(0, 16);
  return `openai-compat::${agentId}::${hash}`;
}

/** Standard OpenAI-shaped error response. */
function oaiErr(c: any, status: 400 | 401 | 404 | 500, message: string, type: string, code: string) {
  return c.json({ error: { message, type, code } }, status);
}

// ── Route registration ────────────────────────────────────────────────────────

export function registerOpenAiCompatRoutes(app: Hono<any>): void {

  // ── Auth middleware — all /v1/* routes ──────────────────────────────────
  app.use('/v1/*', async (c, next) => {
    const token = extractBearer(c.req.header('authorization'));
    if (!token || token !== config.dashboard.token) {
      return c.json(
        { error: { message: 'Invalid API key.', type: 'invalid_request_error', code: 'invalid_api_key' } },
        401,
      );
    }
    await next();
  });

  // ── GET /v1/models ───────────────────────────────────────────────────────
  app.get('/v1/models', (c) => {
    const agents = getAllAgents().filter(a => a.status === 'active' && a.temporary === 0);
    const data = agents.map(a => ({
      id:       a.name,
      object:   'model' as const,
      created:  Math.floor(new Date(a.created_at).getTime() / 1000),
      owned_by: 'neuroclaw',
    }));
    return c.json({ object: 'list' as const, data });
  });
}
