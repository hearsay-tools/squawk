import { randomUUID } from 'node:crypto';
import type {
  ApiRun,
  MessageResponse,
  RunSummary,
  TaskRemoveResult,
  TaskResult,
  TaskResultAcknowledgeResponse,
  TaskSummaryPage,
  TaskSummaryQuery,
  TaskWaitFor,
  TaskWaitHttpRequest,
  TaskWaitHttpResponse,
  TaskWaitRelation,
} from '@open-mercato/cezar-contract';
import { hasTaskDeadline, peerWaitView } from '@open-mercato/cezar-contract/waits';
import {
  ownsDirectory,
  type WorkerDestroyResult,
} from '@open-mercato/cezar-contract/delegation';
import { openQuestionCardAskSeqs } from '@open-mercato/cezar-contract/pending-ask';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';
import {
  TASK_RESULT_DIFF_DEFAULT_MAX_CHARS,
  taskResultAcknowledgeResponseSchema,
  taskResultSchema,
  taskSummaryPageSchema,
  toPublicTaskResult,
  workerResultToStoredTaskResult,
  type TaskResultQuery,
} from '@open-mercato/cezar-contract/task-result';
import { readAgentModelSettings } from '../agent-config/models.ts';
import { AGENT_MODELS_LOCKED_ERROR, agentModelsLocked } from '../core/agent-model-policy.ts';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { catalogModelChecker, type HostDiscovery } from '../discovery/choices.ts';
import type { Caller } from '../core/session-credentials.ts';
import {
  authorizeTaskAnswer,
  authorizeTaskCancelWait,
  authorizeTaskContinue,
  authorizeTaskList,
  authorizeTaskOperation,
  authorizeTaskRetainedResult,
  authorizeTaskWait,
  denyTaskScope,
} from '../core/task-actor-policy.ts';
import type { Home } from '../home/home.ts';
import { FRESH_SESSION_NOTICE, freshWorkerSession, workerObservation } from '../runs/delegation-state.ts';
import { deriveRunContextEvents, readRunHistoryPage } from '../runs/event-history.ts';
import type { RunRecord } from '../runs/store.ts';
import { supervisedRunsOf } from '../runs/supervised.ts';
import {
  buildWorkerTaskResult,
  finalTaskMessage,
  readPublicTaskResult,
  revalidateRetainedWorkerResult,
  taskExecutionRevision,
} from '../runs/task-result-builder.ts';
import {
  familyRecordOf,
  inspectableReceipts,
  mayOperate,
  receiptsOf,
  supervisorIdOf,
} from '../runs/task-rights.ts';
import { summaryPage } from '../runs/task-summary.ts';
import { prepareWorkerResume } from '../runs/worker-resume.ts';
import { toPastedContent } from '../workflows/pasted-content.ts';
import { workerRevision } from '../workflows/run/supervisor-readiness.ts';
import { identicalTaskWait, WAIT_KINDS } from '../workflows/run/wait-kinds.ts';
import { toLegacyWorkerDestroyResult, type DestroyOptions, type TaskCleanupPort } from '../workspaces/task-cleanup.ts';
import { SHARED_NO_DIFF } from '../workspaces/shared-workspace-core.ts';
import { readOwnedDiff, verifyOwnedWorkspace } from '../workspaces/workspace.ts';
import { collectChanges, type ChangesPayload } from './git-changes.ts';
import type { ProjectContext } from './project-context.ts';
import { evaluateTaskWaitSnapshot, holdTaskWait } from './task-wait.ts';

function assertTaskWriteAllowed(project: ProjectContext, id: string): void {
  const refusal = project.store.claims.writeRefusal(id);
  if (refusal) throw new DelegationPolicyError('incompatible_state', refusal);
}

function scopedRunsForActor(project: ProjectContext, caller: Caller): RunRecord[] {
  const actorRun = project.store.getRun(caller.runId);
  authorizeTaskList(caller, actorRun, project.id);
  const family = familyRecordOf(actorRun, id => project.store.getRun(id));
  const seen = new Set<string>();
  const runs: RunRecord[] = [];
  for (const receipt of inspectableReceipts(actorRun, family)) {
    const target = project.store.getRun(receipt.workerId);
    if (!target || seen.has(target.id) || !mayOperate(actorRun, target, 'inspect')) continue;
    seen.add(target.id);
    runs.push(target);
  }
  for (const target of supervisedRunsOf(project.store, actorRun.id)) {
    if (seen.has(target.id) || !mayOperate(actorRun, target, 'inspect')) continue;
    seen.add(target.id);
    runs.push(target);
  }
  return runs;
}

