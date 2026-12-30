import { hasCardArchiveBlocker, type CardPresenceInput } from './cards.ts';
import type { RunPullRequest, RunRecord, StepState, TaskStage } from './runs.ts';
import type { ArchiveFinishedScope } from './run-requests.ts';
import { isUsageLimitHold } from './usage-limit-hold.ts';

/**
 * Facts about a run that the store, the server, the engine and the cockpit all decide on, each
 * defined once here so that no reader restates one in its own code (hearsay-tools/cezarion#1496).
 * Each takes the record, never a bare status, so no caller can miss a usage-limit hold
 * (hearsay-tools/cezarion#1434). `isUsageLimitHold` lives in `usage-limit-hold.ts`; `waits.ts` re-exports it.
 */

/**
 * The step holding the run's latest agent session: of the steps with a session id, the one that
 * started last. A Continue appends its synthetic step, so array order is not time order: a
 * workflow step that ran after a continuation sits before it (hearsay-tools/squawk#3024). A step
 * saved without a start time keeps its array position against its neighbours. `except` leaves out
 * one step, such as the Continue's own.
 */
export function latestSessionStep<S extends Pick<StepState, 'id' | 'sessionId' | 'startedAt'>>(steps: readonly S[], except?: string): S | undefined {
  let latest: S | undefined;
  for (const step of steps) {
    if (!step.sessionId || step.id === except) continue;
    if (!latest || !step.startedAt || !latest.startedAt || step.startedAt >= latest.startedAt) latest = step;
  }
  return latest;
}

/** The runner that owns a step's session. A step saved before backend affinity belongs to the
 *  run's runner, and a run with none to Claude. */
export function sessionRunner(step: Pick<StepState, 'backend'> | undefined, run: Pick<RunRecord, 'runner'> | undefined): NonNullable<RunRecord['runner']> {
  return step?.backend ?? run?.runner ?? 'claude';
}

/** The latest step that ran on a runner Squawk no longer ships, when it started after every step
 *  holding `sessionId` (any such step when there is none), by the same start-time order as
 *  `latestSessionStep`: that work's session is gone, so nothing older resumes in its place
 *  (hearsay-tools/squawk#3715). */
export function removedRunnerStepAfter<S extends Pick<StepState, 'id' | 'sessionId' | 'startedAt' | 'removedBackend'>>(steps: readonly S[], sessionId: string | undefined): S | undefined {
  let latest: S | undefined;
  for (const step of steps) {
    if (step.removedBackend === undefined && (sessionId === undefined || step.sessionId !== sessionId)) continue;
    if (!latest || !step.startedAt || !latest.startedAt || step.startedAt >= latest.startedAt) latest = step;
  }
  return latest?.removedBackend !== undefined ? latest : undefined;
}

/** The latest session's id, the runner that owns it (`sessionRunner`) and the account it was opened
 *  under. Every step with a session counts, with or without a saved backend. Work on a removed
 *  runner after it leaves no session to hand off. */
export function latestSession(run: { steps: readonly Pick<StepState, 'id' | 'sessionId' | 'startedAt' | 'backend' | 'profileId' | 'removedBackend'>[]; runner?: RunRecord['runner'] }): { sessionId: string | undefined; backend: NonNullable<RunRecord['runner']>; profileId: string | undefined } {
  const latest = latestSessionStep(run.steps);
  const step = removedRunnerStepAfter(run.steps, latest?.sessionId) ? undefined : latest;
  return { sessionId: step?.sessionId, backend: sessionRunner(step, run), profileId: step?.profileId };
}

type WorkerContinuationRun = Partial<Pick<RunRecord, 'delegation' | 'workflowDef' | 'workflowCursor'>> & {
  steps: readonly Pick<StepState, 'id' | 'sessionId' | 'startedAt' | 'continuesStepId' | 'synthetic' | 'status'>[];
};
type WorkflowStepEntry = NonNullable<RunRecord['workflowDef']>['steps'][number];

