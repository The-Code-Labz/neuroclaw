/**
 * Resolve short handles (`@f0001nw`, `@d0003qi`, `@b0001rs`) in tool ARGUMENTS, immediately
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
import { isStaticTool } from './registry';
import { logger } from '../utils/logger';

/** What a parameter will accept, and (for files) which registration it wants. */
interface ParamSpec {
  kinds: readonly AliasKind[];
  facet?: FileFacet;
}

/**
 * Param names whose meaning is unambiguous across every tool WE DEFINE.
 *
 * That qualifier is the whole safety argument, and the original wording ("every
 * tool") was wrong. `invokeTool` is the choke point for FOUR tool sources, two
 * of which carry schemas this repo never wrote: operator-registered remote MCP
 * servers (`mcp__<server>__<tool>`, synthesized with a `z.looseObject({})`
 * passthrough schema) and MCP-backed agent tools (`agent__*`). A Notion- or
 * Jira-style server is free to name a field `document_id` for something with no
 * relation to our Library, and this map would have rewritten it before the
 * remote call — precisely the "corrupt a param not meant for this layer"
 * failure that id-alias.ts rule 2 forbids. Found by A.S.A.G.I at review.
 *
 * `resolveAliasArgs` therefore gates on `isStaticTool` before consulting this
 * map. An allowlist, not an `mcp__` prefix denylist: `agent__*` also reaches
 * `invokeTool`, and a denylist fails OPEN on whatever prefix is added next.
 */
