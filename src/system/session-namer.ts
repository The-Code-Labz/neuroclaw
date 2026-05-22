import { getBgClient } from '../agent/openai-client';
import { getSessionById, getSessionMessages, updateSessionTitle } from '../db';
import { logger } from '../utils/logger';

const TITLE_MODEL = 'gpt-4o-mini';

const DEFAULT_TITLES = new Set([
  'Dashboard Chat',
  'Terminal',
  'Neuro Room',
]);

function isDefaultTitle(title: string | null): boolean {
  if (!title) return true;
  if (DEFAULT_TITLES.has(title)) return true;
  if (title.startsWith('Chat ') || title.startsWith('Discord ')) return true;
  if (title.startsWith('Step ') || title.startsWith('Comms:')) return true;
  if (title.startsWith('CLI Session')) return true;
  if (title.startsWith('Spawn:')) return true;
  if (title.startsWith('Voice')) return true;
  if (title.startsWith('cron-')) return true;
  if (title.startsWith('[sentinel]')) return true;
  return false;
}

/**
 * Best-effort auto-title generator.
 * Reads the first user + assistant messages from a session, asks a cheap LLM
 * for a 3–6 word title, and updates the DB. Safe to fire-and-forget.
 */
export async function maybeGenerateSessionTitle(
  sessionId: string,
  opts?: { force?: boolean },
): Promise<void> {
  try {
    const session = getSessionById(sessionId);
    if (!session) return;
    const title = session.title;
    if (!opts?.force && !isDefaultTitle(title)) return;

    const messages = getSessionMessages(sessionId);
    const firstUser = messages.find((m) => m.role === 'user');
    const firstAssistant = messages.find((m) => m.role === 'assistant');
    const userText = firstUser?.content?.slice(0, 500) ?? '';
    const assistantText = firstAssistant?.content?.slice(0, 500) ?? '';

    if (!userText) return;

    const prompt = `Generate a concise, descriptive chat title (3-6 words, no quotes, no punctuation at the end) based on this conversation:

User: ${userText}

Assistant: ${assistantText}

Title:`;

    const openai = getBgClient();
    const completion = await openai.chat.completions.create({
      model: TITLE_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.3,
      max_tokens: 20,
    });

    const generated = completion.choices[0]?.message?.content?.trim() ?? '';
    if (!generated) return;

    const clean = generated
      .replace(/^["']|["']$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

    if (clean.length < 2) return;

    updateSessionTitle(sessionId, clean);
    logger.info('Auto-generated session title', { sessionId, title: clean });
  } catch (err) {
    // Never throw — title generation is a best-effort enhancement
    logger.warn('Session title generation failed', {
      sessionId,
      error: (err as Error).message,
    });
  }
}
