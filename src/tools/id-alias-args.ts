/**
 * Resolve short handles (`@f1`, `@d3kq`, `@b1xw`) in tool ARGUMENTS, immediately
 * before dispatch.
 *
 * This is the inbound half of the id-alias layer (see system/id-alias.ts for the
 * contract and the measurements that motivate it). It runs at `invokeTool` —
 * the single boundary all three adapters (OpenAI plane, Claude SDK plane,
 * HTTP-MCP) pass through — so one implementation covers every provider and both
 * agent and chat mode.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * RESOLUTION IS TYPE-DRIVEN, NOT NAME-DRIVEN
 *
 * Phase 1 mapped a parameter NAME to a single kind. That does not extend: the
 * task serializer emits its id under the key `id` (the most overloaded name in
 * the codebase), and `find_tasks.filter_value` is self-describing as "a status
 * name, a project id, an assignee string, or a parent task id" — one parameter
 * whose MEANING depends on a sibling parameter, which a name->kind map cannot
 * express at all.
 *
 * So a parameter now declares the kinds it ACCEPTS, and the handle declares its
 * OWN kind in its prefix. The argument disambiguates itself: `@t3` resolves as a
 * task, `@p1` as a project, and the literal `"todo"` is not handle-shaped so it
 * passes through byte-identical. No sibling parameter is ever read.
 *
 * This is also strictly SAFER than Phase 1, where a handle in a declared param
 * resolved unconditionally. A file handle in a notebook slot now REFUSES to
 * substitute rather than quietly injecting the wrong id.
 *
 * WHY AN EXPLICIT MAP AND NOT VALUE SCANNING
 * The tempting version walks the whole args object and swaps anything matching
 * the handle grammar. That is how you corrupt data: a handle-shaped token can
 * legitimately appear in a bash command, a search query, a prompt, or a file the
 * user wrote. Resolution is keyed on PARAMETER NAME for *eligibility* and on the
 * handle's own kind for *correctness* — never on value shape alone. A param not
 * declared below is never touched, no matter what it contains.
 *
 * WHY UNRESOLVED VALUES PASS THROUGH UNCHANGED
 * A miss must degrade to today's behaviour, not to a new failure. If a handle
 * resolves to nothing — unknown, wrong kind, or a failed checksum — the literal
 * string reaches the tool and produces the normal not-found, which already lists
 * the real ids. Substituting a guess would be the "silently serve the wrong
 * document" failure the id-recovery gate exists to prevent.
 *
 * MUTATION IS IN PLACE, AND THAT IS LOAD-BEARING
 * Both adapters pass the SAME object reference as `invokeTool({ args })` and as
 * the captured `run: () => handler(args)` closure, so writing into the object is
 * what the handler actually sees. Cloning here would make this a silent no-op.
 * There is a test asserting that reference identity.
 */

import { resolveAlias, isAlias, type AliasKind, type FileFacet } from '../system/id-alias';
import { logger } from '../utils/logger';

/** What a parameter will accept, and (for files) which registration it wants. */
interface ParamSpec {
  kinds: readonly AliasKind[];
  facet?: FileFacet;
}

/** Param names whose meaning is unambiguous across EVERY tool. */
const BY_PARAM_NAME: Record<string, ParamSpec> = {
  attachment_id: { kinds: ['file'],     facet: 'attachment' },
  attachmentId:  { kinds: ['file'],     facet: 'attachment' },
  upload_id:     { kinds: ['file'],     facet: 'upload' },
  uploadId:      { kinds: ['file'],     facet: 'upload' },
  document_id:   { kinds: ['document'] },
  notebook_id:   { kinds: ['notebook'] },
};

/** Per-tool overrides for params whose name alone is too generic — `id` is a
 *  file on `get_attachment` and a TASK on `manage_task`, so it can never be
 *  resolved globally. */
const BY_TOOL: Record<string, Record<string, ParamSpec>> = {
  get_attachment:        { id: { kinds: ['file'], facet: 'attachment' } },
  get_attachment_parsed: { id: { kinds: ['file'], facet: 'attachment' } },
  search_document:       { id: { kinds: ['file'], facet: 'attachment' } },
  get_upload:            { id: { kinds: ['file'], facet: 'upload' } },
  analyze_image:         { id: { kinds: ['file'], facet: 'upload' } },
  // `source` takes an attachment_id OR an https URL; a URL never matches the
  // handle grammar, so the URL path is untouched.
  notebook_add_source:   { source: { kinds: ['file'], facet: 'attachment' } },
  notebooklm_source_add: { source: { kinds: ['file'], facet: 'attachment' } },
  nb_add_source:         { source: { kinds: ['file'], facet: 'attachment' } },
};

/**
 * Tools where a handle must NEVER resolve, keyed to a predicate over the args.
 *
 * WHY THIS EXISTS: the checksum makes a typo'd handle fail SAFE, but "safe" is a
 * probability — a 2-letter checksum leaves a ~1/676 residual where a slipped
 * digit still validates against a real neighbour. For a REVERSIBLE operation
 * that residual is acceptable (archive, then restore). For an IRREVERSIBLE one
 * it is not, because there is nothing to restore. These calls therefore demand
 * the real UUID: it costs nothing on the common path (soft delete stays
 * handle-friendly) and removes the one case where "sufficient" is a probability
 * rather than a guarantee.
 *
 * Note the task/project entries are listed AHEAD of `@t`/`@p` existing. A kind
 * with no prefix cannot resolve anyway, so today they are inert — but wiring
 * them now means the gate cannot be forgotten when those kinds land.
 */
const HANDLE_FORBIDDEN: Record<string, (args: Record<string, unknown>) => boolean> = {
  notebook_delete: () => true,                       // purges embeddings; no undo
  library_delete:  a => a.hard === true,             // soft delete is recoverable
  manage_task:     a => a.action === 'delete' && a.hard === true,
  manage_project:  a => a.action === 'delete' && a.hard === true,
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
 * out of scope: no ID-taking tool nests its id, and walking arbitrary depth is
 * how a content-bearing field gets rewritten by accident.
 */
export function resolveAliasArgs(
  toolName: string,
  args: unknown,
  sessionId: string | null | undefined,
): AliasSubstitution[] {
  const out: AliasSubstitution[] = [];
  if (!args || typeof args !== 'object' || Array.isArray(args)) return out;

  const bag = args as Record<string, unknown>;

  // Irreversible call: refuse the WHOLE args object rather than per-param, so a
  // future param addition cannot slip through a gate that only covered the ids
  // we happened to know about today.
  const forbid = HANDLE_FORBIDDEN[toolName];
  if (forbid?.(bag)) {
    const attempted = Object.entries(bag)
      .filter(([, v]) => isAlias(v))
      .map(([k]) => k);
    if (attempted.length) {
      logger.warn('id-alias: refused handle on an irreversible call — real id required', {
        tool: toolName, params: attempted.join(','),
      });
    }
    return out;
  }

  const perTool = BY_TOOL[toolName] ?? {};

  for (const [param, value] of Object.entries(bag)) {
    if (typeof value !== 'string') continue;
    const spec = BY_PARAM_NAME[param] ?? perTool[param];
    if (!spec) continue;               // not a declared id param — never touch

    // resolveAlias performs grammar + checksum + kind + scope checks and returns
    // null on any failure, so an undeclared kind or a slipped digit lands here
    // as "no substitution" rather than as a wrong id.
    const real = resolveAlias(value, spec.kinds, { sessionId, facet: spec.facet });
    if (!real) continue;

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
