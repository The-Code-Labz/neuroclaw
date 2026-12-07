/**
 * message-auth.ts — origin envelopes for agent_messages (P1 trust boundary,
 * Nightwing 2026-12-06, task review of 43227898).
 *
 * THE DEFECT THIS CLOSES: agent_messages carries INSTRUCTIONS ("commit this",
 * "deploy that") but had no column that proves origin — from_name was free
 * text and a receiving agent had no read path to the table at all, so a
 * genuine instruction and a forged one were indistinguishable from where the
 * receiver sat. Shorekeeper fail-closed correctly and STILL reported a genuine
 * Nightwing authorization as "confirmed forged". Unverifiability is
 * bidirectional: it manufactures false positives against teammates.
 *
 * THE MECHANISM: every row written through createAgentMessage() (the single
 * choke point ALL producers pass through — registry message_agent, dashboard
 * routes, Herald, sub-agent-runner) is signed post-insert with HMAC-SHA256
 * over the row's AUTHORITATIVE stored fields, and any agent can re-check that
 * signature through the verify_agent_message tool with no shell/DB access.
 *
 * WHAT IS SIGNED (and what is deliberately not):
 *   signed:   id, from_agent_id, from_name, to_agent_id, to_name, session_id,
 *             created_at, sha256(content) — the immutable origin envelope.
 *   NOT signed: response, status, task_id, updated_at — mutable lifecycle
 *             state written by updateAgentMessageResponse() after the fact.
 *             Signing them would break verification on every status flip, and
 *             they carry no origin claim.
 *
 * KEY: reuses the broker's existing HMAC key (NC_BROKER_HMAC_KEY env, or
 * .nc-broker-hmac-key file — same loader semantics as broker/bootstrap.ts).
 * Lazily initialised because db.ts is imported in contexts (tests) where the
 * broker bootstrap has not run. If no key is available the row is written
 * UNSIGNED (signature NULL) rather than failing the write — verification then
 * reports 'unsigned', honestly, instead of a false negative. Domain-separated
 * from the broker session tokens so a message signature can never be replayed
 * as an agent token (different payloads entirely, and tokens add a jti+exp).
 */
import { createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isTokenKeyInitialised, initTokenKey, exposeKeyForHmac } from '../broker/agentToken';

const DOMAIN = 'nc-agent-message/v1';
const ENV_KEY = 'NC_BROKER_HMAC_KEY';
const KEY_FILE = resolve(process.cwd(), '.nc-broker-hmac-key');

/**
 * Ensure the broker HMAC key is initialised. Returns false when no key can be
 * found anywhere — callers then leave signature NULL (honest 'unsigned' at
 * verification time) instead of crashing a message write.
 */
function ensureKey(): boolean {
  if (isTokenKeyInitialised()) return true;
  const env = process.env[ENV_KEY]?.trim();
  if (env) {
    try {
      const buf = Buffer.from(env, 'base64');
      if (buf.length === 32) { initTokenKey(buf); return true; }
    } catch { /* fall through to the key file */ }
  }
  try {
    const raw = readFileSync(KEY_FILE, 'utf8').trim();
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 32) { initTokenKey(buf); return true; }
  } catch { /* no usable key anywhere */ }
  return false;
}

/** The subset of agent_messages fields that make up the origin envelope. */
export interface MessageOriginEnvelope {
  id:            string;
  from_agent_id: string | null;
  from_name:     string;
  to_agent_id:   string | null;
  to_name:       string;
  session_id:    string | null;
  created_at:    string;
  content:       string;
}

/** Canonical signing payload. NUL separators so no field value can smuggle a
 *  boundary (agent names are caller-typable; NUL is not valid in any of them).
 *  Content enters as its sha256 — keeps HMAC input small and signs the STORED
 *  (post-redaction) text, which is what verification re-reads. */
function canonicalPayload(row: MessageOriginEnvelope): string {
  const contentHash = createHash('sha256').update(row.content).digest('hex');
  return [
    DOMAIN,
    row.id,
    row.from_agent_id ?? '',
    row.from_name,
    row.to_agent_id ?? '',
    row.to_name,
    row.session_id ?? '',
    row.created_at,
    contentHash,
  ].join('\u0000');
}

/** Sign the origin envelope of an already-stored row. Returns null when no
 *  HMAC key is available (row then stays unsigned — see module header). */
export function signMessageOrigin(row: MessageOriginEnvelope): string | null {
  if (!ensureKey()) return null;
  return createHmac('sha256', exposeKeyForHmac())
    .update(canonicalPayload(row))
    .digest('base64url');
}

/** Re-check a stored signature against the stored envelope. Constant-time
 *  compare; returns false for unsigned rows, mismatches, and missing keys. */
export function verifyMessageOrigin(
  row: MessageOriginEnvelope,
  signature: string | null,
): boolean {
  if (!signature || !ensureKey()) return false;
  const expected = createHmac('sha256', exposeKeyForHmac())
    .update(canonicalPayload(row))
    .digest();
  let given: Buffer;
  try {
    given = Buffer.from(signature, 'base64url');
  } catch {
    return false;
  }
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

