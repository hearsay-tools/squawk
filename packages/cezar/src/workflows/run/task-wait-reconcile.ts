import type { TaskWaitEntry, TaskWaitOutcome } from '@open-mercato/cezar-contract';
import { hasLiveInboxClaim } from '../../core/agent-input-queue.ts';
import { workerOutcome } from '../../runs/delegation-state.ts';
import type { RunLookup, TaskResults } from '../../runs/ports.ts';
import type { RunRecord } from '../../runs/store.ts';
import { familyRecordOf } from '../../runs/task-rights.ts';
import { isTaskExecutionEnded, isTerminalStatus, type TaskExecutionEndedStore } from './task-execution-ended.ts';
import { combineTaskWaitMode, matchTaskWait, type TaskWaitMatchResult } from './task-wait-match.ts';

/**
 * Core reconciliation for `kind: 'task'` waits (supervised and peer).
 *
 * All match decisions go through `matchTaskWait` and `combineTaskWaitMode` (`task-wait-match.ts`).
 * Covers every row of Decision 2's mapping table:
 * - revision tracking and dropping stale unproved outcomes when a supervised target resumes;
 * - retained deleted-worker results via `store.taskResults.read(..., { scope: 'deleted', parentId })`;
 * - executing-turn destroy cancellation for supervised waits;
 * - peer message precedence before settled/deleted when `for` includes `'message'`;
 * - unreadable targets staying pending (never deleted).
 */

export type TaskWaitReconcileStore = Pick<RunLookup, 'getRun'> & TaskExecutionEndedStore & {
  isUnreadable(id: string): boolean;
  readonly taskResults?: Pick<TaskResults, 'read'> | undefined;
};

export interface TaskWaitReconcileContext {
  store: TaskWaitReconcileStore;
  isActive: (runId: string) => boolean;
  now: string;
  /** True when the active session already owns delivery of `inputId` (e.g. Turn 1 `openingWake` or in-flight `agentInputFlight`). */
  isInputOwned?: ((inputId: string) => boolean) | undefined;
}

export interface PeerMessageMatchOptions {
  /** True when the active session already owns delivery of `inputId`. */
  isInputOwned?: ((inputId: string) => boolean) | undefined;
  /** Peer message IDs already present (and ineligible) when a live hold started; any newer peer message matches even if steered mid-turn. */
  knownPeerMessageIds?: ReadonlySet<string> | undefined;
}

export interface TaskWaitReconcileResult {
  entry: TaskWaitEntry;
  reason?: 'outcome' | 'timeout';
}

type RetainedEntry = { revision: number; outcome: TaskWaitOutcome };

export function taskRevisionOf(run: RunRecord | undefined): number {
  if (!run) return 0;
  if (run.delegation?.role === 'worker') return run.delegation.executionRevision ?? run.executionRevision ?? 0;
  return run.executionRevision ?? 0;
}

/**
 * Single rule deciding which peer message from `senderId` satisfies a peer wait's `message` condition.
 * Excludes messages already delivered, consumed, claimed via inbox, or owned by the waiter's active
 * delivery (`openingWake`, `agentInputFlight`, `openingAgentInputId`, `continuationMessage.agentInputId`).
 * During an active `holdTaskWait`, a brand-new peer message accepted after hold start (not in
 * `knownPeerMessageIds`) still matches even if mid-turn steering already claimed it into delivery.
 */
export function matchingPeerMessageId(
  waiter: RunRecord | undefined,
  senderId: string,
  nowMs: number,
  options?: PeerMessageMatchOptions,
): string | undefined {
  return waiter?.agentInputs?.find((input) => {
    if (
      input.source !== 'agent'
      || input.conversation?.relationship !== 'peer'
      || input.conversation.senderRunId !== senderId
    ) {
      return false;
    }
    if (options?.knownPeerMessageIds !== undefined && !options.knownPeerMessageIds.has(input.id)) {
      return true;
    }
    return !input.deliveredAt
      && !input.consumedAt
      && !hasLiveInboxClaim(input, nowMs)
      && !options?.isInputOwned?.(input.id);
  })?.id;
}

/** True when `waiter` is currently executing a turn and every supervised target is destroyed. */
export function allSupervisedTargetsDestroyed(
  waiter: RunRecord,
  entry: TaskWaitEntry,
  store: Pick<RunLookup, 'getRun'> & { readonly taskResults?: Pick<TaskResults, 'read'> | undefined },
  isExecutingWaitTurn: (runId: string) => boolean,
): boolean {
  if (entry.relation !== 'supervised' || !entry.ids.length || !isExecutingWaitTurn(waiter.id)) return false;
  const family = familyRecordOf(waiter, (id) => store.getRun(id));
  return entry.ids.every((id) => {
    const child = store.getRun(id)?.delegation;
    if (child?.role === 'worker') return child.destroy?.phase === 'complete';
    return family !== undefined && store.taskResults?.read(id, { scope: 'deleted', parentId: family.id })?.result.cleanup === 'complete';
  });
}

