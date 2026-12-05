import { randomUUID } from 'node:crypto';
import {
  apiRunSchema,
  archiveFinishedResponseSchema,
  cancelResponseSchema,
  finishResponseSchema,
  messageResponseSchema,
  runRecordSchema,
  taskRemoveResultSchema,
  type ApiRun,
  type CreateRunInput,
  type RunRecord,
  type RunSummary,
  type TaskRemoveResult,
} from '@open-mercato/cezar-contract/runs';
import type { TaskWorkspaceKind } from '@open-mercato/cezar-contract/task-workspace';
import { changesPayloadSchema } from '@open-mercato/cezar-contract/repo';
import { pendingAskOf, type PendingAsk } from '@open-mercato/cezar-contract/pending-ask';
import { asksQuestion } from '@open-mercato/cezar-contract/waiting-on';
import { runHistoryContextSchema } from '@open-mercato/cezar-contract/events';
import { projectsResponseSchema } from '@open-mercato/cezar-contract/projects';
import { runnerSkillListSchema } from '@open-mercato/cezar-contract/runner-skills';
import { runnerSchema } from '@open-mercato/cezar-contract/runner';
import { runnersResponseSchema } from '@open-mercato/cezar-contract/runners';
import {
  TASK_RESULT_DIFF_MAX_CHARS,
  taskResultAcknowledgeResponseSchema,
  taskResultIdSchema,
  taskResultSchema,
  taskSummaryPageSchema,
  type TaskResult,
  type TaskResultAcknowledgeResponse,
  type TaskSummaryPage,
} from '@open-mercato/cezar-contract/task-result';
import { runsIndexResponseSchema } from '@open-mercato/cezar-contract/workspace-events';
import { commandText } from '../home/command.ts';
import { skillFlagIssue, skillTaskSteps } from '../workflows/types.ts';
import {
  cockpitForProject,
  fetchJson,
  handoffUrl,
  invalidResponse,
  refuse,
  request,
  TaskCliError,
  threadUrl,
  type Cockpit,
  type FetchFn,
} from './http.ts';
import { projectListRow, projectStatus } from './projections.ts';
import {
  readLogSnapshot,
  requestRunSummaries,
  waitForRuns,
  type LogSnapshot,
  type WaitForRunsOptions,
  type WaitResult,
} from './watch.ts';

/**
 * Shared typed task operations behind both `hsq task` and `hsq mcp` (spec
 * 2026-11-27-orchestrator-mcp-server). Every function returns plain JSON data and throws
 * `TaskCliError` on refusals or invalid responses; none writes stdout or exits the process.
 */

export const DEFAULT_HANDOFF_MAX_CHARS = 16_000;
export const DEFAULT_DIFF_MAX_CHARS = 32_000;

export interface ProjectSummary {
  id: string;
  name: string;
  status: 'ok' | 'missing' | 'not-git';
  branch?: string | undefined;
  repoUrl?: string | undefined;
  tags?: string[] | undefined;
}

