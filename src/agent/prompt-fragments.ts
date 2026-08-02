// Shared, dependency-free prompt fragments appended to BOTH main-agent stable
// prompts (alfred.ts) and sub-agent tool notes (sub-agent-runner.ts). Keeping
// them here (no imports) avoids a circular dependency on alfred.ts and keeps
// the strings deterministic so they live happily inside the prompt-cache prefix.

/**
 * Research discipline: exhaust the tool ladder before telling the user you
 * couldn't find something. Added after a real incident where an agent, faced
 * with a blocked web_search, gave up and repeatedly asked the user to supply
 * facts it could have researched — while perplexity / deep_research were up the
 * whole time. Names the tools explicitly so the model reaches for them by name
 * via call_tool instead of relying on discovery.
 */
export const RESEARCH_DISCIPLINE =
  '\n\n## Research discipline — work the ladder before giving up\n' +
  'NEVER tell the user you "could not find" something, ask them to supply facts you could look up, or fall back to ' +
  'your own training data as if it were verified — until you have actually worked the research ladder below. A tool ' +
  'returning nothing, junk, or an error is a signal to try the NEXT rung, not to stop. Use ' +
  '`search_tools`/`get_tool_schema`/`call_tool` to reach any of these by name:\n' +
  '1. `web_search` — live web. It already self-escalates internally (Brave API → SearXNG → headless browser), so a ' +
  '0-result here means the open web genuinely refused; move on, do not retry it verbatim.\n' +
  '2. `perplexity_search` / `perplexity_research` — answer a synthesized question directly (best for "list/compare/' +
  'who-is" questions). Usually the fastest path when web_search is thin.\n' +
  '3. `crawl4ai`, or `gemini_web` / `grok_web` — deeper multi-source synthesis.\n' +
  '4. `browser_agent` (or `browserless_fetch`) — open a specific known source URL and read it, when you need one page.\n' +
  'Only after rungs 1–4 genuinely come up empty may you tell the user you could not find it — and then say exactly ' +
  'which tools you tried and what each returned, never a bare "I couldn\'t find it."\n' +
  'This applies to identification too (e.g. naming what is in an image): describe what you can observe, then RESEARCH ' +
  'the identification with the ladder above. Do not repeatedly ask the user to name things you can verify yourself.';

/**
 * Image-generation discipline: image-focused agents often have image tools
 * elevated to their upfront list via extra_core_tools, but still stall and
 * narrate "I will generate..." without ever emitting the tool_call. Naming the
 * tools explicitly in the prompt gives them a direct nudge to call rather than
 * describe. Generated from the agent's actual elevated image tool names.
 */
const IMAGE_GEN_TOOL_HINT =
  '\n\n## Image-generation discipline — call the tool, don\'t narrate\n' +
  'When the user asks for an image, panel, illustration, scene, or any visual, call one of your DIRECT ' +
  'image-generation tools immediately. Do NOT say you will generate and then stop; do NOT ask permission first. ' +
  'The tools below are already in your upfront tool list — use them. If one fails or is blocked by content ' +
  'moderation, try the next in the list rather than giving up.\n';

const IMAGE_GEN_NAME_RE = /(?:^|[_-])(?:image|generate|imagine|grok[_-]?web|venice|abacus|seedream|flux|nano.?banana|gpt.?image|gemini.?image|dalle|midjourney)(?:[_-]|$)/i;

export function buildImageGenDiscipline(elevatedToolNames: string[]): string {
  const imageTools = elevatedToolNames.filter(n => IMAGE_GEN_NAME_RE.test(n));
  if (imageTools.length === 0) return '';
  return IMAGE_GEN_TOOL_HINT + 'Your elevated image tools: ' + imageTools.map(n => '`' + n + '`').join(', ') + '.\n';
}

/**
 * Notebook/RAG discipline: research- and knowledge-synthesis-focused agents
 * default to assuming there is no notebook/document-Q&A capability and fall
 * back to ad-hoc web search or (worse) the now-disabled Google NotebookLM
 * sidecar. NeuroClaw has a fully self-hosted, docuflow-backed notebook system
 * with zero external auth dependency — this nudge points agents at it by
 * name. Scoped narrowly via extra_core_tools (not global) to avoid paying a
 * schema-token tax on every agent for a capability most never touch.
 */
const NOTEBOOK_TOOL_HINT =
  '\n\n## Notebook / knowledge-base discipline — use it, don\'t assume it doesn\'t exist\n' +
  'NeuroClaw has a self-hosted notebook system (docuflow-backed source ingestion + Q&A) — no Google auth, no ' +
  'external session to expire. When the user wants you to build a knowledge base, ingest documents/sources, or ' +
  'ask questions grounded in a specific corpus, use these tools directly instead of assuming no such capability ' +
  'exists or improvising a summary from raw web search alone.\n';

const NOTEBOOK_NAME_RE = /^notebook(?:lm)?_/i;

export function buildNotebookDiscipline(elevatedToolNames: string[]): string {
  const notebookTools = elevatedToolNames.filter(n => NOTEBOOK_NAME_RE.test(n));
  if (notebookTools.length === 0) return '';
  return NOTEBOOK_TOOL_HINT + 'Your elevated notebook tools: ' + notebookTools.map(n => '`' + n + '`').join(', ') + '.\n';
}

/**
 * SSH discipline: agents with ssh_enabled sometimes bypass the governed
 * Connect → Machines path and hand-roll raw `ssh`/`scp` via bash_run instead —
 * real incident (nc-git.sh REPO_ROOT hijack) came from exactly this pattern.
 * Gated on the agent's ssh_enabled DB flag, not extra_core_tools, since the ssh
 * tools are capability-gated per-agent rather than upfront-elevated.
 */
export const SSH_DISCIPLINE =
  '\n\n## SSH discipline — use the governed tools, never hand-roll raw ssh/scp\n' +
  'You have SSH access to registered remote machines via `ssh_run` / `ssh_upload` / `ssh_download`. Call ' +
  '`ssh_list_machines` FIRST to see which machines you can reach by name — do not guess. NEVER shell out to a raw ' +
  '`ssh`/`scp`/`sftp` command via bash_run, even if you know a host/IP — that bypasses broker-resolved credentials, ' +
  'the allow-list, and the audit trail, and has caused real incidents before. If a machine you need isn\'t in ' +
  '`ssh_list_machines`, tell the user it needs to be registered in Connect → Machines rather than working around it.\n';
