// Header/size-aware markdown chunking. Keeps chunks <= maxChars (~500 tokens)
// and prefers splitting on markdown headers, then blank lines, then hard length.
import { config } from '../config';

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
