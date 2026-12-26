import type {
  RunHistoryContext,
  RunHistoryPage,
  TaskResult,
  TaskSummaryPage,
  TaskSummaryQuery,
} from '@open-mercato/cezar-contract';
import type { SubmitCardRequest } from '@open-mercato/cezar-contract/cards';
import { openQuestionCardAskSeqs } from '@open-mercato/cezar-contract/pending-ask';
import {
  TASK_RESULT_DIFF_DEFAULT_MAX_CHARS,
  taskResultSchema,
  taskSummaryPageSchema,
  type TaskResultQuery,
} from '@open-mercato/cezar-contract/task-result';
import type { ReportChanges } from '@open-mercato/cezar-contract/task-report';
import type { CoreSessionController, SessionProject, SessionRunManager } from '../core/session-controller.ts';
import type { TaskActor } from '../core/task-actor-policy.ts';
import { readHistoryContext } from '../runs/history-context-cache.ts';
import { readRunHistoryPage } from '../runs/event-history.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { historyDeletionPending } from '../runs/task-rights.ts';
import { finalTaskMessage, readPublicTaskResult, taskExecutionRevision, taskResultEvent } from '../runs/task-result-builder.ts';
import { summaryPage } from '../runs/task-summary.ts';
import { projectLogins } from '../core/project-forge-login.ts';
import type { Home } from '../home/home.ts';
import { createCoreCardForgeServices } from '../workflows/run/card-forge.ts';
import { renderTaskBrief } from '../workflows/run/task-brief-text.ts';
import { readTaskBrief, type TaskBrief } from '../workflows/run/task-brief.ts';
import type { TaskCleanupFactory, TaskCleanupPort, TaskCleanupProject } from '../workspaces/task-cleanup.ts';
import type { ProjectForgeResolver } from './project-forge.ts';
import type { ProviderStatusBundle } from './server-types.ts';
import { UNREADABLE_RUN_ERROR } from './task-projections.ts';

export interface CardExecutionDeps {
  home: Home;
  providerActionError?: ProviderStatusBundle['providerActionError'] | undefined;
  projectForge?: ProjectForgeResolver | undefined;
}

export async function readTaskSummaryForRun(
  store: RunStore,
  target: RunRecord,
  query: TaskSummaryQuery,
): Promise<TaskSummaryPage | undefined> {
  const events = await store.eventLog.readEventsAsync(target.id, taskResultEvent);
  const message = finalTaskMessage(target, events, { strictScope: target.delegation?.role === 'worker' });
  if (!message) return undefined;
  const page = summaryPage(message.text, query.offset, query.limit);
  return taskSummaryPageSchema.parse({
    taskId: target.id,
    revision: taskExecutionRevision(target),
    source: message.source,
    seq: message.seq,
    ...page,
    nextOffset: page.nextOffset ?? null,
  });
}

export async function readTaskResultForRun(
  project: Pick<SessionProject, 'root' | 'store'> & { manager: Pick<SessionRunManager, 'isActive'> },
  run: RunRecord,
  query: TaskResultQuery,
): Promise<TaskResult> {
  const includeDiff = query.includeDiff === '1';
  const maxChars = query.maxChars ?? TASK_RESULT_DIFF_DEFAULT_MAX_CHARS;
  const result = await readPublicTaskResult(project.root, project.store, run, {
    isActive: project.manager.isActive(run.id) || project.store.claims.runOwnership(run.id) === 'foreign',
    includeDiff,
    ...(includeDiff ? { maxChars } : {}),
  });
  return taskResultSchema.parse(result);
}

export const MARKDOWN = { 'content-type': 'text/markdown; charset=utf-8' };

type BriefRefusal =
  | { status: 404; body: { error: string } }
  | { status: 409; body: { code: 'unavailable'; error: string } };
export type TaskBriefAnswer = { status: 200; markdown: string } | BriefRefusal;
export const UNREADABLE_BRIEF: BriefRefusal = { status: 409, body: { code: 'unavailable', error: UNREADABLE_RUN_ERROR } };

type BriefProject = Pick<SessionProject, 'id' | 'root' | 'store'>;

