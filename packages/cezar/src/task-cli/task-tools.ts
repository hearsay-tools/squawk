import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { runStatusSchema } from '@open-mercato/cezar-contract/runs';
import {
  TASK_RESULT_DIFF_DEFAULT_MAX_CHARS,
  TASK_RESULT_DIFF_MAX_CHARS,
  taskResultIdSchema,
} from '@open-mercato/cezar-contract/task-result';
import {
  TASK_WAIT_HTTP_DEFAULT_TIMEOUT_SECONDS,
  TASK_WAIT_HTTP_MAX_IDS,
  TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS,
  TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS,
  taskWaitHttpForSchema,
  taskWaitHttpModeSchema,
} from '@open-mercato/cezar-contract/task-wait';
import { PEER_WAIT_DEFAULT_SECONDS } from '@open-mercato/cezar-contract/wait-limits';
import { z } from 'zod';
import { invokeRemoteTool } from '../ci-wait/client.ts';
import type { SquawkToolHandlers } from '../ci-wait/controller.ts';
import type { AgentToolDefinition, AgentToolResult, JsonObject } from '../ci-wait/tool-registry.ts';
import { hasTaskSpawnGate, taskSpawnGatesSealed } from '../core/task-spawn-registry.ts';
import {
  hasTaskSessionCredential,
  resolveSessionCockpit,
  TaskCliError,
  type Cockpit,
  type FetchFn,
} from './http.ts';
import {
  archiveTask,
  DEFAULT_DIFF_MAX_CHARS,
  DEFAULT_HANDOFF_MAX_CHARS,
  finishTask,
  getTaskDiff,
  getTaskLog,
  getTaskResult,
  getTaskStatus,
  listAllProjectsTasks,
  listProjects,
  listTasks,
  removeTask,
  resolveProjectCockpit,
  sendTaskMessage,
  startTask,
  stopTask,
  waitForTasks,
  type StartTaskResult,
} from './operations.ts';
import {
  DEFAULT_WAIT_FOR,
  DEFAULT_WAIT_MODE,
  TASK_WAIT_PARKED_MESSAGE,
  type WaitEntry,
} from './watch.ts';

/**
 * Shared `task_*` MCP tool catalog for both outside MCP clients (`features/mcp/tools.ts`,
 * operator actor with explicit `project`) and live Squawk agent sessions (`CiToolController`,
 * task actor bound from the session credential; spec 2026-12-03-task-actors Decision 3.1 & 3.2).
 */

const TASK_TEXT_MAX_CHARS = 100_000;
const MAX_BOUNDED_CHARS = 200_000;
const MAX_LOG_CHARS = 1_000_000;
const DEFAULT_OPERATOR_WAIT_TIMEOUT_SECONDS = TASK_WAIT_HTTP_DEFAULT_TIMEOUT_SECONDS;
const MAX_OPERATOR_WAIT_TIMEOUT_SECONDS = TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS;
const DEFAULT_SESSION_WAIT_TIMEOUT_SECONDS = PEER_WAIT_DEFAULT_SECONDS;
const MAX_SESSION_WAIT_TIMEOUT_SECONDS = TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS;
const DEFAULT_HEARTBEAT_MS = 15_000;
const STATUS_LIST = runStatusSchema.options.join(', ');

export const TASK_TOOL_WAIT_TIMEOUT_MS = 35_000;
export const TASK_TOOL_REMOVE_TIMEOUT_MS = 45_000;
export const TASK_TOOL_DEFAULT_TIMEOUT_MS = 30_000;
export const TASK_TOOL_LARGE_BODY_BYTES = 1_048_576;

const TASK_WAIT_DEDUP_MESSAGE = 'Existing wait retained. End your turn now; Squawk will wake you when it resolves or its deadline passes.';
const TASK_TOOL_UNAVAILABLE_ERROR = 'Task tool unavailable: the owning session is closed or the session controller could not be reached.';

const nonEmptyString = z.string().trim().min(1);
const boundedText = z.string()
  .refine((value) => value.trim().length > 0, 'must not be empty')
  .pipe(z.string().max(TASK_TEXT_MAX_CHARS));

const projectListInputSchema = z.object({}).strict();

const sharedStartFields = {
  task: boundedText,
  requestId: nonEmptyString.optional(),
  workflow: nonEmptyString.optional(),
  skill: nonEmptyString.optional(),
  runner: nonEmptyString.optional(),
  model: nonEmptyString.optional(),
  effort: nonEmptyString.optional(),
};

const operatorTaskStartInputSchema = z.object({
  project: nonEmptyString,
  ...sharedStartFields,
  autonomous: z.boolean().optional(),
  worktree: z.boolean().optional(),
  workspace: z.enum(['owned', 'project']).optional(),
  allowWorkers: z.boolean().optional(),
  allowMessaging: z.boolean().optional(),
  archiveWhenDone: z.boolean().optional(),
  autoMergePr: z.boolean().optional(),
}).strict();

const sessionTaskStartInputSchema = z.object({
  ...sharedStartFields,
  workspace: z.enum(['owned', 'shared', 'project']).optional(),
  baseline: z.string().trim().min(1).max(256).optional(),
  context: z.string().max(TASK_TEXT_MAX_CHARS).optional(),
}).strict().superRefine((args, ctx) => {
  if (args.context !== undefined && args.task.length + args.context.length > TASK_TEXT_MAX_CHARS) {
    ctx.addIssue({ code: 'custom', message: `task and context text must be at most ${TASK_TEXT_MAX_CHARS} characters`, path: ['context'] });
  }
});