function isAgentWorkflowStep(step: WorkflowStepEntry): boolean {
  return step.command === undefined && step.kind !== 'plugin';
}

function workerContinuationStepId(run: WorkerContinuationRun): string | undefined {
  const cursorId = run.workflowCursor?.mode === 'resume' ? run.workflowCursor.stepId : undefined;
  if (cursorId && run.steps.find(step => step.id === cursorId)?.status === 'failed') return cursorId;
  const session = latestSessionStep(run.steps);
  if (!session) return undefined;
  if (session.synthetic === 'continuation' && session.continuesStepId !== undefined) return session.continuesStepId;
  return run.steps.find(step => step.sessionId === session.sessionId)?.id ?? session.id;
}

/**
 * The workflow agent step an owned worker's Continue extends: the first agent step when untouched,
 * else the resumed cursor step, else the step owning the latest session, else the last agent step.
 */
export function workerContinuationStep(
  run: WorkerContinuationRun,
  untouched = false,
): WorkflowStepEntry | undefined {
  if (run.delegation?.role !== 'worker') return undefined;
  const steps = run.workflowDef?.steps;
  if (!steps?.length) return undefined;
  if (untouched) return steps.find(isAgentWorkflowStep);
  const targetId = workerContinuationStepId(run);
  const targeted = targetId ? steps.find(step => step.id === targetId && isAgentWorkflowStep(step)) : undefined;
  return targeted ?? [...steps].reverse().find(isAgentWorkflowStep);
}

const LIVE_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'waiting']);

/** Status-only live predicate: queued, running or waiting. */
export function isLiveStatus(status: string): boolean {
  return LIVE_STATUSES.has(status);
}

/** An open worker: live, or at its review gate, where its parent still owes it a decision. */
export function isOpenWorkerStatus(status: string): boolean {
  return isLiveStatus(status) || status === 'review';
}

type OwnershipInput = Pick<RunRecord, 'status'> & Partial<Pick<RunRecord, 'autoResumeAt'>>;

/**
 * The engine still owns the run: queued (parked but claimed), running or waiting. A usage-limit
 * hold is `waiting` with no session (hearsay-tools/cezarion#1236): the engine has let go of it
 * until its resume, so it keeps a closed run's controls. `review` is not owned: a parked review
 * can be continued, archived or deleted like any finished run.
 */
export function engineOwnsRun(run: OwnershipInput): boolean {
  if (isUsageLimitHold(run)) return false;
  return run.status === 'queued' || run.status === 'running' || run.status === 'waiting';
}

/** A live agent session owns the run: the engine owns it and it has left the line. */
export function isSessionOpen(run: OwnershipInput): boolean {
  return engineOwnsRun(run) && run.status !== 'queued';
}

/** What the archive sweep reads. The store passes records and summaries, the cockpit summaries. */
export type SweepInput = Pick<RunRecord, 'archived' | 'status'> & Partial<Pick<RunRecord, 'pinned'>> & CardPresenceInput & {
  delegation?: { role?: string } | null | undefined;
};

/**
 * The bulk-archive sweep's one predicate (hearsay-tools/cezarion#780, `POST /runs/archive-finished`): finished (a
 * usage-limit hold is `waiting`, hearsay-tools/cezarion#1236), not archived, not an owned worker
 * (those leave with their parent), matching `predicate` when given, then filtered by pin
 * state (`scope` absent = both). Runs with open cards or pending card delivery stay out (§6).
 */
export function isSweepable<R extends SweepInput>(
  run: R,
  scope?: ArchiveFinishedScope,
  predicate?: (run: R) => boolean,
): boolean {
  if (run.archived || !(run.status === 'done' || run.status === 'failed' || run.status === 'cancelled')) return false;
  if (run.delegation?.role === 'worker') return false;
  if (hasCardArchiveBlocker(run)) return false;
  if (predicate !== undefined && !predicate(run)) return false;
  if (scope === 'unpinned') return !run.pinned;
  if (scope === 'pinned') return run.pinned === true;
  return true;
}

