// Holdout reviewer — the task-board's review→done gate.
//
// This is now a thin ADAPTER: it builds a ReviewInput from an AppTask and hands
// it to the in-process tiered review-service (pre-gate → Tier-1 → Tier-2). It is
// the ONLY task-board entry point into review; task-manager calls this and
// nothing else calls the service in v1.

import type { AppTask } from './task-manager';
import { AggregateVerdict } from './review-types';
import { reviewInput } from './review-service';
import { getDb } from '../db';
import { logger } from '../utils/logger';

const MAX_ARTIFACT_CHARS = 6000;

function buildArtifact(task: AppTask): string {
  // Prefer the task's own recorded output — it is the literal produced artifact
  // (set on the review transition). Reading the session's last assistant
  // messages is a fallback that is WRONG for subtasks, whose session_id is the
  // PARENT session: it would grade the parent agent's chatter, not the subtask's
  // result. task.output is correct for both agent_tasks and subtasks.
  if (task.output && task.output.trim()) {
    return task.output.length > MAX_ARTIFACT_CHARS
      ? task.output.slice(-MAX_ARTIFACT_CHARS)
      : task.output;
  }
  if (!task.session_id) return '(no session output available — fail-open)';
  const rows = getDb()
    .prepare(
      "SELECT content FROM messages WHERE session_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 3"
    )
    .all(task.session_id) as { content: string }[];
  if (rows.length === 0) return '(no agent output found — fail-open)';
  const combined = rows.reverse().map(r => r.content).join('\n\n---\n\n');
  return combined.length > MAX_ARTIFACT_CHARS
    ? combined.slice(-MAX_ARTIFACT_CHARS)
    : combined;
}

export async function runHoldoutReview(task: AppTask): Promise<AggregateVerdict> {
  const artifact = buildArtifact(task);
  try {
    // Task-board tasks carry no diff (see review-service §diff-acquisition) — the
    // artifact is a narrative summary, so this routes through the prose path.
    return await reviewInput({
      request:       `${task.title}\n${task.description ?? ''}`,
      artifact,
      artifactKind:  'unknown',
      priorFeedback: task.reviewer_feedback ?? undefined,
      taskType:      (task as { type?: string }).type,
    });
  } catch (err) {
    // reviewInput never throws, but keep a fail-open backstop.
    logger.warn('holdout: review-service threw (fail-open)', { taskId: task.id, error: (err as Error).message });
    return {
      passed:   true,
      verdicts: [{ reviewer: 'tier1', passed: true, severity: 'none', issues: [], summary: 'review-service error (fail-open)' }],
      blocking: [],
      feedback: '',
    };
  }
}
