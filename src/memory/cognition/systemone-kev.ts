// kev (bumblebee :8099) request dialect — spec §2.1.
// `state` object + `questions` keyed by id, each typed with criteria.
// Discovered live via iterative 400s (archived in vault note c0d2df67):
// `state` is REQUIRED (d1 takes `context` instead), there is NO boolean
// question type (booleans are 2-choice), and `type` must be choice|score|noul.

import type { JudgeSpec } from './types';

export function kevBody(spec: JudgeSpec): Record<string, unknown> {
  return { state: spec.state, questions: spec.questions };
}
