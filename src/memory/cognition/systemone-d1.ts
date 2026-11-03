// d1 (kubuntu :8091) request dialect — spec §2.2.
// Differs from kev: `context` carries what kev puts in `state`, and questions
// flatten into top-level `instructions`. Vision-capable; the P1 hook for
// figure/screenshot-bearing memories.

import type { JudgeSpec } from './types';

export function d1Body(spec: JudgeSpec): Record<string, unknown> {
  const instructions = Object.entries(spec.questions)
    .map(([id, q]) => `[${id}] ${q.instructions}${q.choices ? ` Choices: ${q.choices.join(' | ')}.` : ''}`)
    .join('\n');
  return { context: spec.state, instructions };
}