/** The subset that can carry an *unread* marker. Cancelled is excluded on purpose: you stopped
 *  the run yourself, so there is nothing you "haven't seen". */
const UNREAD_ELIGIBLE: readonly RunRecord['status'][] = ['done', 'failed'];

/** What the read/unread rule reads — `Pick`ed (like `AttentionInput`) so a test or a partial
 *  record can call it without a full `RunRecord`. */
export type ReadStateInput = Pick<
  RunRecord,
  'status' | 'finishedAt' | 'seenAt' | 'archived' | 'autoResumeAt'
> & { delegation?: { role?: string } | null | undefined };

/**
 * Whether a run is *eligible* to wear the unread marker at all — the receipt-independent half
 * of `isUnread`:
 *  - only `done`/`failed` runs qualify (cancelled is self-initiated, so never unread);
 *  - a usage-limit hold (`isUsageLimitHold`, spec 2026-08-03-auto-resume-after-usage-limit) is
 *    not a done item at all: it has an appointment to pick the work back up, so there is no
 *    outcome to have missed yet, and it can neither wear the marker nor be put back into it;
 *  - it must actually have finished (`finishedAt`) — a record caught mid-transition is not yet
 *    a done item;
 *  - archived runs are never unread: archiving is a stronger "I'm done with this" than reading.
 *
 * Split out (hearsay-tools/cezarion#775) because "Mark unread" needs exactly this question minus the receipt: the
 * action is offered for a run that is currently read AND *could* be unread, which is
 * `canBeUnread(run) && !isUnread(run)`. `isReadDoneItem` cannot answer it — that one is true
 * for cancelled and archived rows too, neither of which can ever go unread. Exported rather
 * than restated in `run-actions.ts` so the eligibility rule keeps exactly one definition.
 */
export function canBeUnread(run: ReadStateInput): boolean {
  if (run.archived) return false;
  if (isUsageLimitHold(run)) return false;
  if (!UNREAD_ELIGIBLE.includes(run.status)) return false;
  return run.finishedAt !== undefined;
}

/**
 * Whether a done item is *unread*: a finished run you have not opened since it finished.
 *
 * Eligible (`canBeUnread` above) and unread until seen SINCE it finished. Comparing
 * `seenAt < finishedAt` (not merely "has a receipt") is what makes a resumed-and-re-finished
 * run go unread again for free — its `finishedAt` moves past the old receipt. An explicit
 * "Mark unread" (hearsay-tools/cezarion#775) takes the other road: it *clears* the receipt, and an absent one is
 * unread by this same clause.
 *
 * ISO-8601 strings compare lexicographically because every timestamp Squawk writes is UTC
 * (`toISOString()` → trailing `Z`), so `<` on the strings is `<` on the instants.
 */
export function isUnread(run: ReadStateInput): boolean {
  // Read into a local so the narrowing survives the `canBeUnread` call, which checks the same
  // clause but cannot narrow the caller's field.
  const finishedAt = run.finishedAt;
  if (finishedAt === undefined) return false;
  if (!canBeUnread(run)) return false;
  return run.seenAt === undefined || run.seenAt < finishedAt;
}

/** What a person saw when nothing had finished: a request says so, instead of naming no result. */
export const NO_RESULT = 'none';

/**
 * The identity of the result a run shows: one finish, or one failure held for an automatic retry.
 * Records and summaries answer alike. A row saved before `resultId` is named by its finish time.
 */
export function observedResult(run: Pick<RunRecord, 'resultId' | 'finishedAt'>): string {
  if (run.resultId !== undefined) return `id:${run.resultId}`;
  return run.finishedAt === undefined ? NO_RESULT : `at:${run.finishedAt}`;
}

/** History retention archives a settled, unpinned task with its whole worker family. A task at
 *  `review` stays, and so do a worker (it leaves with its root) and an invalid record. The store
 *  also keeps a family while any member is live (hearsay-tools/squawk#777). */