export interface TransportOptions {
  fetch?: FetchFn | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * List registered projects from `GET /api/v1/projects`, stripping host-only paths (`root`,
 * `projectsDir`), `bootProject`, and `webhooks`.
 */
export async function listProjects(origin: string, options: TransportOptions = {}): Promise<{ projects: ProjectSummary[] }> {
  const result = await fetchJson(`${origin}/api/v1/projects`, {
    fetch: options.fetch,
    signal: options.signal,
  });
  if (result.status !== 200) refuse(result);
  const parsed = projectsResponseSchema.safeParse(result.data);
  if (!parsed.success) invalidResponse('projects');
  const projects: ProjectSummary[] = parsed.data.projects.map((entry) => ({
    id: entry.id,
    name: entry.name,
    status: entry.status,
    ...(entry.branch !== undefined ? { branch: entry.branch } : {}),
    ...(entry.repoUrl !== undefined ? { repoUrl: entry.repoUrl } : {}),
    ...(entry.tags !== undefined ? { tags: entry.tags } : {}),
  }));
  return { projects };
}

/**
 * Validate `projectId` against live `GET /api/v1/projects` and build its scoped `Cockpit`.
 * Never falls back to `bootProject`.
 */
export async function resolveProjectCockpit(
  origin: string,
  projectId: string,
  options: TransportOptions = {},
): Promise<Cockpit> {
  const trimmed = projectId.trim();
  if (!trimmed) {
    throw new TaskCliError(64, {
      code: 'invalid_input',
      error: 'project is required',
      hint: 'call project_list to see available project IDs',
    });
  }
  const { projects } = await listProjects(origin, options);
  if (!projects.some((entry) => entry.id === trimmed)) {
    const available = projects.map((entry) => entry.id);
    throw new TaskCliError(2, {
      code: 'unknown_project',
      error: `unknown project '${trimmed}'`,
      hint: available.length > 0 ? `available projects: ${available.join(', ')}` : 'no projects are registered on this cockpit',
    });
  }
  return cockpitForProject(origin, trimmed, options.fetch);
}

export async function getRun(cockpit: Cockpit, id: string, signal?: AbortSignal): Promise<ApiRun> {
  const result = await request(cockpit, `/runs/${encodeURIComponent(id)}`, { signal });
  if (result.status !== 200) refuse(result);
  const run = apiRunSchema.safeParse(result.data);
  return run.success ? run.data : invalidResponse('run');
}

/** `list --full` prints contract `ApiRun` rows, so it alone still reads every full record. */
export async function listRuns(cockpit: Cockpit, signal?: AbortSignal): Promise<ApiRun[]> {
  const result = await request(cockpit, '/runs', { signal });
  if (result.status !== 200) refuse(result);
  const runs = apiRunSchema.array().safeParse(result.data);
  return runs.success ? runs.data : invalidResponse('run list');
}

/**
 * Workers are steer targets of their parent, not tasks ops follows (#635): the list leaves them
 * out, and subscribing one to the webhook is refused with the parent to subscribe instead. Every
 * other id-addressed operation still reaches a worker.
 */
export function workerParent(run: Pick<ApiRun, 'delegation'> | Pick<RunSummary, 'delegation'>): string | undefined {
  return run.delegation?.role === 'worker' ? run.delegation.parentRunId : undefined;
}

/** The latest valid unanswered question, from the same derivation the cockpit renders. */
export async function pendingQuestion(cockpit: Cockpit, id: string, signal?: AbortSignal): Promise<PendingAsk | undefined> {
  const result = await request(cockpit, `/runs/${encodeURIComponent(id)}/history-context`, { signal });
  const context = runHistoryContextSchema.safeParse(result.data);
  return result.status === 200 && context.success ? pendingAskOf(context.data.contextEvents) : undefined;
}

/**
 * The project's default runner as the server runs it. A stored id no runner registered names the
 * first registered runner, as the server's `resolveRunnerId` does (hearsay-tools/squawk#4200). When
 * the runners list cannot be read, the stored id is used as it is.
 */
async function defaultRunnerFor(cockpit: Cockpit, signal?: AbortSignal): Promise<string | undefined> {
  const config = await request(cockpit, '/config', { signal });
  const stored = config.status === 200 && config.data && typeof config.data === 'object'
    ? runnerSchema.safeParse(Reflect.get(config.data, 'defaultRunner'))
    : undefined;
  if (!stored?.success) return undefined;
  const runners = await fetchJson(`${cockpit.origin}/api/v1/runners`, { fetch: cockpit.fetch, signal });
  const registered = runners.status === 200 ? runnersResponseSchema.safeParse(runners.data) : undefined;
  if (!registered?.success) return stored.data;
  const ids = registered.data.runners.map((entry) => entry.id);
  return ids.includes(stored.data) ? stored.data : ids[0] ?? stored.data;
}

async function skillWarning(cockpit: Cockpit, skill: string, runner: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
  // Discovery is advisory: the catalog can change before a queued run executes. The server
  // fails a step with a missing skill, and idempotent retries still go to POST /runs.
  const unverified = `could not check whether skill "${skill}" is available; a missing id fails the step`;
  try {
    const selectedRunner = runner ?? await defaultRunnerFor(cockpit, signal);
    const catalog = selectedRunner ? await request(cockpit, `/runner-skills?runner=${encodeURIComponent(selectedRunner)}`, { signal }) : undefined;
    if (catalog?.status === 200) {
      const skills = runnerSkillListSchema.safeParse(catalog.data);
      if (!skills.success) return unverified;
      return skills.data.skills.some((entry) => entry.id === skill)
        ? undefined
        : `skill "${skill}" is not currently available; a missing id fails the step`;
    }
    return unverified;
  } catch {
    return unverified;
  }
}

export interface StartTaskInput {
  task: string;
  requestId?: string | undefined;
  workflow?: string | undefined;
  skill?: string | undefined;
  runner?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  autonomous?: boolean | undefined;
  worktree?: boolean | undefined;
  workspace?: TaskWorkspaceKind | undefined;
  baseline?: string | undefined;
  context?: CreateRunInput['context'] | undefined;
  allowWorkers?: boolean | undefined;
  allowMessaging?: boolean | undefined;
  archiveWhenDone?: boolean | undefined;
  autoMergePr?: boolean | undefined;
  notify?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface StartTaskResult {
  id: string;
  url: string;
  status: RunRecord['status'];
  created: boolean;
  requestId: string;
  notify: boolean;
  warning: string | undefined;
  branch: string | undefined;
}

function buildStartRunBody(input: StartTaskInput, requestId: string): Record<string, unknown> {
  return {
    task: input.task,
    ...(input.skill === undefined
      ? { workflow: input.workflow ?? 'quick-task' }
      : { steps: skillTaskSteps(input.skill) }),
    ...(input.runner !== undefined ? { runner: input.runner } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(input.autonomous !== undefined ? { autonomous: input.autonomous } : {}),
    ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
    ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
    ...(input.baseline !== undefined ? { baseline: input.baseline } : {}),
    ...(input.context !== undefined ? { context: input.context } : {}),
    ...(input.allowWorkers !== undefined ? { allowWorkers: input.allowWorkers } : {}),
    ...(input.allowMessaging !== undefined ? { allowMessaging: input.allowMessaging } : {}),
    ...(input.archiveWhenDone !== undefined ? { archiveWhenDone: input.archiveWhenDone } : {}),
    ...(input.autoMergePr !== undefined ? { autoMergePr: input.autoMergePr } : {}),
    ...(input.notify !== undefined ? { notify: input.notify } : {}),
    clientRequestId: requestId,
  };
}

export async function startTask(cockpit: Cockpit, input: StartTaskInput): Promise<StartTaskResult> {
  const skillIssue = skillFlagIssue({ skill: input.skill, workflow: input.workflow });
  if (skillIssue) throw new TaskCliError(64, { code: 'invalid_input', error: skillIssue });
  const requestId = input.requestId ?? randomUUID();
  const warning = input.skill === undefined || cockpit.actor === 'task'
    ? undefined
    : await skillWarning(cockpit, input.skill, input.runner, input.signal);
  const result = await request(cockpit, '/runs', {
    signal: input.signal,
    body: buildStartRunBody(input, requestId),
  });
  if (result.status !== 200 && result.status !== 201) refuse(result);
  const run = runRecordSchema.safeParse(result.data);
  if (!run.success) invalidResponse('start');
  return {
    id: run.data.id,
    url: threadUrl(cockpit, run.data.id),
    status: run.data.status,
    created: result.status === 201,
    requestId,
    notify: run.data.notify === true,
    warning,
    branch: run.data.branch,
  };
}

export async function setTaskNotify(cockpit: Cockpit, id: string, notify: boolean, message: string | undefined, signal?: AbortSignal): Promise<RunRecord> {
  const result = await request(cockpit, `/runs/${encodeURIComponent(id)}/notify`, {
    signal,
    body: { notify, message },
  });
  if (result.status !== 200) refuse(result);
  const run = runRecordSchema.safeParse(result.data);
  return run.success ? run.data : invalidResponse('notify');
}

export interface SendTaskMessageInput {
  id: string;
  text: string;
  resume?: boolean | undefined;
  askSeq?: number | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  signal?: AbortSignal | undefined;
}

export type TaskMessageDelivery = 'delivered' | 'queued' | 'deferred' | 'resumed' | 'not-delivered';

export interface SendTaskMessageResult {
  id: string;
  delivery: TaskMessageDelivery;
  reason?: string | undefined;
  next?: string | undefined;
  hint?: string | undefined;
}

function isClosedSessionConflict(cockpit: Cockpit, result: { status: number; data: unknown }): boolean {
  if (result.status !== 409) return false;
  const errorText = (result.data as { error?: unknown } | undefined)?.error;
  if (errorText === 'session closed') return true;
  return cockpit.actor === 'task'
    && typeof errorText === 'string'
    && errorText.startsWith('Worker no longer accepts steering.');
}

function continueBody(input: SendTaskMessageInput): Record<string, unknown> {
  return {
    text: input.text,
    ...(input.askSeq !== undefined ? { askSeq: input.askSeq } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
  };
}

export async function sendTaskMessage(
  cockpit: Cockpit,
  input: SendTaskMessageInput,
  options: { closedHintStyle?: 'cli' | 'mcp' } = {},
): Promise<SendTaskMessageResult> {
  const path = `/runs/${encodeURIComponent(input.id)}`;
  // For task actors, `--resume` targets settled or usage-limit-held workers directly on /continue
  // so model/effort pins and held-worker resumes work without routing through live steering first.
  if (cockpit.actor === 'task' && input.resume && input.askSeq === undefined) {
    const resumed = await request(cockpit, `${path}/continue`, { signal: input.signal, body: continueBody(input) });
    if (resumed.status !== 200) refuse(resumed);
    return { id: input.id, delivery: 'resumed' };
  }
  const messageBody = {
    text: input.text,
    ...(input.askSeq !== undefined ? { askSeq: input.askSeq } : {}),
  };
  const delivered = await request(cockpit, `${path}/messages`, { signal: input.signal, body: messageBody });
  if (delivered.status === 200) {
    const answer = messageResponseSchema.safeParse(delivered.data);
    if (!answer.success) invalidResponse('message');
    const delivery = 'delivered' in answer.data ? 'delivered' : 'queued' in answer.data ? 'queued' : 'deferred';
    return { id: input.id, delivery };
  }
  if (!isClosedSessionConflict(cockpit, delivered)) refuse(delivered);
  if (!input.resume) {
    if (options.closedHintStyle === 'mcp') {
      return {
        id: input.id,
        delivery: 'not-delivered',
        reason: 'session closed',
        hint: 'retry task_send with resume: true to reopen the settled session',
      };
    }
    return {
      id: input.id,
      delivery: 'not-delivered',
      reason: 'session closed',
      next: commandText(`cez task send ${input.id} '…' --resume`),
    };
  }
  const resumed = await request(cockpit, `${path}/continue`, { signal: input.signal, body: continueBody(input) });
  if (resumed.status !== 200) refuse(resumed);
  return { id: input.id, delivery: 'resumed' };
}

export interface GetTaskStatusInput {
  id: string;
  full?: boolean | undefined;
  includeHandoff?: boolean | undefined;
  maxChars?: number | undefined;
  signal?: AbortSignal | undefined;
}

async function readBoundedHandoff(
  cockpit: Cockpit,
  id: string,
  maxChars: number,
  signal?: AbortSignal,
): Promise<{ handoff: string; handoffTruncated?: true }> {
  const result = await request(cockpit, `/runs/${encodeURIComponent(id)}/handoff`, { signal });
  if (result.status !== 200) refuse(result);
  if (typeof result.data !== 'string') invalidResponse('handoff');
  if (result.data.length > maxChars) {
    return { handoff: result.data.slice(0, maxChars), handoffTruncated: true };
  }
  return { handoff: result.data };
}

export async function getTaskStatus(cockpit: Cockpit, input: GetTaskStatusInput): Promise<Record<string, unknown>> {
  const run = await getRun(cockpit, input.id, input.signal);
  const handoffFields = input.includeHandoff
    ? await readBoundedHandoff(cockpit, input.id, input.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS, input.signal)
    : undefined;
  if (input.full) {
    return handoffFields ? { ...run, ...handoffFields } : { ...run };
  }
  const question = asksQuestion(run) ? await pendingQuestion(cockpit, input.id, input.signal) : undefined;
  return {
    ...projectStatus(run, threadUrl(cockpit, input.id), question),
    handoffUrl: handoffUrl(cockpit, input.id),
    ...handoffFields,
  };
}

export interface GetTaskLogInput {
  id: string;
  since?: number | undefined;
  maxChars?: number | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export async function getTaskLog(cockpit: Cockpit, input: GetTaskLogInput): Promise<LogSnapshot & { id: string }> {
  const snapshot = await readLogSnapshot(cockpit, input.id, {
    afterSeq: input.since ?? 0,
    maxChars: input.maxChars ?? 8_000,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  });
  return { id: input.id, ...snapshot };
}

export interface GetTaskDiffInput {
  id: string;
  stat?: boolean | undefined;
  maxChars?: number | undefined;
  signal?: AbortSignal | undefined;
}

interface DiffStatFile {
  path: string;
  status: string;
  adds: number;
  dels: number;
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseDiffHeaderPath(line: string): string {
  const rest = line.slice('diff --git '.length);
  const split = rest.indexOf(' b/');
  return split >= 0 ? stripDiffPrefix(rest.slice(split + 1), 'b/') : stripDiffPrefix(rest, 'a/');
}

function formatDiffStatSummary(files: readonly DiffStatFile[]): string {
  if (files.length === 0) return '';
  const totalAdds = files.reduce((sum, file) => sum + file.adds, 0);
  const totalDels = files.reduce((sum, file) => sum + file.dels, 0);
  const parts = [`${files.length} ${files.length === 1 ? 'file' : 'files'} changed`];
  if (totalAdds > 0) parts.push(`${totalAdds} ${totalAdds === 1 ? 'insertion' : 'insertions'}(+)`);
  if (totalDels > 0) parts.push(`${totalDels} ${totalDels === 1 ? 'deletion' : 'deletions'}(-)`);
  return parts.join(', ');
}

function parseUnifiedDiffSection(lines: readonly string[]): DiffStatFile {
  let path = parseDiffHeaderPath(lines[0]!);
  let status = 'M';
  let adds = 0;
  let dels = 0;
  let inHunk = false;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith('@@ ')) { inHunk = true; continue; }
    if (!inHunk) {
      if (line.startsWith('new file mode ')) status = 'A';
      else if (line.startsWith('deleted file mode ')) status = 'D';
      else if (line.startsWith('rename to ')) { status = 'R'; path = line.slice('rename to '.length); }
      else if (line.startsWith('+++ ') && line !== '+++ /dev/null') path = stripDiffPrefix(line.slice(4), 'b/');
      else if (line.startsWith('--- ') && line !== '--- /dev/null' && status === 'D') path = stripDiffPrefix(line.slice(4), 'a/');
      continue;
    }
    if (line.startsWith('+')) adds += 1;
    else if (line.startsWith('-')) dels += 1;
  }
  return { path, status, adds, dels };
}

function summarizeUnifiedDiff(diff: string): { stat: string; files: DiffStatFile[] } {
  if (!diff.trim()) return { stat: '', files: [] };
  const sections: string[][] = [];
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) sections.push([line]);
    else if (sections.length > 0) sections[sections.length - 1]!.push(line);
  }
  const files = sections.map(parseUnifiedDiffSection);
  return { stat: formatDiffStatSummary(files), files };
}

export async function getTaskDiff(cockpit: Cockpit, input: GetTaskDiffInput): Promise<Record<string, unknown>> {
  const path = `/runs/${encodeURIComponent(input.id)}`;
  if (input.stat && cockpit.actor !== 'task') {
    const result = await request(cockpit, `${path}/changes`, { signal: input.signal });
    if (result.status !== 200) refuse(result);
    const changes = changesPayloadSchema.safeParse(result.data);
    if (!changes.success) invalidResponse('changes');
    return {
      id: input.id,
      stat: changes.data.stat,
      files: changes.data.files.map((file) => ({ path: file.path, status: file.status, adds: file.adds, dels: file.dels })),
    };
  }
  const result = await request(cockpit, `${path}/diff`, { signal: input.signal });
  if (result.status !== 200) refuse(result);
  if (typeof result.data !== 'string') invalidResponse('diff');
  if (input.stat) {
    return { id: input.id, ...summarizeUnifiedDiff(result.data) };
  }
  if (input.maxChars === undefined) return { id: input.id, diff: result.data };
  const truncated = result.data.length > input.maxChars;
  return {
    id: input.id,
    diff: truncated ? result.data.slice(0, input.maxChars) : result.data,
    truncated,
  };
}

export const TASK_SUMMARY_MAX_LIMIT = 2_000;

export interface GetTaskResultInput {
  id: string;
  includeDiff?: boolean | undefined;
  maxChars?: number | undefined;
  signal?: AbortSignal | undefined;
}

function taskResultQuery(input: GetTaskResultInput): string {
  const params = new URLSearchParams();
  if (input.includeDiff) {
    params.set('includeDiff', '1');
    if (input.maxChars !== undefined) params.set('maxChars', String(input.maxChars));
  }
  return params.size > 0 ? `?${params.toString()}` : '';
}

async function fetchTaskResult(cockpit: Cockpit, input: GetTaskResultInput): Promise<TaskResult> {
  const result = await request(cockpit, `/runs/${encodeURIComponent(input.id)}/result${taskResultQuery(input)}`, { signal: input.signal });
  if (result.status !== 200) refuse(result);
  const parsed = taskResultSchema.safeParse(result.data);
  return parsed.success ? parsed.data : invalidResponse('result');
}

export async function acknowledgeTaskResult(
  cockpit: Cockpit,
  id: string,
  signal?: AbortSignal,
): Promise<TaskResultAcknowledgeResponse> {
  if (!taskResultIdSchema.safeParse(id).success) {
    throw new TaskCliError(64, { code: 'invalid_input', error: `invalid task id '${id}'` });
  }
  const result = await request(cockpit, `/runs/${encodeURIComponent(id)}/result/acknowledge`, {
    method: 'POST',
    signal,
  });
  if (result.status !== 200) refuse(result);
  const parsed = taskResultAcknowledgeResponseSchema.safeParse(result.data);
  return parsed.success ? parsed.data : invalidResponse('result acknowledge');
}

export async function getTaskResult(cockpit: Cockpit, input: GetTaskResultInput): Promise<TaskResult> {
  if (!taskResultIdSchema.safeParse(input.id).success) {
    throw new TaskCliError(64, { code: 'invalid_input', error: `invalid task id '${input.id}'` });
  }
  if (input.maxChars !== undefined && (!Number.isInteger(input.maxChars) || input.maxChars < 1 || input.maxChars > TASK_RESULT_DIFF_MAX_CHARS)) {
    throw new TaskCliError(64, { code: 'invalid_input', error: `maxChars must be an integer from 1 to ${TASK_RESULT_DIFF_MAX_CHARS}` });
  }
  if (cockpit.actor !== 'task') return fetchTaskResult(cockpit, input);
  // Task actor: post /result/acknowledge first so an orphaned worker settles and any settled
  // revision is acknowledged atomically, returning the exact revision that was acknowledged.
  const ack = await acknowledgeTaskResult(cockpit, input.id, input.signal);
  if (!input.includeDiff) return ack.result;
  const withDiff = await fetchTaskResult(cockpit, input);
  const sameObservation = withDiff.revision === ack.result.revision
    && withDiff.status === ack.result.status
    && withDiff.settled === ack.result.settled
    && withDiff.outcome === ack.result.outcome;
  return sameObservation ? { ...ack.result, diff: withDiff.diff } : ack.result;
}

export interface GetTaskSummaryInput {
  id: string;
  offset?: number | undefined;
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
}

export async function getTaskSummary(cockpit: Cockpit, input: GetTaskSummaryInput): Promise<TaskSummaryPage> {
  if (!taskResultIdSchema.safeParse(input.id).success) {
    throw new TaskCliError(64, { code: 'invalid_input', error: `invalid task id '${input.id}'` });
  }
  if (input.offset !== undefined && (!Number.isInteger(input.offset) || input.offset < 1)) {
    throw new TaskCliError(64, { code: 'invalid_input', error: 'offset must be a positive integer' });
  }
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > TASK_SUMMARY_MAX_LIMIT)) {
    throw new TaskCliError(64, { code: 'invalid_input', error: `limit must be an integer from 1 to ${TASK_SUMMARY_MAX_LIMIT}` });
  }
  const params = new URLSearchParams();
  if (input.offset !== undefined) params.set('offset', String(input.offset));
  if (input.limit !== undefined) params.set('limit', String(input.limit));
  const query = params.size > 0 ? `?${params.toString()}` : '';
  const result = await request(cockpit, `/runs/${encodeURIComponent(input.id)}/summary${query}`, { signal: input.signal });
  if (result.status !== 200) refuse(result);
  const parsed = taskSummaryPageSchema.safeParse(result.data);
  return parsed.success ? parsed.data : invalidResponse('summary');
}

