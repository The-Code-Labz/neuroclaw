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
// ---------------------------------------------------------------------------
// 2026-08-06 REVISION — the first pattern was far too narrow and missed the
// real-world failures it was written for. Maria Naruse repeatedly promised to
// run the novel-sanctuary skill and never did; the guard never fired because
// her actual phrasing matched none of the original alternatives:
//
//   "Running it now… ♡"                      MISS
//   "I'm now going to do that properly"      MISS  (i'm ≠ "i am now")
//   "I'll do the real call this time."       MISS  ("do" not in the verb list)
//   "Let me run the skill now"               MISS  ("let me" absent entirely)
//   "I'm going to run the skill"             MISS  ("run" not in the verb list)
//
// 7 of her 8 observed phrasings slipped through. The verb list is now broad
// (run/execute/ingest/add/fix/update/... plus their -ing forms), and the
// subject forms cover "i'm", "let me", "about to", "going to".
//
// TAIL MATCHING: a genuine promise-to-act is TERMINAL — the model announces the
// action and then stops. Roleplay prose that happens to contain "I'll call you
// later" is mid-paragraph. Matching only the last PROMISSORY_TAIL_CHARS keeps
// essentially all of the detection while halving false positives on narrative
// agents. Measured on 643 real assistant messages (2026-08-06):
//
//   agent      n     old   new(full)     new(tail)
//   Maria     48       1   8 (16.7%)    7 (14.6%)   <- 7x detection on the failing agent
//   Kuroka    77       0   5  (6.5%)    2  (2.6%)   <- FP halved by tail matching
//   Serafall 211       3   8  (3.8%)    3  (1.4%)
//   Yui      302      24  37 (12.3%)   26  (8.6%)   <- mostly TRUE positives (narrates instead of generating)
//   Venelana   5       0   0  (0.0%)    0  (0.0%)
//
// A false positive costs one forced tool call, which the SDK resets to 'auto'
// immediately after (resetToolChoice defaults true) — bounded and recoverable.
// A false NEGATIVE costs the user a fabricated "done" for work never performed,
// which is exactly what happened here. The asymmetry justifies the wider net.

/** Verbs that denote doing work, in base and -ing form. */
const PROMISSORY_VERB =
  '(?:generate|call|message|search|spawn|run|execute|ingest|add|fix|update|create|fetch|build|start|deploy|do|trigger|invoke|render|draw|prepare|process|load|upload|post|send)';
const PROMISSORY_VERB_ING =
  '(?:generating|calling|messaging|searching|spawning|running|executing|ingesting|adding|fixing|updating|creating|fetching|building|starting|deploying|doing|triggering|invoking|rendering|drawing|preparing|processing|loading|uploading|posting|sending)';

/**
 * "one moment" must be ANCHORED to an action verb within this many chars, on
 * EITHER side. Bare "one moment" is the single largest false-positive source
 * for roleplay agents ('"One moment," she said.') while carrying almost no
 * signal on its own — the real phantoms always name the work
 * ("Generating Panel 3 … now. One moment…", "One moment while it renders…").
 * Measured on 649 real assistant messages, anchoring is strictly better:
 * total detections 39 -> 42, and every synthetic narrative FP is rejected.
 * The window must clear ~65 chars — Yui routinely names a model between the
 * verb and the hedge — hence 100, not 60.
 */
const ONE_MOMENT_WINDOW = 100;

export const PROMISSORY_RE = new RegExp(
  '(?:' +
    // "I'll run …", "I'm going to call …", "let me run …", "about to spawn …"
    `\\b(?:i'?(?:ll|m)|i will|i am|let me|going to|about to)` +
      `\\s+(?:now\\s+|actually\\s+|really\\s+|just\\s+)*` +
      `(?:go(?:ing)?\\s+(?:ahead\\s+)?(?:and|to)\\s+)*(?:${PROMISSORY_VERB})\\b` +
    '|' +
    // "Running it now", "generating the first panel now", "Generating now"
    `\\b${PROMISSORY_VERB_ING}\\b[^.!?\\n]{0,40}\\b(?:right\\s+)?now\\b` +
    '|' +
    // "Generating Panel 3 … now. One moment…"  (verb BEFORE the hedge)
    `\\b(?:${PROMISSORY_VERB}|${PROMISSORY_VERB_ING})\\b[^!?\\n]{0,${ONE_MOMENT_WINDOW}}\\bone moment\\b` +
    '|' +
    // "One moment while it renders…"           (verb AFTER the hedge)
    `\\bone moment\\b[^!?\\n]{0,${ONE_MOMENT_WINDOW}}\\b(?:${PROMISSORY_VERB}|${PROMISSORY_VERB_ING}|renders|it)\\b` +
    '|' +
    '\\bcalling (?:the )?tool\\b|\\bspawning (?:a |the )?(?:new )?sub-?agent\\b' +
  ')',
  'i',
);

/**
 * How much of the message tail to inspect. A promise-to-act is terminal; this
 * window is what keeps roleplay prose from tripping the guard.
 */
export const PROMISSORY_TAIL_CHARS = 220;

/**
 * Tools that only DELIVER a reply — they perform no work of their own. A turn
 * whose sole tool call is one of these has done nothing, so it must still be
 * eligible for phantom-call enforcement. Callers should exclude these when
 * counting "did this turn actually do anything?".
 */
export const DELIVERY_ONLY_TOOLS = new Set(['respond', 'mcp__neuroclaw__respond']);

/** True when `tool` merely delivers a reply rather than performing work. */
export function isDeliveryOnlyTool(tool: string | null | undefined): boolean {
  if (!tool) return false;
  return DELIVERY_ONLY_TOOLS.has(tool) || DELIVERY_ONLY_TOOLS.has(tool.replace(/^.*__/, ''));
}

/**
 * True when `text` promises an action the model did not actually take.
 * Only the TAIL of the message is inspected (see PROMISSORY_TAIL_CHARS).
 * Callers must ALSO check that zero *work* tool calls were emitted (see
 * `isDeliveryOnlyTool`) and that tools were offered — this only inspects language.
 */
export function isPromissory(text: string | null | undefined): boolean {
  if (!text) return false;
  return PROMISSORY_RE.test(text.slice(-PROMISSORY_TAIL_CHARS));
}
