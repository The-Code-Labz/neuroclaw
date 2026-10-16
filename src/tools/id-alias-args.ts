/**
 * Resolve `@f1`-style handles in tool ARGUMENTS, immediately before dispatch.
 *
 * This is the inbound half of the id-alias layer (see system/id-alias.ts for
 * the contract and the measurements that motivate it). It runs at `invokeTool`
 * — the single boundary all three adapters (OpenAI plane, Claude SDK plane,
 * HTTP-MCP) pass through — so one implementation covers every provider and
 * both agent and chat mode.
 *
 * WHY AN EXPLICIT MAP AND NOT VALUE SCANNING
 * The tempting version walks the whole args object and swaps anything matching
 * the handle grammar. That is how you corrupt data: a handle-shaped token can
 * legitimately appear in a bash command, a search query, a prompt, or a file
 * the user wrote. So resolution is keyed on PARAMETER NAME, declared below, and
 * never on value shape alone. A param not in this map is never touched, no
 * matter what it contains.
 *
 * WHY UNRESOLVED VALUES PASS THROUGH UNCHANGED
 * A miss must degrade to today's behaviour, not to a new failure. If `@f9`
 * resolves to nothing, the literal string reaches the tool and produces the
 * normal not-found — which already lists the session's real ids. Substituting
 * a guess would be the "silently serve the wrong document" failure the
 * id-recovery gate exists to prevent.
 *
 * MUTATION IS IN PLACE, AND THAT IS LOAD-BEARING
 * Both adapters pass the SAME object reference as `invokeTool({ args })` and as
 * the captured `run: () => handler(args)` closure, so writing into the object
 * is what the handler actually sees. Cloning here would make this a silent
 * no-op. There is a test asserting that reference identity.
 */

import { isAlias, resolveAlias, type IdKind } from '../system/id-alias';
import { logger } from '../utils/logger';

/** Param names that always denote a file id, regardless of tool. */
const BY_PARAM_NAME: Record<string, IdKind> = {
  attachment_id: 'attachment',
  attachmentId:  'attachment',
  upload_id:     'upload',
  uploadId:      'upload',
};

/** Tools whose generic `id` (or `source`) param denotes a file, and which kind
 *  of concrete id that tool expects back. Explicit per tool because `id` is far
 *  too generic to resolve globally — `manage_task({ id })` is a task, not a
 *  file, and must never be rewritten. */
const BY_TOOL: Record<string, Record<string, IdKind>> = {
  get_attachment:        { id: 'attachment' },
  get_attachment_parsed: { id: 'attachment' },
  search_document:       { id: 'attachment' },
  get_upload:            { id: 'upload' },
  analyze_image:         { id: 'upload' },
  // `source` takes an attachment_id OR an https URL; a URL never matches the
  // handle grammar, so the URL path is untouched.
  notebook_add_source:   { source: 'attachment' },
  notebooklm_source_add: { source: 'attachment' },
  nb_add_source:         { source: 'attachment' },
};

export interface AliasSubstitution {
  param: string;
  from:  string;
  to:    string;
}

/**
 * Rewrite any resolvable handle in `args`, in place. Returns what was
 * substituted (for logging); an empty array means nothing was touched.
 *
 * Only top-level string params are considered. Nested objects are deliberately
 * out of scope: no ID-taking tool nests its file id, and walking arbitrary
 * depth is how a content-bearing field gets rewritten by accident.
 */
export function resolveAliasArgs(
  toolName: string,
  args: unknown,
  sessionId: string | null | undefined,
): AliasSubstitution[] {
  const out: AliasSubstitution[] = [];
  if (!sessionId || !args || typeof args !== 'object' || Array.isArray(args)) return out;

  const bag = args as Record<string, unknown>;
  const perTool = BY_TOOL[toolName] ?? {};

  for (const [param, value] of Object.entries(bag)) {
    if (typeof value !== 'string') continue;
    const kind = BY_PARAM_NAME[param] ?? perTool[param];
    if (!kind) continue;               // not a declared file-id param — never touch
    if (!isAlias(value)) continue;     // not handle-shaped — pass through byte-identical

    const real = resolveAlias(sessionId, value, kind);
    if (!real) continue;               // unresolved — pass through, tool reports not-found

    bag[param] = real;
    out.push({ param, from: value.trim(), to: real });
  }

  if (out.length > 0) {
    logger.info('id-alias: resolved handle(s) in tool args', {
      tool: toolName, sessionId,
      subs: out.map(s => `${s.param}:${s.from}`).join(','),
    });
  }
  return out;
}