const sharedSendFields = {
  id: nonEmptyString,
  text: boundedText,
  resume: z.boolean().optional(),
  askSeq: z.number().int().nonnegative().optional(),
  model: nonEmptyString.optional(),
  effort: nonEmptyString.optional(),
};

function refineSendResume(args: { model?: string | undefined; effort?: string | undefined; resume?: boolean | undefined }, ctx: z.RefinementCtx): void {
  if ((args.model !== undefined || args.effort !== undefined) && !args.resume) {
    ctx.addIssue({ code: 'custom', message: 'model and effort require resume: true', path: ['resume'] });
  }
}

const operatorTaskSendInputSchema = z.object({ project: nonEmptyString, ...sharedSendFields }).strict().superRefine(refineSendResume);
const sessionTaskSendInputSchema = z.object(sharedSendFields).strict().superRefine(refineSendResume);

const operatorTaskStatusInputSchema = z.object({
  project: nonEmptyString,
  id: nonEmptyString,
  full: z.boolean().optional(),
  includeHandoff: z.boolean().optional(),
  maxChars: z.number().int().min(1).max(MAX_BOUNDED_CHARS).optional(),
}).strict();

const sessionTaskStatusInputSchema = z.object({
  id: nonEmptyString,
  full: z.boolean().optional(),
}).strict();

const sharedLogFields = {
  id: nonEmptyString,
  since: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(1).max(MAX_LOG_CHARS).optional(),
};
const operatorTaskLogInputSchema = z.object({ project: nonEmptyString, ...sharedLogFields }).strict();
const sessionTaskLogInputSchema = z.object(sharedLogFields).strict();

const sharedDiffFields = {
  id: nonEmptyString,
  stat: z.boolean().optional(),
  maxChars: z.number().int().min(1).max(MAX_BOUNDED_CHARS).optional(),
};
const operatorTaskDiffInputSchema = z.object({ project: nonEmptyString, ...sharedDiffFields }).strict();
const sessionTaskDiffInputSchema = z.object(sharedDiffFields).strict();

const sharedResultFields = {
  id: taskResultIdSchema,
  includeDiff: z.boolean().optional(),
  maxChars: z.number().int().min(1).max(TASK_RESULT_DIFF_MAX_CHARS).optional(),
};
const operatorTaskResultInputSchema = z.object({ project: nonEmptyString, ...sharedResultFields }).strict();
const sessionTaskResultInputSchema = z.object(sharedResultFields).strict();

function refineWaitRequest(
  args: { ids: readonly string[]; mode?: string | undefined; for?: readonly string[] | undefined },
  ctx: z.RefinementCtx,
): void {
  if (args.mode === 'one' && args.ids.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
  }
  if (args.for && new Set(args.for).size !== args.for.length) {
    ctx.addIssue({ code: 'custom', message: 'for entries must be unique', path: ['for'] });
  }
}

const operatorTaskWaitInputSchema = z.object({
  project: nonEmptyString,
  ids: z.array(nonEmptyString).min(1).max(TASK_WAIT_HTTP_MAX_IDS),
  mode: taskWaitHttpModeSchema.optional(),
  for: z.array(z.enum(['attention', 'settled'])).min(1).max(2).optional(),
  timeoutSeconds: z.number().int().min(1).max(MAX_OPERATOR_WAIT_TIMEOUT_SECONDS).optional(),
}).strict().superRefine(refineWaitRequest);

const sessionTaskWaitInputSchema = z.object({
  ids: z.array(nonEmptyString).min(1).max(TASK_WAIT_HTTP_MAX_IDS),
  mode: taskWaitHttpModeSchema.optional(),
  for: z.array(taskWaitHttpForSchema).min(1).max(3).optional(),
  timeoutSeconds: z.number().int().min(1).max(MAX_SESSION_WAIT_TIMEOUT_SECONDS).optional(),
}).strict().superRefine(refineWaitRequest);

const operatorTaskIdInputSchema = z.object({ project: nonEmptyString, id: nonEmptyString }).strict();
const sessionTaskIdInputSchema = z.object({ id: nonEmptyString }).strict();

const sharedRemoveFields = {
  id: nonEmptyString,
  discardWork: z.boolean().optional(),
};
const operatorTaskRemoveInputSchema = z.object({ project: nonEmptyString, ...sharedRemoveFields }).strict();
const sessionTaskRemoveInputSchema = z.object(sharedRemoveFields).strict();

const sharedListFields = {
  status: z.union([z.string(), z.array(runStatusSchema)]).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  all: z.boolean().optional(),
  full: z.boolean().optional(),
};
const operatorTaskListInputSchema = z.object({ project: nonEmptyString, ...sharedListFields }).strict();
const sessionTaskListInputSchema = z.object(sharedListFields).strict();

function parseStatusFilter(value: string | readonly string[] | undefined): Set<string> | undefined {
  if (value === undefined) return undefined;
  const entries = typeof value === 'string'
    ? value.split(',').map((item) => item.trim()).filter(Boolean)
    : [...value];
  if (entries.length === 0) return undefined;
  const invalid = entries.find((item) => !runStatusSchema.safeParse(item).success);
  if (invalid) {
    throw new TaskCliError(64, { code: 'invalid_input', error: `unknown status '${invalid}'; one of ${STATUS_LIST}` });
  }
  return new Set(entries);
}

