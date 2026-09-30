// Claude CLI permission bridge — runtime-agnostic broker between the SDK's
// canUseTool callback and the v2.2 approval queue.
//
// Spec: docs/specs/claude-cli-permission-bridge.md (§4.2, §4.6)
//
// requestApproval() enqueues an approval and blocks on a promise that settles
// when the dashboard's /api/approvals/:id/resolve route emits 'resolved' on
// approval-events (id-correlated), or when the configured wait elapses.
// buildAutoAllowMatcher() is a pure classifier for pre-approved tool classes.

import { createApproval } from '../db';
import { approvalEvents } from './approval-events';
import { config } from '../config';
import { logger } from '../utils/logger';

export interface PermissionRequest {
  agentId:   string | null;
  agentName: string | null;
  sessionId: string | null;
  toolName:  string;
  toolInput: Record<string, unknown>;
}

export type PermissionDecision =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny';  message: string };

export async function requestApproval(req: PermissionRequest): Promise<PermissionDecision> {
  const record = createApproval({
    agent_id:   req.agentId,
    agent_name: req.agentName,
    session_id: req.sessionId,
    tool_name:  req.toolName,
    tool_input: req.toolInput,
  });
  approvalEvents.emit('pending', record);
  logger.info('approval-bridge: queued prompt', { agentId: req.agentId, tool: req.toolName });

  const timeoutMs = config.approvals.waitMs;

  return new Promise<PermissionDecision>((resolve) => {
    let settled = false;
    const finish = (d: PermissionDecision) => {
      if (settled) return;                       // idempotent: late events ignored
      settled = true;
      approvalEvents.off('resolved', onResolved);
      clearTimeout(timer);
      resolve(d);
    };
    const onResolved = (rec: { id: string; status: string; reason?: string | null }) => {
      if (rec.id !== record.id) return;          // correlate by id
      if (rec.status === 'approved') finish({ behavior: 'allow' });
      else finish({ behavior: 'deny', message: rec.reason || 'Denied by user' });
    };
    approvalEvents.on('resolved', onResolved);
    const timer = setTimeout(() => {
      logger.warn('approval-bridge: timed out waiting for user', { id: record.id, tool: req.toolName });
      finish({ behavior: 'deny', message: `Approval timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
  });
}

// ── Auto-allow policy (§4.6) ──────────────────────────────────────────────────

/** Built-ins that are read-only and always safe to run ungated. */
const READONLY_TOOLS = new Set(['Read', 'Grep', 'Glob']);

/** Never auto-allowed implicitly — always prompt unless operator-globbed in. */
const NEVER_AUTO_ALLOW = new Set(['Bash', 'Write', 'Edit']);

/** Minimal glob → RegExp: `*` matches any run, everything else is literal. */
function globToRegExp(glob: string): RegExp {
  return new RegExp('^' + glob.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
}

/**
 * Pure matcher deciding whether a tool call may proceed without a human.
 *
 * Auto-allowed, in priority order:
 *   1. Anything matched by config.approvals.autoAllow operator globs
 *      (explicit operator decision — the ONLY way Bash/Write/Edit pass).
 *   2. Read-only built-ins: Read, Grep, Glob.
 *   3. Any mcp__<server>__* tool for a mounted server (folded in
 *      unconditionally per §7.1 RESOLUTION — independent of whether
 *      allowedTools pre-empts canUseTool).
 *
 * Everything else — including Bash/Write/Edit — prompts.
 */
export function buildAutoAllowMatcher(mcpServers: string[]): (toolName: string) => boolean {
  const operatorGlobs = config.approvals.autoAllow.map(globToRegExp);
  const mcpPrefixes = mcpServers.map(s => `mcp__${s}__`);
  return (toolName: string): boolean => {
    for (const re of operatorGlobs) {
      if (re.test(toolName)) {
        logger.debug('approval-bridge: auto-allow via operator glob', { tool: toolName });
        return true;
      }
    }
    if (NEVER_AUTO_ALLOW.has(toolName)) return false;
    if (READONLY_TOOLS.has(toolName)) return true;
    return mcpPrefixes.some(p => toolName.startsWith(p));
  };
}
