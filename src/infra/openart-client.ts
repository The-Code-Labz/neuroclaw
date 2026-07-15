// OpenArt MCP flow wrapper.
//
// Drives the model → generate → wait pipeline over the OpenArt MCP server using
// a Bearer access token from the token manager. Handles:
//   - one-shot 401 retry (force-refresh the access token, re-evict the stale
//     Bearer-keyed MCP connection, retry once),
//   - the edit (image2image) presigned-upload dance,
//   - a bounded poll loop that stays clear of the 300s MCP idle-timeout wall.

import { callTool, evictConnection } from '../mcp/mcp-client';
import { downloadBytes } from './media-jobs';
import { getOpenArtAccessToken, OPENART_MCP_URL } from './openart-auth';
import { logger } from '../utils/logger';

const ASPECT_ENUM = ['21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16'];
const WAIT_SECONDS   = 45;   // per creation_wait call (max the API allows without STILL_RUNNING churn)
const WAIT_MAX_ITERS = 3;    // 3 × 45s ≈ 135s total — clear of the 300s MCP idle-timeout wall

function authHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** Call an OpenArt MCP tool with a Bearer token, retrying ONCE on a 401 with a
 *  force-refreshed token (and evicting the stale Bearer-keyed connection). */
async function openartCall(tool: string, input: Record<string, unknown>): Promise<unknown> {
  let token = await getOpenArtAccessToken();
  try {
    return await callTool(OPENART_MCP_URL, tool, input, authHeader(token), 'http');
  } catch (err) {
    const code = (err as { code?: number }).code;
    const msg = (err instanceof Error ? err.message : String(err));
    const is401 = code === 401 || /\b401\b|unauthorized|invalid_token/i.test(msg);
    if (!is401) throw err;
    // Evict the connection cached under the (now-stale) Bearer, force a refresh,
    // and retry once under the fresh token.
    evictConnection(OPENART_MCP_URL, authHeader(token), 'http');
    token = await getOpenArtAccessToken(true);
    return await callTool(OPENART_MCP_URL, tool, input, authHeader(token), 'http');
  }
}

function normalizeAspect(ratio: string | undefined): string {
  const r = (ratio || '1:1').trim();
  return ASPECT_ENUM.includes(r) ? r : '1:1';
}

interface OpenArtResource { url?: string; mediaType?: string; metadata?: { format?: string } }

/** Extract the first balanced {...} JSON object from a string. OpenArt's MCP
 *  tools return a text block of `{json}\n<human prose>` — JSON.parse on the whole
 *  thing fails on the trailing prose, so we brace-match the leading object. */
function firstJsonObject(s: string): unknown | null {
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
}

/** Parse the creation_wait / generate result. callTool returns a parsed object
 *  when the text block is pure JSON, but OpenArt appends human prose after the
 *  JSON, so callTool hands back the raw string — brace-match it. */
function extractStatus(raw: unknown): { status?: string; historyId?: string; resources?: OpenArtResource[]; error?: string; pollAfterSeconds?: number } {
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    if (typeof o.status === 'string') return o as never;
    if (typeof o.text === 'string') { const j = firstJsonObject(o.text); if (j) return j as never; }
  }
  if (typeof raw === 'string') { const j = firstJsonObject(raw); if (j) return j as never; }
  return {};
}

/** Upload a reference image via the presigned-PUT dance and return the
 *  visualReference object OpenArt expects in params.visualReferences[]. */
async function uploadReference(bytes: Buffer, mime: string, label: string): Promise<Record<string, unknown>> {
  const signed = await openartCall('openart_upload_sign', {
    mediaType: 'image', size: bytes.length, contentType: mime, filename: `${label}.${mime.split('/')[1] || 'png'}`,
  });
  const s = (signed && typeof signed === 'object') ? signed as Record<string, unknown> : {};
  const signURL = String(s.signURL ?? s.uploadUrl ?? s.url ?? '');
  const visualReference = s.visualReference as Record<string, unknown> | undefined;
  if (!signURL || !visualReference) {
    throw new Error(`openart_upload_sign returned an unexpected shape: ${JSON.stringify(s).slice(0, 200)}`);
  }
  const put = await fetch(signURL, { method: 'PUT', headers: { 'Content-Type': mime }, body: bytes as unknown as BodyInit, signal: AbortSignal.timeout(30_000) });
  if (!put.ok) throw new Error(`reference PUT failed: HTTP ${put.status}`);
  return visualReference;
}

export interface OpenArtRunInput {
  prompt:       string;
  model:        string;
  mode:         'text2image' | 'image2image';
  aspectRatio?: string;
  referenceBytes?: { buf: Buffer; mime: string };
}

/** Run one OpenArt image generation/edit end-to-end and return DOWNLOADED bytes
 *  (base64), ready for deliverAndArchive → gallery. Never returns an OpenArt URL. */
export async function runOpenArtImage(input: OpenArtRunInput): Promise<Array<{ base64: string; mime: string }>> {
  const params: Record<string, unknown> = {
    prompt:      input.prompt,
    imageCount:  1,
    aspectRatio: normalizeAspect(input.aspectRatio),
  };
  if (input.mode === 'image2image') {
    if (!input.referenceBytes) throw new Error('image2image requires a reference image');
    const ref = await uploadReference(input.referenceBytes.buf, input.referenceBytes.mime, 'nc-edit-ref');
    params.visualReferences = [ref];
  }

  const submitRaw = await openartCall('openart_generate_image', { model: input.model, mode: input.mode, params });
  const submit = extractStatus(submitRaw);
  const historyId = submit.historyId;
  if (!historyId) throw new Error(`OpenArt submit returned no historyId: ${JSON.stringify(submitRaw).slice(0, 200)}`);

  let resources: OpenArtResource[] | undefined;
  for (let i = 0; i < WAIT_MAX_ITERS; i++) {
    const waitRaw = await openartCall('openart_creation_wait', { historyId, timeoutSeconds: WAIT_SECONDS });
    const w = extractStatus(waitRaw);
    if (w.status === 'COMPLETED') { resources = w.resources; break; }
    if (w.status === 'FAILED')    throw new Error(`OpenArt generation failed: ${w.error || 'unknown error'}`);
    if (w.status === 'CANCELLED') throw new Error('OpenArt generation was cancelled');
    // STILL_RUNNING → loop again.
    logger.info('openart: still running, re-waiting', { historyId, iter: i + 1 });
  }
  if (!resources || resources.length === 0) {
    throw new Error('OpenArt generation is still running after the wait budget — try again shortly.');
  }

  const imageUrls = resources
    .filter(r => (r.mediaType ?? 'image') === 'image' && typeof r.url === 'string')
    .map(r => r.url as string);
  if (imageUrls.length === 0) throw new Error('OpenArt completed but returned no image resources.');

  // 🔒 bytes-only: download each result → base64 (gallery routing, never a URL).
  const out: Array<{ base64: string; mime: string }> = [];
  for (const url of imageUrls) {
    const item = await downloadBytes(url, 'image');
    out.push({ base64: item.base64, mime: item.mime });
  }
  return out;
}