export function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return 'invalid arguments';
  const path = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${path}${first.message}`;
}

export interface TaskToolErrorPayload {
  code: string;
  error: string;
  hint?: string | undefined;
}

export function toTaskToolErrorPayload(error: unknown): TaskToolErrorPayload {
  if (error instanceof TaskCliError) {
    const code = typeof error.body.code === 'string' ? error.body.code : 'error';
    const message = typeof error.body.error === 'string' ? error.body.error : error.message;
    const hint = typeof error.body.hint === 'string' ? error.body.hint : undefined;
    return { code, error: message, ...(hint ? { hint } : {}) };
  }
  if (error instanceof z.ZodError) {
    return { code: 'invalid_input', error: formatZodError(error) };
  }
  return { code: 'internal', error: error instanceof Error ? error.message : String(error) };
}

export function formatMcpToolError(error: unknown): { isError: true; content: [{ type: 'text'; text: string }] } {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(toTaskToolErrorPayload(error)) }],
  };
}

function isTaskToolErrorPayload(value: unknown): value is TaskToolErrorPayload {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as Record<string, unknown>).code === 'string'
    && typeof (value as Record<string, unknown>).error === 'string'
    && !('id' in value)
    && !('taskId' in value),
  );
}

function formatSessionTaskAnswer(answer: unknown): AgentToolResult {
  const text = JSON.stringify(answer);
  if (isTaskToolErrorPayload(answer)) {
    return { content: [{ type: 'text', text }], isError: true, details: answer };
  }
  return { content: [{ type: 'text', text }], details: answer };
}

function formatSessionTaskWaitAnswer(answer: unknown): AgentToolResult {
  if (isTaskToolErrorPayload(answer)) {
    return { content: [{ type: 'text', text: JSON.stringify(answer) }], isError: true, details: answer };
  }
  const obj = answer && typeof answer === 'object' ? answer as { parked?: unknown; deduplicated?: unknown } : undefined;
  if (obj?.parked === true) {
    const hint = obj.deduplicated === true ? TASK_WAIT_DEDUP_MESSAGE : TASK_WAIT_PARKED_MESSAGE;
    return { content: [{ type: 'text', text: `${JSON.stringify(answer)}\n${hint}` }], details: answer };
  }
  return { content: [{ type: 'text', text: JSON.stringify(answer) }], details: answer };
}

function formatStartResult(started: StartTaskResult, project?: string) {
  return {
    id: started.id,
    ...(project !== undefined ? { project } : {}),
    status: started.status,
    created: started.created,
    requestId: started.requestId,
    ...(started.branch !== undefined ? { branch: started.branch } : {}),
    url: started.url,
    ...(started.warning !== undefined ? { warning: started.warning } : {}),
  };
}

async function runSend(
  cockpit: Cockpit,
  args: z.output<typeof sessionTaskSendInputSchema>,
  signal: AbortSignal,
) {
  const result = await sendTaskMessage(cockpit, {
    id: args.id,
    text: args.text,
    resume: args.resume ?? false,
    askSeq: args.askSeq,
    model: args.model,
    effort: args.effort,
    signal,
  }, { closedHintStyle: 'mcp' });
  return {
    id: result.id,
    delivery: result.delivery,
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    ...(result.hint !== undefined ? { hint: result.hint } : {}),
  };
}

async function runLog(
  cockpit: Cockpit,
  args: z.output<typeof sessionTaskLogInputSchema>,
  signal: AbortSignal,
) {
  const snapshot = await getTaskLog(cockpit, {
    id: args.id,
    since: args.since ?? 0,
    maxChars: args.maxChars ?? 8_000,
    signal,
  });
  return {
    id: snapshot.id,
    events: snapshot.events,
    lastSeq: snapshot.lastSeq,
    truncated: snapshot.truncated,
  };
}

async function runDiff(
  cockpit: Cockpit,
  args: z.output<typeof sessionTaskDiffInputSchema>,
  signal: AbortSignal,
) {
  return getTaskDiff(cockpit, {
    id: args.id,
    stat: args.stat,
    maxChars: args.stat ? undefined : (args.maxChars ?? DEFAULT_DIFF_MAX_CHARS),
    signal,
  });
}

async function runResult(
  cockpit: Cockpit,
  args: z.output<typeof sessionTaskResultInputSchema>,
  signal: AbortSignal,
) {
  return getTaskResult(cockpit, {
    id: args.id,
    includeDiff: args.includeDiff,
    maxChars: args.includeDiff ? (args.maxChars ?? TASK_RESULT_DIFF_DEFAULT_MAX_CHARS) : undefined,
    signal,
  });
}

async function runList(
  cockpit: Cockpit,
  args: z.output<typeof sessionTaskListInputSchema>,
  signal: AbortSignal,
) {
  const listed = await listTasks(cockpit, {
    statuses: parseStatusFilter(args.status),
    limit: args.limit ?? 20,
    all: args.all,
    full: args.full,
    signal,
  });
  return { total: listed.total, runs: listed.runs };
}

// ---------------------------------------------------------------------------
// Shared JSON Schema property fragments
// ---------------------------------------------------------------------------

const PROJECT_PROP = { type: 'string', minLength: 1, description: 'Registered project ID from project_list (required; no default project).' } as const;
const TASK_ID_PROP = { type: 'string', minLength: 1, description: 'Task run ID.' } as const;

const SHARED_START_PROPS = {
  task: { type: 'string', minLength: 1, maxLength: TASK_TEXT_MAX_CHARS, description: 'Task prompt text (1–100,000 characters).' },
  requestId: { type: 'string', minLength: 1, description: 'Optional idempotency key (UUID) for retry-safe starts.' },
  workflow: { type: 'string', minLength: 1, description: 'Workflow name (default quick-task; mutually exclusive with skill).' },
  skill: { type: 'string', minLength: 1, description: 'Discovered runner skill name (mutually exclusive with workflow).' },
  runner: { type: 'string', minLength: 1, description: 'Runner ID override.' },
  model: { type: 'string', minLength: 1, description: 'Model override.' },
  effort: { type: 'string', minLength: 1, description: 'Reasoning effort override.' },
} as const;

const SHARED_SEND_PROPS = {
  id: TASK_ID_PROP,
  text: { type: 'string', minLength: 1, maxLength: TASK_TEXT_MAX_CHARS, description: 'Message or answer text.' },
  resume: { type: 'boolean', description: 'Reopen a closed/settled session with this text (default false).' },
  askSeq: { type: 'integer', minimum: 0, description: 'Pending question sequence number to answer (returns stale_question if no longer open).' },
  model: { type: 'string', minLength: 1, description: 'Model override when reopening with resume: true.' },
  effort: { type: 'string', minLength: 1, description: 'Reasoning effort override when reopening with resume: true.' },
} as const;

const SHARED_LOG_PROPS = {
  id: TASK_ID_PROP,
  since: { type: 'integer', minimum: 0, description: 'Only return events with seq greater than this value (default 0).' },
  maxChars: { type: 'integer', minimum: 1, maximum: MAX_LOG_CHARS, description: 'Keep newest events within this character budget (default 8000).' },
} as const;

const SHARED_DIFF_PROPS = {
  id: TASK_ID_PROP,
  stat: { type: 'boolean', description: 'Return per-file change counts instead of the unified diff patch.' },
  maxChars: { type: 'integer', minimum: 1, maximum: MAX_BOUNDED_CHARS, description: `Max characters for non-stat diff output (default ${DEFAULT_DIFF_MAX_CHARS}).` },
} as const;

const SHARED_RESULT_PROPS = {
  id: TASK_ID_PROP,
  includeDiff: { type: 'boolean', description: 'Include bounded unified diff patch in diff.patch (default false).' },
  maxChars: { type: 'integer', minimum: 1, maximum: TASK_RESULT_DIFF_MAX_CHARS, description: `Max characters for diff.patch when includeDiff is true (default ${TASK_RESULT_DIFF_DEFAULT_MAX_CHARS}).` },
} as const;

const SHARED_LIST_PROPS = {
  status: { type: 'string', description: `Optional status or comma-separated statuses: ${STATUS_LIST}.` },
  limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max tasks to return (1–200, default 20).' },
  all: { type: 'boolean', description: 'Include archived tasks.' },
  full: { type: 'boolean', description: 'Return full contract records instead of slim list rows.' },
} as const;

// ---------------------------------------------------------------------------
// Outside MCP (operator) catalog — consumed by `features/mcp/tools.ts`
// ---------------------------------------------------------------------------

export interface OperatorToolContext {
  origin: string;
  fetch?: FetchFn | undefined;
  heartbeatMs?: number | undefined;
  allowedProject?: string | undefined;
  signal: AbortSignal;
  sendProgress?: ((progress: number, total: number, message: string) => Promise<void>) | undefined;
}

export interface OperatorToolEntry {
  definition: Tool;
  invoke: (rawArgs: unknown, ctx: OperatorToolContext) => Promise<unknown>;
}

function assertAllowedProject(project: string, ctx: OperatorToolContext): void {
  if (ctx.allowedProject !== undefined && (project === 'all' || project !== ctx.allowedProject)) {
    throw new TaskCliError(2, {
      code: 'forbidden',
      error: `bearer token is scoped to project '${ctx.allowedProject}' and cannot access '${project}'`,
    });
  }
}

async function resolveOperatorCockpit(project: string, ctx: OperatorToolContext): Promise<Cockpit> {
  assertAllowedProject(project, ctx);
  return resolveProjectCockpit(ctx.origin, project, { fetch: ctx.fetch, signal: ctx.signal });
}

function operatorIdActionTool(
  name: string,
  description: string,
  run: (cockpit: Cockpit, id: string, signal: AbortSignal) => Promise<Record<string, unknown>>,
): OperatorToolEntry {
  return {
    definition: {
      name,
      description,
      inputSchema: {
        type: 'object',
        required: ['project', 'id'],
        additionalProperties: false,
        properties: { project: PROJECT_PROP, id: TASK_ID_PROP },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskIdInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      return { project: cockpit.projectId, ...(await run(cockpit, args.id, ctx.signal)) };
    },
  };
}

export const OPERATOR_MCP_TOOLS: readonly OperatorToolEntry[] = [
  {
    definition: {
      name: 'project_list',
      description: 'List registered projects on the Squawk cockpit. Call this first to get valid project IDs for task_* tools.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    invoke: async (rawArgs, ctx) => {
      projectListInputSchema.parse(rawArgs ?? {});
      const listed = await listProjects(ctx.origin, { fetch: ctx.fetch, signal: ctx.signal });
      if (ctx.allowedProject === undefined) return listed;
      return { projects: listed.projects.filter((entry) => entry.id === ctx.allowedProject) };
    },
  },
  {
    definition: {
      name: 'task_start',
      description: 'Start a new coding task in a registered project. Retry-safe when passing a stable requestId.',
      inputSchema: {
        type: 'object',
        required: ['project', 'task'],
        additionalProperties: false,
        properties: {
          project: PROJECT_PROP,
          ...SHARED_START_PROPS,
          autonomous: { type: 'boolean', description: 'Run without parking for interactive input.' },
          worktree: { type: 'boolean', description: 'Run in an isolated git worktree (default true).' },
          workspace: { type: 'string', enum: ['owned', 'project'], description: 'Workspace mode: "owned" (isolated git worktree, default) or "project" (repo working tree).' },
          allowWorkers: { type: 'boolean', description: 'Allow the task to spawn Squawk workers.' },
          allowMessaging: { type: 'boolean', description: 'Allow peer-task messaging.' },
          archiveWhenDone: { type: 'boolean', description: 'Archive automatically after Done.' },
          autoMergePr: { type: 'boolean', description: 'Auto-merge the task PR after Done when CI and repo rules pass.' },
        },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskStartInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      const started = await startTask(cockpit, {
        task: args.task,
        requestId: args.requestId,
        workflow: args.workflow,
        skill: args.skill,
        runner: args.runner,
        model: args.model,
        effort: args.effort,
        autonomous: args.autonomous,
        worktree: args.worktree,
        workspace: args.workspace,
        allowWorkers: args.allowWorkers,
        allowMessaging: args.allowMessaging,
        archiveWhenDone: args.archiveWhenDone,
        autoMergePr: args.autoMergePr,
        signal: ctx.signal,
      });
      return formatStartResult(started, cockpit.projectId);
    },
  },
  {
    definition: {
      name: 'task_send',
      description: 'Send human input to steer a live task, answer a pending question, or reopen a settled session with resume: true.',
      inputSchema: {
        type: 'object',
        required: ['project', 'id', 'text'],
        additionalProperties: false,
        properties: { project: PROJECT_PROP, ...SHARED_SEND_PROPS },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskSendInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      const result = await runSend(cockpit, args, ctx.signal);
      return { project: cockpit.projectId, ...result };
    },
  },
  {
    definition: {
      name: 'task_status',
      description: 'Read a task status projection, including attention/attentionLabel, pending question/questionContext, and optional bounded handoff text.',
      inputSchema: {
        type: 'object',
        required: ['project', 'id'],
        additionalProperties: false,
        properties: {
          project: PROJECT_PROP,
          id: TASK_ID_PROP,
          full: { type: 'boolean', description: 'Return the full contract ApiRun record instead of the slim projection.' },
          includeHandoff: { type: 'boolean', description: 'Include bounded handoff markdown text.' },
          maxChars: { type: 'integer', minimum: 1, maximum: MAX_BOUNDED_CHARS, description: `Max characters for handoff text when includeHandoff is true (default ${DEFAULT_HANDOFF_MAX_CHARS}).` },
        },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskStatusInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      const status = await getTaskStatus(cockpit, {
        id: args.id,
        full: args.full,
        includeHandoff: args.includeHandoff,
        maxChars: args.maxChars ?? DEFAULT_HANDOFF_MAX_CHARS,
        signal: ctx.signal,
      });
      return { project: cockpit.projectId, ...status };
    },
  },
  {
    definition: {
      name: 'task_log',
      description: 'Read a bounded snapshot of recent task transcript events after an optional sequence number.',
      inputSchema: {
        type: 'object',
        required: ['project', 'id'],
        additionalProperties: false,
        properties: { project: PROJECT_PROP, ...SHARED_LOG_PROPS },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskLogInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      return { project: cockpit.projectId, ...(await runLog(cockpit, args, ctx.signal)) };
    },
  },
  {
    definition: {
      name: 'task_diff',
      description: 'Read a task change stat summary (stat: true) or bounded unified diff patch.',
      inputSchema: {
        type: 'object',
        required: ['project', 'id'],
        additionalProperties: false,
        properties: { project: PROJECT_PROP, ...SHARED_DIFF_PROPS },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskDiffInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      return { project: cockpit.projectId, ...(await runDiff(cockpit, args, ctx.signal)) };
    },
  },
  {
    definition: {
      name: 'task_result',
      description: 'Read a task result (summary, head SHA, artifacts, and optional bounded diff patch), live or from the stored snapshot after worktree removal.',
      inputSchema: {
        type: 'object',
        required: ['project', 'id'],
        additionalProperties: false,
        properties: { project: PROJECT_PROP, ...SHARED_RESULT_PROPS },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskResultInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      return { project: cockpit.projectId, ...(await runResult(cockpit, args, ctx.signal)) };
    },
  },
  {
    definition: {
      name: 'task_wait',
      description: 'Hold on the server until one or more tasks need attention (default) or settle. Supports mode one/any/all, cancellation, and 15 s progress heartbeats.',
      inputSchema: {
        type: 'object',
        required: ['project', 'ids'],
        additionalProperties: false,
        properties: {
          project: PROJECT_PROP,
          ids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: TASK_WAIT_HTTP_MAX_IDS, description: `1–${TASK_WAIT_HTTP_MAX_IDS} task IDs to wait on.` },
          mode: { type: 'string', enum: ['one', 'any', 'all'], description: 'Return on one task (requires 1 id), when any task matches (default any), or when all tasks match.' },
          for: {
            type: 'array',
            items: { type: 'string', enum: ['attention', 'settled'] },
            minItems: 1,
            maxItems: 2,
            uniqueItems: true,
            description: 'Conditions that end the wait: "attention" (default: needs input or ends) and/or "settled" (terminal status with execution ended).',
          },
          timeoutSeconds: { type: 'integer', minimum: 1, maximum: MAX_OPERATOR_WAIT_TIMEOUT_SECONDS, description: `Max seconds to wait (1–${MAX_OPERATOR_WAIT_TIMEOUT_SECONDS}, default ${DEFAULT_OPERATOR_WAIT_TIMEOUT_SECONDS}).` },
        },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskWaitInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      const mode = args.mode ?? DEFAULT_WAIT_MODE;
      const waitFor = args.for ?? [...DEFAULT_WAIT_FOR];
      const timeoutSeconds = args.timeoutSeconds ?? DEFAULT_OPERATOR_WAIT_TIMEOUT_SECONDS;
      const waited = await waitForTasks(cockpit, {
        ids: args.ids,
        mode,
        for: waitFor,
        timeoutMs: timeoutSeconds * 1_000,
        heartbeatMs: ctx.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
        signal: ctx.signal,
        onHeartbeat: ctx.sendProgress
          ? (elapsedMs: number, entries: readonly WaitEntry[]) => ctx.sendProgress!(
            Math.floor(elapsedMs / 1_000),
            timeoutSeconds,
            `waiting on ${entries.length} task(s): ${entries.map((entry) => `${entry.id}=${entry.status}`).join(', ')}`,
          )
          : undefined,
      });
      return {
        project: cockpit.projectId,
        done: !waited.timedOut,
        for: waited.for,
        mode,
        timedOut: waited.timedOut,
        runs: waited.runs,
      };
    },
  },
  operatorIdActionTool('task_stop', 'Cancel a running or queued task.', (cockpit, id, signal) => stopTask(cockpit, id, signal)),
  {
    definition: {
      name: 'task_remove',
      description: 'Remove a task, deleting its worktree and history (discardWork defaults to true for operators). Returns TaskRemoveResult.',
      inputSchema: {
        type: 'object',
        required: ['project', 'id'],
        additionalProperties: false,
        properties: {
          project: PROJECT_PROP,
          id: TASK_ID_PROP,
          discardWork: { type: 'boolean', description: 'Discard uncommitted changes and unlanded commits (default true for operators).' },
        },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskRemoveInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      const result = await removeTask(cockpit, {
        id: args.id,
        discardWork: args.discardWork ?? true,
        signal: ctx.signal,
      });
      return { project: cockpit.projectId, ...result };
    },
  },
  operatorIdActionTool('task_finish', 'Close a waiting task session as done.', (cockpit, id, signal) => finishTask(cockpit, id, signal)),
  operatorIdActionTool('task_archive', 'Archive a task to hide it from default listings.', (cockpit, id, signal) => archiveTask(cockpit, id, true, signal)),
  {
    definition: {
      name: 'task_list',
      description: 'List tasks newest-first for one project or across all projects (project: "all"). Owned workers are excluded.',
      inputSchema: {
        type: 'object',
        required: ['project'],
        additionalProperties: false,
        properties: {
          project: { type: 'string', minLength: 1, description: 'Registered project ID from project_list, or "all" for all projects.' },
          ...SHARED_LIST_PROPS,
        },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskListInputSchema.parse(rawArgs ?? {});
      assertAllowedProject(args.project, ctx);
      const statuses = parseStatusFilter(args.status);
      const limit = args.limit ?? 20;
      if (args.project === 'all' && ctx.allowedProject === undefined) {
        return listAllProjectsTasks(ctx.origin, {
          statuses,
          limit,
          all: args.all,
          full: args.full,
          fetch: ctx.fetch,
          signal: ctx.signal,
        });
      }
      const cockpit = await resolveProjectCockpit(ctx.origin, args.project, { fetch: ctx.fetch, signal: ctx.signal });
      const listed = await listTasks(cockpit, {
        statuses,
        limit,
        all: args.all,
        full: args.full,
        signal: ctx.signal,
      });
      return { project: cockpit.projectId, total: listed.total, runs: listed.runs };
    },
  },
];

// ---------------------------------------------------------------------------
// Session (task actor) catalog — consumed by `built-in-tools.ts` & `delegation/provision.ts`
// ---------------------------------------------------------------------------

export interface SessionTaskToolOptions {
  /** Override per-request hold window for `task_wait` (defaults to 25 s). */
  holdSeconds?: number | undefined;
  /** Optional custom fetch implementation for loopback session requests. */
  fetch?: FetchFn | undefined;
}

/** True when a session has a task credential and a registered task-spawn gate. */
export function sessionTaskStartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!hasTaskSessionCredential(env)) return false;
  return !taskSpawnGatesSealed() || hasTaskSpawnGate();
}

function sessionCockpitFromHandlers(handlers: SquawkToolHandlers, fetchImpl?: FetchFn): Cockpit {
  return resolveSessionCockpit(handlers.env ?? {}, fetchImpl);
}

interface SessionToolSpec<S extends z.ZodType> {
  name: string;
  label: string;
  description: string;
  trigger: string;
  inputSchema: JsonObject;
  schema: S;
  timeoutMs?: number | undefined;
  maxBodyBytes?: number | undefined;
  enabled?: ((env: NodeJS.ProcessEnv) => boolean) | undefined;
  disabled?: (() => TaskToolErrorPayload) | undefined;
  format?: ((answer: unknown) => AgentToolResult) | undefined;
  run: (cockpit: Cockpit, input: z.output<S>, signal: AbortSignal) => Promise<unknown>;
}

function buildSessionTaskTool<S extends z.ZodType>(
  spec: SessionToolSpec<S>,
  options: SessionTaskToolOptions = {},
): AgentToolDefinition {
  const timeoutMs = spec.timeoutMs ?? TASK_TOOL_DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = spec.maxBodyBytes ?? 16_384;
  const format = spec.format ?? formatSessionTaskAnswer;
  const unavailable = (error?: unknown): TaskToolErrorPayload => (
    error instanceof TaskCliError
      ? toTaskToolErrorPayload(error)
      : { code: 'unavailable', error: TASK_TOOL_UNAVAILABLE_ERROR }
  );
  return {
    name: spec.name,
    label: spec.label,
    description: spec.description,
    trigger: spec.trigger,
    inputSchema: spec.inputSchema,
    enabled: spec.enabled ?? hasTaskSessionCredential,
    disabled: spec.disabled ?? (() => ({ code: 'unauthenticated', error: 'Task tools require a task session credential.' })),
    timeoutMs,
    maxBodyBytes,
    schema: spec.schema,
    invalid: (error) => ({ code: 'invalid_input', error: formatZodError(error) }),
    oversized: () => ({ code: 'invalid_input', error: `The arguments exceed ${Math.floor(maxBodyBytes / 1024)} KiB.` }),
    unavailable,
    format,
    handle: async (handlers, input, signal) => {
      const cockpit = sessionCockpitFromHandlers(handlers, options.fetch);
      return spec.run(cockpit, input as z.output<S>, signal);
    },
    invoke: (input) => invokeRemoteTool(spec.name, input, process.env, {
      timeoutMs,
      unavailable: format(unavailable()),
    }),
  };
}

/** Session `task_start` tool — registered by the same registrar as the task-spawn gate (`delegation/` until S5, `features/workers/` in S5). */
export function createSessionTaskStartTool(options: SessionTaskToolOptions = {}): AgentToolDefinition {
  return buildSessionTaskTool({
    name: 'task_start',
    label: 'Start a task',
    description: 'Start a new supervised task in this project. Retry-safe when passing a stable requestId.',
    trigger: 'load when delegating work to a new supervised worker in its own or a shared worktree.',
    inputSchema: {
      type: 'object',
      required: ['task'],
      additionalProperties: false,
      properties: {
        ...SHARED_START_PROPS,
        workspace: { type: 'string', enum: ['owned', 'shared', 'project'], description: 'Workspace mode: "owned" (isolated worktree), "shared" (parent worktree), or "project" (repo working tree).' },
        baseline: { type: 'string', minLength: 1, maxLength: 256, description: 'Committed baseline ref for an owned workspace (default parent-head).' },
        context: { type: 'string', maxLength: TASK_TEXT_MAX_CHARS, description: 'Optional selected context text passed to the supervised task.' },
      },
    },
    schema: sessionTaskStartInputSchema,
    maxBodyBytes: TASK_TOOL_LARGE_BODY_BYTES,
    enabled: sessionTaskStartEnabled,
    disabled: () => ({ code: 'denied_scope', error: 'Worker scope denied' }),
    run: async (cockpit, args, signal) => {
      const started = await startTask(cockpit, {
        task: args.task,
        requestId: args.requestId,
        workflow: args.workflow,
        skill: args.skill,
        runner: args.runner,
        model: args.model,
        effort: args.effort,
        workspace: args.workspace,
        baseline: args.baseline,
        ...(args.context !== undefined ? { context: { text: args.context } } : {}),
        signal,
      });
      return formatStartResult(started);
    },
  }, options);
}

/** Session `task_*` tools (excluding `task_start`, which is registered with the task-spawn gate). */
export function createSessionTaskTools(options: SessionTaskToolOptions = {}): AgentToolDefinition[] {
  return [
    buildSessionTaskTool({
      name: 'task_wait',
      label: 'Wait on tasks',
      description: 'Hold briefly (up to 25 s) for supervised or peer tasks to match. Returns inline on a match, or parks this task with a waitId and deadline when unmatched; end your turn when parked so Squawk can wake you.',
      trigger: 'load when waiting on supervised workers or peer tasks; holds briefly and parks your turn when unmatched.',
      inputSchema: {
        type: 'object',
        required: ['ids'],
        additionalProperties: false,
        properties: {
          ids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: TASK_WAIT_HTTP_MAX_IDS, description: `1–${TASK_WAIT_HTTP_MAX_IDS} supervised or peer task IDs to wait on (never mixed).` },
          mode: { type: 'string', enum: ['one', 'any', 'all'], description: 'Return on one task (requires 1 id), when any task matches (default any), or when all tasks match.' },
          for: {
            type: 'array',
            items: { type: 'string', enum: ['attention', 'settled', 'message'] },
            minItems: 1,
            maxItems: 3,
            uniqueItems: true,
            description: 'Conditions that end the wait. Defaults to ["settled"] for supervised tasks ("message" is not allowed) and ["message", "settled"] for peers.',
          },
          timeoutSeconds: { type: 'integer', minimum: 1, maximum: MAX_SESSION_WAIT_TIMEOUT_SECONDS, description: `Parked wait deadline in seconds (1–${MAX_SESSION_WAIT_TIMEOUT_SECONDS}, default ${DEFAULT_SESSION_WAIT_TIMEOUT_SECONDS}).` },
        },
      },
      schema: sessionTaskWaitInputSchema,
      timeoutMs: TASK_TOOL_WAIT_TIMEOUT_MS,
      format: formatSessionTaskWaitAnswer,
      run: async (cockpit, args, signal) => {
        const mode = args.mode ?? DEFAULT_WAIT_MODE;
        const timeoutSeconds = args.timeoutSeconds ?? DEFAULT_SESSION_WAIT_TIMEOUT_SECONDS;
        const waited = await waitForTasks(cockpit, {
          ids: args.ids,
          mode,
          ...(args.for !== undefined ? { for: args.for } : {}),
          timeoutMs: timeoutSeconds * 1_000,
          ...(options.holdSeconds !== undefined ? { holdSeconds: options.holdSeconds } : {}),
          signal,
        });
        return {
          done: !waited.timedOut && !waited.parked,
          timedOut: waited.timedOut,
          ...(waited.parked ? {
            parked: true as const,
            ...(waited.waitId !== undefined ? { waitId: waited.waitId } : {}),
            ...(waited.deadline !== undefined ? { deadline: waited.deadline } : {}),
            ...(waited.deduplicated ? { deduplicated: true as const } : {}),
          } : {}),
          for: waited.for,
          mode,
          runs: waited.runs,
        };
      },
    }, options),
    buildSessionTaskTool({
      name: 'task_status',
      label: 'Task status',
      description: 'Read a supervised task status projection, including attention/attentionLabel and any pending question.',
      trigger: 'load when inspecting the current state or pending question of a supervised worker.',
      inputSchema: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: {
          id: TASK_ID_PROP,
          full: { type: 'boolean', description: 'Return the full contract ApiRun record instead of the slim projection.' },
        },
      },
      schema: sessionTaskStatusInputSchema,
      run: (cockpit, args, signal) => getTaskStatus(cockpit, { id: args.id, full: args.full, signal }),
    }, options),
    buildSessionTaskTool({
      name: 'task_log',
      label: 'Task log',
      description: 'Read a bounded snapshot of recent transcript events from a supervised task.',
      trigger: 'load when reading recent transcript events from a supervised worker.',
      inputSchema: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: { ...SHARED_LOG_PROPS },
      },
      schema: sessionTaskLogInputSchema,
      run: runLog,
    }, options),
    buildSessionTaskTool({
      name: 'task_diff',
      label: 'Task diff',
      description: 'Read a supervised task change stat summary (stat: true) or bounded unified diff patch.',
      trigger: 'load when reviewing file changes or patch output from a supervised worker.',
      inputSchema: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: { ...SHARED_DIFF_PROPS },
      },
      schema: sessionTaskDiffInputSchema,
      run: runDiff,
    }, options),
    buildSessionTaskTool({
      name: 'task_result',
      label: 'Task result',
      description: 'Read and acknowledge a supervised task result (summary, head SHA, artifacts, and optional bounded diff patch), live or from the stored snapshot.',
      trigger: 'load when collecting the summary, commits, or artifacts of a supervised worker.',
      inputSchema: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: { ...SHARED_RESULT_PROPS },
      },
      schema: sessionTaskResultInputSchema,
      run: runResult,
    }, options),
    buildSessionTaskTool({
      name: 'task_send',
      label: 'Send to task',
      description: 'Steer a live supervised task, answer its pending question (with askSeq), or reopen a settled/held session with resume: true.',
      trigger: 'load when steering a live supervised worker, answering its question, or reopening a settled one.',
      inputSchema: {
        type: 'object',
        required: ['id', 'text'],
        additionalProperties: false,
        properties: { ...SHARED_SEND_PROPS },
      },
      schema: sessionTaskSendInputSchema,
      maxBodyBytes: TASK_TOOL_LARGE_BODY_BYTES,
      run: runSend,
    }, options),
    buildSessionTaskTool({
      name: 'task_stop',
      label: 'Stop task',
      description: 'Cancel a running or queued supervised task.',
      trigger: 'load when cancelling a running or queued supervised worker.',
      inputSchema: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: { id: TASK_ID_PROP },
      },
      schema: sessionTaskIdInputSchema,
      run: (cockpit, args, signal) => stopTask(cockpit, args.id, signal),
    }, options),
    buildSessionTaskTool({
      name: 'task_remove',
      label: 'Remove task',
      description: 'Remove a supervised task worktree (refusing unlanded work unless discardWork: true) while keeping its retained result. Returns TaskRemoveResult.',
      trigger: 'load when removing a supervised worker worktree after integrating or discarding its changes.',
      inputSchema: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: {
          id: TASK_ID_PROP,
          discardWork: { type: 'boolean', description: 'Discard uncommitted changes and unlanded commits (default false for task actors).' },
        },
      },
      schema: sessionTaskRemoveInputSchema,
      timeoutMs: TASK_TOOL_REMOVE_TIMEOUT_MS,
      run: (cockpit, args, signal) => removeTask(cockpit, {
        id: args.id,
        ...(args.discardWork !== undefined ? { discardWork: args.discardWork } : {}),
        signal,
      }),
    }, options),
    buildSessionTaskTool({
      name: 'task_list',
      label: 'List tasks',
      description: 'List the supervised tasks you own, newest first.',
      trigger: 'load when listing the supervised workers you own.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { ...SHARED_LIST_PROPS },
      },
      schema: sessionTaskListInputSchema,
      run: runList,
    }, options),
  ];
}

export const sessionTaskAgentTools: AgentToolDefinition[] = createSessionTaskTools();
export const sessionTaskStartAgentTool: AgentToolDefinition = createSessionTaskStartTool();
