/**
 * Discord guild structure management (categories + channel organization).
 *
 * WHY REST INSTEAD OF THE GATEWAY CLIENT:
 * The messaging helpers in discord-bot.ts go through the live discord.js
 * client (`running.get(botId)`), so they hard-fail when a bot isn't currently
 * connected. Guild *structure* work has no such dependency — it only needs a
 * valid token. Using REST directly means an agent can reorganize a server even
 * when the bot is mid-reconnect, which is exactly when someone is most likely
 * to be doing cleanup.
 *
 * THREE DISCORD API CONSTRAINTS ARE ENCODED HERE SO CALLERS CANNOT TRIP THEM:
 *
 *  1. Error 40009 — "Only one channel can have a parent_id modified at a time".
 *     The bulk `PATCH /guilds/{id}/channels` endpoint reorders many channels but
 *     reparents at most ONE. Attempting a bulk reparent returns 400/40009 and
 *     moves nothing. `moveChannels()` therefore issues one
 *     `PATCH /channels/{id}` per channel, sequentially.
 *
 *  2. `lock_permissions` is NEVER sent. Discord treats it as "sync this
 *     channel's overwrites to its new parent" — which can silently expose a
 *     private channel by overwriting its permission overwrites with the
 *     category's. Omitting the field preserves existing overwrites. Do not add
 *     it without an explicit, reviewed opt-in.
 *
 *  3. Rate limits differ by field. name/topic edits sit in a punishing
 *     2-per-10-minutes bucket; parent_id/position edits use the normal bucket.
 *     That is why this module deliberately does NOT expose a rename helper —
 *     renames need their own pacing strategy and shouldn't be casually mixed
 *     into a bulk reorganize. 429s are honoured via `retry_after`.
 */

import { logger } from '../utils/logger';

const API = 'https://discord.com/api/v10';

/** Discord channel type ids we care about. Full list in Discord's docs. */
export const CHANNEL_TYPE = {
  TEXT:         0,
  VOICE:        2,
  CATEGORY:     4,
  ANNOUNCEMENT: 5,
  STAGE:        13,
  FORUM:        15,
} as const;

const TYPE_NAMES: Record<number, string> = {
  0: 'text', 1: 'dm', 2: 'voice', 3: 'group_dm', 4: 'category',
  5: 'announcement', 10: 'announcement_thread', 11: 'public_thread',
  12: 'private_thread', 13: 'stage', 14: 'directory', 15: 'forum', 16: 'media',
};

export interface GuildChannel {
  id:        string;
  name:      string;
  type:      number;
  type_name: string;
  parent_id: string | null;
  position:  number;
}

export type DiscordResult<T> = { ok: true; data: T } | { ok: false; error: string; status?: number };

/**
 * Single REST call with 429 handling.
 *
 * Discord returns `retry_after` (seconds, fractional) on 429. We honour it up
 * to `maxRetries` times. Anything else is surfaced verbatim — a caller seeing
 * "40009" or "Missing Permissions" is far more actionable than a generic
 * "request failed", and past incidents in this codebase were prolonged by
 * error messages that swallowed the provider's own explanation.
 */