function compactTaskActorDelegation(delegation: RunRecord['delegation']): RunRecord['delegation'] {
  if (!delegation) return undefined;
  if (delegation.role === 'worker') {
    const { context: _context, wait: _wait, lastWait: _lastWait, ...slim } = delegation;
    return slim;
  }
  if (delegation.role === 'root') {
    return { role: 'root', permissions: delegation.permissions, receipts: [] };
  }
  return delegation;
}

/** Bounded `ApiRun` projection for compact task-actor listings (`GET /runs?compact=1`). */
export function compactTaskActorRun(run: RunRecord): ApiRun {
  const delegation = compactTaskActorDelegation(run.delegation);
  return {
    id: run.id,
    squawkCode: run.squawkCode,
    title: run.title.slice(0, 240),
    workflow: run.workflow,
    task: '',
    status: run.status,
    createdAt: run.createdAt,
    tokensUsed: run.tokensUsed,
    archived: run.archived,
    steps: [],
    ...(delegation ? { delegation } : {}),
    ...(run.supervisorRunId ? { supervisorRunId: run.supervisorRunId } : {}),
    ...(run.executionRevision !== undefined ? { executionRevision: run.executionRevision } : {}),
    ...(run.workspace ? { workspace: run.workspace } : {}),
    ...(run.destroyRetry ? { destroyRetry: run.destroyRetry } : {}),
  };
}

export function listTaskActorRuns(
  project: ProjectContext,
  caller: Caller,
  projectRun: (run: RunRecord) => ApiRun,
): ApiRun[] {
  return scopedRunsForActor(project, caller).map(projectRun);
}

export function listTaskActorSummaries(
  project: ProjectContext,
  caller: Caller,
  withUsage: (summary: RunSummary) => RunSummary,
): RunSummary[] {
  return scopedRunsForActor(project, caller).map(run => withUsage(toRunSummary(run)));
}

export function getTaskActorRun(
  project: ProjectContext,
  caller: Caller,
  id: string,
  projectRun: (run: RunRecord, finishBlocked: string | null) => ApiRun,
): ApiRun {
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  authorizeTaskOperation(caller, actorRun, target, project.id, 'inspect');
  return projectRun(target!, project.manager.finishBlockedReason(target!.id) ?? null);
}

export async function getTaskActorHistory(project: ProjectContext, caller: Caller, id: string, cursor?: string) {
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  authorizeTaskOperation(caller, actorRun, target, project.id, 'inspect');
  return readRunHistoryPage(project.store.claims.sourceDataDir(id), id, cursor, undefined, project.store.eventLog.transcript);
}

export async function getTaskActorHistoryContext(project: ProjectContext, caller: Caller, id: string) {
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  authorizeTaskOperation(caller, actorRun, target, project.id, 'inspect');
  return deriveRunContextEvents(project.store.claims.sourceDataDir(id), id, openQuestionCardAskSeqs(target!), project.store.eventLog.transcript);
}

export async function getTaskActorResult(
  project: ProjectContext,
  caller: Caller,
  id: string,
  query: TaskResultQuery,
): Promise<TaskResult> {
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  const includeDiff = query.includeDiff === '1';
  const maxChars = query.maxChars ?? TASK_RESULT_DIFF_DEFAULT_MAX_CHARS;
  if (!target) {
    const family = familyRecordOf(actorRun, runId => project.store.getRun(runId));
    const retained = family && project.store.workerResults.readDeletedWorkerResult(family.id, id);
    authorizeTaskRetainedResult(caller, actorRun, project.id, id, retained, family);
    const diffSnapshot = project.store.workerResults.readWorkerResultDiff(family!.id, id);
    const stored = workerResultToStoredTaskResult(retained!, diffSnapshot);
    return taskResultSchema.parse(toPublicTaskResult(stored, {
      source: 'stored',
      ...(diffSnapshot === undefined ? {} : { diffSnapshot }),
      includeDiff,
      ...(includeDiff ? { maxChars } : {}),
    }));
  }
  authorizeTaskOperation(caller, actorRun, target, project.id, 'inspect');
  const result = await readPublicTaskResult(project.root, project.store, target!, {
    isActive: project.manager.isActive(id) || project.store.claims.runOwnership(id) === 'foreign',
    includeDiff,
    ...(includeDiff ? { maxChars } : {}),
  });
  return taskResultSchema.parse(result);
}

