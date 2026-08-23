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
 *  force-refreshed token (and evicting the stale Bearer-keyed connection).
 *  Exported so peers (e.g. openart-usage) reuse the exact token/retry dance
 *  instead of re-implementing the fragile rotating-RT flow. */
export async function openartCall(tool: string, input: Record<string, unknown>): Promise<unknown> {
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

/** Cache of a model+mode's accepted param keys (from openart_model_form_get).
 *  Models declare `additionalProperties:false`, so a retry must only add params
 *  the form actually allows — else the server rejects the whole submit. */
const formKeysCache = new Map<string, Set<string>>();

async function getFormParamKeys(model: string, mode: string): Promise<Set<string>> {
  const key = `${model}:${mode}`;
  const hit = formKeysCache.get(key);
  if (hit) return hit;
  let keys = new Set<string>();
  try {
    const raw = await openartCall('openart_model_form_get', { model, mode });
    const obj = extractStatus(raw) as unknown as { jsonSchema?: { allOf?: Array<{ properties?: Record<string, unknown> }> } };
    const props = obj?.jsonSchema?.allOf?.[0]?.properties;
    if (props) keys = new Set(Object.keys(props));
  } catch (err) {
    logger.warn('openart: model_form_get failed (retry-enrichment skipped)', { model, mode, error: (err as Error).message });
  }
  formKeysCache.set(key, keys);
  return keys;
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

/** Generic JSON-block extractor for OpenArt MCP tool results that aren't the
 *  submit/wait status envelope (model_cost, project_list, creation_list, ...).
 *  Same "{json}\n<prose>" leading-brace-match as extractStatus, but returns the
 *  parsed value untyped — thin wrapper tools shape the response themselves. */
export function extractOpenArtJson(raw: unknown): unknown {
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    if (typeof o.text === 'string') { const j = firstJsonObject(o.text); return j ?? o; }
    return o;
  }
  if (typeof raw === 'string') { const j = firstJsonObject(raw); return j ?? raw; }
  return raw;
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

/** Submit one generation and poll to a terminal state. Returns the resources on
 *  COMPLETED, or a `{ failed }` reason (e.g. Gemini's NO_IMAGE) so the caller can
 *  decide whether to retry. Throws only on hard/unexpected errors.
 *  `opts.genTool` selects openart_generate_image (default) or openart_generate_video;
 *  `opts.maxIters` overrides WAIT_MAX_ITERS (video renders often outlast one wait
 *  window — the MCP tool's own docs say to keep re-waiting on STILL_RUNNING). */
async function submitAndWait(
  model: string, mode: string, params: Record<string, unknown>,
  opts: { genTool?: 'openart_generate_image' | 'openart_generate_video'; projectId?: string; maxIters?: number } = {},
): Promise<{ resources?: OpenArtResource[]; failed?: string }> {
  const genTool = opts.genTool ?? 'openart_generate_image';
  const body: Record<string, unknown> = { model, mode, params };
  if (opts.projectId) body.projectId = opts.projectId;
  const submitRaw = await openartCall(genTool, body);
  const submit = extractStatus(submitRaw);
  const historyId = submit.historyId;
  if (!historyId) throw new Error(`OpenArt submit returned no historyId: ${JSON.stringify(submitRaw).slice(0, 200)}`);

  const maxIters = opts.maxIters ?? WAIT_MAX_ITERS;
  for (let i = 0; i < maxIters; i++) {
    const w = extractStatus(await openartCall('openart_creation_wait', { historyId, timeoutSeconds: WAIT_SECONDS }));
    if (w.status === 'COMPLETED') return { resources: w.resources };
    if (w.status === 'FAILED')    return { failed: w.error || 'unknown error' };
    if (w.status === 'CANCELLED') throw new Error('OpenArt generation was cancelled');
    logger.info('openart: still running, re-waiting', { historyId, iter: i + 1 });
  }
  throw new Error(`OpenArt generation is still running after the wait budget (historyId ${historyId}) — poll it via openart_creation_get or try again shortly.`);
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

  let res = await submitAndWait(input.model, input.mode, params);

  // NO_IMAGE recovery: Gemini-backed models (nano-banana = gemini-3.1-flash-image)
  // intermittently refuse a prompt with reason NO_IMAGE. Retry ONCE — enabling
  // autoEnhancePrompt when the model's form allows it (it rewrites a weak prompt
  // into a proper image description, which is exactly what NO_IMAGE needs). Only
  // add the param if the form permits it (models declare additionalProperties:false).
  if (res.failed) {
    logger.warn('openart: generation FAILED, attempting one retry', { model: input.model, mode: input.mode, reason: res.failed });
    const allowed = await getFormParamKeys(input.model, input.mode);
    const retryParams = { ...params };
    if (allowed.has('autoEnhancePrompt')) retryParams.autoEnhancePrompt = true;
    res = await submitAndWait(input.model, input.mode, retryParams);
    if (res.failed) {
      throw new Error(`OpenArt generation failed after retry (${res.failed}). ${input.model} declined this prompt — try rephrasing or a different model.`);
    }
  }

  const resources = res.resources;
  if (!resources || resources.length === 0) {
    throw new Error('OpenArt completed but returned no image resources.');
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

// ── Video (text2video / image2video / element2video) ───────────────────────
// Video model forms vary far more than image forms (creationMode discriminated
// unions, model-specific required fields like Kling's resolution/generateSound).
// Rather than guess field names, pull the REAL schema from openart_model_form_get
// per (model, mode) and build params generically off it — same live-schema
// discipline as getFormParamKeys() above, just deeper (video forms nest a
// `oneOf` and a `$defs` table that image forms don't).

const WAIT_MAX_ITERS_VIDEO = 6; // 6 × 45s ≈ 270s — clear of the 300s MCP idle-timeout wall, more headroom than image

interface OpenArtVideoForm { properties: Record<string, unknown>; required: string[]; defs: Record<string, unknown> }

const videoFormCache = new Map<string, OpenArtVideoForm>();

/** Resolve a `{ $ref: "#/$defs/__schemaN" }` node against the form's $defs table
 *  (video forms are emitted with every field behind a $ref, unlike image forms). */
function derefSchema(defs: Record<string, unknown>, node: unknown): Record<string, unknown> {
  if (node && typeof node === 'object' && typeof (node as Record<string, unknown>).$ref === 'string') {
    const key = ((node as Record<string, unknown>).$ref as string).split('/').pop() as string;
    return derefSchema(defs, defs[key]);
  }
  return (node && typeof node === 'object') ? node as Record<string, unknown> : {};
}

async function getVideoForm(model: string, mode: string): Promise<OpenArtVideoForm> {
  const key = `${model}:${mode}`;
  const hit = videoFormCache.get(key);
  if (hit) return hit;
  const raw = await openartCall('openart_model_form_get', { model, mode });
  const obj = extractOpenArtJson(raw) as { jsonSchema?: { allOf?: unknown[]; $defs?: Record<string, unknown> } };
  const defs = obj?.jsonSchema?.$defs ?? {};
  const allOf0 = derefSchema(defs, obj?.jsonSchema?.allOf?.[0]);

  // Some video forms wrap the real object schema in a `oneOf` — e.g. gemini's
  // text2video/element2video discriminate on a `creationMode` const, and
  // kling-3-omni's image2video branches on whether multiShot is set. Prefer the
  // branch whose `creationMode` const matches our mode; else fall back to the
  // branch with the FEWEST required fields (the simpler/base configuration).
  let chosen: Record<string, unknown> = allOf0;
  const oneOf = allOf0.oneOf as unknown[] | undefined;
  if (Array.isArray(oneOf) && oneOf.length > 0) {
    const branches = oneOf.map(b => derefSchema(defs, b));
    const wantConst = mode === 'text2video' ? 'text' : mode === 'element2video' ? 'element' : undefined;
    let match = wantConst
      ? branches.find(b => derefSchema(defs, (b.properties as Record<string, unknown> | undefined)?.creationMode).const === wantConst)
      : undefined;
    if (!match) {
      match = branches.reduce((a, b) => (((b.required as unknown[] | undefined)?.length ?? 99) < ((a.required as unknown[] | undefined)?.length ?? 99) ? b : a));
    }
    chosen = match;
  }

  const form: OpenArtVideoForm = {
    properties: (chosen.properties as Record<string, unknown>) ?? {},
    required:   (chosen.required as string[]) ?? [],
    defs,
  };
  videoFormCache.set(key, form);
  return form;
}

export interface OpenArtVideoRunInput {
  prompt:          string;
  model:           string;
  mode:            'text2video' | 'image2video' | 'element2video';
  aspectRatio?:    string;
  duration?:       number;
  videoCount?:     number;
  referenceBytes?: { buf: Buffer; mime: string }; // required for image2video/element2video
  projectId?:      string;
}

/** Build a params object for openart_generate_video from the model+mode's live
 *  form. Only sets fields the form actually declares (additionalProperties:false
 *  on every OpenArt form), and fills any other REQUIRED field from the schema's
 *  own default/const — never a guess. Throws a clear, actionable error if a
 *  required field has neither (rare; would need a dedicated field mapping). */
async function buildVideoParams(input: OpenArtVideoRunInput, ref: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
  const form = await getVideoForm(input.model, input.mode);
  const { properties: props, required, defs } = form;
  const params: Record<string, unknown> = {};

  if ('prompt' in props) params.prompt = input.prompt;
  if ('videoCount' in props) params.videoCount = input.videoCount ?? 1;
  if ('duration' in props && input.duration !== undefined) params.duration = input.duration;
  if ('aspectRatio' in props) {
    const ar = derefSchema(defs, props.aspectRatio);
    const enumVals = ar.enum as string[] | undefined;
    const wanted = input.aspectRatio;
    params.aspectRatio = (wanted && (!enumVals || enumVals.includes(wanted))) ? wanted : (ar.default ?? '16:9');
  }
  if ('creationMode' in props) {
    const cm = derefSchema(defs, props.creationMode);
    if (cm.const !== undefined) params.creationMode = cm.const;
  }
  if (input.mode === 'image2video' && 'startFrame' in props) {
    if (!ref) throw new Error('image2video requires a reference image (input_image)');
    params.startFrame = ref;
  }
  if (input.mode === 'element2video' && 'visualReferences' in props) {
    if (!ref) throw new Error('element2video requires a reference image (input_image)');
    params.visualReferences = [ref];
  }

  for (const key of required) {
    if (key in params) continue;
    const sub = derefSchema(defs, props[key]);
    if (sub.default !== undefined) params[key] = sub.default;
    else if (sub.const !== undefined) params[key] = sub.const;
    else throw new Error(`OpenArt video model "${input.model}" mode "${input.mode}" requires param "${key}" with no schema default — not auto-fillable yet. Try a different model, or pass it via a future explicit override.`);
  }
  return params;
}

/** Run one OpenArt video generation end-to-end and return DOWNLOADED bytes
 *  (base64), ready for gallery registration. Never returns an OpenArt URL. */
export async function runOpenArtVideo(input: OpenArtVideoRunInput): Promise<Array<{ base64: string; mime: string }>> {
  let ref: Record<string, unknown> | undefined;
  if (input.mode !== 'text2video') {
    if (!input.referenceBytes) throw new Error(`${input.mode} requires a reference image (input_image)`);
    ref = await uploadReference(input.referenceBytes.buf, input.referenceBytes.mime, 'nc-video-ref');
  }

  const params = await buildVideoParams(input, ref);
  const res = await submitAndWait(input.model, input.mode, params, {
    genTool: 'openart_generate_video', projectId: input.projectId, maxIters: WAIT_MAX_ITERS_VIDEO,
  });
  if (res.failed) {
    throw new Error(`OpenArt video generation failed (${res.failed}). ${input.model} declined this prompt/mode — try rephrasing, a different mode, or a different model.`);
  }

  const resources = res.resources;
  if (!resources || resources.length === 0) throw new Error('OpenArt completed but returned no video resources.');
  const videoUrls = resources
    .filter(r => (r.mediaType ?? 'video') === 'video' && typeof r.url === 'string')
    .map(r => r.url as string);
  if (videoUrls.length === 0) throw new Error('OpenArt completed but returned no video resources.');

  // 🔒 bytes-only: download each result → base64 (gallery routing, never a URL).
  const out: Array<{ base64: string; mime: string }> = [];
  for (const url of videoUrls) {
    const item = await downloadBytes(url, 'video');
    out.push({ base64: item.base64, mime: item.mime });
  }
  return out;
}
