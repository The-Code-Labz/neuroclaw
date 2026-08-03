// Header/size-aware markdown chunking. Keeps chunks <= maxChars (~500 tokens)
// and prefers splitting on markdown headers, then blank lines, then hard length.
import { config } from '../config';

// ── V3: hierarchical chunking with metadata (spec: 2026-08-02-notebook-rag-7-8-overhaul)
//
// Returns structured units instead of plain strings so doc_chunks can carry
// section headers, page estimates, and normalized position for richer citations
// and stricter source scoping.

export interface ChunkMetadata {
  headers: string[];      // header chain, leaf last, e.g. ["# Part I", "## Chapter 13"]
  section?: string;       // leaf header text (without #)
  level?: number;         // markdown header level (1-6)
  page_start?: number;    // estimated PDF page start
  page_end?: number;      // estimated PDF page end
  position?: number;      // 0..1 normalized position through document
}

export interface ChunkUnit {
  content: string;
  metadata: ChunkMetadata;
}

export interface ChunkOptions {
  maxChars?: number;      // target chunk body length
  overlapChars?: number;  // trailing overlap copied to next chunk
  totalPages?: number;    // total PDF pages for page estimation
}

export function chunkMarkdown(md: string, maxChars = config.kb.chunkMaxChars): string[] {
  const text = (md ?? '').trim();
  if (!text) return [];
  // Split into blocks on headers (keep the header with its section) and blank lines.
  const blocks = text.split(/\n(?=#{1,6}\s)/g).flatMap(sec => sec.split(/\n{2,}/g));
  const chunks: string[] = [];
  let cur = '';
  const push = () => { const t = cur.trim(); if (t) chunks.push(t); cur = ''; };

  for (const block of blocks) {
    const b = block.trim();
    if (!b) continue;
    if (b.length > maxChars) {
      push();
      // Hard-split an oversized block on whitespace.
      for (let i = 0; i < b.length; i += maxChars) chunks.push(b.slice(i, i + maxChars).trim());
      continue;
    }
    if (cur.length + b.length + 2 > maxChars) push();
    cur += (cur ? '\n\n' : '') + b;
  }
  push();
  return chunks.filter(Boolean);
}

// ── V2: sentence-aware chunking with overlap (spec: notebook-rag-v2 §3.2) ─────
//
// Two improvements over chunkMarkdown:
//   1. NEVER splits mid-sentence — a section is packed sentence-by-sentence, and
//      one long sentence is allowed to push a chunk over target rather than being
//      cut. This keeps citations quotable and answers coherent.
//   2. Adds ~overlapChars of trailing text from the previous chunk to the head of
//      the next, so a fact straddling a chunk boundary appears whole in at least
//      one chunk (better recall on boundary-crossing questions).
//
// The header chain for a section is prepended to the FIRST chunk of that section
// (heading context lives in `content`, not a separate metadata column — the
// doc_chunks row shape is unchanged).

/** Split a run of text into sentences without dropping the delimiter. Falls back
 *  to the whole string when there are no sentence terminators (e.g. a heading). */
function splitSentences(text: string): string[] {
  const t = text.trim();
  if (!t) return [];
  // Break after ., !, ? that are followed by whitespace + a likely sentence start.
  const parts = t.split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])/g);
  return parts.map(s => s.trim()).filter(Boolean);
}

/** Extract the header line(s) that open a section block, if any. */
function leadingHeader(block: string): string | null {
  const first = block.split('\n', 1)[0]?.trim() ?? '';
  return /^#{1,6}\s/.test(first) ? first : null;
}

