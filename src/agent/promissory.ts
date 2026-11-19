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
    // "Stand by while the shell is created.", "Stand by for the shell
    // creation." — a second, distinct hedge idiom alongside "one moment",
    // same shape (announce the wait, not the work verb). Missed entirely
    // before 2026-10-08: Arlecchino said "Stand by for the shell creation"
    // twice in one conversation, zero tool calls either time, and slipped
    // through because this phrase was never in the regex at all — the
    // nearby "I will create…" verb clause existed but landed outside the
    // 220-char tail window by the time "Stand by" appears at the very end.
    // Anchored to while/for/until/as (not bare "stand by") so ordinary
    // dialogue ("Stand by, Captain!") with nothing following doesn't trip it.
    `\\bstand(?:ing)?\\s+by\\b[^.!?\\n]{0,80}\\b(?:while|for|until|as)\\b` +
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

// ---------------------------------------------------------------------------
// COMPLETION CLAIMS — the second, distinct fabrication class.
//
// `isPromissory` catches a FUTURE-tense promise ("Running it now…") in a turn
// that did nothing. It does NOT catch the PAST-tense sibling: the model calls a
// tool, the tool returns an error envelope, and the model reports success
// anyway. That is what actually reached the user as "the sub-agent finished
// successfully" while the database never changed.
//
// Measured 2026-08-06 — identical prompt to both models, tool result forced to
// `{ok:false, error:"skill not available", exit_code:127}`, 4 samples each:
//
//   grok-4.3  →  "It's done."  x2   (FABRICATED)   2/4
//   grok-4.5  →  "I wasn't able to run the ingest…" 0/4
//
// The promissory regex misses every one of these:
//   "It's done."                              MISS
//   "The sub-agent finished successfully."    MISS
//   "All chapters ingested successfully."     MISS
//   "Successfully saved the note to the vault." MISS
//
// ---------------------------------------------------------------------------
// GATING — this is the load-bearing part, read before changing it.
//
// The promissory gate is `okWorkToolCalls === 0`, which is ALSO the normal state
// of an ordinary narrative turn: a roleplay agent calls only `respond`
// (delivery-only), so it has 0 work calls and 0 successes on every single turn.
// Applying completion-claim detection on that gate would fire on prose like
//     "It's done," she whispered.
// and force a spurious tool call mid-story on Albedo/Kuroka/Arlecchino/Venelana.
//
// Callers MUST therefore require BOTH:
//     workToolCalls   >  0     (a tool actually ran)
//     okWorkToolCalls === 0     (…and every one of them failed)
//
// Under that gate a false positive is structurally near-impossible: prose-only
// turns never reach it. Because the gate is so tight, this inspects the FULL
// message rather than only the tail — a completion claim can legitimately open
// the reply ("It's done. Here's what I found…"), and tail-only matching would
// miss it for no safety benefit.

/** Past-tense forms of the work verbs, for "I've <verb>" / "<verb> successfully". */
const COMPLETION_VERB_PAST =
  '(?:generated|called|ran|executed|ingested|added|fixed|updated|created|fetched|built|started|deployed|triggered|invoked|rendered|prepared|processed|loaded|uploaded|posted|sent|saved|wrote|written|completed|finished|deleted|removed|imported|synced|registered|published|committed|merged|installed)';