async function readBrief({ id: projectId, root, store }: BriefProject, id: string, projectForge: ProjectForgeResolver): Promise<{ status: 200; brief: TaskBrief } | BriefRefusal> {
  const run = store.getRun(id);
  if (!run && store.isUnreadable(id)) return UNREADABLE_BRIEF;
  if (!run || historyDeletionPending(run, runId => store.getRun(runId))) return { status: 404, body: { error: 'not found' } };
  return { status: 200, brief: await readTaskBrief({ store, projectId, repoRoot: root, resolveForge: () => projectForge(root) }, run) };
}

/** The brief as Markdown. `projectForge` should answer from the forge cache. */
export async function readTaskBriefById(project: BriefProject, id: string, projectForge: ProjectForgeResolver): Promise<TaskBriefAnswer> {
  const read = await readBrief(project, id, projectForge);
  return read.status === 200 ? { status: 200, markdown: renderTaskBrief(read.brief) } : read;
}

/** What changed since the task's report, as its brief names it. `projectForge` should answer from the forge cache. */
export async function readReportChangesById(project: BriefProject, id: string, projectForge: ProjectForgeResolver): Promise<{ status: 200; body: ReportChanges } | BriefRefusal> {
  const read = await readBrief(project, id, projectForge);
  if (read.status !== 200) return read;
  const { changes, changesPartial } = read.brief;
  return { status: 200, body: { changes, ...(changesPartial ? { partial: changesPartial } : {}) } };
}

export function readTaskHistoryForRun(
  store: RunStore,
  id: string,
  cursor?: string,
): Promise<RunHistoryPage> {
  return readRunHistoryPage(store.claims.sourceDataDir(id), id, cursor, undefined, store.eventLog.transcript);
}

export function readTaskHistoryContextForRun(
  store: RunStore,
  run: RunRecord,
): Promise<RunHistoryContext> {
  return readHistoryContext(store.claims.sourceDataDir(run.id), run.id, openQuestionCardAskSeqs(run), store.eventLog.transcript);
}

export function executeCardSubmit(
  project: Pick<SessionProject, 'root'> & { manager: Pick<SessionRunManager, 'submitCard'> },
  id: string,
  cardId: string,
  submission: SubmitCardRequest,
  actor: TaskActor,
  deps?: CardExecutionDeps,
) {
  const providerActionError = deps?.providerActionError;
  const checkProviders = providerActionError
    ? (required: readonly string[]) => providerActionError(required, { repoRoot: project.root })
    : undefined;
  const forge = deps?.projectForge
    ? createCoreCardForgeServices(project.root, projectLogins(project.root, deps.home), deps.projectForge)
    : undefined;
  const opts = checkProviders || forge
    ? { ...(checkProviders ? { checkProviders } : {}), ...(forge ? { forge } : {}) }
    : undefined;
  return project.manager.submitCard(id, cardId, submission, actor, opts);
}

export function executeCardDismiss(
  project: { manager: Pick<SessionRunManager, 'dismissCard'> },
  id: string,
  cardId: string,
  actor: TaskActor,
) {
  return project.manager.dismissCard(id, cardId, actor);
}

export function createCleanupResolver(
  sessionController: CoreSessionController | undefined,
  workerCleanup: TaskCleanupFactory | undefined,
) {
  const fallbackCleanups = new Map<string, { project: TaskCleanupProject; port: TaskCleanupPort }>();
  const fallbackSerial = new Map<string, Promise<unknown>>();
  const serializeCleanup = <T>(key: string, operation: () => Promise<T>): Promise<T> => {
    const prior = fallbackSerial.get(key) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(operation);
    const tracked = next.catch(() => undefined).finally(() => { if (fallbackSerial.get(key) === tracked) fallbackSerial.delete(key); });
    fallbackSerial.set(key, tracked);
    return next;
  };
  return (project: TaskCleanupProject, sessionCleanup?: TaskCleanupPort): TaskCleanupPort | undefined => {
    const fromSession = sessionCleanup ?? sessionController?.cleanupFor(project.id);
    if (fromSession) return fromSession;
    if (!workerCleanup) return undefined;
    const cached = fallbackCleanups.get(project.id);
    if (cached?.project === project) return cached.port;
    cached?.port.detach();
    const port = workerCleanup(project, () => fallbackCleanups.get(project.id)?.project === project, serializeCleanup);
    fallbackCleanups.set(project.id, { project, port });
    return port;
  };
}