function commitRetainedAckResponse(
  project: ProjectContext,
  familyId: string,
  id: string,
  evidence: Awaited<ReturnType<typeof revalidateRetainedWorkerResult>>,
  options: { retainOnParent?: boolean; includeDiff?: boolean; maxChars?: number } = {},
): TaskResultAcknowledgeResponse {
  const diffSnapshot = project.store.workerResults.readWorkerResultDiff(familyId, id);
  const committed = project.store.workerResults.commitWorkerResult(
    familyId,
    evidence,
    diffSnapshot,
    options.retainOnParent ? { retainOnParent: true } : undefined,
  );
  const committedDiff = diffSnapshot === undefined
    ? undefined
    : project.store.workerResults.readWorkerResultDiff(familyId, id) ?? project.store.redaction.redactText(diffSnapshot);
  const includeDiff = options.includeDiff === true;
  const publicResult = toPublicTaskResult(
    workerResultToStoredTaskResult(committed, committedDiff),
    {
      source: 'stored',
      ...(committedDiff === undefined ? {} : { diffSnapshot: committedDiff }),
      includeDiff,
      ...(includeDiff ? { maxChars: options.maxChars ?? TASK_RESULT_DIFF_DEFAULT_MAX_CHARS } : {}),
    },
  );
  return taskResultAcknowledgeResponseSchema.parse({
    taskId: id,
    revision: committed.revision,
    acknowledged: committed.settled,
    observedAt: committed.observedAt,
    result: publicResult,
  });
}

export async function acknowledgeTaskActorResult(
  project: ProjectContext,
  caller: Caller,
  id: string,
  query: TaskResultQuery = {},
): Promise<TaskResultAcknowledgeResponse> {
  const includeDiff = query.includeDiff === '1';
  const maxChars = query.maxChars ?? TASK_RESULT_DIFF_DEFAULT_MAX_CHARS;
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  const familyOf = () => familyRecordOf(project.store.getRun(caller.runId), runId => project.store.getRun(runId));
  const family = familyOf();
  if (!target) {
    const retained = family && project.store.workerResults.readDeletedWorkerResult(family.id, id);
    authorizeTaskRetainedResult(caller, actorRun, project.id, id, retained, family);
    const evidence = await revalidateRetainedWorkerResult(project.root, retained!, project.store.claims.sourceDataDir(family!.id));
    const currentFamily = familyOf();
    authorizeTaskRetainedResult(
      caller,
      project.store.getRun(caller.runId),
      project.id,
      id,
      currentFamily && project.store.workerResults.readDeletedWorkerResult(currentFamily.id, id),
      currentFamily,
    );
    return commitRetainedAckResponse(project, currentFamily!.id, id, evidence, { includeDiff, maxChars });
  }
  authorizeTaskOperation(caller, actorRun, target, project.id, 'inspect');
  assertTaskWriteAllowed(project, id);
  if (!family) denyTaskScope();
  project.manager.settleOrphanedWorkerExecution(id);
  const pendingDeletion = receiptsOf(family).some(receipt => receipt.workerId === id && receipt.deletion?.phase === 'pending');
  if (pendingDeletion) {
    const retained = project.store.workerResults.readWorkerResult(family.id, id);
    if (!retained || !project.store.retention.canDeleteRun(id)) {
      throw new DelegationPolicyError('incompatible_state', 'Worker history deletion evidence is unavailable');
    }
    const evidence = await revalidateRetainedWorkerResult(project.root, retained, project.store.claims.sourceDataDir(family.id));
    if (!project.store.retention.canDeleteRun(id)) {
      throw new DelegationPolicyError('incompatible_state', 'Worker history changed during collection');
    }
    return commitRetainedAckResponse(project, family.id, id, evidence, { retainOnParent: true, includeDiff, maxChars });
  }
  const snapshot = structuredClone(target);
  const executionBefore = project.store.taskExecutions.readTaskExecution(id);
  const built = await buildWorkerTaskResult(project.root, project.store, snapshot);
  const currentActor = project.store.getRun(caller.runId);
  const currentTarget = project.store.getRun(id);
  authorizeTaskOperation(caller, currentActor, currentTarget, project.id, 'inspect');
  const executionAfter = project.store.taskExecutions.readTaskExecution(id);
  if (
    workerRevision(currentTarget!) !== workerRevision(snapshot)
    || currentTarget!.status !== snapshot.status
    || JSON.stringify(currentTarget!.delegation) !== JSON.stringify(snapshot.delegation)
    || JSON.stringify(executionAfter) !== JSON.stringify(executionBefore)
  ) {
    throw new DelegationPolicyError('incompatible_state', 'Worker changed during collection; acknowledge the current execution again');
  }
  const observation = workerObservation(currentTarget!, executionAfter);
  const acknowledge = caller.runId === supervisorIdOf(currentTarget!) && observation.settled;
  const committed = project.store.workerResults.commitWorkerResult(
    family.id,
    { ...built.result, ...observation },
    built.diffSnapshot,
    { acknowledge },
  );
  const committedDiff = built.diffSnapshot === undefined
    ? undefined
    : project.store.workerResults.readWorkerResultDiff(family.id, id) ?? project.store.redaction.redactText(built.diffSnapshot);
  const publicResult = toPublicTaskResult(workerResultToStoredTaskResult(committed, committedDiff), {
    source: built.source,
    ...(committedDiff === undefined ? {} : { diffSnapshot: committedDiff }),
    includeDiff,
    ...(includeDiff ? { maxChars } : {}),
  });
  return taskResultAcknowledgeResponseSchema.parse({
    taskId: id,
    revision: committed.revision,
    acknowledged: acknowledge,
    observedAt: committed.observedAt,
    result: publicResult,
  });
}

