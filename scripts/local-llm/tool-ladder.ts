/**
 * Tool-calling ladder — the go/no-go harness.
 *
 * Measures the ONE number that decides whether a local model can run an agent:
 *
 *     valid structured tool_calls rate, as the tool count grows
 *
 * The ladder (5 -> 15 -> 39) answers the question the spec can't: is degradation
 * a CLIFF (fine at 5, collapses at 39 -> tool retrieval is the entire fix) or a
 * GRADIENT (mediocre everywhere -> no amount of retrieval or VRAM saves it, and
 * the local path is background-work-only)?
 *
 * Uses the REAL registry, not synthetic schemas. A model that handles five toy
 * one-parameter tools tells you nothing about how it handles ours.
 *
 * Counts DRIFT separately from refusal. A model that emits tool-call-shaped TEXT
 * (HTTP 200, empty tool_calls) has failed in the dangerous, silent way — that
 * number matters more than the raw success rate, because a loud failure is
 * retryable and a silent one ships broken work.
 *
 * Run:
 *   LOCAL_LLM_BASE_URL=http://gpu-box:8080/v1 npx tsx scripts/local-llm/tool-ladder.ts
 *   PROVIDER=voidai MODEL=gpt-4o npx tsx scripts/local-llm/tool-ladder.ts   # cloud baseline
 */

import 'dotenv/config';
import OpenAI from 'openai';
import type { ChatCompletionTool } from 'openai/resources';
import { z } from 'zod';
import { visibleCoreTools } from '../../src/tools/registry';
import { detectToolCallDrift } from '../../src/system/tool-drift-sniffer';
import type { ToolContext } from '../../src/tools/context';

// Prompts that SHOULD produce a tool call. Deliberately phrased the way a user
// actually types, not as instructions naming the tool — naming it would test
// string matching, not tool selection.
const PROMPTS: Array<{ ask: string; expect: string }> = [
  { ask: 'What files are in the current directory?',              expect: 'fs_list|bash_run|glob' },
  { ask: 'Search the web for the latest Qwen model release.',     expect: 'web_search' },
  { ask: 'Do you remember what we decided about the SSH gates?',  expect: 'search_memory' },
  { ask: 'Read the contents of package.json for me.',             expect: 'fs_read' },
  { ask: 'List the agents on the team.',                          expect: 'list_agents' },
  { ask: 'Save a note that the local LLM pilot is underway.',     expect: 'write_note|write_vault_note' },
  { ask: 'What uploads do I have in this session?',               expect: 'list_uploads' },
  { ask: 'Run `uname -a` and tell me the kernel version.',        expect: 'bash_run' },
];

const REPEATS = parseInt(process.env.LADDER_REPEATS ?? '3', 10);
const RUNGS   = (process.env.LADDER_RUNGS ?? '5,15,39').split(',').map(n => parseInt(n, 10));

function toOpenAiTool(t: { name: string; description: string; schema: unknown }): ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      parameters: z.toJSONSchema(t.schema as any, { target: 'draft-7' }) as Record<string, unknown>,
    },
  };
}

interface RungResult {
  toolCount: number;
  attempts:  number;
  called:    number;
  drifted:   number;
  prose:     number;
  errored:   number;
  latencyMs: number[];
}

async function runRung(client: OpenAI, model: string, tools: ChatCompletionTool[]): Promise<RungResult> {
  const r: RungResult = { toolCount: tools.length, attempts: 0, called: 0, drifted: 0, prose: 0, errored: 0, latencyMs: [] };

  for (const p of PROMPTS) {
    for (let i = 0; i < REPEATS; i++) {
      r.attempts++;
      const t0 = Date.now();
      try {
        const res = await client.chat.completions.create({
          model,
          tools,
          messages: [
            { role: 'system', content: 'You are a helpful assistant with access to tools. Use them when they would help.' },
            { role: 'user', content: p.ask },
          ],
          temperature: 0,
          max_tokens: 512,
        });
        r.latencyMs.push(Date.now() - t0);

        const msg   = res.choices[0]?.message;
        const calls = msg?.tool_calls ?? [];

        if (calls.length > 0) {
          // A structured call is only a success if its arguments actually parse.
          // Unparseable JSON in a grammar-constrained response is its own bug
          // class (llama.cpp #43713-style parallel-call corruption).
          let ok = true;
          for (const c of calls) {
            if (c.type !== 'function') continue;
            try { JSON.parse(c.function.arguments || '{}'); } catch { ok = false; }
          }
          if (ok) r.called++; else r.errored++;
        } else {
          const drift = detectToolCallDrift(msg?.content, 0);
          if (drift.drifted) {
            r.drifted++;
            if (r.drifted <= 2) {
              console.log(`    ! DRIFT [${drift.pattern}] on "${p.ask.slice(0, 40)}..."`);
              console.log(`      ${(drift.excerpt ?? '').replace(/\s+/g, ' ').slice(0, 160)}`);
            }
          } else {
            r.prose++;
          }
        }
      } catch (err) {
        r.errored++;
        r.latencyMs.push(Date.now() - t0);
        if (r.errored <= 2) console.log(`    x ERROR: ${(err as Error).message.slice(0, 160)}`);
      }
    }
  }
  return r;
}

