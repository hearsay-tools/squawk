import type { TaskWaitHttpEntry, TaskWaitHttpRequest, TaskWaitHttpResponse } from '@open-mercato/cezar-contract';
import { usageLimitHoldOf } from '@open-mercato/cezar-contract/usage-limit-hold';
import type { RunLifecycleSource, RunReads } from '../runs/ports.ts';
import type { RunRecord } from '../runs/store.ts';
import { isTaskExecutionEnded, type TaskExecutionEndedStore } from '../workflows/run/task-execution-ended.ts';
import { combineTaskWaitMode, matchTaskWait, type TaskWaitMatchResult } from '../workflows/run/task-wait-match.ts';
import { matchingPeerMessageId, type PeerMessageMatchOptions } from '../workflows/run/task-wait-reconcile.ts';

/** Cold recheck interval when at least one requested task is owned by another Squawk process. */
export const FOREIGN_RECHECK_MS = 5_000;

export type TaskWaitStore = RunReads & TaskExecutionEndedStore & {
  readonly lifecycle: RunLifecycleSource;
};

export type HoldTaskWaitResult =
  | { ok: true; response: TaskWaitHttpResponse }
  | { ok: false; error: string };

/** Match `task-cli/projections.ts` `attentionFields`: a usage-limit or provider-error hold names its resume instant. */
function formatAttentionLabel(
  run: RunRecord | undefined,
  attention: TaskWaitHttpEntry['attention'],
  label: string,
): string {
  const hold = run && attention === 'none' && label === 'usage limit' ? usageLimitHoldOf(run) : undefined;
  return hold ? `${hold.reason === 'provider-error' ? 'provider error' : 'usage limit'}, resumes ${hold.resumeAt}` : label;
}

function toHttpEntry(id: string, run: RunRecord | undefined, match: TaskWaitMatchResult): TaskWaitHttpEntry {
  if (match.state === 'missing') {
    return { id, status: 'missing', matched: true, reason: 'deleted' };
  }
  if (match.state === 'unreadable') {
    return { id, status: 'unreadable', matched: false };
  }
  if (match.state === 'pending') {
    return {
      id,
      status: match.status,
      attention: match.attention,
      attentionLabel: formatAttentionLabel(run, match.attention, match.attentionLabel),
      matched: false,
    };
  }
  if (match.reason === 'message') {
    return {
      id,
      status: match.status ?? 'unknown',
      ...(match.attention !== undefined ? { attention: match.attention } : {}),
      ...(match.attentionLabel !== undefined ? { attentionLabel: formatAttentionLabel(run, match.attention, match.attentionLabel) } : {}),
      matched: true,
      reason: 'message',
    };
  }
  return {
    id,
    status: match.status,
    attention: match.attention,
    attentionLabel: formatAttentionLabel(run, match.attention, match.attentionLabel),
    matched: true,
    reason: match.reason,
  };
}

function snapshotPeerMessageIds(actor: RunRecord | undefined, idSet: ReadonlySet<string>): Set<string> {
  return new Set(
    (actor?.agentInputs ?? [])
      .filter((input) =>
        input.source === 'agent'
        && input.conversation?.relationship === 'peer'
        && idSet.has(input.conversation.senderRunId),
      )
      .map((input) => input.id),
  );
}

export function evaluateTaskWaitSnapshot(
  store: TaskWaitStore,
  isActive: (runId: string) => boolean,
  request: TaskWaitHttpRequest,
  actorRunId?: string,
  now = Date.now(),
  peerOptions?: PeerMessageMatchOptions,
): { matched: boolean; runs: TaskWaitHttpEntry[] } {
  const actor = actorRunId && request.for.includes('message') ? store.getRun(actorRunId) : undefined;
  const results: TaskWaitMatchResult[] = [];
  const runs: TaskWaitHttpEntry[] = [];
  for (const id of request.ids) {
    // Call `getRun` before `isUnreadable` so a cold unreadable row in `runs.db` is detected.
    const run = store.getRun(id);
    const unreadable = store.isUnreadable(id);
    const executionEnded = run ? isTaskExecutionEnded(run, store, isActive) : false;
    const peerMessageId = actor ? matchingPeerMessageId(actor, id, now, peerOptions) : undefined;
    const match = matchTaskWait({ run, unreadable, executionEnded, peerMessageId }, request.for);
    results.push(match);
    runs.push(toHttpEntry(id, run, match));
  }
  return { matched: combineTaskWaitMode(results, request.mode), runs };
}

function buildResponse(
  request: TaskWaitHttpRequest,
  runs: TaskWaitHttpEntry[],
  done: boolean,
  timedOut: boolean,
): HoldTaskWaitResult {
  return {
    ok: true,
    response: { done, timedOut, for: [...request.for], mode: request.mode, runs },
  };
}