export async function readTaskSummaryPage(
  project: ProjectContext,
  id: string,
  query: TaskSummaryQuery,
  caller?: Caller,
): Promise<{ status: 200; body: TaskSummaryPage } | { status: 404 | 409; body: { error: string } }> {
  const target = project.store.getRun(id);
  if (caller) {
    const actorRun = project.store.getRun(caller.runId);
    authorizeTaskOperation(caller, actorRun, target, project.id, 'inspect');
  } else if (!target) {
    return project.store.isUnreadable(id)
      ? { status: 409, body: { error: 'this run could not be read by this Squawk' } }
      : { status: 404, body: { error: 'not found' } };
  }
  const events = await project.store.eventLog.readEventsAsync(id);
  const message = finalTaskMessage(target!, events, { strictScope: target!.delegation?.role === 'worker' });
  if (!message) {
    if (caller) throw new DelegationPolicyError('incompatible_state', 'Task has no final message yet');
    return { status: 409, body: { error: 'Task has no final message yet' } };
  }
  const page = summaryPage(message.text, query.offset, query.limit);
  return {
    status: 200,
    body: taskSummaryPageSchema.parse({
      taskId: id,
      revision: taskExecutionRevision(target!),
      source: message.source,
      seq: message.seq,
      ...page,
      nextOffset: page.nextOffset ?? null,
    }),
  };
}

function authorizeOwnedWorkerDiff(project: ProjectContext, caller: Caller, id: string): RunRecord {
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  authorizeTaskOperation(caller, actorRun, target, project.id, 'diff');
  if (target!.delegation?.role !== 'worker' || !ownsDirectory(target!.delegation.workspace)) {
    throw new DelegationPolicyError('unavailable_diff', SHARED_NO_DIFF);
  }
  return target!;
}

export async function getTaskActorDiff(project: ProjectContext, caller: Caller, id: string): Promise<string> {
  const target = authorizeOwnedWorkerDiff(project, caller, id);
  const diff = await readOwnedDiff(project.root, target);
  return diff.diff;
}

