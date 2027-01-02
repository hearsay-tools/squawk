import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import {
  addressedHistoryReadRequestSchema,
  addressedHistorySearchRequestSchema,
  taskHistoryPageSchema,
  taskHistorySearchResultSchema,
} from '@open-mercato/cezar-contract/task-history';
import { invokeRemoteTool } from '../ci-wait/client.ts';
import type { SquawkToolHandlers } from '../ci-wait/controller.ts';
import { SESSION_TASK_AGENT_TOOL_ORDER, type AgentToolDefinition, type AgentToolResult, type JsonObject } from '../ci-wait/tool-registry.ts';
import { hasTaskSpawnGate, taskSpawnGatesSealed } from '../core/task-spawn-registry.ts';
import {
  hasTaskSessionCredential,
  resolveSessionCockpit,
  TaskCliError,
  type Cockpit,
  type FetchFn,
} from './http.ts';
import { HISTORY_READ_HELP, HISTORY_READ_PROPS, HISTORY_SEARCH_HELP, HISTORY_SEARCH_PROPS, historyInputSchema } from './history-tools.ts';
import {
  archiveTask,
  finishTask,
  getTaskConversation,
  getTaskStatus,
  listAllProjectsTasks,
  listProjects,
  listTasks,
  removeTask,
  resolveProjectCockpit,
  startTask,
  stopTask,
  waitForTasks,
} from './operations.ts';
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_OPERATOR_WAIT_TIMEOUT_SECONDS,
  DEFAULT_SESSION_WAIT_TIMEOUT_SECONDS,
  formatStartResult,
  formatZodError,
  isTaskToolErrorPayload,
  MAX_OPERATOR_WAIT_TIMEOUT_SECONDS,
  MAX_SESSION_WAIT_TIMEOUT_SECONDS,
  operatorTaskDiffInputSchema,
  operatorTaskIdInputSchema,
  operatorTaskListInputSchema,
  operatorTaskLogInputSchema,
  operatorTaskRemoveInputSchema,
  operatorTaskResultInputSchema,
  operatorTaskSendInputSchema,
  operatorTaskStartInputSchema,
  operatorTaskStatusInputSchema,
  operatorTaskWaitInputSchema,
  parseStatusFilter,
  PROJECT_PROP,
  projectListInputSchema,
  runDiff,
  runList,
  runLog,
  runResult,
  runSend,
  sessionTaskDiffInputSchema,
  sessionTaskIdInputSchema,
  sessionTaskListInputSchema,
  sessionTaskRemoveInputSchema,
  sessionTaskResultInputSchema,
  sessionTaskSendInputSchema,
  sessionTaskStartInputSchema,
  sessionTaskStatusInputSchema,
  sessionTaskWaitInputSchema,
  SHARED_DIFF_PROPS,
  SHARED_LIST_PROPS,
  SHARED_LOG_PROPS,
  SHARED_RESULT_PROPS,
  SHARED_SEND_PROPS,
  SHARED_START_PROPS,
  sharedStartOptions,
  INCLUDE_BRIEF_PROP,
  TASK_ID_PROP,
  TASK_TEXT_MAX_CHARS,
  TASK_WAIT_HTTP_MAX_IDS,
  toTaskToolErrorPayload,
  type TaskToolErrorPayload,
} from './task-tools-schemas.ts';
import {
  DEFAULT_WAIT_FOR,
  DEFAULT_WAIT_MODE,
  parkedWaitFields,
  TASK_WAIT_PARKED_MESSAGE,
  type WaitEntry,
} from './watch.ts';

export { formatMcpToolError, formatZodError, toTaskToolErrorPayload, type TaskToolErrorPayload } from './task-tools-schemas.ts';

/**
 * Shared `task_*` MCP tool catalog for both outside MCP clients (`features/mcp/tools.ts`,
 * operator actor with explicit `project`) and live Squawk agent sessions (`CiToolController`,
 * task actor bound from the session credential; spec 2026-12-03-task-actors Decision 3.1 & 3.2).
 */

