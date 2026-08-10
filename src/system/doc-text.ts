// Verbatim document-text retrieval for notebook sources.
// Implements a two-tier ladder: T1 = pre-parsed markdown from chat_attachments,
// T3 = byte-exact re-parse via a fresh signed URL + DocuFlow. (T2 chunk
// reconstruction is intentionally out of scope for this unit — see spec.)
//
// Load-bearing design choices:
//   - Ranged by default: a full 451K–835K char dump is an anti-feature.
//   - `fidelity` is a compile-time discriminated union: T1 can only ever be
//     `'parsed'`, T3 only ever `'exact'`.
//   - Authz is notebook membership + canonical authorizeAttachmentAccess().
//   - Volume guard lives here, not in generic middleware.

import type { ToolContext } from '../tools/context';
import { getSupabase } from '../db/supabase';
import { getChatAttachmentById } from '../db';
import { authorizeAttachmentAccess, getAttachment } from './attachment-registry';
import * as docStore from './doc-store';
import { logHive } from './hive-mind';
import { getNotebook, listNotebookSources, resolveNotebookId } from './doc-notebooks';
import type { ChunkMetadata } from '../kb/kb-chunker';
// Range constants + heading lookup live in doc-range.ts so the Library
// (verbatim storage) and this notebook path cannot drift apart. Two private
// copies of "how do I address a span of text" is the duplicate-definition
// antipattern caught twice in the ACL/SSRF reviews.
import { DEFAULT_CHAR_LIMIT, ABSOLUTE_CHAR_LIMIT, findSectionHeading } from './doc-range';

export interface NotebookSourceTextRange {
  section?: string;
  page_start?: number;
  page_end?: number;
  char_offset?: number;
  char_limit?: number;
}

export interface NotebookSourceTextInput extends NotebookSourceTextRange {
  notebook_id?: string;
  attachment_id: string;
}

interface BaseSuccessResult {
  ok: true;
  notebook_id: string;
  attachment_id: string;
  text: string;
  range: { char_offset: number; char_limit: number; requested: NotebookSourceTextRange };
  truncated: boolean;
  next_cursor?: number;
  total_chars: number;
}

/** T1: pre-parsed markdown. `fidelity:'exact'` is structurally unreachable. */
export interface Tier1Result extends BaseSuccessResult {
  tier: 1;
  fidelity: 'parsed';
}

/** T3: fresh re-parse from the raw document. `fidelity:'parsed'` is structurally unreachable. */
export interface Tier3Result extends BaseSuccessResult {
  tier: 3;
  fidelity: 'exact';
}

export type NotebookSourceTextResult = Tier1Result | Tier3Result | { ok: false; error: string };

/** Public entry point for `notebook_get_source_text`. */
export async function getNotebookSourceText(
  input: NotebookSourceTextInput,
  ctx: ToolContext,
  deps?: {
    mintDocSignedUrl?: typeof docStore.mintDocSignedUrl;
    parseDocViaUrl?: typeof docStore.parseDocViaUrl;
  },
): Promise<NotebookSourceTextResult> {
  const notebookId = await resolveNotebookId(input.notebook_id ?? undefined, ctx.sessionId ?? null);
  if (!notebookId) {
    return { ok: false, error: 'no notebook_id given and no active notebook — call notebook_use first' };
  }

  const nb = await getNotebook(notebookId);
  if (!nb) return { ok: false, error: `notebook "${notebookId}" not found` };

  // Notebook membership is the scoping primitive: the attachment must be a source
  // in this notebook (M8). This is cheaper and safer than re-deriving session ACLs.
  const srcRes = await listNotebookSources(notebookId);
  if (!srcRes.ok) return { ok: false, error: srcRes.error ?? 'list sources failed' };
  const sources = srcRes.data ?? [];
  if (!sources.some(s => s.attachment_id === input.attachment_id)) {
    return { ok: false, error: `attachment "${input.attachment_id}" is not a source in notebook "${notebookId}"` };
  }

  // Load the attachment and enforce the canonical, fail-closed access check (M4).
  const rec = getAttachment(input.attachment_id);
  if (!rec) return { ok: false, error: `no attachment "${input.attachment_id}" — it may have expired or never existed` };
  const authz = authorizeAttachmentAccess(rec, ctx.sessionId);
  if (!authz.ok) return authz;

  // ── Resolve full text and tier ─────────────────────────────────────────────
  let fullText: string | null = null;
  let tier: 1 | 3 = 1;

  // T1: in-memory parsed cache or durable parsed_markdown.
  if (rec.parsedContent?.markdown) {
    fullText = rec.parsedContent.markdown;
    tier = 1;
  } else {
    const row = getChatAttachmentById(input.attachment_id);
    if (row?.parsed_markdown) {
      fullText = row.parsed_markdown;
      tier = 1;
    }
  }

  // T3: fall back to a fresh signed-URL re-parse.
  if (!fullText) {
    const exact = await fetchExactMarkdown(input.attachment_id, deps);
    if (!exact.ok) return { ok: false, error: exact.error };
    fullText = exact.markdown;
    tier = 3;
  }

  const totalChars = fullText.length;

  // ── Resolve addressing ─────────────────────────────────────────────────────
  const requested: NotebookSourceTextRange = {
    section: input.section,
    page_start: input.page_start,
    page_end: input.page_end,
    char_offset: input.char_offset,
    char_limit: input.char_limit,
  };

  let charOffset = input.char_offset ?? 0;
  let charLimit = input.char_limit ?? DEFAULT_CHAR_LIMIT;
  let limitSource: 'explicit' | 'default' | 'clamped' = input.char_limit === undefined ? 'default' : 'explicit';

  // Hard ceiling on requested volume (M6).
  if (charLimit > ABSOLUTE_CHAR_LIMIT) {
    logHive(
      'tool_call',
      `notebook_get_source_text clamped char_limit ${charLimit} → ${ABSOLUTE_CHAR_LIMIT}`,
      ctx.agentId ?? undefined,
      { notebookId, attachmentId: input.attachment_id, requestedLimit: charLimit },
    );
    charLimit = ABSOLUTE_CHAR_LIMIT;
    limitSource = 'clamped';
  }
  if (charLimit < 0) charLimit = 0;
  if (charOffset < 0) charOffset = 0;

  // Section/page are first-class when chunk metadata exists. If the caller did
  // not explicitly supply char_offset, try to translate metadata into a text span.
  if (input.char_offset === undefined && (input.section !== undefined || input.page_start !== undefined || input.page_end !== undefined)) {
    const span = await resolveMetadataSpan(input.attachment_id, fullText, requested);
    if (span) {
      charOffset = span.start;
      if (input.char_limit === undefined) {
        charLimit = Math.min(ABSOLUTE_CHAR_LIMIT, Math.max(0, span.end - span.start));
      }
    } else if (input.section !== undefined) {
      // Fallback: locate the section heading directly in the full text.
      const idx = findSectionHeading(fullText, input.section);
      if (idx !== -1) charOffset = idx;
    }
  }

  if (charOffset > totalChars) charOffset = totalChars;
  let end = charOffset + charLimit;
  if (end > totalChars) end = totalChars;
  // `truncated` signals pagination is available. Explicit small ranges are not
  // "truncated" — the caller got exactly what they asked for. Defaults/clamped
  // limits truncate the remaining document.
  const truncated = end < totalChars && (limitSource === 'default' || limitSource === 'clamped');
  const text = fullText.slice(charOffset, end);

  const base: Omit<BaseSuccessResult, 'ok'> & { ok: true } = {
    ok: true,
    notebook_id: notebookId,
    attachment_id: input.attachment_id,
    text,
    range: { char_offset: charOffset, char_limit: text.length, requested },
    truncated,
    total_chars: totalChars,
  };

  if (tier === 1) {
    const result: Tier1Result = { ...base, tier: 1, fidelity: 'parsed' };
    return result;
  }

  const result: Tier3Result = { ...base, tier: 3, fidelity: 'exact' };
  return result;
}