export async function getTaskActorChanges(project: ProjectContext, caller: Caller, id: string): Promise<ChangesPayload> {
  const target = authorizeOwnedWorkerDiff(project, caller, id);
  let workspace;
  try {
    workspace = await verifyOwnedWorkspace(project.root, target);
  } catch {
    throw new DelegationPolicyError('unavailable_diff', 'Owned worker diff unavailable: resource missing, unverified or unreadable');
  }
  const result = await collectChanges(workspace.path, workspace.baselineSha, {
    taskBranch: workspace.branch,
    runStartedAt: target.startedAt,
    beforeLiveIndex: () => 'private diff index unavailable',
  });
  if (!result.ok) {
    throw new DelegationPolicyError('unavailable_diff', result.error);
  }
  return result.changes;
}

export function cancelTaskActorRun(project: ProjectContext, caller: Caller, id: string): { cancelled: true; state: 'stopping' | 'terminated' } {
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  authorizeTaskOperation(caller, actorRun, target, project.id, 'stop');
  assertTaskWriteAllowed(project, id);
  const result = project.manager.requestWorkerStop(id);
  return { cancelled: true, state: result.state };
}

export function sendTaskActorMessage(
  project: ProjectContext,
  caller: Caller,
  id: string,
  body: { text: string; images?: readonly unknown[] | undefined; askSeq?: number | undefined; answerInputId?: string | undefined },
): { status: 200; body: MessageResponse } | { status: 409; body: { code: 'stale_question'; error: string } } {
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  if (body.images?.length) {
    throw new DelegationPolicyError('invalid_input', 'Task actors cannot attach images to messages; send text only');
  }
  if (project.store.redaction.containsSessionSecret(body.text)) {
    throw new DelegationPolicyError('invalid_input', 'Credentials cannot be included in delegated input');
  }
  if (body.askSeq !== undefined) {
    authorizeTaskAnswer(caller, actorRun, target, project.id);
    assertTaskWriteAllowed(project, id);
    const result = project.manager.answerPendingQuestion(target!.id, {
      text: body.text,
      source: 'parent',
      askSeq: body.askSeq,
      ...(body.answerInputId === undefined ? {} : { answerInputId: body.answerInputId }),
    });
    if (!result.ok) {
      if (result.code === 'stale_question') return { status: 409, body: { code: 'stale_question', error: result.error } };
      if (result.code === 'not_found') denyTaskScope();
      throw new DelegationPolicyError('incompatible_state', result.error);
    }
    return { status: 200, body: result.state === 'delivered' ? { delivered: true } : { deferred: true } };
  }
  authorizeTaskOperation(caller, actorRun, target, project.id, 'steer');
  assertTaskWriteAllowed(project, id);
  const family = familyRecordOf(target!, runId => project.store.getRun(runId));
  const state = project.manager.steerWorker(target!.id, {
    id: randomUUID(),
    source: 'agent',
    parentRunId: family?.id ?? caller.runId,
    text: body.text,
    createdAt: new Date().toISOString(),
  });
  return { status: 200, body: state === 'delivered' ? { delivered: true } : { deferred: true } };
}

export async function continueTaskActorRun(
  project: ProjectContext,
  caller: Caller,
  id: string,
  body: {
    text?: string | undefined;
    images?: Parameters<typeof toPastedContent>[0][] | undefined;
    runner?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
  },
  home: Home,
  discovery?: HostDiscovery | undefined,
): Promise<{ continued: true }> {
  const checkAuth = (): RunRecord => {
    const actorRun = project.store.getRun(caller.runId);
    const target = project.store.getRun(id);
    authorizeTaskContinue(caller, actorRun, target, project.id, runId => project.store.getRun(runId));
    assertTaskWriteAllowed(project, id);
    if (body.runner !== undefined) {
      throw new DelegationPolicyError('invalid_input', 'Task actors cannot change the runner on continue');
    }
    if (body.text && project.store.redaction.containsSessionSecret(body.text)) {
      throw new DelegationPolicyError('invalid_input', 'Credentials cannot be included in delegated input');
    }
    if (agentModelsLocked(project.root, process.env, home) && (body.model?.trim() || body.effort?.trim())) {
      throw new DelegationPolicyError('incompatible_state', AGENT_MODELS_LOCKED_ERROR);
    }
    return target!;
  };
  const requestedModel = body.model?.trim();
  const prepared = await prepareWorkerResume({
    store: project.store,
    root: project.root,
    home,
    requestedModel: requestedModel || undefined,
    checkAuth,
    readConfiguredProvider: (runner, root, env) => readAgentModelSettings(runner, root, env).then(s => s.provider),
    checkCatalogModel: catalogModelChecker(discovery),
  });
  const target = prepared.target!;
  const needsFreshSession = freshWorkerSession(target);
  const text = needsFreshSession
    ? (body.text ? `${FRESH_SESSION_NOTICE}\n${body.text}` : FRESH_SESSION_NOTICE)
    : body.text;
  const result = project.manager.continueRun(
    id,
    {
      text,
      images: body.images?.map(toPastedContent),
      model: prepared.model ?? body.model,
      effort: body.effort,
      ...(needsFreshSession ? { freshSession: true as const } : {}),
    },
    true,
  );
  if (!result.ok) {
    throw new DelegationPolicyError('incompatible_state', result.error ?? 'Worker could not be continued');
  }
  return { continued: true };
}