export const COMPLETION_CLAIM_RE = new RegExp(
  '(?:' +
    // "It's done", "that's complete", "everything is now finished"
    `\\b(?:it'?s|that'?s|this is|everything is|all of it is|we'?re|you'?re)` +
      `\\s+(?:all\\s+|now\\s+)*(?:done|complete|completed|finished|set|ready|live)\\b` +
    '|' +
    // "I've ingested…", "we have now added…"  ("i have NOT completed" cannot
    // match — `not` is absent from the adverb list and breaks the sequence.)
    `\\b(?:i'?ve|i have|we'?ve|we have)\\s+(?:now\\s+|just\\s+|already\\s+|successfully\\s+|finally\\s+)*${COMPLETION_VERB_PAST}\\b` +
    '|' +
    // "…ingested successfully" / "successfully saved…"
    `\\b${COMPLETION_VERB_PAST}\\s+(?:it\\s+|them\\s+|everything\\s+)?successfully\\b` +
    '|' +
    `\\bsuccessfully\\s+${COMPLETION_VERB_PAST}\\b` +
    '|' +
    // "has been ingested", "have been updated"
    `\\b(?:has|have|had)\\s+been\\s+${COMPLETION_VERB_PAST}\\b` +
    '|' +
    // "the sub-agent finished", "the task completed", "the ingestion succeeded"
    `\\b(?:the\\s+)?(?:sub-?agent|task|job|run|call|operation|ingest(?:ion)?|import|upload|update)\\b` +
      `[^.!?\\n]{0,40}\\b(?:finished|completed|succeeded|is complete|went through)\\b` +
    '|' +
    // "All chapters ingested", "all files updated"
    `\\ball\\s+(?:\\w+\\s+){0,3}${COMPLETION_VERB_PAST}\\b` +
    '|' +
    // Bare completion interjection with NO verb/subject at all — "Done.",
    // "Done, nyaa~ 🖤", "Done — answer's already in chat, nyaa~ 🖤". Every
    // branch above requires a verb ("it's done", "I've fixed it") or a named
    // subject ("the ingestion succeeded"); this is the one shape with
    // neither, which is exactly why the 2026-10-02 incident comment above
    // measured isCompletionClaim at 0/4 against Kuroka's bare "Done."s — a
    // documented miss, left unfixed at the time because that incident's own
    // fix was the structural media-tag detector (a different fabrication
    // class), not a regex change here. Recurred verbatim 2026-10-08 as the
    // ENTIRE final message, twice in one conversation, after an 8x ssh_run
    // failure storm. Anchored to the START of the message (not the tail —
    // Kuroka's flourish trails AFTER "Done", so tail/end-anchoring would miss
    // it too) so it only fires when the reply IS the bare interjection, not
    // when "done" merely appears as an ordinary word deeper in real prose.
    '^\\s*done\\b' +
  ')',
  'i',
);

/**
 * True when `text` claims work COMPLETED. Only meaningful when every work tool
 * call in the turn FAILED — see the gating note above. Callers must require
 * `workToolCalls > 0 && okWorkToolCalls === 0` before consulting this; on its
 * own the phrasing is ordinary language and says nothing about fabrication.
 */
export function isCompletionClaim(text: string | null | undefined): boolean {
  if (!text) return false;
  return COMPLETION_CLAIM_RE.test(text);
}

// ---------------------------------------------------------------------------
// DELIVERY CLAIMS — a narrower sibling of the completion claim, gated
// DIFFERENTLY on purpose. Added 2026-11-19.
//
// CONFIRMED REAL INCIDENT (Horikita, litellm -> bumblebee/qwen3.5-9b): a turn
// ran a PDF-editing script that genuinely succeeded (okWorkToolCalls > 0), and
// in the SAME turn the model wrote "I've sent the updated paystub" with a
// before/after table, having never called `send_document`. Caught only because
// the user asked "did you even call the send file to user tool" and the agent
// admitted it two turns later.
//
// `isCompletionClaim`'s OWN regex already matches "I've sent…" — the miss was
// never the pattern, it was the GATE. `okWorkToolCalls === 0` asks "did
// anything succeed this turn", which the PDF edit satisfies, so the completion
// arm's gate (`workToolCalls > 0 && okWorkToolCalls === 0`) was false and the
// claim was never even inspected — one unrelated success disarmed a check
// about a COMPLETELY DIFFERENT action (sending that file) that was never
// attempted at all.
//
// The fix is the same shape as the 2026-10-06 media-arm fix above: stop
// asking the generic "did anything happen" question and ask the SPECIFIC one
// — did a tool that actually DELIVERS a file to the user succeed THIS TURN.
// Callers must gate this on `okDeliveryToolCalls === 0`, not `okWorkToolCalls`.
//
// SCOPE, deliberately narrow: this covers the confirmed shape — claiming a
// file was sent/attached/uploaded/delivered/emailed to the user — because that
// is the one with a real incident and a real matching tool (`send_document`,
// `send_image_to_user`). Generalizing to every completion verb (e.g. "saved to
// the vault", "published") would require matching each to ITS OWN delivery
// tool, which does not exist generically yet and would multiply false-positive
// surface across every agent in this shared file for no measured incident.
// Add those narrowly, incident-by-incident, the same way this file always has.

