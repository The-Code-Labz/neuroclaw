import { getSupabase } from '../db/supabase';
import { embedKbText } from './kb-embeddings';
import { config } from '../config';
import { logger } from '../utils/logger';

export async function searchKnowledgeBase(query: string, opts?: { source?: string; limit?: number }) {
  try {
    const embedding = await embedKbText(query);
    if (!embedding) return { ok: false, results: [], error: 'embedding unavailable' };
    const { data, error } = await getSupabase().rpc('match_pages', {
      query_embedding: embedding,
      match_count: opts?.limit ?? config.kb.matchCount,
      filter_source: opts?.source ?? null,
    });
    if (error) return { ok: false, results: [], error: error.message };
    return { ok: true, results: (data ?? []) as Array<{ url: string; source_id: string; content: string; similarity: number }> };
  } catch (err) {
    logger.warn('kb: searchKnowledgeBase failed', { err: (err as Error).message });
    return { ok: false, results: [], error: (err as Error).message };
  }
}

export async function searchCodeExamples(query: string, opts?: { source?: string; limit?: number }) {
  try {
    const embedding = await embedKbText(query);
    if (!embedding) return { ok: false, results: [], error: 'embedding unavailable' };
    const { data, error } = await getSupabase().rpc('match_code_examples', {
      query_embedding: embedding,
      match_count: opts?.limit ?? config.kb.matchCount,
      filter_source: opts?.source ?? null,
    });
    if (error) return { ok: false, results: [], error: error.message };
    return { ok: true, results: (data ?? []) as Array<{ url: string; source_id: string; content: string; summary: string; similarity: number }> };
  } catch (err) {
    logger.warn('kb: searchCodeExamples failed', { err: (err as Error).message });
    return { ok: false, results: [], error: (err as Error).message };
  }
}

export async function listSources() {
  try {
    const { data, error } = await getSupabase().from('kb_sources')
      .select('source_id, title, summary').order('source_id');
    if (error) return { ok: false, sources: [], error: error.message };
    return { ok: true, sources: (data ?? []) as Array<{ source_id: string; title: string; summary: string | null }> };
  } catch (err) {
    logger.warn('kb: listSources failed', { err: (err as Error).message });
    return { ok: false, sources: [], error: (err as Error).message };
  }
}