async function fetchExactMarkdown(
  attachmentId: string,
  deps?: {
    mintDocSignedUrl?: typeof docStore.mintDocSignedUrl;
    parseDocViaUrl?: typeof docStore.parseDocViaUrl;
  },
): Promise<{ ok: true; markdown: string } | { ok: false; error: string }> {
  const mint = deps?.mintDocSignedUrl ?? docStore.mintDocSignedUrl;
  const parse = deps?.parseDocViaUrl ?? docStore.parseDocViaUrl;

  const row = getChatAttachmentById(attachmentId);
  if (!row?.storage_bucket || !row?.storage_path) {
    return { ok: false, error: 'raw document is no longer available; cannot re-parse for exact text' };
  }

  const signed = await mint(row.storage_bucket, row.storage_path, 3600);
  if (!signed) return { ok: false, error: 'failed to mint signed URL for raw document' };

  const parsed = await parse(signed, { title: row.name });
  if (!parsed.ok) return { ok: false, error: parsed.error ?? 're-parse failed' };

  return { ok: true, markdown: parsed.markdown ?? '' };
}

interface TextSpan { start: number; end: number }

async function resolveMetadataSpan(
  attachmentId: string,
  fullText: string,
  range: NotebookSourceTextRange,
): Promise<TextSpan | null> {
  try {
    const { data, error } = await getSupabase()
      .from('doc_chunks')
      .select('chunk_index,content,metadata')
      .eq('attachment_id', attachmentId)
      .order('chunk_index', { ascending: true });
    if (error || !data?.length) return null;

    const chunks = (data as Array<{ chunk_index: number; content: string; metadata?: ChunkMetadata }>);

    let matched: typeof chunks = [];
    if (range.section !== undefined) {
      const want = range.section.trim();
      matched = chunks.filter(c => {
        if (!c.metadata || !want) return false;
        const m = c.metadata;
        if (m.section?.trim() === want) return true;
        return m.headers?.some(h => h.trim() === want || h.replace(/^#+\s+/, '').trim() === want) ?? false;
      });
    } else if (range.page_start !== undefined || range.page_end !== undefined) {
      const ps = range.page_start ?? Number.MIN_SAFE_INTEGER;
      const pe = range.page_end ?? Number.MAX_SAFE_INTEGER;
      matched = chunks.filter(c => {
        if (!c.metadata) return false;
        const m = c.metadata;
        return (
          m.page_start !== undefined &&
          m.page_end !== undefined &&
          m.page_start <= pe &&
          m.page_end >= ps
        );
      });
    }
    if (!matched.length) return null;

    const first = matched[0];
    const last = matched[matched.length - 1];

    const start = fullText.indexOf(first.content);
    if (start === -1) return null;
    let end = fullText.indexOf(last.content);
    if (end === -1) return null;
    end += last.content.length;

    return { start, end };
  } catch {
    return null;
  }
}