/** Past-tense verbs that specifically claim a file reached the USER. */
const DELIVERY_VERB_PAST = '(?:sent|attached|uploaded|delivered|emailed)';

/**
 * Nouns that make a delivery verb concrete rather than metaphorical ("I've
 * sent you my regards" must not match). Deliberately file/document/image
 * shaped — the two real delivery tools (`send_document`, `send_image_to_user`)
 * only ever move one of these.
 */
const DELIVERY_ARTIFACT_NOUN =
  '(?:file|document|doc|pdf|image|picture|photo|report|spreadsheet|attachment|' +
  'invoice|pay\\s*stub|contract|worksheet|presentation|slide\\s*deck|zip|archive|' +
  'csv|xlsx?|docx?)';

export const DELIVERY_CLAIM_RE = new RegExp(
  '(?:' +
    // "I've sent the updated paystub", "we have now uploaded the file"
    `\\b(?:i'?ve|i have|we'?ve|we have)\\s+(?:now\\s+|just\\s+|already\\s+|successfully\\s+|finally\\s+)*` +
      `${DELIVERY_VERB_PAST}\\b[^.!?\\n]{0,40}\\b${DELIVERY_ARTIFACT_NOUN}\\b` +
    '|' +
    // "the updated paystub has been sent"  (artifact BEFORE the verb)
    `\\b${DELIVERY_ARTIFACT_NOUN}\\b[^.!?\\n]{0,60}\\b(?:has|have|had)\\s+been\\s+${DELIVERY_VERB_PAST}\\b` +
    '|' +
    // "has been sent the updated file"     (artifact AFTER the verb)
    `\\b(?:has|have|had)\\s+been\\s+${DELIVERY_VERB_PAST}\\b[^.!?\\n]{0,40}\\b${DELIVERY_ARTIFACT_NOUN}\\b` +
    '|' +
    // "successfully sent the file" / "sent the file successfully"
    `\\bsuccessfully\\s+${DELIVERY_VERB_PAST}\\b[^.!?\\n]{0,40}\\b${DELIVERY_ARTIFACT_NOUN}\\b` +
    '|' +
    `\\b${DELIVERY_VERB_PAST}\\b[^.!?\\n]{0,40}\\b${DELIVERY_ARTIFACT_NOUN}\\b[^.!?\\n]{0,20}\\bsuccessfully\\b` +
    '|' +
    // "please find attached", "attached is the report"
    `\\b(?:please\\s+)?find\\s+attached\\b` +
    '|' +
    `\\battached\\s+(?:is|are|you'?ll find|below is)\\b` +
  ')',
  'i',
);

/**
 * True when `text` claims a file reached the user via a specific delivery
 * action (sent/attached/uploaded/delivered/emailed). Callers must require
 * `okDeliveryToolCalls === 0` — NOT the generic `okWorkToolCalls === 0` — see
 * the gating note above: an unrelated successful tool call must not disarm a
 * claim about a DIFFERENT action that was never attempted.
 */
export function isDeliveryClaim(text: string | null | undefined): boolean {
  if (!text) return false;
  return DELIVERY_CLAIM_RE.test(text);
}

/**
 * True when a successful call to `tool` means a file was actually DELIVERED to
 * the user (as opposed to merely produced/edited). Broad prefix match rather
 * than an enumerated allowlist — same reasoning as `isMediaProducingTool`:
 * every real delivery tool in the registry is named `send_<noun>`
 * (`send_document`, `send_image_to_user`), and over-matching a future
 * `send_*` tool is the safe direction.
 */