/**
 * Hold an HTTP task wait on `store.lifecycle` for up to `min(timeoutSeconds, holdSeconds)` seconds
 * (E3 S3, spec `.ai/specs/2026-12-02-task-waits.md` Decision 3).
 *
 * - Evaluates every target strictly through `matchTaskWait` and `combineTaskWaitMode`.
 * - Returns immediately when already satisfied or already aborted.
 * - Subscribes to `run.attention-changed`, `run.execution-ended`, `run.deleted`, and `store.closed`.
 * - Arms zero poll timers for local targets; arms one 5 s cold-recheck interval only when at least
 *   one requested id has `runOwnership(id) === 'foreign'`.
 * - Unsubscribes and clears timers immediately on match, chunk end, abort, or `store.closed` (503).
 */
export function holdTaskWait(
  store: TaskWaitStore,
  isActive: (runId: string) => boolean,
  request: TaskWaitHttpRequest,
  signal?: AbortSignal,
  options?: { actorRunId?: string | undefined; isInputOwned?: ((inputId: string) => boolean) | undefined },
): Promise<HoldTaskWaitResult> {
  const actorRunId = options?.actorRunId;
  const isInputOwned = options?.isInputOwned;
  const initial = evaluateTaskWaitSnapshot(store, isActive, request, actorRunId, Date.now(), { isInputOwned });
  if (initial.matched) return Promise.resolve(buildResponse(request, initial.runs, true, false));
  if (signal?.aborted) return Promise.resolve(buildResponse(request, initial.runs, false, false));

  const idSet = new Set(request.ids);
  const wantsAttention = request.for.includes('attention');
  const wantsMessage = Boolean(actorRunId) && request.for.includes('message');
  const knownPeerMessageIds = wantsMessage ? snapshotPeerMessageIds(store.getRun(actorRunId!), idSet) : undefined;
  const holdMs = Math.min(request.timeoutSeconds, request.holdSeconds) * 1_000;
  const isFinalTimeout = holdMs >= request.timeoutSeconds * 1_000;
  const hasForeign = request.ids.some((id) => store.claims.runOwnership(id) === 'foreign');

  return new Promise<HoldTaskWaitResult>((resolve) => {
    let settled = false;
    let recheckQueued = false;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    let foreignTimer: ReturnType<typeof setInterval> | undefined;
    let unsubscribe = () => {};

    const onAbort = () => finish(buildResponse(request, initial.runs, false, false));

    const finish = (result: HoldTaskWaitResult) => {
      if (settled) return;
      settled = true;
      if (holdTimer !== undefined) { clearTimeout(holdTimer); holdTimer = undefined; }
      if (foreignTimer !== undefined) { clearInterval(foreignTimer); foreignTimer = undefined; }
      unsubscribe();
      unsubscribe = () => {};
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const safeEvaluate = (): { matched: boolean; runs: TaskWaitHttpEntry[] } | undefined => {
      try {
        return evaluateTaskWaitSnapshot(store, isActive, request, actorRunId, Date.now(), { isInputOwned, knownPeerMessageIds });
      } catch (error) {
        finish({ ok: false, error: error instanceof Error ? error.message : 'task wait evaluation failed' });
        return undefined;
      }
    };

    const recheck = () => {
      recheckQueued = false;
      if (settled) return;
      const next = safeEvaluate();
      if (next?.matched) finish(buildResponse(request, next.runs, true, false));
    };

    // Defer lifecycle rechecks by one microtask so synchronous multi-write transitions (such as
    // showSquawkHumanWait committing askSeq immediately before parkForUser moves status to waiting)
    // finish before we snapshot the run record.
    const scheduleRecheck = () => {
      if (settled || recheckQueued) return;
      recheckQueued = true;
      queueMicrotask(recheck);
    };

    unsubscribe = store.lifecycle.subscribe({
      'run.attention-changed': ({ run }) => { if (wantsAttention && idSet.has(run.id)) scheduleRecheck(); },
      'run.updated': ({ run }) => { if (wantsMessage && run.id === actorRunId) scheduleRecheck(); },
      'run.execution-ended': ({ runId }) => { if (idSet.has(runId)) scheduleRecheck(); },
      'run.deleted': ({ runId }) => { if (idSet.has(runId)) scheduleRecheck(); },
      'store.closed': () => finish({ ok: false, error: 'project store closed' }),
    });

    signal?.addEventListener('abort', onAbort, { once: true });

    if (hasForeign) {
      foreignTimer = setInterval(recheck, FOREIGN_RECHECK_MS);
    }

    holdTimer = setTimeout(() => {
      const next = safeEvaluate();
      if (next) finish(buildResponse(request, next.runs, next.matched, !next.matched && isFinalTimeout));
    }, holdMs);
  });
}