export interface RemoveTaskInput {
  id: string;
  discardWork?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export async function removeTask(cockpit: Cockpit, input: RemoveTaskInput): Promise<TaskRemoveResult> {
  const query = input.discardWork === undefined ? '' : `?discardWork=${input.discardWork ? 'true' : 'false'}`;
  const result = await request(cockpit, `/runs/${encodeURIComponent(input.id)}${query}`, {
    method: 'DELETE',
    signal: input.signal,
  });
  if (result.status === 200) {
    const parsed = taskRemoveResultSchema.safeParse(result.data);
    return parsed.success ? parsed.data : invalidResponse('remove');
  }
  if (result.status === 409) {
    const parsed = taskRemoveResultSchema.safeParse(result.data);
    if (parsed.success) return parsed.data;
  }
  refuse(result);
}

export type WaitForTasksInput = WaitForRunsOptions & { ids: string[] };

export function waitForTasks(cockpit: Cockpit, { ids, ...options }: WaitForTasksInput): Promise<WaitResult> {
  return waitForRuns(cockpit, ids, options);
}

export async function stopTask(cockpit: Cockpit, id: string, signal?: AbortSignal): Promise<{ id: string; cancelled: boolean }> {
  const result = await request(cockpit, `/runs/${encodeURIComponent(id)}/cancel`, { signal, body: {} });
  const answer = cancelResponseSchema.safeParse(result.data);
  if (result.status !== 200) refuse(result);
  if (!answer.success) invalidResponse('cancel');
  return { id, cancelled: answer.data.cancelled };
}

export async function finishTask(cockpit: Cockpit, id: string, signal?: AbortSignal): Promise<{ id: string; finished: true }> {
  const result = await request(cockpit, `/runs/${encodeURIComponent(id)}/finish`, { signal, body: {} });
  if (result.status !== 200) refuse(result);
  if (!finishResponseSchema.safeParse(result.data).success) invalidResponse('finish');
  return { id, finished: true };
}

export async function archiveTask(
  cockpit: Cockpit,
  id: string,
  archived: boolean,
  signal?: AbortSignal,
): Promise<{ id: string; archived: boolean }> {
  const result = await request(cockpit, `/runs/${encodeURIComponent(id)}/archive`, { signal, body: { archived } });
  if (result.status !== 200) refuse(result);
  const run = runRecordSchema.safeParse(result.data);
  if (!run.success) invalidResponse('archive');
  return { id: run.data.id, archived: run.data.archived === true };
}

export async function archiveFinishedTasks(cockpit: Cockpit, signal?: AbortSignal) {
  const result = await request(cockpit, '/runs/archive-finished', { method: 'POST', signal });
  if (result.status !== 200) refuse(result);
  const answer = archiveFinishedResponseSchema.safeParse(result.data);
  if (!answer.success) invalidResponse('archive-finished');
  return answer.data;
}

export interface ListTasksInput {
  statuses?: ReadonlySet<string> | undefined;
  limit: number;
  all?: boolean | undefined;
  full?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

function filterAndSortRuns<T extends Pick<RunSummary, 'delegation' | 'archived' | 'status' | 'createdAt'>>(
  runs: readonly T[],
  input: Pick<ListTasksInput, 'all' | 'statuses'> & { includeWorkers?: boolean },
): T[] {
  return runs
    .filter((run) => input.includeWorkers || workerParent(run) === undefined)
    .filter((run) => input.all || !run.archived)
    .filter((run) => !input.statuses || input.statuses.has(run.status))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listTasks(cockpit: Cockpit, input: ListTasksInput): Promise<{ runs: unknown[]; total: number }> {
  const summaries = () => requestRunSummaries(cockpit, undefined, {
    ...(input.all ? {} : { archived: 'recent' }),
    signal: input.signal,
  });
  const filterOptions = { ...input, includeWorkers: cockpit.actor === 'task' };
  const runs = input.full
    ? filterAndSortRuns(await listRuns(cockpit, input.signal), filterOptions)
    : filterAndSortRuns(await summaries(), filterOptions);
  return {
    runs: runs.slice(0, input.limit).map((run) => (input.full ? run : projectListRow(run))),
    total: runs.length,
  };
}

type IndexedSummary = RunSummary & { projectId: string };

async function expandTruncatedProjects(
  origin: string,
  runs: readonly IndexedSummary[],
  truncated: readonly string[],
  options: TransportOptions,
): Promise<IndexedSummary[]> {
  if (truncated.length === 0) return [...runs];
  const truncatedSet = new Set(truncated);
  const expanded = await Promise.all(
    truncated.map(async (projectId) => {
      const summaries = await requestRunSummaries(cockpitForProject(origin, projectId, options.fetch), undefined, { signal: options.signal });
      return summaries.map((summary): IndexedSummary => ({ projectId, ...summary }));
    }),
  );
  return [...runs.filter((run) => !truncatedSet.has(run.projectId)), ...expanded.flat()];
}

export async function listAllProjectsTasks(
  origin: string,
  input: ListTasksInput & { fetch?: FetchFn | undefined },
): Promise<{ project: 'all'; total: number; runs: unknown[] }> {
  const result = await fetchJson(`${origin}/api/v1/workspace/runs-index`, {
    fetch: input.fetch,
    signal: input.signal,
    responseLimitBytes: Infinity,
  });
  if (result.status !== 200) refuse(result);
  const parsed = runsIndexResponseSchema.safeParse(result.data);
  if (!parsed.success) invalidResponse('runs-index');
  const allRows: IndexedSummary[] = input.all
    ? await expandTruncatedProjects(origin, parsed.data.runs, parsed.data.truncated, { fetch: input.fetch, signal: input.signal })
    : parsed.data.runs;
  const filtered = filterAndSortRuns(allRows, input);
  const sliced = filtered.slice(0, input.limit);
  if (!input.full) {
    return {
      project: 'all',
      total: filtered.length,
      runs: sliced.map((run) => ({ project: run.projectId, ...projectListRow(run) })),
    };
  }
  const hydrated = await Promise.all(
    sliced.map(async (run) => {
      const fullRun = await getRun(cockpitForProject(origin, run.projectId, input.fetch), run.id, input.signal);
      return { project: run.projectId, ...fullRun };
    }),
  );
  return { project: 'all', total: filtered.length, runs: hydrated };
}