const BY_PARAM_NAME: Record<string, ParamSpec> = {
  attachment_id: { kinds: ['file'],     facet: 'attachment' },
  attachmentId:  { kinds: ['file'],     facet: 'attachment' },
  upload_id:     { kinds: ['file'],     facet: 'upload' },
  uploadId:      { kinds: ['file'],     facet: 'upload' },
  document_id:   { kinds: ['document'] },
  notebook_id:   { kinds: ['notebook'] },

  // The image/video SOURCE param, shared by 12 tools (venice_image_edit,
  // abacus_image, voidai_image, voidai_gpt_image, voidai_gemini_pro_image,
  // kie_image, fal_image, fal_video, …). Declared globally rather than per-tool
  // because the name carries ONE meaning across every one of them: "the source
  // image", documented on each as accepting a session upload id.
  //
  // FACET IS 'upload', NOT 'attachment', AND THAT IS LOAD-BEARING.
  // image-input.ts:readLocalBytes resolves an id via getUpload(sessionId, raw)
  // — the session-UPLOAD registry. Handing it an attachment UUID would miss,
  // fall through the path branch, and land in the legacy "assume it is already
  // base64" tail, which forwards the raw id to the provider verbatim. The
  // observable result is a provider 400 that names the IMAGE as corrupt, i.e.
  // the exact failure this entry exists to remove — so the wrong facet here is
  // not a no-op, it is an invisible re-break.
  //
  // WHY THIS PARAM AND NOT A GENERAL `path`/`url` SWEEP: this is the measured
  // one. See the degenerate-loop measurement in system/id-alias.ts — a 36-char
  // UUID is not merely mistyped on the local models, it can send them into an
  // unbounded self-correction loop INSIDE the tool-call argument, which
  // destroys the whole turn upstream of any tool. No server-side validation can
  // catch that, because no tool is ever reached.
  //
  // NO BASE64 COLLISION: this param also accepts a bare base64 blob, but '@' is
  // not in the base64 alphabet, so a payload can never match the handle
  // grammar. Asserted by test rather than assumed.
  input_image:   { kinds: ['file'],     facet: 'upload' },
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
 *
 * THIS GATE IS NAME-KEYED, BUT THE SIDE EFFECT IS HANDLER-KEYED — so every
 * ALIAS of an irreversible tool must be listed too, or the gate is bypassable
 * by spelling. The first draft listed only `notebook_delete`, which left FIVE
 * doors open onto two handlers:
 *   nbDelete       -> notebooklm_delete, nb_delete        (gate said "safe")
 *   nbDeleteSource -> notebook_delete_source, notebooklm_source_delete,
 *                     nb_delete_source
 * A.S.A.G.I found the `nbDeleteSource` family at review; the two `nbDelete`
 * aliases turned up while verifying that finding — i.e. the gate that WAS
 * written could be walked around by calling `nb_delete` instead. That is the
 * same "guarded 1 of 3 doors" shape doc-notebooks.ts:363 already records for
 * this exact handler. `deleteNotebookSource` is not the lesser case: its own
 * comment measures the blast radius as identical to `deleteNotebook` (the tail
 * cascades into `deleteDocChunks()`) and notes it is exercised FAR more often.
 *
 * Drift is caught by a test that reads the registry, groups by handler, and
 * asserts every sibling name of a listed tool is also listed — so adding a
 * fourth alias fails CI rather than silently reopening a door.
 */
const HANDLE_FORBIDDEN: Record<string, (args: Record<string, unknown>) => boolean> = {
  // nbDelete — purges embeddings; no undo. All three spellings.
  notebook_delete:          () => true,
  notebooklm_delete:        () => true,
  nb_delete:                () => true,
  // nbDeleteSource — cascades into deleteDocChunks(); no undo. All three.
  notebook_delete_source:   () => true,
  notebooklm_source_delete: () => true,
  nb_delete_source:         () => true,
  // libDelete — soft delete is recoverable, so only the hard path is gated.
  library_delete:  a => a.hard === true,
  manage_task:     a => a.action === 'delete' && a.hard === true,
  manage_project:  a => a.action === 'delete' && a.hard === true,
};

/** The gated tool names, exported so the drift test can assert alias coverage
 *  against the live registry rather than by regexing this file's source. */
export const HANDLE_FORBIDDEN_TOOLS: readonly string[] = Object.keys(HANDLE_FORBIDDEN);

export interface AliasSubstitution {
  param: string;
  from:  string;
  to:    string;
}

/**
 * The handle grammar WITHOUT its leading `@`, length-anchored.
 *
 * WHY THIS EXISTS — measured, not anticipated. The sigil is the one character
 * of the token that carries no information: it is not part of the kind, the
 * seq, or the checksum, so a model that drops it has typed the handle
 * CORRECTLY and still misses. Production row (run_steps, 2026-10-20 18:21:07,
 * get_upload): `{"id":"f0001nw"}` against a live `@f0001nw` in that very
 * session. The not-found text then printed `@f0001nw` back as the thing to
 * copy, i.e. the system displayed the answer to its own error and could not
 * resolve it. One row lookup away the whole time.
 *
 * This is NOT the same defect class as the UUID corruption this layer was
 * built for. Those rows mutate the payload (`ffc522f7-aee1-45fa` ->
 * `ffc522f7-anr1-a5fa`, one even arriving with markdown bold inside the id) and
 * MUST fail. Here every informational byte is intact and only the sigil is
 * absent, so refusing is pure loss.
 *
 * ── WHY ACCEPTING IT IS SAFE HERE, AND ONLY HERE ───────────────────────────
 * Three independent gates still run, in this order, and all three must pass:
 *   1. ELIGIBILITY — the param is already in BY_PARAM_NAME/BY_TOOL. A bare
 *      token in a bash command, a prompt, or a search query is never even
 *      considered, exactly as before. This widens the GRAMMAR, never the set
 *      of params.
 *   2. CHECKSUM — parseHandle still validates it, so a slipped digit misses.
 *   3. SCOPE LOOKUP — the token must name a row minted in this session.
 * A miss still passes the literal through untouched, so the failure mode is
 * today's not-found, never a wrong id.
 *
 * WHAT ACTUALLY STOPS A LONGER VALUE FROM BEING REWRITTEN — stated precisely,
 * because the obvious answer is wrong. It is NOT the `$` below. It is that this
 * prepends to the WHOLE trimmed value and never to a match: feed it
 * `d0003qi-c177-4753-…` and it produces `@d0003qi-c177-4753-…`, which
 * `parseHandle`'s own anchored HANDLE_RE then rejects. Mutation-tested —
 * deleting the `$` here leaves every test green, whereas rewriting this to
 * `` `@${m[0]}` `` reds the prefix assertion immediately. So the invariant to
 * preserve is "prepend to the whole string"; the `$` is a cheap second fence
 * that documents intent and short-circuits before the DB, not the defence.
 *
 * (Said plainly because the first draft of this comment claimed the anchor was
 * load-bearing and the measurement disagreed. Real ids in these params are
 * 36-char UUIDs and production has several that OPEN handle-shaped —
 * `d061c088-…`, `b07a6ca6-…`, `d0a5b907-…` — but a UUID is hex, so a checksum
 * landing inside [a-f] is a minority of the space and sampling real rows
 * under-tests this path. The test builds its fixture from a minted token
 * instead.)
 *
 * CHECKSUMMED GRAMMAR ONLY — the legacy `@f12` form is deliberately excluded.
 * It carries no checksum, so gate 2 does not exist for it; sigil-less `f1`
 * would then be a 2-character token resolving on shape alone, which is
 * plausible real data. The legacy form keeps requiring its `@`.
 *
 * WHY NOT RELAX `parseHandle` ITSELF. The canonical token includes the sigil —
 * it is what `formatHandle` emits, what the context block advertises, and what
 * is stored in `id_aliases.alias`. Making `@` optional in the global predicate
 * would make `isAlias('f0001nw')` true everywhere, including in any future
 * caller that scans values rather than declared params — the exact corruption
 * shape id-alias.ts rule 2 forbids. The tolerance belongs at the param-gated
 * boundary, so it cannot leak past the eligibility check.
 */
const SIGIL_LESS_RE = /^[a-z]\d{4}[a-z]{2}$/;

/** Prepend the missing `@` when a value is a sigil-less checksummed handle.
 *  Anything else is returned byte-identical, including values that already
 *  carry the sigil.
 *
 *  `@${v}` — the whole trimmed value, NEVER a regex match. See the note above:
 *  that is the property that keeps a longer value from being rewritten. */
function restoreSigil(value: string): string {
  const v = value.trim().toLowerCase();
  return SIGIL_LESS_RE.test(v) ? `@${v}` : value;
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

  // FOREIGN SCHEMA: do not touch the args at all. `invokeTool` is the choke
  // point for four tool sources, and two of them (remote MCP servers, and
  // `agent__*` MCP-backed agents) carry schemas this repo never wrote — so the
  // meaning of a param named `document_id` there is unknowable, and rewriting
  // it would corrupt an argument this layer has no business reading. Gated on
  // the tool being one WE define, not on an `mcp__` prefix: a prefix denylist
  // fails open on the next prefix someone adds.
  //
  // Deliberately NOT `findTool` — that falls back to `findMcpRegistryTool`, so
  // every remote tool would pass and the check would be vacuous.
  if (!isStaticTool(toolName)) return out;

  const bag = args as Record<string, unknown>;

  // Irreversible call: refuse the WHOLE args object rather than per-param, so a
  // future param addition cannot slip through a gate that only covered the ids
  // we happened to know about today.
  const forbid = HANDLE_FORBIDDEN[toolName];
  if (forbid?.(bag)) {
    // Sigil-restored before the predicate for the same reason the resolution
    // loop does it: the REFUSAL is unaffected either way (this branch returns
    // without substituting), but the warning is the only signal that an agent
    // tried a handle on an irreversible call. Matching on the strict grammar
    // alone would let the sigil-less attempt go unlogged — a diagnostic that
    // goes quiet on a near-miss is worse than no diagnostic, because it reads
    // as "nobody tried".
    const attempted = Object.entries(bag)
      .filter(([, v]) => typeof v === 'string' && isAlias(restoreSigil(v)))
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
    //
    // restoreSigil only ever ADDS a missing `@` to a 7-char token in a param
    // already declared above; everything else reaches resolveAlias unchanged.
    // See SIGIL_LESS_RE for the measurement and the three gates that still run.
    const real = resolveAlias(restoreSigil(value), spec.kinds, { sessionId, facet: spec.facet });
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