function retainedDeletedOutcome(waiter: RunRecord, taskId: string, store: TaskWaitReconcileStore): RetainedEntry | undefined {
  const family = familyRecordOf(waiter, (id) => store.getRun(id));
  const retained = family ? store.taskResults?.read(taskId, { scope: 'deleted', parentId: family.id })?.result : undefined;
  if (!retained || !isTerminalStatus(retained.status)) return undefined;
  return {
    revision: retained.revision,
    outcome: {
      taskId: retained.taskId,
      revision: retained.revision,
      reason: 'settled',
      relation: 'supervised',
      status: retained.status,
      observedAt: retained.observedAt,
      ...(retained.error ? { summary: retained.error } : {}),
    },
  };
}

function outcomeFromMatch(
  taskId: string,
  revision: number,
  relation: TaskWaitEntry['relation'],
  target: RunRecord | undefined,
  match: TaskWaitMatchResult,
  now: string,
): TaskWaitOutcome | undefined {
  if (match.state === 'pending' || match.state === 'unreadable') return undefined;
  if (match.state === 'missing') return { taskId, revision, reason: 'deleted', relation, observedAt: now };
  if (match.reason === 'message') return { taskId, revision, reason: 'message', relation, messageId: match.messageId, observedAt: now };
  if (match.reason === 'attention') {
    return { taskId, revision, reason: 'attention', relation, status: match.status, attention: match.attention, observedAt: now };
  }
  if (relation === 'supervised') {
    const legacy = target ? workerOutcome(target, now) : undefined;
    return {
      taskId,
      revision,
      reason: 'settled',
      relation: 'supervised',
      status: match.status,
      observedAt: legacy?.observedAt ?? now,
      ...(legacy?.summary === undefined ? {} : { summary: legacy.summary }),
    };
  }
  return { taskId, revision, reason: 'settled', relation: 'peer', observedAt: now };
}

function revisionsEqual(a: readonly { taskId: string; revision: number }[], b: readonly { taskId: string; revision: number }[]): boolean {
  return a.length === b.length && a.every((item, i) => item.taskId === b[i]!.taskId && item.revision === b[i]!.revision);
}