function parkTaskActorWait(
  project: ProjectContext,
  callerRunId: string,
  actorRun: RunRecord | undefined,
  body: TaskWaitHttpRequest,
  scope: { relation: TaskWaitRelation; for: TaskWaitFor[] },
  runs: TaskWaitHttpResponse['runs'],
): { status: 200; body: TaskWaitHttpResponse } {
  const beforeWaitIds = new Set((actorRun?.waits ?? []).map(wait => wait.id));
  const wait = project.manager.registerTaskWait(
    callerRunId,
    { ids: body.ids, mode: body.mode, for: scope.for, timeoutSeconds: body.timeoutSeconds },
    'task_wait',
    scope.relation,
  );
  return {
    status: 200,
    body: {
      done: false,
      timedOut: false,
      parked: true,
      waitId: wait.id,
      deadline: wait.deadline,
      ...(beforeWaitIds.has(wait.id) ? { deduplicated: true } : {}),
      for: scope.for,
      mode: body.mode,
      runs,
    },
  };
}

export async function waitTaskActorRuns(
  project: ProjectContext,
  caller: Caller,
  body: TaskWaitHttpRequest,
  explicitFor: boolean,
  signal: AbortSignal | undefined,
  conversationsAvailable: boolean,
): Promise<{ status: 200; body: TaskWaitHttpResponse } | { status: 503; body: { error: string } }> {
  const resolveScope = () => {
    const actorRun = project.store.getRun(caller.runId);
    const scope = authorizeTaskWait(
      caller,
      actorRun,
      project.id,
      body.ids,
      explicitFor ? body.for : undefined,
      runId => project.store.getRun(runId),
      { conversationsAvailable },
    );
    return { actorRun, scope };
  };
  const { actorRun, scope } = resolveScope();
  // Settle any supervised worker whose process exited after recovery before evaluating or holding.
  if (scope.relation === 'supervised') {
    for (const id of body.ids) {
      if (!project.store.claims.writeRefusal(id)) project.manager.settleOrphanedWorkerExecution(id);
    }
  }
  const isActive = (id: string) => project.manager.isActive(id);
  const isInputOwned = (inputId: string) => project.manager.providerOwnsInboxInput(caller.runId, inputId);
  const effectiveRequest = { ...body, for: scope.for };
  const existing = identicalTaskWait(actorRun?.waits ?? [], {
    ids: body.ids,
    mode: body.mode,
    for: scope.for,
    relation: scope.relation,
  });
  if (existing && hasTaskDeadline(existing)) {
    const snapshot = evaluateTaskWaitSnapshot(project.store, isActive, effectiveRequest, caller.runId, Date.now(), { isInputOwned });
    if (snapshot.matched) {
      project.manager.reconcileTaskWaits(caller.runId, scope.relation);
      return { status: 200, body: { done: true, timedOut: false, for: scope.for, mode: body.mode, runs: snapshot.runs } };
    }
    return parkTaskActorWait(project, caller.runId, actorRun, body, scope, snapshot.runs);
  }
  const startTurnId = project.manager.activeWaitTurnId(caller.runId, true);
  const held = await holdTaskWait(project.store, isActive, effectiveRequest, signal, { actorRunId: caller.runId, isInputOwned });
  if (!held.ok) return { status: 503, body: { error: held.error } };
  if (held.response.done || signal?.aborted) {
    return { status: 200, body: held.response };
  }
  if (startTurnId !== undefined && project.manager.activeWaitTurnId(caller.runId) !== startTurnId) {
    throw new DelegationPolicyError('incompatible_state', 'Turn changed while waiting');
  }
  const { actorRun: currentActor, scope: currentScope } = resolveScope();
  return parkTaskActorWait(project, caller.runId, currentActor, body, currentScope, held.response.runs);
}