export function chunkMarkdownV2(md: string, maxChars = 1200, overlapChars = 180): string[] {
  const text = (md ?? '').trim();
  if (!text) return [];
  // Section boundaries first — keep each header with the prose that follows it.
  const sections = text.split(/\n(?=#{1,6}\s)/g).map(s => s.trim()).filter(Boolean);

  const chunks: string[] = [];

  for (const section of sections) {
    const header = leadingHeader(section);
    // Body = section minus its own header line (header is re-attached per chunk head).
    const body = header ? section.slice(header.length).trim() : section;

    // Sentence units within the section, preserving paragraph gaps as unit joins.
    const sentences: string[] = [];
    for (const para of body.split(/\n{2,}/g)) {
      const p = para.trim();
      if (!p) continue;
      for (const s of splitSentences(p)) sentences.push(s);
    }
    if (!sentences.length && header) { chunks.push(header); continue; }

    let cur = '';
    const flush = () => {
      const bodyText = cur.trim();
      if (!bodyText) return;
      // Prepend the header chain to EVERY chunk of the section so heading context
      // is preserved even when a fact relevant to the question lands in a later
      // chunk (Fix 16). The first chunk keeps the full header; later chunks keep
      // the header lineage so citations remain meaningful.
      const head = header ? `${header}\n` : '';
      chunks.push((head + bodyText).trim());
      // Seed the next chunk with the trailing overlapChars of this one, snapped
      // to a sentence boundary so the overlap is itself whole sentences.
      if (overlapChars > 0 && bodyText.length > overlapChars) {
        const tail = bodyText.slice(-overlapChars);
        const snap = tail.search(/[.!?]\s+/);
        cur = (snap >= 0 ? tail.slice(snap + 1) : tail).trim();
      } else {
        cur = '';
      }
    };

    for (const sentence of sentences) {
      // A single sentence longer than the target: hard-split it on its own.
      if (sentence.length > maxChars) {
        if (cur.trim()) flush();
        for (let i = 0; i < sentence.length; i += maxChars) {
          const head = header ? `${header}\n` : '';
          chunks.push((head + sentence.slice(i, i + maxChars)).trim());
        }
        cur = '';
        continue;
      }
      // Would adding this sentence overflow? Flush first (never split the sentence).
      if (cur && cur.length + sentence.length + 1 > maxChars) flush();
      cur += (cur ? ' ' : '') + sentence;
    }
    if (cur.trim()) {
      const head = header ? `${header}\n` : '';
      chunks.push((head + cur.trim()).trim());
    }
  }
  return chunks.filter(Boolean);
}

// ── V3: hierarchical chunking with metadata (spec: 2026-08-02-notebook-rag-7-8-overhaul)
//
// Returns structured units instead of plain strings so doc_chunks can carry
// section headers, page estimates, and normalized position for richer citations
// and stricter source scoping.

const PAGE_MARKER_RE = /(?:<!--\s*page\s*(\d+)\s*-->|<!-{2,}\s*page\s*(\d+)\s*-{2,}>|^\s*Page\s+(\d+)\s*$)/gim;
const FORM_FEED_RE = /\f/g;
const HEADER_RE = /^(#{1,6})\s+(.+)$/m;

function extractHeader(line: string): { level: number; text: string } | null {
  const m = HEADER_RE.exec(line);
  if (!m) return null;
  return { level: m[1].length, text: m[2].trim() };
}

/** Heuristic: epigraphs/quotations are often rendered by PDF parsers as
 *  markdown headers, but they end with sentence punctuation and are long.
 *  Real headers rarely end with a period/exclamation/question mark. */
function isQuoteHeader(text: string): boolean {
  const t = text.trim();
  if (t.length <= 40) return false;
  return /[.!?]["']?$/.test(t);
}

/** Split markdown into sections while preserving each section's original
 *  character offset so page estimation can be accurate. */
function splitIntoSections(md: string): Array<{ offset: number; text: string }> {
  const out: Array<{ offset: number; text: string }> = [];
  const re = /\n(?=#{1,6}\s)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    const slice = md.slice(last, m.index).trim();
    if (slice) out.push({ offset: last, text: slice });
    last = m.index + 1; // keep the header at the start of the next section
  }
  const tail = md.slice(last).trim();
  if (tail) out.push({ offset: last, text: tail });
  return out;
}

/** Pull all explicit page markers out of markdown and map them to character offsets. */
function extractPageMarkers(md: string): Array<{ charOffset: number; page: number }> {
  const out: Array<{ charOffset: number; page: number }> = [];
  let m: RegExpExecArray | null;
  PAGE_MARKER_RE.lastIndex = 0;
  while ((m = PAGE_MARKER_RE.exec(md)) !== null) {
    const page = Number(m[1] ?? m[2] ?? m[3]);
    if (page > 0) out.push({ charOffset: m.index, page });
  }
  FORM_FEED_RE.lastIndex = 0;
  let page = 1;
  while ((m = FORM_FEED_RE.exec(md)) !== null) {
    out.push({ charOffset: m.index, page });
    page++;
  }
  return out.sort((a, b) => a.charOffset - b.charOffset);
}

/** Given a character offset and marker list, estimate the current page. */
function pageAtOffset(
  offset: number,
  markers: Array<{ charOffset: number; page: number }>,
  totalPages?: number,
  docLength?: number,
): number | undefined {
  if (markers.length === 0) {
    if (!totalPages || !docLength || docLength <= 0) return undefined;
    return Math.max(1, Math.min(totalPages, Math.ceil((offset / docLength) * totalPages)));
  }
  let prev = markers[0];
  // Content before the first explicit marker is assumed to be on page 1.
  if (offset < prev.charOffset) return 1;
  for (let i = 1; i < markers.length; i++) {
    const cur = markers[i];
    if (offset >= prev.charOffset && offset < cur.charOffset) {
      const ratio = (offset - prev.charOffset) / (cur.charOffset - prev.charOffset);
      return Math.max(prev.page, Math.min(cur.page, Math.round(prev.page + ratio * (cur.page - prev.page))));
    }
    prev = cur;
  }
  return prev.page;
}

export function chunkMarkdownV3(md: string, options: ChunkOptions = {}): ChunkUnit[] {
  const text = (md ?? '').trim();
  if (!text) return [];

  const maxChars = options.maxChars ?? 1200;
  const overlapChars = options.overlapChars ?? 180;
  const totalPages = options.totalPages;
  const markers = extractPageMarkers(text);
  const docLength = text.length;

  const rawSections = splitIntoSections(text);
  const units: ChunkUnit[] = [];

  let chunkCounter = 0;
  const totalEstimate = Math.max(1, Math.ceil(text.length / (maxChars * 0.7)));

  for (const sec of rawSections) {
    const lines = sec.text.split('\n');
    const firstLine = lines[0] ?? '';
    const firstInfo = extractHeader(firstLine);

    // Reject quote headers; otherwise keep the header lineage.
    let headerLine: string | null = null;
    let headerInfo: { level: number; text: string } | null = null;
    let body: string;
    let headerLength = 0;

    if (firstInfo && !isQuoteHeader(firstInfo.text)) {
      headerInfo = firstInfo;
      headerLine = firstLine;
      headerLength = firstLine.length;
      body = sec.text.slice(firstLine.length).trim();
    } else {
      body = sec.text;
    }

    const sentences: string[] = [];
    for (const para of body.split(/\n{2,}/g)) {
      const p = para.trim();
      if (!p) continue;
      for (const s of splitSentences(p)) sentences.push(s);
    }

    // Header-only section.
    if (!sentences.length && headerInfo) {
      const page = pageAtOffset(sec.offset, markers, totalPages, docLength);
      units.push({
        content: headerLine!,
        metadata: {
          headers: [headerInfo.text],
          section: headerInfo.text,
          level: headerInfo.level,
          page_start: page,
          page_end: page,
          position: chunkCounter / totalEstimate,
        },
      });
      chunkCounter++;
      continue;
    }

    let cur = '';
    let curSrcLen = 0;
    let bodySrcOffset = 0;
    let chunkBodyStartSrcOffset = 0;
    const bodyStartOffset = sec.offset + headerLength + (headerLength > 0 ? 1 : 0);

    const flush = () => {
      const bodyText = cur.trim();
      if (!bodyText) return;
      const startOffset = bodyStartOffset + chunkBodyStartSrcOffset;
      const endOffset = bodyStartOffset + bodySrcOffset;
      const pageStart = pageAtOffset(startOffset, markers, totalPages, docLength);
      const pageEnd = pageAtOffset(endOffset, markers, totalPages, docLength);

      units.push({
        content: headerLine ? `${headerLine}\n${bodyText}` : bodyText,
        metadata: {
          headers: headerInfo ? [headerInfo.text] : [],
          section: headerInfo?.text,
          level: headerInfo?.level,
          page_start: pageStart,
          page_end: pageEnd ?? pageStart,
          position: Math.min(1, chunkCounter / totalEstimate),
        },
      });
      chunkCounter++;

      if (overlapChars > 0 && bodyText.length > overlapChars) {
        const tail = bodyText.slice(-overlapChars);
        const snap = tail.search(/[.!?]\s+/);
        const overlapText = (snap >= 0 ? tail.slice(snap + 1) : tail).trim();
        cur = overlapText;
        const ratio = overlapText.length / bodyText.length;
        curSrcLen = Math.max(1, Math.round(curSrcLen * ratio));
        chunkBodyStartSrcOffset = bodySrcOffset - curSrcLen;
      } else {
        cur = '';
        curSrcLen = 0;
        chunkBodyStartSrcOffset = bodySrcOffset;
      }
    };

    for (const sentence of sentences) {
      const srcLen = Math.max(1, sentence.length + 1);
      if (sentence.length > maxChars) {
        if (cur.trim()) flush();
        for (let i = 0; i < sentence.length; i += maxChars) {
          const slice = sentence.slice(i, i + maxChars);
          const sliceStartOffset = bodyStartOffset + bodySrcOffset + i;
          const page = pageAtOffset(sliceStartOffset, markers, totalPages, docLength);
          units.push({
            content: headerLine ? `${headerLine}\n${slice}` : slice,
            metadata: {
              headers: headerInfo ? [headerInfo.text] : [],
              section: headerInfo?.text,
              level: headerInfo?.level,
              page_start: page,
              page_end: page,
              position: Math.min(1, chunkCounter / totalEstimate),
            },
          });
          chunkCounter++;
        }
        bodySrcOffset += srcLen;
        cur = '';
        curSrcLen = 0;
        chunkBodyStartSrcOffset = bodySrcOffset;
        continue;
      }
      if (cur && cur.length + sentence.length + 1 > maxChars) flush();
      if (!cur) chunkBodyStartSrcOffset = bodySrcOffset;
      cur += (cur ? ' ' : '') + sentence;
      curSrcLen += srcLen;
      bodySrcOffset += srcLen;
    }
    if (cur.trim()) flush();
  }

  return units.filter(u => u.content.trim().length > 0);
}