export const TASK_TOOL_WAIT_TIMEOUT_MS = 35_000;
export const TASK_TOOL_REMOVE_TIMEOUT_MS = 45_000;
export const TASK_TOOL_DEFAULT_TIMEOUT_MS = 30_000;
export const TASK_TOOL_LARGE_BODY_BYTES = 1_048_576;
const SESSION_LIST_MAX_RESPONSE_BYTES = 3_500_000;

function boundSessionListResult(listed: { total: number; runs: unknown[] }): { total: number; runs: unknown[]; truncated?: true } {
  if (Buffer.byteLength(JSON.stringify(formatSessionTaskAnswer(listed)), 'utf8') <= SESSION_LIST_MAX_RESPONSE_BYTES) {
    return listed;
  }
  const kept: unknown[] = [];
  for (const run of listed.runs) {
    const candidate = { total: listed.total, runs: [...kept, run], truncated: true as const };
    if (Buffer.byteLength(JSON.stringify(formatSessionTaskAnswer(candidate)), 'utf8') > SESSION_LIST_MAX_RESPONSE_BYTES) break;
    kept.push(run);
  }
  return { total: listed.total, runs: kept, truncated: true };
}

const TASK_WAIT_DEDUP_MESSAGE = 'Existing wait retained. End your turn now; Squawk will wake you when it resolves or its deadline passes.';
const TASK_TOOL_UNAVAILABLE_ERROR = 'Task tool unavailable: the owning session is closed or the session controller could not be reached.';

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

// ---------------------------------------------------------------------------
// Outside MCP (operator) catalog — consumed by `features/mcp/tools.ts`
// ---------------------------------------------------------------------------