/** Cancel a task actor's supervised or peer task wait (`POST /runs/cancel-wait`). */
export function cancelTaskActorWait(
  project: Pick<ProjectContext, 'id' | 'store'> & { manager: Pick<ProjectContext['manager'], 'cancelPeerWait' | 'cancelWorkerWait'> },
  caller: Caller,
  waitId: string,
) {
  const sender = project.store.getRun(caller.runId);
  const entries = [...sender?.waits ?? [], ...sender?.lastWaits ?? []];
  const ownTaskWait = (WAIT_KINDS.task?.select(entries) ?? []).find(entry => entry.id === waitId);
  authorizeTaskCancelWait(caller, sender, project.id, ownTaskWait?.relation);
  if (!ownTaskWait) denyTaskScope();
  if (ownTaskWait.relation === 'peer') {
    return { wait: peerWaitView(project.manager.cancelPeerWait(caller.runId, waitId)) };
  }
  return { wait: project.manager.cancelWorkerWait(caller.runId, waitId) };
}

export async function removeTaskActorRun(
  project: ProjectContext,
  caller: Caller,
  id: string,
  discardWork: boolean,
  cleanup: TaskCleanupPort | undefined,
): Promise<{ status: 200 | 409; body: TaskRemoveResult }> {
  const actorRun = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  authorizeTaskOperation(caller, actorRun, target, project.id, 'destroy');
  assertTaskWriteAllowed(project, id);
  if (!cleanup) {
    throw new DelegationPolicyError('unavailable_transport', 'Worker cleanup is unavailable');
  }
  const workspace = target!.delegation?.role === 'worker' ? target!.delegation.workspace : undefined;
  const result = await cleanup.request(
    id,
    () => {
      const currentActor = project.store.getRun(caller.runId);
      const currentTarget = project.store.getRun(id);
      authorizeTaskOperation(caller, currentActor, currentTarget, project.id, 'destroy');
      return currentTarget!;
    },
    { discardWork },
  );
  const retryAt = result.state === 'incomplete' ? cleanup.retryDueAt?.(id) : undefined;
  const body: TaskRemoveResult = {
    id,
    state: result.state,
    removedWorktree: Boolean(workspace && ownsDirectory(workspace) && !result.remaining.includes('worktree')),
    removedHistory: false,
    ...(result.work ? { work: result.work } : {}),
    ...(result.remaining.length ? { remaining: result.remaining } : {}),
    ...(retryAt ? { retryAt } : {}),
    ...(result.error ? { error: result.error } : {}),
    ...(result.teardownWarning ? { teardownWarning: result.teardownWarning } : {}),
  };
  return { status: result.state === 'incomplete' ? 409 : 200, body };
}

/** Human `POST /runs/:id/worker-destroy` directly over `workspaces/task-cleanup.ts`. */
export async function destroyWorkerForOperator(
  project: ProjectContext,
  id: string,
  options: DestroyOptions,
  cleanup: TaskCleanupPort | undefined,
): Promise<{ status: 200 | 409; body: WorkerDestroyResult }> {
  const check = () => {
    const worker = project.store.getRun(id);
    if (worker?.delegation?.role !== 'worker' || worker.delegation.workspace.ownerRunId !== id) {
      denyTaskScope();
    }
    return worker;
  };
  check();
  if (!cleanup) {
    throw new DelegationPolicyError('unavailable_transport', 'Worker cleanup is unavailable');
  }
  const result = toLegacyWorkerDestroyResult(await cleanup.request(id, check, options));
  return { status: result.state === 'incomplete' ? 409 : 200, body: result };
}
