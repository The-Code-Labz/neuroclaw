// src/agent/promissory.ts
//
// "Phantom tool call" detection — shared by BOTH agent planes.
//
// Grok (via the hermes proxy) has a documented failure mode where it narrates
// an action instead of emitting a tool_call: it replies "generating the first
// panel now…" and then simply stops, having called nothing. The model itself
// confirmed it when asked:
//
//   "Honest answer: Nothing happened. I said I would generate the first panel,
//    but I never actually triggered the image generation. I just kept describing
//    what I *planned* to do instead of doing it."
//
// Prompt-level nudges (IMAGE_GEN_TOOL_HINT et al.) did not fix this — the model
// ignores them. The working remedy is a REQUEST-LEVEL constraint: on detecting
// promissory language in a tool-less response, retry ONCE with
// tool_choice:'required', which forces the provider to emit a call.
//
// This lives in its own module so the main backbone (openai-agents-backbone.ts)
// and the sub-agent loop (system/sub-agent-runner.ts) share ONE regex. They are
// entirely separate execution paths, and a divergent copy would mean the bug
// gets fixed on one plane and silently persists on the other.
//
// Measured false-positive rate on real message history (2026-08-06):
//   narrative agents (Kuroka/Albedo/Arlecchino/Venelana/Maria):  1 / 111  = 0.9%
//   action agent (Yui):                                         24 / 302  = 7.9%
// The single narrative hit was Maria discussing tooling ("spawning a new
// sub-agent is blocked"), not prose — so this is safe to run on roleplay text.

export const PROMISSORY_RE =
  /\b(calling (the )?tool|generating now|one moment|spawning (a |the )?(new )?(sub-?agent)|i(?:'ll| will| am going to| am now)\s+(actually\s+)?(generate|call|message|search|spawn)\b)/i;

/**
 * True when `text` promises an action the model did not actually take.
 * Callers must ALSO check that zero tool calls were emitted and that tools were
 * offered — this only inspects the language.
 */
export function isPromissory(text: string | null | undefined): boolean {
  if (!text) return false;
  return PROMISSORY_RE.test(text);
}
