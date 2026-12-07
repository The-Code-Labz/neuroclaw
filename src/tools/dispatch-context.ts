/**
 * dispatch-context.ts — AsyncLocalStorage carrying the CURRENT tool-dispatch
 * identity: which tool is executing and (for delegated turns) the chain of
 * agents that led here.
 *
 * WHY THIS EXISTS (ssh_audit forensic hardening, render-node incident):
 *   ssh_audit rows must name the dispatching TOOL (ssh_run vs openmontage_exec
 *   vs render_remote) and the delegation chain. Threading both through every
 *   call site individually guarantees the next gap looks exactly like the last
 *   one (delegation_chain: populated in 0 of 34,786 rows). Instead:
 *
 *   - invokeTool (tool-middleware.ts) — the single choke point ALL adapters
 *     (openai / http-mcp / claude-sdk / meta-tools) pass through — stamps the
 *     tool name for the duration of the handler.
 *   - runAgentTurn (registry.ts) — the single choke point for delegated peer
 *     turns (message_agent, assign_task execute_now) — extends the chain.
 *
 *   Async context propagates through awaits, so nested dispatches (a tool that
 *   internally drives sshRunCommand, e.g. render-node-exec under
 *   openmontage_exec) inherit the OUTER tool's name — which is exactly the
 *   attribution we want: the audit row names the tool the agent actually
 *   invoked, not the transport primitive.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface DispatchContext {
  /** Name of the tool currently executing at this async depth (innermost). */
  tool: string | null;
  /** '>'-joined chain of delegating agent names, oldest first. Null for a
   *  non-delegated (direct user/dashboard/top-level) turn. */
  delegationChain: string | null;
}

const store = new AsyncLocalStorage<DispatchContext>();

/** Stamp the tool name for the duration of fn, preserving any chain. */
export function runWithTool<T>(tool: string, fn: () => T): T {
  const parent = store.getStore();
  return store.run({ tool, delegationChain: parent?.delegationChain ?? null }, fn);
}

/** Extend the delegation chain for a delegated peer turn, preserving tool. */
export function runWithDelegation<T>(delegatorName: string, fn: () => T): T {
  const parent = store.getStore();
  const chain = parent?.delegationChain
    ? `${parent.delegationChain}>${delegatorName}`
    : delegatorName;
  return store.run({ tool: parent?.tool ?? null, delegationChain: chain }, fn);
}

/** Read the current dispatch identity. Absent context = top-level/no-tool. */
export function getDispatchContext(): DispatchContext {
  return store.getStore() ?? { tool: null, delegationChain: null };
}