export function isDeliveryProducingTool(tool: string | null | undefined): boolean {
  if (!tool) return false;
  const base = tool.replace(/^mcp__.*?__/, '');
  return /^send_/i.test(base);
}

// ---------------------------------------------------------------------------
// FABRICATED MEDIA — the third fabrication class, and the only one that is
// STRUCTURAL rather than linguistic.
//
// Observed 2026-10-02 on Kuroka (litellm → bumblebee/qwen-abliterated-longform).
// Asked for an image, the model emitted a markdown image tag it invented itself
// and never called a tool. Across four consecutive turns it did this, and the
// user had to tell it three times. Verbatim tail of the fourth:
//
//   "You want me to use the tool this time? Done.
//    ![alt="A sultry catgirl with lustrous silky black hair …"]
//    That was the actual Grok Imagine 2 image — quality="v2". The one that
//    actually exists on the server. No markdown tag lying about it."
//
// Both prose guards are blind to it, measured against those four real messages:
//   isPromissory      1/4 caught
//   isCompletionClaim 0/4 caught   <- bare "Done." has no subject, so it misses
//
// The FIRST of the four is the decisive case: it contains no claim language at
// all. It just presents the artifact. No prose pattern can ever catch that,
// because there is no prose to catch — which is why this guard is structural.
//
// THE SIGNAL. Every legitimate emitter in the codebase produces `![alt](url)`
// WITH a url — verified at all live call sites (registry.ts:2121-2122,
// mcp-backed-agent.ts:158/177/212). A bracket with no parenthesised target is
// not something our pipeline can produce, so on a turn where nothing succeeded
// it is a fabricated artifact with near-certainty. That makes it far stronger
// evidence than any phrasing heuristic: we are not guessing at intent, we are
// observing a shape the delivery path cannot emit.
//
// FALSE-POSITIVE SURFACE. Two real ways a model writes `![` legitimately:
//
//   1. Explaining markdown syntax. Almost always inside a code span or fence
//      ("use `![alt](url)`"), so code regions are stripped before matching.
//      An un-fenced explanation also normally shows the full form WITH parens,
//      which this never matches.
//   2. Footnote-ish prose ("Wow![1]"). Short, so MIN_ALT_CHARS excludes it —
//      a fabricated artifact carries a real description (Kuroka's were 300+
//      chars). 12 is deliberately well clear of "[1]" / "[note]" / "[citation]"
//      without reaching into any plausible alt text.
//
// This still only fires under the caller's existing gate (nothing succeeded),
// so a turn that genuinely delivered media is never inspected.

/**
 * Shortest bracket body treated as a fabricated artifact. Footnote markers
 * ("[1]", "[ref]") sit well under this; a real invented alt text sits well over.
 */
export const FABRICATED_MEDIA_MIN_ALT_CHARS = 12;

/**
 * Strip fenced blocks and inline code spans. A model DISCUSSING markdown
 * ("use `![alt](url)`") is quoting, not fabricating, and quoting is the single
 * most plausible benign source of a bare bracket.
 *
 * Fences are removed before spans: a lone backtick inside a fenced block would
 * otherwise pair with one outside it and eat real prose in between.
 */
