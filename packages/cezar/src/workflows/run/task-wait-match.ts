import type { AttentionBucket, RunStatus } from '@open-mercato/cezar-contract';
import { ATTENTION_RANK, deriveAttention } from '@open-mercato/cezar-contract/attention';
import { hasBlockingOpenCard, type CardPresenceInput } from '@open-mercato/cezar-contract/cards';
import type { TaskWaitFor } from '@open-mercato/cezar-contract/waits';
import type { RunRecord } from '../../runs/store.ts';
import { isTerminalStatus } from './task-execution-ended.ts';

/**
 * The single rule deciding whether a task matches a wait condition (`for`) and whether a set of
 * per-target results satisfies a wait mode (`one`, `any`, `all`).
 *
 * Shared by core `task-wait-reconcile.ts` (`squawk_wait`) and S3's `server/task-wait.ts`
 * (`POST /runs/wait`, `hsq task wait`, MCP `task_wait`). Neither surface holds a second copy of
 * these rules (spec `.ai/specs/2026-12-02-task-waits.md` Decision 2).
 */

export interface TaskWaitMatchInput {
  /** Target run record, or undefined when absent or unreadable. */
  run: (Pick<RunRecord, 'id' | 'status' | 'autoResumeAt' | 'hasPendingPermission' | 'delegation' | 'waits'> & CardPresenceInput) | undefined;
  /** True when the row exists in storage but cannot be parsed (`store.isUnreadable(id)`). */
  unreadable: boolean;
  /** Whether the target's execution has ended (`isTaskExecutionEnded`). */
  executionEnded: boolean;
  /** ID of an undelivered, unclaimed peer message from this target, when `for` includes `'message'`. */
  peerMessageId?: string | undefined;
}

export type TaskWaitMatchResult =
  | { state: 'matched'; reason: 'message'; messageId: string; status?: RunStatus; attention?: AttentionBucket; attentionLabel?: string }
  | { state: 'matched'; reason: 'settled'; status: RunStatus; attention: AttentionBucket; attentionLabel: string }
  | { state: 'matched'; reason: 'attention'; status: RunStatus; attention: AttentionBucket; attentionLabel: string }
  | { state: 'missing'; reason: 'deleted' }
  | { state: 'unreadable' }
  | { state: 'pending'; status: RunStatus; attention: AttentionBucket; attentionLabel: string };

/**
 * Evaluate one target task against `waitFor`.
 *
 * Rules:
 * - `'message'`: checked first — an undelivered, unclaimed peer message matches before
 *   `settled`, `attention`, `missing`, or `unreadable`.
 * - Absent + `unreadable`: returns `'unreadable'` (stays pending, never treated as deleted).
 * - Absent + not `unreadable`: returns `'missing'` (`reason: 'deleted'`).
 * - `'settled'`: terminal status AND `executionEnded`.
 * - `'attention'`: `ATTENTION_RANK[bucket] <= ATTENTION_RANK.waiting` (`needs-permission`,
 *   `failed`, `needs-you`, `needs-review`). A settled task also matches `'attention'`, because a
 *   settled task never needs attention later.
 */
export function matchTaskWait(input: TaskWaitMatchInput, waitFor: readonly TaskWaitFor[]): TaskWaitMatchResult {
  const wantsMessage = waitFor.includes('message');
  if (wantsMessage && input.peerMessageId !== undefined) {
    const attention = input.run ? deriveAttention(input.run) : undefined;
    return {
      state: 'matched',
      reason: 'message',
      messageId: input.peerMessageId,
      ...(input.run ? { status: input.run.status } : {}),
      ...(attention ? { attention: attention.bucket, attentionLabel: attention.label } : {}),
    };
  }
  if (input.run === undefined) {
    return input.unreadable ? { state: 'unreadable' } : { state: 'missing', reason: 'deleted' };
  }
  const attention = deriveAttention(input.run);
  const settled = isTerminalStatus(input.run.status) && input.executionEnded;
  const needsAttention = ATTENTION_RANK[attention.bucket] <= ATTENTION_RANK.waiting || hasBlockingOpenCard(input.run);
  const wantsSettled = waitFor.includes('settled');
  const wantsAttention = waitFor.includes('attention');
  if (wantsSettled && settled) {
    return { state: 'matched', reason: 'settled', status: input.run.status, attention: attention.bucket, attentionLabel: attention.label };
  }
  if (wantsAttention && needsAttention) {
    return { state: 'matched', reason: 'attention', status: input.run.status, attention: attention.bucket, attentionLabel: attention.label };
  }
  if (wantsAttention && settled) {
    return { state: 'matched', reason: 'settled', status: input.run.status, attention: attention.bucket, attentionLabel: attention.label };
  }
  return { state: 'pending', status: input.run.status, attention: attention.bucket, attentionLabel: attention.label };
}

/** Whether a single target's match result satisfies the wait condition. */
export function isTaskWaitMatched(result: TaskWaitMatchResult): boolean {
  return result.state === 'matched' || result.state === 'missing';
}

/** Combine per-target match results under `mode` (`one`, `any`, `all`). */
export function combineTaskWaitMode(results: readonly TaskWaitMatchResult[], mode: 'one' | 'any' | 'all'): boolean {
  if (results.length === 0) return false;
  if (mode === 'all') return results.every(isTaskWaitMatched);
  if (mode === 'one') return results.length === 1 && isTaskWaitMatched(results[0]!);
  return results.some(isTaskWaitMatched);
}
