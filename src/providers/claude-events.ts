// Pure mapper: Claude Agent SDK `SDKMessage` → internal BackendEvent.
// Mirrors the live logic in claude-cli.ts (extractTextChunk / detectError /
// result-usage). Kept pure + standalone so it is unit-testable and so the live
// generator can adopt it later without behavior change.

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { BackendEvent } from '../agent/types/backend-event';

export function mapClaudeSdkMessage(msg: SDKMessage): BackendEvent | null {
  // Text deltas.
  if (msg.type === 'stream_event') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ev: any = (msg as any).event;
    if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
      return { kind: 'text', delta: ev.delta.text as string };
    }
    return null;
  }

  // Assistant-level errors.
  if (msg.type === 'assistant' && (msg as any).error) {
    const e = (msg as any).error as string;
    if (e === 'rate_limit')            return { kind: 'error', message: 'Claude CLI rate limit', retryable: true };
    if (e === 'authentication_failed') return { kind: 'error', message: 'Claude CLI authentication failed', retryable: false };
    return { kind: 'error', message: `Claude CLI error: ${e}`, retryable: false };
  }

  // Terminal result: either an error subtype or success-with-usage.
  if (msg.type === 'result') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m: any = msg;
    if (m.subtype && m.subtype !== 'success') {
      return { kind: 'error', message: `Claude CLI ended with subtype=${m.subtype}`, retryable: false };
    }
    return {
      kind: 'usage',
      inputTokens:  m.usage?.input_tokens,
      outputTokens: m.usage?.output_tokens,
      costUsd:      m.total_cost_usd,
    };
  }

  return null;
}