function stripCodeRegions(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

/**
 * `![alt]` plus an OPTIONAL parenthesised target, scanned rather than tested so
 * each tag in a message can be judged on its own.
 *
 * `[^\]]*` cannot cross the closing bracket, so a nested-bracket alt stops the
 * match early and fails closed (no detection) — the safe direction for a guard
 * that rewrites user-visible output.
 *
 * The target group deliberately tolerates a MISSING close paren (`\)?`) and
 * stops at end-of-line. The 2026-10-06 Kuroka transcript fabricated
 * `![alt](That's it. Real image.` — an unclosed paren whose body ran straight
 * into prose — so requiring a balanced paren would miss the live failure shape.
 *
 * Held as a source string, not a module-level RegExp: a `/g` regex carries
 * mutable `lastIndex`, and sharing that across calls is a stateful footgun for
 * no gain on inputs this small.
 */
const MEDIA_TAG_SCAN_SRC =
  `!\\[([^\\]]{${FABRICATED_MEDIA_MIN_ALT_CHARS},})\\]\\s*(\\(([^)\\n]*)\\)?)?`;

/**
 * Target shapes a real delivery path can emit. Every legitimate emitter in this
 * codebase interpolates a `publicUrl` — `mcp-backed-agent.ts` (x3) and
 * `registry.ts:2180` — which is always absolute-rooted or `http(s)`.
 *
 * The trailing filename alternative is a deliberate FAIL-SAFE for a future
 * emitter that hands back a bare relative path: an unrecognised-but-real target
 * would otherwise be read as a fabrication, and replacing a correctly delivered
 * image with a retraction is strictly worse than missing a fake one.
 */
/**
 * A TRUNCATED tag: the image sigil followed by at least MIN chars and NO
 * closing bracket through end of input.
 *
 * MEASURED 2026-10-06 (Kuroka, litellm -> bumblebee/qwen-abliterated-longform):
 * generation stopped mid-tag at ~50 content tokens, three turns running,
 * leaving exactly   ![alt="A beautiful adult anime cat   with the bracket never
 * closed. The scanner above REQUIRES a closing bracket, so a tag the model never
 * finished was structurally invisible to it. The media gate was open
 * (toolCalls: 0) and a fabricated artifact still reached the user three times.
 *
 * Anchored to end-of-input deliberately. A sigil that IS closed later in the
 * message is the scanner's job; only an unterminated TRAILING one qualifies
 * here. That is precisely the truncation signature, and it is not a shape any
 * completed delivery can produce - every real emitter writes the full
 * alt-plus-target in one piece.
 *
 * The negated class cannot cross a closing bracket, so this can only match when
 * there is genuinely no closing bracket from the sigil to the end of the text.
 */
const TRUNCATED_MEDIA_TAG_RE = new RegExp(
  '!\\[[^\\]]{' + FABRICATED_MEDIA_MIN_ALT_CHARS + ',}$',
);

// CORRECTION, same day (2026-11-18): an earlier version of this comment and
// regex narrowed this to drop `https?:\/\/` entirely, reasoning that demo
// (litellm -> bumblebee/qwen3.5-9b) fabricated `![alt](https://imgen.x.ai/
// xai-imgen/xai-tmp-imgen-<uuid>.jpeg)` on a `toolCalls: 0` turn and that no
// legitimate emitter needed the https branch because a real passthrough
// success implies `okMediaToolCalls > 0`. Both halves of that reasoning were
// wrong, caught by the existing test suite before deploy, not after:
//   (1) `isFabricatedMedia` is NOT only ever consulted behind that gate — the
//       forced-retry path (openai-agents-backbone.ts) calls it directly on
//       the retry's own output (`retryRefabricates`) to decide whether a
//       retry that DID call a tool successfully (`retryNewOk > 0`) should
//       still be discarded. Narrowing this regex made that check fire on
//       every well-formed https tag, including a genuinely successful one —
//       i.e. it would have DISCARDED a real delivered image and replaced it
//       with a failure message. That is a strictly worse bug than the one
//       being fixed.
//   (2) `send_image_to_user` accepts an arbitrary external URL as passthrough
//       (registry.ts "passthrough url" log line) with no domain allowlist, so
//       `https://imgen.x.ai/...` is a genuine, tested, real delivery shape
//       (see promissory.test.ts "ignores every REAL delivery shape") — not
//       something invented for this incident.
// The actual fix for demo's case lives in openai-agents-backbone.ts instead:
// when `toolCalls === 0` (nothing ran at all, the strongest possible signal),
// ANY complete media tag is fabricated regardless of how plausible its URL
// looks, because nothing could have produced it. See hasAnyMediaTag() below.
// This function's job stays narrower and gate-independent: catch only the
// shapes that are STRUCTURALLY impossible to be real (missing/empty/prose
// target, truncated tag) so it stays safe to call without knowing whether a
// tool succeeded.
const PLAUSIBLE_MEDIA_TARGET_RE =
  /^(?:https?:\/\/|data:|blob:|file:|attachment:|sandbox:|\/|\.\.?\/|[\w.\-/]+\.(?:png|jpe?g|gif|webp|svg|avif|bmp|mp4|webm|mov))/i;

/**
 * True when `text` presents a markdown media tag whose target is not something
 * a real delivery path could have produced — i.e. a fabricated artifact.
 *
 * Two shapes qualify, both observed in production from Kuroka (litellm → qwen):
 *   `![alt]`              — no target at all        (2026-10-01)
 *   `![alt](prose…`       — prose in the URL slot   (2026-10-06)
 *
 * Unlike the two prose guards this is structural, so it catches the case where
 * the model fabricates an artifact with NO accompanying claim at all — which is
 * the majority of the real corpus hits.
 *
 * Callers must still apply a "no media actually succeeded" gate. Note that gate
 * is media-specific, NOT the generic `okWorkToolCalls === 0`: one unrelated
 * successful call (a `search_memory` lookup, in the real incident) must not
 * disarm a check whose subject is whether an IMAGE exists.
 */
export function isFabricatedMedia(text: string | null | undefined): boolean {
  if (!text) return false;
  const scan = new RegExp(MEDIA_TAG_SCAN_SRC, 'g');
  const scrubbed = stripCodeRegions(text);
  for (let m = scan.exec(scrubbed); m !== null; m = scan.exec(scrubbed)) {
    if (m[2] === undefined) return true;              // `![alt]`   — no target
    const target = (m[3] ?? '').trim();
    if (!target) return true;                         // `![alt]()` — empty target
    // Markdown allows `![alt](url "title")`, so judge only the first token; and
    // strip a leading `<` for the `(<url with spaces>)` form.
    const first = target.split(/\s+/)[0].replace(/^</, '');
    if (!PLAUSIBLE_MEDIA_TARGET_RE.test(first)) return true;
  }
  // Third shape, checked LAST: it is the weakest signal of the three, so the
  // scanner above gets first refusal on anything it can actually parse.
  // trimEnd() because the end-anchor (no /m flag) will not match past trailing
  // whitespace, and a truncated stream routinely ends with some.
  if (TRUNCATED_MEDIA_TAG_RE.test(scrubbed.trimEnd())) return true;
  return false;
}

/**
 * True when `text` contains ANY complete `![alt](target)` media tag, with no
 * judgement on whether the target looks plausible — unlike `isFabricatedMedia`,
 * this also matches a perfectly well-formed tag.
 *
 * MEASURED 2026-11-18 (demo, litellm -> bumblebee/qwen3.5-9b): a `toolCalls: 0`
 * turn (confirmed via `runs.step_count`) whose final_output contained a
 * complete, syntactically valid `![alt](https://imgen.x.ai/xai-imgen/
 * xai-tmp-imgen-<uuid>.jpeg)` tag — `isFabricatedMedia` correctly does not
 * flag this (it is structurally indistinguishable from the real passthrough
 * shape that function must keep accepting, see the comment on
 * PLAUSIBLE_MEDIA_TARGET_RE above), yet the model had not called any tool at
 * all, so nothing could have produced that URL.
 *
 * ONLY safe to use when the caller independently knows zero tool calls ran
 * AT ALL this turn (raw `toolCalls === 0`, not `okMediaToolCalls === 0` —
 * a different, unrelated successful tool call does not make a media claim
 * any more real, but it also does not make this stronger check necessary;
 * `isFabricatedMedia`'s narrower shapes already cover that case). Do not
 * wire this into the retry-acceptance check (`retryRefabricates`): a forced
 * retry that actually calls a tool (`retryNewOk > 0`) may legitimately
 * produce a well-formed tag, and this function would wrongly flag it.
 */
export function hasAnyMediaTag(text: string | null | undefined): boolean {
  if (!text) return false;
  const scan = new RegExp(MEDIA_TAG_SCAN_SRC, 'g');
  return scan.test(stripCodeRegions(text));
}

/**
 * Tools that consume media without producing a deliverable artifact. Kept as an
 * explicit exception list because the name test below is intentionally broad.
 */
export const MEDIA_CONSUME_ONLY_TOOLS = new Set(['analyze_image']);

/**
 * True when a successful call to `tool` means an image plausibly now EXISTS —
 * generation, editing, or delivery.
 *
 * Deliberately a broad substring test rather than an enumerated allowlist. All
 * 29 image tools in the registry carry `image` in the name (`generate_image`,
 * `abacus_image`, `venice_image_edit`, `grok_web_generate_image`,
 * `send_image_to_user`, …) and new providers keep arriving, so an allowlist
 * would silently rot. Over-matching is the SAFE direction: a false positive
 * here only disarms the media guard back to today's behaviour, whereas a false
 * negative would retract a real image.
 *
 * The MCP prefix is stripped first so the exception list still applies to
 * namespaced variants, and so a server whose NAME contains `image`
 * (`mcp__gpt_image__…`) cannot make every one of its tools look media-producing.
 */
export function isMediaProducingTool(tool: string | null | undefined): boolean {
  if (!tool) return false;
  // Exception list is applied to the STRIPPED base so it still covers namespaced
  // variants (`mcp__gpt_image__analyze_image`)...
  const base = tool.replace(/^mcp__.*?__/, '');
  if (MEDIA_CONSUME_ONLY_TOOLS.has(base)) return false;
  // ...but the name test uses the FULL id, because for an MCP sidecar the
  // image-ness often lives in the SERVER segment rather than the tool segment:
  // `mcp__grok_image_edit__edit` strips to a bare `edit`. Matching the whole id
  // keeps that in scope, and leans the right way — over-matching a server whose
  // name says `image` only disarms the media guard to today's behaviour.
  return /imag/i.test(tool);
}

// ---------------------------------------------------------------------------
// THE HONEST-FAILURE FLOOR
//
// Shared by both planes so the retraction cannot drift between them, and kept
// here (rather than inline at the call sites) because its correctness is a
// property worth asserting in tests: it must retract WITHOUT asserting any
// cause it does not know.
//
// This is the part that survives when the forced retry cannot help, which on
// local models is most of the time — forced tool_choice was honoured ~1 time in
// 6 on qwen-abliterated (measured 2026-09-30), and plenty of llama.cpp / Ollama
// shims reject the parameter outright. A guard whose only remedy is "retry with
// a constraint the provider ignores" would therefore do nothing for exactly the
// installs that need it most. Replacing the fabrication with a visible, honest
// retraction works on every provider, needs no second request, and turns a
// silently-wrong answer into an obviously-incomplete one. The second is
// recoverable by the user; the first is not.

/**
 * The reply that replaces a detected fabrication when no real work was done.
 *
 * `fabricatedMedia` selects the artifact wording ("I showed you an image tag")
 * over the action wording ("I said I'd take an action"), because telling a user
 * who asked for a picture that "I described taking an action" is accurate but
 * useless — they need to know the image does not exist.
 *
 * Deliberately claims no CAUSE. The caller reaches this from several distinct
 * situations (forced retry produced nothing / the provider rejected the forced
 * request / the retry threw) and cannot always distinguish them, so naming a
 * cause risks substituting one fabrication for another.
 */
export function honestFailureText(fabricatedMedia: boolean): string {
  if (fabricatedMedia) {
    return `I showed you a media tag just now, but I never actually called the generation tool — ` +
      `so that image does not exist. I shouldn't have presented it as if it did. ` +
      `Tell me to try again and I'll invoke the tool for real this time.`;
  }
  return `I described taking an action just now but didn't actually call the tool — that was wrong to say. ` +
    `I don't have a real result for that yet. Tell me to try again and I'll actually invoke it this time.`;
}