export interface OperatorToolContext {
  origin: string;
  fetch?: FetchFn | undefined;
  heartbeatMs?: number | undefined;
  /** Optional per-request hold cap (seconds, <= 25) for `task_wait`; primarily for fast tests. */
  holdSeconds?: number | undefined;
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
        ...sharedStartOptions(args),
        autonomous: args.autonomous,
        worktree: args.worktree,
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
      description: 'Read a task status projection, including attention/attentionLabel, pending question/questionContext, and the optional brief.',
      inputSchema: {
        type: 'object',
        required: ['project', 'id'],
        additionalProperties: false,
        properties: {
          project: PROJECT_PROP,
          id: TASK_ID_PROP,
          full: { type: 'boolean', description: 'Return the full contract ApiRun record instead of the slim projection.' },
          includeBrief: INCLUDE_BRIEF_PROP,
        },
      },
    },
    invoke: async (rawArgs, ctx) => {
      const args = operatorTaskStatusInputSchema.parse(rawArgs ?? {});
      const cockpit = await resolveOperatorCockpit(args.project, ctx);
      const status = await getTaskStatus(cockpit, {
        id: args.id,
        full: args.full,
        includeBrief: args.includeBrief,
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
      description: 'Hold briefly on the server (up to 25 s) until one or more tasks need attention (default) or settle; returns `{ done: false, timedOut: true }` when unmatched (call again). Supports mode one/any/all, cancellation, and progress heartbeats.',
      inputSchema: {
        type: 'object',
        required: ['project', 'ids'],
        additionalProperties: false,
        properties: {
          project: PROJECT_PROP,
          ids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: TASK_WAIT_HTTP_MAX_IDS, description: `1–${TASK_WAIT_HTTP_MAX_IDS} task UUIDs or Squawk codes to wait on.` },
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
        singleHold: true,
        ...(ctx.holdSeconds !== undefined ? { holdSeconds: ctx.holdSeconds } : {}),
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
        workspace: { type: 'string', enum: ['owned', 'shared'], description: 'Workspace mode: "owned" (isolated worktree) or "shared" (parent worktree).' },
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
        ...sharedStartOptions(args),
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
      description: 'Hold briefly (up to 25 s) for supervised or peer tasks to match. Returns inline on a match, or parks this task with a waitId and deadline when unmatched; end your turn when parked so Squawk can wake you. Supervised waits and empty peer-wait deadlines (timeout with no match) cost 0 automatic wakes; substantive peer outcomes and timers cost 1 wake each (prefer a long task_wait up to 7,200 s over timers). An unchanged repeat names the retained wait. A changed timeoutSeconds is refused ("Deadline change refused") and keeps the active wait with its original deadline; do not cancel it as a duplicate.',
      trigger: 'load when waiting on supervised workers or peer tasks; holds briefly and parks your turn when unmatched.',
      inputSchema: {
        type: 'object',
        required: ['ids'],
        additionalProperties: false,
        properties: {
          ids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: TASK_WAIT_HTTP_MAX_IDS, description: `1–${TASK_WAIT_HTTP_MAX_IDS} supervised or peer task UUIDs or Squawk codes to wait on (never mixed).` },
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
          singleHold: true,
          signal,
        });
        return {
          done: !waited.timedOut && !waited.parked,
          timedOut: waited.timedOut,
          ...parkedWaitFields(waited),
          for: waited.for,
          mode,
          runs: waited.runs,
        };
      },
    }, options),
    buildSessionTaskTool({
      name: 'task_status',
      label: 'Task status',
      description: 'Read a supervised task status projection, including attention/attentionLabel and any pending question. With includeBrief, also its brief; for your own task, only the brief.',
      trigger: 'load when inspecting the current state, brief or pending question of a supervised worker.',
      inputSchema: {
        type: 'object',
        required: ['id'],
        additionalProperties: false,
        properties: {
          id: TASK_ID_PROP,
          full: { type: 'boolean', description: 'Return the full contract ApiRun record instead of the slim projection.' },
          includeBrief: INCLUDE_BRIEF_PROP,
        },
      },
      schema: sessionTaskStatusInputSchema,
      run: (cockpit, args, signal) => getTaskStatus(cockpit, { id: args.id, full: args.full, includeBrief: args.includeBrief, signal }),
    }, options),
    buildSessionTaskTool({
      name: 'task_history_search',
      label: 'Search task history',
      description: `Find text in the whole conversation of a task you supervise. ${HISTORY_SEARCH_HELP}`,
      trigger: 'load when looking for what was said or done earlier in the conversation of a supervised worker.',
      inputSchema: historyInputSchema(HISTORY_SEARCH_PROPS, ['query'], TASK_ID_PROP),
      schema: addressedHistorySearchRequestSchema,
      run: (cockpit, { id, ...input }, signal) => getTaskConversation(cockpit, id, '/conversation/search', input, taskHistorySearchResultSchema, signal),
    }, options),
    buildSessionTaskTool({
      name: 'task_history_read',
      label: 'Read task history',
      description: `Read the conversation of a task you supervise. ${HISTORY_READ_HELP}`,
      trigger: 'load when reading the conversation or the recent work of a supervised worker.',
      inputSchema: historyInputSchema(HISTORY_READ_PROPS, [], TASK_ID_PROP),
      schema: addressedHistoryReadRequestSchema,
      run: (cockpit, { id, ...input }, signal) => getTaskConversation(cockpit, id, '/conversation', input, taskHistoryPageSchema, signal),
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
      run: async (cockpit, args, signal) => boundSessionListResult(await runList(cockpit, args, signal)),
    }, options),
  ];
}

export const sessionTaskAgentTools: AgentToolDefinition[] = createSessionTaskTools();
for (const tool of sessionTaskAgentTools) tool.order = SESSION_TASK_AGENT_TOOL_ORDER;
export const sessionTaskStartAgentTool: AgentToolDefinition = createSessionTaskStartTool();