async function discordFetch<T>(
  token: string,
  path: string,
  init: { method: string; body?: unknown } = { method: 'GET' },
  maxRetries = 3,
): Promise<DiscordResult<T>> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${API}${path}`, {
        method:  init.method,
        headers: {
          Authorization:  `Bot ${token}`,
          'Content-Type': 'application/json',
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
    } catch (err) {
      return { ok: false, error: `network error: ${(err as Error).message.slice(0, 200)}` };
    }

    if (res.status === 429) {
      let retryAfter = 1;
      try {
        const j = await res.json() as { retry_after?: number };
        if (typeof j.retry_after === 'number') retryAfter = j.retry_after;
      } catch { /* fall back to 1s */ }
      if (attempt === maxRetries) {
        return { ok: false, status: 429, error: `rate limited by Discord (retry_after ${retryAfter}s) after ${maxRetries} retries` };
      }
      logger.warn('discord-guild: rate limited, backing off', { path, retryAfter, attempt });
      await new Promise(r => setTimeout(r, Math.ceil(retryAfter * 1000) + 100));
      continue;
    }

    if (res.status === 204) return { ok: true, data: undefined as T };

    let payload: unknown;
    try { payload = await res.json(); } catch { payload = null; }

    if (!res.ok) {
      // Surface Discord's own code + message — 40009 and "Missing Permissions"
      // are the two that actually matter and both are self-explanatory.
      const p = payload as { code?: number; message?: string } | null;
      const detail = p?.message ? `${p.message}${p.code ? ` (code ${p.code})` : ''}` : `HTTP ${res.status}`;
      return { ok: false, status: res.status, error: detail.slice(0, 240) };
    }

    return { ok: true, data: payload as T };
  }
  return { ok: false, error: 'exhausted retries' };
}

function toGuildChannel(raw: Record<string, unknown>): GuildChannel {
  const type = Number(raw.type ?? 0);
  return {
    id:        String(raw.id),
    name:      String(raw.name ?? ''),
    type,
    type_name: TYPE_NAMES[type] ?? `type_${type}`,
    parent_id: raw.parent_id ? String(raw.parent_id) : null,
    position:  Number(raw.position ?? 0),
  };
}

/** GET /guilds/{id}/channels — full flat channel list. */
export async function listGuildChannels(token: string, guildId: string): Promise<DiscordResult<GuildChannel[]>> {
  const r = await discordFetch<Record<string, unknown>[]>(token, `/guilds/${guildId}/channels`);
  if (!r.ok) return r;
  return { ok: true, data: r.data.map(toGuildChannel) };
}

/** POST /guilds/{id}/channels with type=4 — create a category. */
export async function createCategory(
  token: string,
  guildId: string,
  name: string,
  position?: number,
): Promise<DiscordResult<GuildChannel>> {
  const body: Record<string, unknown> = { name, type: CHANNEL_TYPE.CATEGORY };
  if (typeof position === 'number') body.position = position;
  const r = await discordFetch<Record<string, unknown>>(token, `/guilds/${guildId}/channels`, { method: 'POST', body });
  if (!r.ok) return r;
  return { ok: true, data: toGuildChannel(r.data) };
}

export interface ChannelMove {
  channel_id: string;
  /** Target category id, or null to move the channel to the top level. */
  parent_id:  string | null;
  position?:  number;
}

export interface MoveOutcome {
  channel_id: string;
  ok:         boolean;
  error?:     string;
}

/**
 * Move channels into categories, ONE PATCH AT A TIME (see constraint 1 above).
 *
 * `spacingMs` paces the calls to stay inside the normal rate bucket. 350ms was
 * measured as comfortable for 13 sequential moves (0 x 429). The loop keeps
 * going after an individual failure so one bad channel id doesn't abort an
 * otherwise-good reorganize — per-channel outcomes are returned instead.
 */
export async function moveChannels(
  token: string,
  moves: ChannelMove[],
  spacingMs = 350,
): Promise<MoveOutcome[]> {
  const results: MoveOutcome[] = [];
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    // NOTE: lock_permissions deliberately omitted — see constraint 2.
    const body: Record<string, unknown> = { parent_id: m.parent_id };
    if (typeof m.position === 'number') body.position = m.position;

    const r = await discordFetch<unknown>(token, `/channels/${m.channel_id}`, { method: 'PATCH', body });
    results.push(r.ok ? { channel_id: m.channel_id, ok: true } : { channel_id: m.channel_id, ok: false, error: r.error });

    if (i < moves.length - 1) await new Promise(res => setTimeout(res, spacingMs));
  }
  return results;
}

/**
 * DELETE /channels/{id} — restricted to EMPTY CATEGORIES ONLY.
 *
 * The caller must pass the current channel list so we can prove the target is
 * a category with zero children before deleting. This tool exists to retire
 * categories emptied by a reorganize; deleting a content-bearing channel is
 * irreversible (messages are not recoverable) and is deliberately out of scope.
 */
export async function deleteEmptyCategory(
  token: string,
  channelId: string,
  channels: GuildChannel[],
): Promise<DiscordResult<{ deleted: string }>> {
  const target = channels.find(c => c.id === channelId);
  if (!target) return { ok: false, error: `channel ${channelId} not found in this guild` };
  if (target.type !== CHANNEL_TYPE.CATEGORY) {
    return { ok: false, error: `refusing to delete "${target.name}" — it is a ${target.type_name} channel, not a category. This tool only retires empty categories; deleting a channel destroys its message history irreversibly.` };
  }
  const children = channels.filter(c => c.parent_id === channelId);
  if (children.length > 0) {
    return { ok: false, error: `refusing to delete category "${target.name}" — it still contains ${children.length} channel(s): ${children.map(c => c.name).join(', ')}. Move them out first.` };
  }
  const r = await discordFetch<unknown>(token, `/channels/${channelId}`, { method: 'DELETE' });
  if (!r.ok) return r;
  return { ok: true, data: { deleted: target.name } };
}

/** Group a flat channel list into category -> children for readable output. */
export function groupByCategory(channels: GuildChannel[]): {
  categories: { id: string; name: string; position: number; channels: { id: string; name: string; type: string }[] }[];
  uncategorized: { id: string; name: string; type: string }[];
} {
  const cats = channels
    .filter(c => c.type === CHANNEL_TYPE.CATEGORY)
    .sort((a, b) => a.position - b.position);
  const rest = channels.filter(c => c.type !== CHANNEL_TYPE.CATEGORY);

  return {
    categories: cats.map(cat => ({
      id:       cat.id,
      name:     cat.name,
      position: cat.position,
      channels: rest
        .filter(c => c.parent_id === cat.id)
        .sort((a, b) => a.position - b.position)
        .map(c => ({ id: c.id, name: c.name, type: c.type_name })),
    })),
    uncategorized: rest
      .filter(c => !c.parent_id)
      .sort((a, b) => a.position - b.position)
      .map(c => ({ id: c.id, name: c.name, type: c.type_name })),
  };
}