export function isRetentionCandidate(run: Pick<RunRecord, 'status' | 'pinned'> & { delegation?: { role: string } | undefined } & CardPresenceInput): boolean {
  const settled = run.status === 'done' || run.status === 'failed' || run.status === 'cancelled';
  return settled && (!run.delegation || run.delegation.role === 'root') && !run.pinned && !hasCardArchiveBlocker(run);
}

/** Whether a record names a referenced PR or issue; repository scoping remains separate. */
export function hasReferencedRun(run: Pick<RunRecord, 'referencedPullRequestUrl' | 'referencedIssueUrl'>): boolean {
  return run.referencedPullRequestUrl !== undefined || run.referencedIssueUrl !== undefined;
}

/** SQL prefilters may admit extra rows; matches re-checks the decoded record or summary. */
export const UNREAD_RUN_RULE = {
  sql: "archived = 0 AND status IN ('done', 'failed') AND finished_at IS NOT NULL" +
    " AND (json_extract(summary, '$.seenAt') IS NULL OR json_extract(summary, '$.seenAt') < finished_at)",
  matches: isUnread,
};

const NO_CARD_ARCHIVE_BLOCKER_SQL =
  "IFNULL(json_array_length(json_extract(summary, '$.openCards')), 0) = 0" +
  " AND json_extract(summary, '$.hasPendingCardDelivery') IS NOT 1";

export const SWEEPABLE_RUN_RULE = {
  sql: `archived = 0 AND status IN ('done', 'failed', 'cancelled') AND parent_run_id IS NULL AND ${NO_CARD_ARCHIVE_BLOCKER_SQL}`,
  matches: isSweepable,
};

export const RETENTION_RUN_RULE = {
  sql: "id IN (SELECT value FROM json_each(?)) AND status IN ('done', 'failed', 'cancelled')" +
    " AND parent_run_id IS NULL AND json_extract(summary, '$.delegation.role') IS NOT 'worker'" +
    " AND json_extract(summary, '$.delegation.role') IS NOT 'invalid'" +
    ` AND json_extract(summary, '$.pinned') IS NOT 1 AND ${NO_CARD_ARCHIVE_BLOCKER_SQL}`,
  matches: isRetentionCandidate,
};

export const REFERENCED_RUN_RULE = {
  sql: "json_extract(summary, '$.referencedPullRequestUrl') IS NOT NULL OR json_extract(summary, '$.referencedIssueUrl') IS NOT NULL",
  matches: hasReferencedRun,
};

/** A number alone names the project. A URL may name the same number in another repository. */
export const stagePrKey = (pr: RunPullRequest): string => pr.url ?? String(pr.number);

/** Shell §10, read from the bottom. No created PR left after filtering is not a pass. */
export function derivedStage(run: RunRecord): TaskStage | undefined {
  if (run.diffStat?.repointed) return undefined;
  const steps = run.workflowDef?.steps;
  if (steps && steps.length > 1) return steps.find(step => step.id === run.currentStepId)?.stage;
  if (run.status === 'review') return 'verify';
  const prStage = createdPrStage(run);
  if (prStage) return prStage;
  if (!run.worktreePath) return undefined;
  return (run.diffStat?.files ?? 0) > 0 ? 'build' : 'plan';
}

function createdPrStage(run: RunRecord): TaskStage | undefined {
  let passed = false;
  for (const pr of run.pullRequests ?? []) {
    if (pr.source !== 'created') continue;
    const fact = run.stageHistory?.prs?.[stagePrKey(pr)];
    if (fact?.state === 'closed') continue;
    if (fact?.state !== 'merged' && fact?.checks !== 'passing' && !(fact?.checks === null && fact.state === 'open')) return 'verify';
    passed = true;
  }
  return passed ? 'deliver' : undefined;
}

export function declarationWins(run: RunRecord): boolean {
  const history = run.stageHistory;
  return !!history?.declared && (!history.derived || history.declared.at > history.derived.at);
}

export function taskStage(run: RunRecord): TaskStage | undefined {
  return declarationWins(run) ? run.stageHistory?.declared?.value : derivedStage(run);
}
