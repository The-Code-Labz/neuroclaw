// Pure, storage-agnostic text-range resolution.
//
// Extracted so the Library (verbatim storage) and the notebook source-text path
// share ONE definition of "how do I turn section/page/offset into a text span".
// Two copies of this logic would drift silently — the same duplicate-set
// antipattern that was caught twice in the ACL/SSRF work.
//
// Nothing here touches Supabase, notebooks, doc_chunks, or the network.

export interface TextRangeRequest {
  section?: string;
  page_start?: number;
  page_end?: number;
  char_offset?: number;
  char_limit?: number;
}

export interface ResolvedRange {
  charOffset: number;
  charLimit: number;
  /** 'default' and 'clamped' mean the caller did not get the whole remainder. */
  limitSource: 'explicit' | 'default' | 'clamped';
  clamped: boolean;
}

export const DEFAULT_CHAR_LIMIT = 40000;
export const ABSOLUTE_CHAR_LIMIT = 80000;

/**
 * Locate a markdown heading by text. Returns the character index of the
 * heading line, or -1. Matches `## Chapter 7` style headings case-insensitively.
 */
export function findSectionHeading(fullText: string, section: string): number {
  const want = section.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!want) return -1;
  const re = new RegExp(`^#{0,6}\\s*${want}\\s*$`, 'im');
  const m = re.exec(fullText);
  return m ? m.index : -1;
}

/**
 * Find the end of a section: the next heading at the same-or-shallower level,
 * or end of document. Keeps "give me section X" from returning the entire rest
 * of the book.
 */
export function findSectionEnd(fullText: string, headingStart: number): number {
  const lineEnd = fullText.indexOf('\n', headingStart);
  if (lineEnd === -1) return fullText.length;

  const headingLine = fullText.slice(headingStart, lineEnd);
  const levelMatch = /^(#{1,6})\s/.exec(headingLine);
  // Not an ATX heading (matched a bare line) — fall back to end of document.
  if (!levelMatch) return fullText.length;
  const level = levelMatch[1].length;

  // Next heading at depth <= level terminates this section.
  const re = new RegExp(`^#{1,${level}}\\s`, 'm');
  const rest = fullText.slice(lineEnd);
  const m = re.exec(rest);
  return m ? lineEnd + m.index : fullText.length;
}

/**
 * DocuFlow emits page breaks for paginated formats. Locate the span covering
 * [pageStart, pageEnd]. Returns null when the document carries no page markers,
 * so the caller can fall back honestly rather than inventing a range.
 */
export function findPageSpan(
  fullText: string,
  pageStart?: number,
  pageEnd?: number,
): { start: number; end: number } | null {
  // Common DocuFlow / pandoc page-marker shapes.
  const markerRe = /^(?:---\s*)?(?:\[?page\s+(\d+)\]?|<!--\s*page[:\s]+(\d+)\s*-->)\s*(?:---)?\s*$/gim;
  const pages: Array<{ page: number; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(fullText)) !== null) {
    const n = parseInt(m[1] ?? m[2] ?? '', 10);
    if (Number.isFinite(n)) pages.push({ page: n, index: m.index });
  }
  if (!pages.length) return null;

  const ps = pageStart ?? Number.MIN_SAFE_INTEGER;
  const pe = pageEnd ?? pageStart ?? Number.MAX_SAFE_INTEGER;

  const first = pages.find(p => p.page >= ps);
  if (!first) return null;

  const afterIdx = pages.findIndex(p => p.page > pe);
  const end = afterIdx === -1 ? fullText.length : pages[afterIdx].index;
  return { start: first.index, end: Math.max(first.index, end) };
}

/**
 * Turn a caller's range request into concrete offsets against `fullText`.
 * Never throws. Always clamps to the absolute ceiling — an unbounded dump of a
 * 800K-char book is an anti-feature, not a convenience.
 */
export function resolveTextRange(fullText: string, requested: TextRangeRequest): ResolvedRange {
  const totalChars = fullText.length;

  let charOffset = requested.char_offset ?? 0;
  let charLimit = requested.char_limit ?? DEFAULT_CHAR_LIMIT;
  let limitSource: ResolvedRange['limitSource'] = requested.char_limit === undefined ? 'default' : 'explicit';
  let clamped = false;

  if (charLimit > ABSOLUTE_CHAR_LIMIT) {
    charLimit = ABSOLUTE_CHAR_LIMIT;
    limitSource = 'clamped';
    clamped = true;
  }
  if (charLimit < 0) charLimit = 0;
  if (charOffset < 0) charOffset = 0;

  // Section / page addressing only applies when the caller did not pin an
  // explicit char_offset (an explicit offset is the most specific instruction).
  if (requested.char_offset === undefined) {
    if (requested.section !== undefined) {
      const start = findSectionHeading(fullText, requested.section);
      if (start !== -1) {
        charOffset = start;
        if (requested.char_limit === undefined) {
          const end = findSectionEnd(fullText, start);
          charLimit = Math.min(ABSOLUTE_CHAR_LIMIT, Math.max(0, end - start));
        }
      }
    } else if (requested.page_start !== undefined || requested.page_end !== undefined) {
      const span = findPageSpan(fullText, requested.page_start, requested.page_end);
      if (span) {
        charOffset = span.start;
        if (requested.char_limit === undefined) {
          charLimit = Math.min(ABSOLUTE_CHAR_LIMIT, Math.max(0, span.end - span.start));
        }
      }
    }
  }

  if (charOffset > totalChars) charOffset = totalChars;

  return { charOffset, charLimit, limitSource, clamped };
}
