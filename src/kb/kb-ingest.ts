// KB ingestion: raw text and crawl4ai-driven. Writes content rows to Supabase,
// then enqueues embedding_generate jobs (target = kb_pages/kb_code_examples).
import { getSupabase } from '../db/supabase';
import { chunkMarkdown } from './kb-chunker';
import { enqueueJob } from '../db';
import { callTool } from '../mcp/mcp-client';
import { logHive } from '../system/hive-mind';
import { config } from '../config';
import { logger } from '../utils/logger';

/** Derive a stable text source_id from a URL host (matches kb_sources PK = text). */
export function deriveSourceId(url: string): string {
  try { return new URL(url).host || url; } catch { return url; }
}

export async function ingestKbContent(opts: {
  text: string; sourceId: string; url: string; title?: string;
  callerAgentId?: string | null; kind?: 'page' | 'code'; summary?: string;
}): Promise<{ ok: boolean; chunks: number; error?: string }> {
  const sb = getSupabase();
  const table = opts.kind === 'code' ? 'kb_code_examples' : 'kb_pages';
  try {
    // Upsert the source row.
    const { error: srcErr } = await sb.from('kb_sources')
      .upsert({ source_id: opts.sourceId, title: opts.title ?? opts.sourceId, updated_at: new Date().toISOString() },
              { onConflict: 'source_id' });
    if (srcErr) return { ok: false, chunks: 0, error: srcErr.message };

    const chunks = chunkMarkdown(opts.text);
    if (!chunks.length) return { ok: true, chunks: 0 };

    const rows = chunks.map((content, i) => ({
      source_id: opts.sourceId, url: opts.url, chunk_number: i, content,
      ...(opts.kind === 'code' && opts.summary ? { summary: opts.summary } : {}),
    }));
    const { data, error } = await sb.from(table)
      .upsert(rows, { onConflict: 'url,chunk_number' })
      .select('id, content');
    if (error) return { ok: false, chunks: 0, error: error.message };

    for (const r of data ?? []) {
      enqueueJob('embedding_generate', { text: r.content as string, target: table, rowId: r.id as number });
    }
    logHive('kb_ingested', `kb: ingested ${rows.length} chunk(s) from ${opts.url}`, opts.callerAgentId ?? undefined,
            { url: opts.url, sourceId: opts.sourceId, table, chunks: rows.length });
    return { ok: true, chunks: rows.length };
  } catch (err) {
    logger.warn('kb: ingestKbContent failed', { url: opts.url, err: (err as Error).message });
    return { ok: false, chunks: 0, error: (err as Error).message };
  }
}

export async function crawlAndIndex(opts: {
  url: string; deep?: boolean; callerAgentId?: string | null;
}): Promise<{ ok: boolean; sourceId: string; pages: number; chunks: number; error?: string }> {
  const sourceId = deriveSourceId(opts.url);
  try {
    const toolName = opts.deep ? 'deep_crawl' : 'crawl_page';
    const args = opts.deep ? { url: opts.url } : { url: opts.url, format: 'markdown' };
    // callTool unwraps content[].text; crawl_page returns a markdown string.
    const result = await callTool(config.kb.crawl4aiUrl, toolName, args);
    const markdown = typeof result === 'string' ? result
      : (result && typeof result === 'object' && 'markdown' in result ? String((result as Record<string, unknown>).markdown)
      : JSON.stringify(result));
    if (!markdown || !markdown.trim()) return { ok: false, sourceId, pages: 0, chunks: 0, error: 'empty crawl result' };

    const res = await ingestKbContent({ text: markdown, sourceId, url: opts.url, title: sourceId, callerAgentId: opts.callerAgentId, kind: 'page' });
    return { ok: res.ok, sourceId, pages: 1, chunks: res.chunks, error: res.error };
  } catch (err) {
    logger.warn('kb: crawlAndIndex failed', { url: opts.url, err: (err as Error).message });
    return { ok: false, sourceId, pages: 0, chunks: 0, error: (err as Error).message };
  }
}
