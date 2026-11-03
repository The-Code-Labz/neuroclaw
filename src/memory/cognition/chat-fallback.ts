// Chat-fallback judge (spec §4.3, C6d — Nightwing's largest-egress finding).
//
// OFF BY DEFAULT and, even when MEMORY_COGNITION_CHAT_FALLBACK_ENABLED=true,
// inert until a deployment injects a FIXED NAMED LANE via setChatLaneResolver.
// There is deliberately no built-in hosted lane and no provider-router wiring:
// a router tier's destination can change under you without review, which makes
// the egress target unreviewable by construction. A local-judge outage must
// degrade to NO judgment (fail soft, cognition_backend_down) — never to
// silently shipping the vault to a hosted model.

import { ContractError, type JudgeBackend, type JudgeResult, type JudgeSpec } from './types';

export interface ChatLane {
  /** Fixed named lane, e.g. 'anthropic:claude-sonnet-4-5' — recorded in telemetry */
  readonly lane: string;
  /** Send one structured-output prompt; return the raw completion text. */
  complete(prompt: string): Promise<string>;
}

/**
 * Structured-output chat judge. The prompt embeds the spec as JSON and demands
 * a JSON answers object; anything else is a ContractError (judge_parse_failure)
 * — never guess.
 */
export class ChatFallbackBackend implements JudgeBackend {
  constructor(private readonly chat: ChatLane) {}

  get name(): string { return `chat-fallback:${this.chat.lane}`; }

  async judge(spec: JudgeSpec): Promise<JudgeResult> {
    const prompt = [
      'You are a memory-curation judge. Answer ONLY with a JSON object of the shape',
      '{"answers": {<question id>: {"choice": <one of its choices>} | {"score": <number>}}}.',
      'No prose, no markdown fences.',
      '',
      JSON.stringify(spec),
    ].join('\n');
    const raw = await this.chat.complete(prompt);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ContractError(`chat-fallback returned unparseable output (${raw.slice(0, 120)}…)`);
    }
    const answers = (parsed as Record<string, unknown>)?.answers as Record<string, Record<string, unknown>> | undefined;
    if (!answers || typeof answers !== 'object' || !Object.keys(answers).length) {
      throw new ContractError('chat-fallback output missing answers');
    }
    const out: JudgeResult['answers'] = {};
    for (const [id, a] of Object.entries(answers)) {
      if (a.choice !== undefined) out[id] = { value: String(a.choice) };
      else if (a.score !== undefined) {
        const n = Number(a.score);
        if (!Number.isFinite(n)) throw new ContractError(`chat-fallback score for ${id} was not numeric`);
        out[id] = { value: n };
      } else {
        throw new ContractError(`chat-fallback answer ${id} had neither choice nor score`);
      }
    }
    return { answers: out };
  }
}

let chatLaneResolver: (() => JudgeBackend | null) | null = null;

/**
 * Deliberate-wiring seam. Tests and any future deployment that wants a hosted
 * fallback must inject a ChatFallbackBackend over an explicit, named lane —
//  there is no automatic configuration path.
 */
export function setChatLaneResolver(resolver: (() => JudgeBackend | null) | null): void {
  chatLaneResolver = resolver;
}

export function resolveChatLane(): JudgeBackend | null {
  return chatLaneResolver ? chatLaneResolver() : null;
}