async function main() {
  const provider = (process.env.PROVIDER ?? 'localllm').toLowerCase();
  const baseURL  = process.env.LOCAL_LLM_BASE_URL?.trim() || 'http://localhost:8080/v1';
  const model    = process.env.MODEL?.trim() || process.env.LOCAL_LLM_MODEL?.trim() || 'local';

  const client = provider === 'localllm'
    ? new OpenAI({ apiKey: process.env.LOCAL_LLM_API_KEY || 'llamacpp', baseURL, timeout: 300_000, maxRetries: 0 })
    : new OpenAI({ apiKey: process.env.VOIDAI_API_KEY || process.env.OPENAI_API_KEY || '', baseURL: process.env.VOIDAI_BASE_URL || undefined, timeout: 300_000, maxRetries: 0 });

  // Real registry, real schemas. ctx mirrors a top-level agent turn.
  const ctx: ToolContext = { agentId: null, sessionId: null, spawnDepth: 0 };
  const visible = visibleCoreTools(ctx);
  const allTools = visible.map(toOpenAiTool);

  const schemaChars = JSON.stringify(allTools).length;
  console.log(`\n=== TOOL-CALLING LADDER ===`);
  console.log(`provider=${provider} model=${model} base=${provider === 'localllm' ? baseURL : 'cloud'}`);
  console.log(`registry core tools=${allTools.length}  schema=${schemaChars} chars (~${Math.round(schemaChars / 4)} tokens)`);
  console.log(`prompts=${PROMPTS.length} repeats=${REPEATS} -> ${PROMPTS.length * REPEATS} calls per rung\n`);

  const results: RungResult[] = [];
  for (const n of RUNGS) {
    const subset = allTools.slice(0, Math.min(n, allTools.length));
    const chars  = JSON.stringify(subset).length;
    console.log(`--- rung: ${subset.length} tools (~${Math.round(chars / 4)} tokens of schema) ---`);
    const r = await runRung(client, model, subset);
    results.push(r);
    const pct = (x: number) => `${((x / r.attempts) * 100).toFixed(1)}%`;
    const med = r.latencyMs.length ? [...r.latencyMs].sort((a, b) => a - b)[Math.floor(r.latencyMs.length / 2)] : 0;
    console.log(`    called=${r.called} (${pct(r.called)})  DRIFT=${r.drifted} (${pct(r.drifted)})  prose=${r.prose}  error=${r.errored}  median=${med}ms\n`);
  }

  console.log('=== SUMMARY ===');
  console.log('tools | tool_call% | DRIFT% | prose% | err% | median ms');
  for (const r of results) {
    const p = (x: number) => ((x / r.attempts) * 100).toFixed(1).padStart(5);
    const med = r.latencyMs.length ? [...r.latencyMs].sort((a, b) => a - b)[Math.floor(r.latencyMs.length / 2)] : 0;
    console.log(`${String(r.toolCount).padStart(5)} | ${p(r.called)}%     | ${p(r.drifted)}% | ${p(r.prose)}% | ${p(r.errored)}% | ${med}`);
  }

  // GO/NO-GO. Drift is weighted hardest on purpose: it is the failure mode that
  // returns broken work to a user with no error anywhere.
  const first = results[0], last = results[results.length - 1];
  const firstRate = first.called / first.attempts;
  const lastRate  = last.called / last.attempts;
  const anyDrift  = results.some(r => r.drifted / r.attempts > 0.02);

  console.log('\n=== VERDICT ===');
  if (anyDrift) {
    console.log('NO-GO (as configured): silent drift detected above 2%. Verify llama-server was');
    console.log('  launched with --jinja and that this GGUF has a tool-aware chat template.');
    console.log('  Drift means broken turns returned as normal answers — never ship this.');
  } else if (firstRate >= 0.95 && lastRate < 0.80) {
    console.log('CLIFF: reliable at low tool counts, degrades at full core set.');
    console.log('  -> GO, gated on TOOL_RETRIEVAL_ENABLED=true (this is exactly what it fixes).');
  } else if (lastRate >= 0.90) {
    console.log('GO: holds up across the full core set. Retrieval is a cost optimisation, not a');
    console.log('  requirement, for this model.');
  } else if (firstRate < 0.80) {
    console.log('NO-GO: unreliable even at 5 tools. Retrieval and more VRAM cannot fix this.');
    console.log('  -> Restrict this model to the zero-tool background tier.');
  } else {
    console.log('MARGINAL: usable with a hard per-agent tool allowlist; not for general agent duty.');
  }
}

main().catch(err => { console.error(err); process.exit(1); });