function outcomesEqual(a: readonly TaskWaitOutcome[], b: readonly TaskWaitOutcome[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

function keepPreviousOutcome(
  previous: TaskWaitOutcome,
  currentRevision: number,
  currentMatch: TaskWaitMatchResult,
  hasRetained: boolean,
): boolean {
  if (previous.revision !== currentRevision) return false;
  if (previous.reason === 'settled') return hasRetained || (currentMatch.state === 'matched' && currentMatch.reason === 'settled');
  if (previous.reason === 'deleted') return currentMatch.state === 'missing';
  return true;
}

function snapshotTargetRevisions(waiter: RunRecord, entry: TaskWaitEntry, store: TaskWaitReconcileStore) {
  const retainedMap = new Map<string, RetainedEntry>();
  const revisions = entry.ids.map((taskId) => {
    const target = store.getRun(taskId);
    if (target) return { taskId, revision: taskRevisionOf(target) };
    if (entry.relation === 'supervised' && !store.isUnreadable(taskId)) {
      const retained = retainedDeletedOutcome(waiter, taskId, store);
      if (retained) {
        retainedMap.set(taskId, retained);
        return { taskId, revision: retained.revision };
      }
    }
    const existing = entry.revisions.find((r) => r.taskId === taskId);
    return { taskId, revision: existing?.revision ?? 0 };
  });
  return { revisions, revById: new Map(revisions.map((r) => [r.taskId, r.revision])), retainedMap };
}

function hasCompletedDeletionReceipt(waiter: RunRecord, taskId: string, store: TaskWaitReconcileStore): boolean {
  const family = familyRecordOf(waiter, (id) => store.getRun(id));
  if (family?.delegation?.role !== 'root') return false;
  return family.delegation.receipts.some((receipt) => receipt.workerId === taskId && receipt.deletion?.phase === 'complete');
}

function evaluateTargets(
  waiter: RunRecord,
  entry: TaskWaitEntry,
  ctx: TaskWaitReconcileContext,
  revById: ReadonlyMap<string, number>,
  retainedMap: ReadonlyMap<string, RetainedEntry>,
) {
  const matchById = new Map<string, TaskWaitMatchResult>();
  const candidateById = new Map<string, TaskWaitOutcome>();
  const wantsSettledOrAttention = entry.for.includes('settled') || entry.for.includes('attention');
  for (const taskId of entry.ids) {
    const target = ctx.store.getRun(taskId);
    const retained = retainedMap.get(taskId);
    // A safely deleted supervised worker with a completed-deletion receipt whose retained result
    // cannot be verified stays pending (unreadable) rather than settling as deleted.
    const unreadable = ctx.store.isUnreadable(taskId)
      || (target === undefined && entry.relation === 'supervised' && !retained && hasCompletedDeletionReceipt(waiter, taskId, ctx.store));
    const executionEnded = target ? isTaskExecutionEnded(target, ctx.store, ctx.isActive) : false;
    const peerMessageId = entry.relation === 'peer' && entry.for.includes('message')
      ? matchingPeerMessageId(waiter, taskId, Date.parse(ctx.now), { isInputOwned: ctx.isInputOwned })
      : undefined;
    const match = matchTaskWait({ run: target, unreadable, executionEnded, peerMessageId }, entry.for);
    matchById.set(taskId, match);
    const candidate = retained && wantsSettledOrAttention
      ? retained.outcome
      : outcomeFromMatch(taskId, revById.get(taskId) ?? 0, entry.relation, target, match, ctx.now);
    if (candidate) candidateById.set(taskId, candidate);
  }
  return { matchById, candidateById };
}

function collectOutcomes(
  entry: TaskWaitEntry,
  revById: ReadonlyMap<string, number>,
  retainedMap: ReadonlyMap<string, RetainedEntry>,
  matchById: ReadonlyMap<string, TaskWaitMatchResult>,
  candidateById: ReadonlyMap<string, TaskWaitOutcome>,
): TaskWaitOutcome[] {
  const collected: TaskWaitOutcome[] = entry.outcomes.filter((prev) =>
    entry.ids.includes(prev.taskId) && keepPreviousOutcome(prev, revById.get(prev.taskId) ?? 0, matchById.get(prev.taskId)!, retainedMap.has(prev.taskId)));
  const idsInOrder = entry.relation === 'peer' && entry.for.includes('message')
    ? [...entry.ids.filter((id) => candidateById.get(id)?.reason === 'message'), ...entry.ids.filter((id) => candidateById.get(id)?.reason !== 'message')]
    : entry.ids;
  for (const taskId of idsInOrder) {
    if (collected.some((o) => o.taskId === taskId)) continue;
    const candidate = candidateById.get(taskId);
    if (!candidate) continue;
    collected.push(candidate);
    if (entry.relation === 'peer' && entry.mode !== 'all') break;
  }
  return collected;
}

function outcomeToMatchResult(recorded: TaskWaitOutcome): TaskWaitMatchResult {
  if (recorded.reason === 'deleted') return { state: 'missing', reason: 'deleted' };
  if (recorded.reason === 'message' && recorded.messageId) return { state: 'matched', reason: 'message', messageId: recorded.messageId };
  const status = recorded.status ?? 'done';
  const attention = recorded.attention ?? 'none';
  return recorded.reason === 'attention'
    ? { state: 'matched', reason: 'attention', status, attention, attentionLabel: '' }
    : { state: 'matched', reason: 'settled', status, attention, attentionLabel: '' };
}

/**
 * Reconcile one open `kind: 'task'` wait entry against current target state.
 * Preserves `entry` object identity when neither `revisions` nor `outcomes` changed.
 */
export function reconcileTaskWait(
  waiter: RunRecord,
  entry: TaskWaitEntry,
  ctx: TaskWaitReconcileContext,
): TaskWaitReconcileResult {
  if (entry.phase !== 'open') return { entry };
  const { revisions, revById, retainedMap } = snapshotTargetRevisions(waiter, entry, ctx.store);
  const { matchById, candidateById } = evaluateTargets(waiter, entry, ctx, revById, retainedMap);
  const collected = collectOutcomes(entry, revById, retainedMap, matchById, candidateById);
  const results = entry.ids.map((taskId) => {
    const match = matchById.get(taskId)!;
    if (match.state === 'matched' || match.state === 'missing') return match;
    const recorded = collected.find((o) => o.taskId === taskId);
    return recorded ? outcomeToMatchResult(recorded) : match;
  });
  const changedRevisions = !revisionsEqual(entry.revisions, revisions);
  const changedOutcomes = !outcomesEqual(entry.outcomes, collected);
  const observed: TaskWaitEntry = changedRevisions || changedOutcomes
    ? { ...entry, ...(changedRevisions ? { revisions } : {}), ...(changedOutcomes ? { outcomes: collected } : {}) }
    : entry;
  const satisfied = combineTaskWaitMode(results, entry.mode);
  const reason = satisfied
    ? 'outcome'
    : entry.deadline !== undefined && Date.parse(ctx.now) >= Date.parse(entry.deadline)
      ? 'timeout'
      : undefined;
  return reason ? { entry: observed, reason } : { entry: observed };
}
