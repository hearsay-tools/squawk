import { runStatusSchema } from '@open-mercato/cezar-contract/runs';
import {
  TASK_RESULT_DIFF_DEFAULT_MAX_CHARS,
  TASK_RESULT_DIFF_MAX_CHARS,
  taskResultAddressSchema,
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
import { TaskCliError, type Cockpit } from './http.ts';
import {
  DEFAULT_DIFF_MAX_CHARS,
  DEFAULT_HANDOFF_MAX_CHARS,
  getTaskDiff,
  getTaskLog,
  getTaskResult,
  listTasks,
  sendTaskMessage,
  type StartTaskResult,
} from './operations.ts';

/**
 * Shared Zod input schemas, JSON Schema property fragments, error formatters, and common
 * operation wrappers for `task-cli/task-tools.ts` (outside MCP and live session `task_*` tools).
 */

export const TASK_TEXT_MAX_CHARS = 100_000;
export const MAX_BOUNDED_CHARS = 200_000;
export const MAX_LOG_CHARS = 1_000_000;
export const DEFAULT_OPERATOR_WAIT_TIMEOUT_SECONDS = TASK_WAIT_HTTP_DEFAULT_TIMEOUT_SECONDS;
export const MAX_OPERATOR_WAIT_TIMEOUT_SECONDS = TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS;
export const DEFAULT_SESSION_WAIT_TIMEOUT_SECONDS = PEER_WAIT_DEFAULT_SECONDS;
export const MAX_SESSION_WAIT_TIMEOUT_SECONDS = TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS;
export const DEFAULT_HEARTBEAT_MS = 15_000;
export const STATUS_LIST = runStatusSchema.options.join(', ');

export { DEFAULT_HANDOFF_MAX_CHARS, TASK_WAIT_HTTP_MAX_IDS };

const nonEmptyString = z.string().trim().min(1);
const boundedText = z.string()
  .refine((value) => value.trim().length > 0, 'must not be empty')
  .pipe(z.string().max(TASK_TEXT_MAX_CHARS));

export const projectListInputSchema = z.object({}).strict();

const sharedStartFields = {
  task: boundedText,
  requestId: z.string().uuid().optional(),
  workflow: nonEmptyString.optional(),
  skill: nonEmptyString.optional(),
  runner: nonEmptyString.optional(),
  model: nonEmptyString.optional(),
  effort: nonEmptyString.optional(),
};

export const operatorTaskStartInputSchema = z.object({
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

export const sessionTaskStartInputSchema = z.object({
  ...sharedStartFields,
  workspace: z.enum(['owned', 'shared']).optional(),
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

function refineSendResume(args: { model?: string | undefined; effort?: string | undefined; resume?: boolean | undefined; askSeq?: number | undefined }, ctx: z.RefinementCtx): void {
  if ((args.model !== undefined || args.effort !== undefined) && !args.resume) {
    ctx.addIssue({ code: 'custom', message: 'model and effort require resume: true', path: ['resume'] });
  }
  if ((args.model !== undefined || args.effort !== undefined) && args.askSeq !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'model and effort cannot be combined with askSeq', path: ['askSeq'] });
  }
}

export const operatorTaskSendInputSchema = z.object({ project: nonEmptyString, ...sharedSendFields }).strict().superRefine(refineSendResume);
export const sessionTaskSendInputSchema = z.object(sharedSendFields).strict().superRefine(refineSendResume);

export const operatorTaskStatusInputSchema = z.object({
  project: nonEmptyString,
  id: nonEmptyString,
  full: z.boolean().optional(),
  includeHandoff: z.boolean().optional(),
  includeBrief: z.boolean().optional(),
  maxChars: z.number().int().min(1).max(MAX_BOUNDED_CHARS).optional(),
}).strict();

export const sessionTaskStatusInputSchema = z.object({
  id: nonEmptyString,
  full: z.boolean().optional(),
  includeBrief: z.boolean().optional(),
}).strict();

const sharedLogFields = {
  id: nonEmptyString,
  since: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(1).max(MAX_LOG_CHARS).optional(),
};
export const operatorTaskLogInputSchema = z.object({ project: nonEmptyString, ...sharedLogFields }).strict();
export const sessionTaskLogInputSchema = z.object(sharedLogFields).strict();

const sharedDiffFields = {
  id: nonEmptyString,
  stat: z.boolean().optional(),
  maxChars: z.number().int().min(1).max(MAX_BOUNDED_CHARS).optional(),
};
export const operatorTaskDiffInputSchema = z.object({ project: nonEmptyString, ...sharedDiffFields }).strict();
export const sessionTaskDiffInputSchema = z.object(sharedDiffFields).strict();

const sharedResultFields = {
  id: taskResultAddressSchema,
  includeDiff: z.boolean().optional(),
  maxChars: z.number().int().min(1).max(TASK_RESULT_DIFF_MAX_CHARS).optional(),
};
export const operatorTaskResultInputSchema = z.object({ project: nonEmptyString, ...sharedResultFields }).strict();
export const sessionTaskResultInputSchema = z.object(sharedResultFields).strict();

function refineWaitRequest(
  args: { ids: readonly string[]; mode?: string | undefined; for?: readonly string[] | undefined },
  ctx: z.RefinementCtx,
): void {
  if (new Set(args.ids).size !== args.ids.length) {
    ctx.addIssue({ code: 'custom', message: 'ids must be unique', path: ['ids'] });
  }
  if (args.mode === 'one' && args.ids.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
  }
  if (args.for && new Set(args.for).size !== args.for.length) {
    ctx.addIssue({ code: 'custom', message: 'for entries must be unique', path: ['for'] });
  }
}

export const operatorTaskWaitInputSchema = z.object({
  project: nonEmptyString,
  ids: z.array(nonEmptyString).min(1).max(TASK_WAIT_HTTP_MAX_IDS),
  mode: taskWaitHttpModeSchema.optional(),
  for: z.array(z.enum(['attention', 'settled'])).min(1).max(2).optional(),
  timeoutSeconds: z.number().int().min(1).max(MAX_OPERATOR_WAIT_TIMEOUT_SECONDS).optional(),
}).strict().superRefine(refineWaitRequest);

export const sessionTaskWaitInputSchema = z.object({
  ids: z.array(nonEmptyString).min(1).max(TASK_WAIT_HTTP_MAX_IDS),
  mode: taskWaitHttpModeSchema.optional(),
  for: z.array(taskWaitHttpForSchema).min(1).max(3).optional(),
  timeoutSeconds: z.number().int().min(1).max(MAX_SESSION_WAIT_TIMEOUT_SECONDS).optional(),
}).strict().superRefine(refineWaitRequest);

export const operatorTaskIdInputSchema = z.object({ project: nonEmptyString, id: nonEmptyString }).strict();
export const sessionTaskIdInputSchema = z.object({ id: nonEmptyString }).strict();

const sharedRemoveFields = {
  id: nonEmptyString,
  discardWork: z.boolean().optional(),
};
export const operatorTaskRemoveInputSchema = z.object({ project: nonEmptyString, ...sharedRemoveFields }).strict();
export const sessionTaskRemoveInputSchema = z.object(sharedRemoveFields).strict();

const sharedListFields = {
  status: z.union([z.string(), z.array(runStatusSchema)]).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  all: z.boolean().optional(),
  full: z.boolean().optional(),
};
export const operatorTaskListInputSchema = z.object({ project: nonEmptyString, ...sharedListFields }).strict();
export const sessionTaskListInputSchema = z.object(sharedListFields).strict();

export function parseStatusFilter(value: string | readonly string[] | undefined): Set<string> | undefined {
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

export function isTaskToolErrorPayload(value: unknown): value is TaskToolErrorPayload {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof (value as Record<string, unknown>).code === 'string'
    && typeof (value as Record<string, unknown>).error === 'string'
    && !('id' in value)
    && !('taskId' in value),
  );
}

export function sharedStartOptions(args: Pick<z.output<typeof sessionTaskStartInputSchema>, 'task' | 'requestId' | 'workflow' | 'skill' | 'runner' | 'model' | 'effort'> & { workspace?: 'owned' | 'shared' | 'project' | undefined }) {
  return {
    task: args.task,
    requestId: args.requestId,
    workflow: args.workflow,
    skill: args.skill,
    runner: args.runner,
    model: args.model,
    effort: args.effort,
    workspace: args.workspace,
  };
}

export function formatStartResult(started: StartTaskResult, project?: string) {
  return {
    id: started.id,
    squawkCode: started.squawkCode,
    ...(project !== undefined ? { project } : {}),
    status: started.status,
    created: started.created,
    requestId: started.requestId,
    ...(started.branch !== undefined ? { branch: started.branch } : {}),
    url: started.url,
    ...(started.warning !== undefined ? { warning: started.warning } : {}),
  };
}

export async function runSend(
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

export async function runLog(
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

export async function runDiff(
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

export async function runResult(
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

export async function runList(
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

export const PROJECT_PROP = { type: 'string', minLength: 1, description: 'Registered project ID from project_list (required; no default project).' } as const;
export const TASK_ID_PROP = { type: 'string', minLength: 1, description: 'Task run UUID or Squawk code (0814, @0814, 3529.2.1).' } as const;
export const INCLUDE_BRIEF_PROP = { type: 'boolean', description: 'Include the task brief as Markdown: its report, what changed since, and what Squawk knows about it.' } as const;

export const SHARED_START_PROPS = {
  task: { type: 'string', minLength: 1, maxLength: TASK_TEXT_MAX_CHARS, description: 'Task prompt text (1–100,000 characters).' },
  requestId: { type: 'string', format: 'uuid', description: 'Optional idempotency key (UUID) for retry-safe starts.' },
  workflow: { type: 'string', minLength: 1, description: 'Workflow name (default quick-task; mutually exclusive with skill).' },
  skill: { type: 'string', minLength: 1, description: 'Discovered runner skill name (mutually exclusive with workflow).' },
  runner: { type: 'string', minLength: 1, description: 'Runner ID override.' },
  model: { type: 'string', minLength: 1, description: 'Model override.' },
  effort: { type: 'string', minLength: 1, description: 'Reasoning effort override.' },
} as const;

export const SHARED_SEND_PROPS = {
  id: TASK_ID_PROP,
  text: { type: 'string', minLength: 1, maxLength: TASK_TEXT_MAX_CHARS, description: 'Message or answer text.' },
  resume: { type: 'boolean', description: 'Reopen a closed/settled session with this text (default false).' },
  askSeq: { type: 'integer', minimum: 0, description: 'Pending question sequence number to answer (returns stale_question if no longer open).' },
  model: { type: 'string', minLength: 1, description: 'Model override when reopening with resume: true.' },
  effort: { type: 'string', minLength: 1, description: 'Reasoning effort override when reopening with resume: true.' },
} as const;

export const SHARED_LOG_PROPS = {
  id: TASK_ID_PROP,
  since: { type: 'integer', minimum: 0, description: 'Only return events with seq greater than this value (default 0).' },
  maxChars: { type: 'integer', minimum: 1, maximum: MAX_LOG_CHARS, description: 'Keep newest events within this character budget (default 8000).' },
} as const;

export const SHARED_DIFF_PROPS = {
  id: TASK_ID_PROP,
  stat: { type: 'boolean', description: 'Return per-file change counts instead of the unified diff patch.' },
  maxChars: { type: 'integer', minimum: 1, maximum: MAX_BOUNDED_CHARS, description: `Max characters for non-stat diff output (default ${DEFAULT_DIFF_MAX_CHARS}).` },
} as const;

export const SHARED_RESULT_PROPS = {
  id: TASK_ID_PROP,
  includeDiff: { type: 'boolean', description: 'Include bounded unified diff patch in diff.patch (default false).' },
  maxChars: { type: 'integer', minimum: 1, maximum: TASK_RESULT_DIFF_MAX_CHARS, description: `Max characters for diff.patch when includeDiff is true (default ${TASK_RESULT_DIFF_DEFAULT_MAX_CHARS}).` },
} as const;

export const SHARED_LIST_PROPS = {
  status: { type: 'string', description: `Optional status or comma-separated statuses: ${STATUS_LIST}.` },
  limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max tasks to return (1–200, default 20).' },
  all: { type: 'boolean', description: 'Include archived tasks.' },
  full: { type: 'boolean', description: 'Return full contract records instead of slim list rows.' },
} as const;
