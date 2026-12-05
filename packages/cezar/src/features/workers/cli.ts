import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import {
  delegationErrorResponseSchema,
  sharedSpawnRefusal,
  workerAnswerRequestSchema,
  workerCancelWaitRequestSchema,
  workerDestroyRequestSchema,
  workerDestroyResultSchema,
  workerParamsSchema,
  workerSpawnRequestSchema,
  workerSteerRequestSchema,
  workerSummaryRequestSchema,
  workerWaitRequestSchema,
} from '@open-mercato/cezar-contract/delegation';
import { apiRunSchema, taskRemoveResultSchema } from '@open-mercato/cezar-contract/runs';
import { taskResultAcknowledgeResponseSchema, taskSummaryPageSchema } from '@open-mercato/cezar-contract/task-result';
import { taskWaitHttpResponseSchema } from '@open-mercato/cezar-contract/task-wait';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { productEnv } from '../../core/product-env.ts';
import { runnerFieldIssues } from '../../core/runner-fields.ts';
import { knownRunnerIds } from '../../core/runner-registry.ts';
import { boundedJson, boundedText, sessionBearerToken, sessionEndpoint } from '../../core/session-http.ts';
import { gitSync } from '../../git-command.ts';
import { commandText } from '../../home/command.ts';
import { productIdentity } from '../../home/identity.ts';
import { runnerFlag, skillFlagIssue, skillTaskSteps } from '../../workflows/types.ts';
import { readBoundedContextFile } from './context.ts';

const WORKER_USAGE = {
  operations: [
    { name: 'resume', positionals: 2, optional: ['--id', '--timeout-seconds', '--model', '--effort'] },
    { name: 'spawn', positionals: 1, required: ['--request-id'], optional: ['--baseline', '--workspace', '--workflow', '--skill', '--runner', '--backend', '--model', '--effort', '--context', '--context-file', '--attach'] },
    { name: 'list', positionals: 0 },
    { name: 'inspect', positionals: 1 },
    { name: 'steer', positionals: 2 },
    { name: 'answer', positionals: 2, required: ['--ask'] },
    { name: 'stop', positionals: 1 },
    { name: 'destroy', positionals: 1, optional: ['--discard-work'] },
    { name: 'diff', positionals: 1 },
    { name: 'collect', positionals: 1 },
    { name: 'summary', positionals: 1, optional: ['--offset', '--limit'] },
    { name: 'wait', positionals: 1, optional: ['--mode', '--timeout-seconds'] },
    { name: 'cancel-wait', positionals: 1 },
  ],
};

/** The verbs `hsq worker` accepts; skills and docs are checked against it. */
export const WORKER_OPERATIONS: readonly string[] = [...new Set(WORKER_USAGE.operations.map(entry => entry.name))];

const WORKER_HELP: Record<string, { args: string; description: string }> = {
  resume: { args: '<worker-id> "<instruction>" [--id <UUID>] [--model <model>] [--effort <level>]', description: 'Resume a settled or held owned worker through POST /runs/:id/continue. Optional --model and --effort override model/effort on the worker\'s existing runner.' },
  spawn: { args: '"<task>" --request-id <UUID> [--baseline <ref> | --workspace shared]', description: 'Create an owned worker through POST /runs: in its own worktree from a committed baseline, or in your worktree with --workspace shared. A worker may start one shared worker at a time, and no flag is needed.' },
  list: { args: '', description: 'List your owned workers, execution revisions and remaining cleanup resources.' },
  inspect: { args: '<worker-id>', description: 'Show worker state and workspace metadata.' },
  steer: { args: '<worker-id> "<text>"', description: 'Send instructions to a running worker.' },
  answer: { args: '<worker-id> "<answer>" --ask <askSeq>', description: 'Answer a supervised task\'s pending question.' },
  stop: { args: '<worker-id>', description: 'Stop a worker.' },
  destroy: { args: '<worker-id> [--discard-work]', description: 'Remove owned worker resources after collecting results. Refuses, naming them, to delete uncommitted changes or unlanded commits.' },
  diff: { args: '<worker-id>', description: 'Show the bounded worker diff.' },
  collect: { args: '<worker-id>', description: 'Collect and acknowledge the latest worker result through POST /runs/:id/result/acknowledge; does not merge changes. When summary.truncated is true, summary.fullCommand names worker summary to read the full final message by line range.' },
  summary: { args: '<worker-id> [--offset <line>] [--limit <lines>]', description: 'Read a line range of the worker\'s full final message (returns text, lineCount, totalLines, offset and nextOffset when more lines remain).' },
  wait: { args: '<worker-id>... [--mode one|any|all] [--timeout-seconds <1-7200>]', description: 'Wait on owned workers through POST /runs/wait. Several waits can be open at once; messages wake you and close no wait.' },
  'cancel-wait': { args: '<wait-id>', description: 'Stops one wait by its id; never cancels requests or workers.' },
};

const workerFlagHelp = (): Record<string, string> => ({
  '--baseline': '<ref>                 Committed ref or parent-head; excludes dirty edits.',
  '--workspace': '<isolated|shared>    Default: your grant\'s first kind (task: isolated/owned; worker: shared).',
  '--request-id': '<UUID>              Spawn retry ID (clientRequestId).',
  '--runner': `<name>                  ${knownRunnerIds().join(' | ')}.`,
  '--backend': '<name>                 Alias of --runner.',
  '--model': '<model>                  Model override.',
  '--effort': '<level>                 low | medium | high | xhigh | max | auto.',
  '--workflow': '<name>                Catalog workflow to run; default quick-task.',
  '--skill': '<name>                   Run one discovered skill as the worker task; not with --workflow.',
  '--context': '<text>                 Selected context; mutually exclusive with --context-file.',
  '--context-file': '<path>            UTF-8 context file; mutually exclusive with --context.',
  '--attach': '<path>                  Copy a git-ignored file from your worktree into the worker worktree; repeatable.',
  '--mode': '<one|any|all>             Wait mode (default any; one for a single target).',
  '--timeout-seconds': '<1-7200>       Wait deadline in seconds (default 600).',
  '--offset': '<line>                  First line to read, counted from 1 (default 1).',
  '--limit': '<lines>                  Most lines to read, 1-5000 (default 500).',
  '--id': '<UUID>                      Optional idempotency label accepted on resume.',
  '--ask': '<askSeq>                  Pending question sequence number from the supervisor notice.',
  '--discard-work': '                   Delete uncommitted changes and unlanded commits on destroy.',
});

function workerHelp(operation?: string): string {
  const operations = WORKER_USAGE.operations.filter(entry => operation === undefined || entry.name === operation);
  const names = [...new Set(operations.map(entry => entry.name))];
  const flags = [...new Set(operations.flatMap(entry => [...(entry.required ?? []), ...(entry.optional ?? [])]))];
  return [
    `${productIdentity().displayName} worker — manage owned coding workers`, '', 'Usage:',
    ...names.flatMap(name => {
      const help = WORKER_HELP[name]!;
      return [commandText(`  cez worker ${name} ${help.args}`), `    ${help.description}`];
    }), '', 'Options:',
    ...flags.map(flag => `  ${flag} ${workerFlagHelp()[flag]}`),
    '  -h, --help                       Show help without a session.', '',
    commandText('Use cez worker <operation> --help for operation help.'),
    'Commands require an active Squawk session credential and return JSON.',
  ].join('\n');
}

class WorkerCliError extends Error {}

const CLI_FLAG: Record<string, string> = {
  requestId: '--request-id', baseline: '--baseline', workspace: '--workspace', backend: '--runner', model: '--model', effort: '--effort', workflow: '--workflow', skill: '--skill',
  timeoutSeconds: '--timeout-seconds', offset: '--offset', limit: '--limit', mode: '--mode', id: '--id', context: '--context', askSeq: '--ask',
  workerIds: 'worker-id', workerId: 'worker-id', waitId: 'wait-id', task: 'task', text: 'text',
};
const ZOD_DEFAULT_MESSAGE = 'Invalid input';

function attachIssue(error: z.ZodError, operation: string, typed: string[]): string | undefined {
  const first = error.issues[0];
  if (first?.path[0] !== 'context' || first.path[1] !== 'artifacts') return undefined;
  if (first.code === 'custom' && first.message !== ZOD_DEFAULT_MESSAGE) return first.message;
  const value = typeof first.path[2] === 'number' ? typed[first.path[2]] : undefined;
  return value === undefined ? `${operation} has invalid --attach` : `${operation} has invalid --attach: ${value}`;
}

async function attachPaths(values: string[]): Promise<string[]> {
  if (values.length === 0) return [];
  const cwd = process.cwd();
  let top: string;
  try { top = await realpath(gitSync(['rev-parse', '--show-toplevel'], { cwd, timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()); }
  catch { throw new WorkerCliError('spawn --attach needs a git worktree; run it from your worktree'); }
  const root = await realpath(cwd);
  const paths: string[] = [];
  for (const value of values) {
    const abs = resolve(root, value);
    const info = await lstat(abs).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new WorkerCliError(`spawn --attach path not found: ${value}`);
      throw new WorkerCliError(`spawn --attach path cannot be read: ${value}`);
    });
    if (!info.isFile()) throw new WorkerCliError(`spawn --attach path is not a regular file: ${value}`);
    const rel = relative(top, abs);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new WorkerCliError(`spawn --attach path is outside your worktree: ${value}`);
    paths.push(rel.split(sep).join('/'));
  }
  return paths;
}

function cliName(path: PropertyKey[], argv: string[]): string {
  if (path[0] === 'backend' && !argv.some(arg => arg === '--runner' || arg.startsWith('--runner='))) return '--backend';
  return CLI_FLAG[String(path[0] ?? '')] ?? String(path[0] ?? 'argument');
}

function expectCount(operation: string, positionals: string[], count: number): void {
  if (positionals.length === count) return;
  throw new WorkerCliError(positionals.length > count ? `${operation} has extra argument` : `${operation} is missing a positional`);
}

function formatWorkerCliError(error: unknown, argv: string[]): string {
  const argv0 = argv[0];
  if (error instanceof WorkerCliError) return error.message;
  if (error instanceof z.ZodError) {
    const operation = argv0 ?? 'worker';
    const missing = error.issues.filter(issue => issue.code === 'invalid_type' && issue.message.includes('undefined'));
    if (missing.length) return `${operation} is missing ${missing.map(issue => cliName(issue.path, argv)).join(' and ')}`;
    const first = error.issues[0];
    if (first?.path[0] === 'timeoutSeconds') return `${operation} --timeout-seconds must be an integer between 1 and 7200`;
    return first ? `${operation} has invalid ${cliName(first.path, argv)}` : 'Invalid worker command arguments';
  }
  if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const unknown = error.message.match(/Unknown option ['"]([^'"]+)['"]/);
    return `${argv0 ?? 'worker'} has extra argument ${unknown?.[1] ?? 'flag'}`;
  }
  return 'Invalid worker command arguments';
}

type CliValues = Record<string, string | boolean | string[] | undefined>;
const stringFlag = { type: 'string' } as const;
const repeatedFlag = { type: 'string', multiple: true } as const;

const COMMAND_OPTIONS: Record<string, NonNullable<Parameters<typeof parseArgs>[0]>['options']> = {
  spawn: { baseline: stringFlag, workspace: stringFlag, 'request-id': stringFlag, workflow: stringFlag, skill: stringFlag, runner: stringFlag, backend: stringFlag, model: stringFlag, effort: stringFlag, context: stringFlag, 'context-file': stringFlag, attach: repeatedFlag },
  resume: { id: stringFlag, 'timeout-seconds': stringFlag, model: stringFlag, effort: stringFlag },
  wait: { 'timeout-seconds': stringFlag, mode: stringFlag },
  summary: { offset: stringFlag, limit: stringFlag },
  destroy: { 'discard-work': { type: 'boolean' } },
  answer: { ask: stringFlag },
  list: {}, inspect: {}, steer: {}, stop: {}, diff: {}, collect: {}, 'cancel-wait': {},
};

function cliInteger(operation: string, flag: string, value: CliValues[string]): number | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new WorkerCliError(flag === 'timeout-seconds' ? `${operation} --${flag} must be an integer between 1 and 7200` : `${operation} has invalid --${flag}`);
  }
  return Number(value);
}

function optionArguments(argv: string[]): string[] {
  const end = argv.indexOf('--');
  return argv.slice(1, end < 0 ? undefined : end);
}

function usageFailure(error: string): number {
  console.log(JSON.stringify({ code: 'invalid_input', error }));
  return 64;
}

type ApiSpec = {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body?: unknown;
  textResponse?: boolean;
  uncertain?: { requestId: string } | { workerId: string };
  transform(data: unknown, status: number): { output: unknown; exitCode: number };
};

async function buildSpawnContext(values: CliValues): Promise<{
  typed: string[];
  context: { text?: string; artifacts?: Array<{ kind: 'parent-file'; path: string }> } | undefined;
}> {
  if (values.context !== undefined && values['context-file'] !== undefined) {
    throw new WorkerCliError('spawn has extra argument --context-file');
  }
  const text = values['context-file'] === undefined
    ? (values.context as string | undefined)
    : new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedContextFile(String(values['context-file']), 400_000));
  const typed = (values.attach as string[] | undefined) ?? [];
  const refusal = sharedSpawnRefusal({
    workspace: values.workspace as string | undefined,
    baseline: values.baseline as string | undefined,
    context: { artifacts: typed.map(() => ({ kind: 'parent-file' })) },
  });
  if (refusal) throw new WorkerCliError(`spawn refused: ${refusal}`);
  const attached = await attachPaths(typed);
  const context = text === undefined && !attached.length
    ? undefined
    : {
        ...(text === undefined ? {} : { text }),
        ...(attached.length ? { artifacts: attached.map(path => ({ kind: 'parent-file' as const, path })) } : {}),
      };
  return { typed, context };
}

function buildSpawnBody(req: z.infer<typeof workerSpawnRequestSchema>): Record<string, unknown> {
  const workspace = req.workspace === 'isolated' ? 'owned' : req.workspace;
  const optional = {
    ...(req.workflow ? { workflow: req.workflow } : req.skill ? { steps: skillTaskSteps(req.skill) } : { workflow: 'quick-task' }),
    ...(req.backend ? { runner: req.backend } : {}),
    ...(req.model ? { model: req.model } : {}),
    ...(req.effort ? { effort: req.effort } : {}),
    ...(workspace ? { workspace } : {}),
    ...(req.baseline ? { baseline: req.baseline } : {}),
    ...(req.context ? { context: req.context } : {}),
  };
  return { task: req.task, ...optional, clientRequestId: req.requestId };
}

async function buildSpawnSpec(values: CliValues, positionals: string[], argv: string[]): Promise<ApiSpec> {
  expectCount('spawn', positionals, 1);
  const skillIssue = skillFlagIssue({ skill: values.skill as string | undefined, workflow: values.workflow as string | undefined });
  if (skillIssue) throw new WorkerCliError(skillIssue);
  const { runner, issue } = runnerFlag({ runner: values.runner as string | undefined, backend: values.backend as string | undefined });
  if (issue) throw new WorkerCliError(issue);
  const { typed, context } = await buildSpawnContext(values);
  const parsed = workerSpawnRequestSchema.safeParse({
    task: positionals[0], baseline: values.baseline, workspace: values.workspace, requestId: values['request-id'],
    backend: runner, model: values.model, effort: values.effort, workflow: values.workflow, skill: values.skill, context,
  });
  if (!parsed.success) throw new WorkerCliError(attachIssue(parsed.error, 'spawn', typed) ?? formatWorkerCliError(parsed.error, argv));
  const unknownRunner = runnerFieldIssues(parsed.data, { ids: ['backend'] }, knownRunnerIds);
  if (unknownRunner.length > 0) throw new WorkerCliError(formatWorkerCliError(new z.ZodError(unknownRunner), argv));
  const req = parsed.data;
  return {
    method: 'POST',
    path: '/runs',
    body: buildSpawnBody(req),
    uncertain: { requestId: req.requestId },
    transform: (data) => {
      const run = apiRunSchema.parse(data);
      const baselineSha = run.delegation?.role === 'worker' ? run.delegation.workspace.baselineSha : (run.baseBranch ?? '');
      return { output: { workerId: run.id, baselineSha }, exitCode: 0 };
    },
  };
}

function buildListSpec(positionals: string[]): ApiSpec {
  expectCount('list', positionals, 0);
  return {
    method: 'GET',
    path: '/runs',
    transform: (data) => {
      const runs = apiRunSchema.array().parse(data);
      const workers = runs.flatMap(run => {
        if (run.delegation?.role !== 'worker') return [];
        const d = run.delegation;
        return [{
          workerId: run.id,
          status: run.status,
          revision: d.executionRevision ?? 0,
          ...(d.supervisorRunId ? { supervisorRunId: d.supervisorRunId } : {}),
          workspace: d.workspace,
          ...(d.destroy ? { destroy: d.destroy } : {}),
        }];
      });
      return { output: { workers }, exitCode: 0 };
    },
  };
}

function buildWaitSpec(values: CliValues, positionals: string[]): ApiSpec {
  const req = workerWaitRequestSchema.parse({
    workerIds: positionals,
    mode: values.mode,
    timeoutSeconds: cliInteger('wait', 'timeout-seconds', values['timeout-seconds']),
  });
  return {
    method: 'POST',
    path: '/runs/wait',
    body: {
      ids: req.workerIds,
      mode: req.mode ?? (req.workerIds.length === 1 ? 'one' : 'any'),
      for: ['settled'],
      timeoutSeconds: req.timeoutSeconds,
      holdSeconds: 1,
    },
    transform: (data) => ({ output: taskWaitHttpResponseSchema.parse(data), exitCode: 0 }),
  };
}

function buildCancelWaitSpec(positionals: string[]): ApiSpec {
  expectCount('cancel-wait', positionals, 1);
  const { waitId } = workerCancelWaitRequestSchema.parse({ waitId: positionals[0] });
  return {
    method: 'POST',
    path: '/runs/cancel-wait',
    body: { waitId },
    transform: (data) => ({ output: data, exitCode: 0 }),
  };
}

function buildSummarySpec(encoded: string, values: CliValues): ApiSpec {
  const req = workerSummaryRequestSchema.parse({
    offset: cliInteger('summary', 'offset', values.offset),
    limit: cliInteger('summary', 'limit', values.limit),
  });
  const qs = new URLSearchParams();
  if (req.offset !== undefined) qs.set('offset', String(req.offset));
  if (req.limit !== undefined) qs.set('limit', String(req.limit));
  return {
    method: 'GET',
    path: `/runs/${encoded}/summary${qs.size ? `?${qs.toString()}` : ''}`,
    transform: (data) => {
      const page = taskSummaryPageSchema.parse(data);
      return { output: { workerId: page.taskId, ...page }, exitCode: 0 };
    },
  };
}

function buildDestroySpec(workerId: string, encoded: string, values: CliValues): ApiSpec {
  const opts = workerDestroyRequestSchema.parse(values['discard-work'] ? { discardWork: true } : {});
  return {
    method: 'DELETE',
    path: `/runs/${encoded}${opts.discardWork ? '?discardWork=1' : ''}`,
    uncertain: { workerId },
    transform: (data, status) => {
      const removed = taskRemoveResultSchema.safeParse(data);
      if (removed.success) return { output: removed.data, exitCode: status === 409 || removed.data.state === 'incomplete' ? 1 : 0 };
      const legacy = workerDestroyResultSchema.parse(data);
      return { output: legacy, exitCode: status === 409 || legacy.state === 'incomplete' ? 1 : 0 };
    },
  };
}

function buildWorkerTargetSpec(operation: string, workerId: string, values: CliValues, positionals: string[]): ApiSpec {
  const encoded = encodeURIComponent(workerId);
  const builders: Record<string, () => ApiSpec> = {
    inspect: () => ({
      method: 'GET',
      path: `/runs/${encoded}`,
      transform: (data) => {
        const run = apiRunSchema.parse(data);
        return {
          output: {
            workerId: run.id,
            ...run,
            ...(run.runner ? { backend: run.runner } : {}),
            ...(run.delegation?.role === 'worker' ? { parentRunId: run.delegation.parentRunId } : {}),
          },
          exitCode: 0,
        };
      },
    }),
    collect: () => ({
      method: 'POST',
      path: `/runs/${encoded}/result/acknowledge`,
      body: {},
      transform: (data) => {
        const ack = taskResultAcknowledgeResponseSchema.parse(data);
        return {
          output: {
            ...ack.result,
            workerId: ack.taskId,
            ...(ack.result.runner ? { backend: ack.result.runner } : {}),
            acknowledged: ack.acknowledged,
          },
          exitCode: 0,
        };
      },
    }),
    summary: () => buildSummarySpec(encoded, values),
    diff: () => ({
      method: 'GET',
      path: `/runs/${encoded}/diff`,
      textResponse: true,
      transform: (data) => ({ output: { workerId, diff: String(data) }, exitCode: 0 }),
    }),
    steer: () => {
      const { text } = workerSteerRequestSchema.parse({ text: positionals[1] });
      return {
        method: 'POST',
        path: `/runs/${encoded}/messages`,
        body: { text },
        transform: (data) => {
          const res = data as { delivered?: boolean };
          return { output: { workerId, state: res.delivered ? 'delivered' : 'queued' }, exitCode: 0 };
        },
      };
    },
    answer: () => {
      const parsed = workerAnswerRequestSchema.parse({ askSeq: cliInteger('answer', 'ask', values.ask), text: positionals[1] });
      return {
        method: 'POST',
        path: `/runs/${encoded}/messages`,
        body: { text: parsed.text, askSeq: parsed.askSeq },
        transform: (data) => {
          const res = data as { delivered?: boolean; queued?: boolean };
          return {
            output: { workerId, askSeq: parsed.askSeq, state: res.delivered ? 'delivered' : res.queued ? 'queued' : 'deferred' },
            exitCode: 0,
          };
        },
      };
    },
    resume: () => {
      if (values.id !== undefined) z.uuid().parse(values.id);
      const text = z.string().min(1).max(100_000).parse(positionals[1]);
      return {
        method: 'POST',
        path: `/runs/${encoded}/continue`,
        body: {
          text,
          ...(values.model === undefined ? {} : { model: String(values.model) }),
          ...(values.effort === undefined ? {} : { effort: String(values.effort) }),
        },
        transform: () => ({ output: { workerId, continued: true }, exitCode: 0 }),
      };
    },
    stop: () => ({
      method: 'POST',
      path: `/runs/${encoded}/cancel`,
      body: {},
      transform: (data) => {
        const res = data as { state?: 'stopping' | 'terminated' };
        return { output: { workerId, state: res.state ?? 'stopping' }, exitCode: 0 };
      },
    }),
    destroy: () => buildDestroySpec(workerId, encoded, values),
  };
  const build = builders[operation];
  if (!build) throw new WorkerCliError(`unknown operation '${operation}'`);
  return build();
}

function buildWorkerApiSpec(operation: string, values: CliValues, positionals: string[], argv: string[]): Promise<ApiSpec> | ApiSpec {
  if (operation === 'spawn') return buildSpawnSpec(values, positionals, argv);
  if (operation === 'list') return buildListSpec(positionals);
  if (operation === 'wait') return buildWaitSpec(values, positionals);
  if (operation === 'cancel-wait') return buildCancelWaitSpec(positionals);
  expectCount(operation, positionals, ['steer', 'answer', 'resume'].includes(operation) ? 2 : 1);
  const { workerId } = workerParamsSchema.parse({ workerId: positionals[0] });
  return buildWorkerTargetSpec(operation, workerId, values, positionals);
}

function transportFailure(argv: string[], uncertain?: ApiSpec['uncertain']) {
  const retry = !uncertain ? undefined
    : 'requestId' in uncertain
      ? `The worker may have been created. Retry the exact same command with --request-id ${uncertain.requestId}; keep all arguments unchanged.`
      : `Destroy may have started and may still be running. Run worker ${argv.join(' ')} again; the retry returns the current cleanup state.`;
  return {
    code: 'unavailable_transport',
    error: 'Delegation transport failed or returned an invalid response',
    ...(uncertain ? { effect: 'unknown', ...uncertain, instruction: retry } : {}),
  };
}

async function executeWorkerRequest(
  operation: string,
  spec: ApiSpec,
  origin: string,
  token: string,
  argv: string[],
  print: (value: unknown) => void,
): Promise<number> {
  try {
    const response = await fetch(`${origin}/api/v1${spec.path}`, {
      method: spec.method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        ...(spec.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
      signal: AbortSignal.timeout(45_000),
    });
    if (spec.textResponse && response.ok) {
      const { output, exitCode } = spec.transform(await boundedText(response), response.status);
      print(output);
      return exitCode;
    }
    const data = await boundedJson(response);
    if (operation === 'destroy' && response.status === 409) {
      const { output, exitCode } = spec.transform(data, 409);
      print(output);
      return exitCode;
    }
    if (!response.ok) {
      print(delegationErrorResponseSchema.parse(data));
      return 1;
    }
    const { output, exitCode } = spec.transform(data, response.status);
    print(output);
    return exitCode;
  } catch (error) {
    if (error instanceof DelegationPolicyError) throw error;
    print(transportFailure(argv, spec.uncertain));
    return 1;
  }
}

function checkWorkerPreconditions(argv: string[]): { earlyExit?: number; operation?: string } {
  if (argv.length === 1 && (argv[0] === '-h' || argv[0] === '--help')) {
    console.log(workerHelp());
    return { earlyExit: 0 };
  }
  if (argv.length === 0) {
    console.log(JSON.stringify({ code: 'invalid_input', error: 'Invalid worker command arguments', usage: WORKER_USAGE }));
    return { earlyExit: 1 };
  }
  const flags = optionArguments(argv);
  if (argv[0] === 'wait' && flags.some(arg => arg === '--request' || arg.startsWith('--request='))) {
    return { earlyExit: usageFailure(commandText('Use cez message wait --request <UUID>.')) };
  }
  if (argv[0] === 'wait' && flags.some(arg => arg === '--peer' || arg.startsWith('--peer='))) {
    return { earlyExit: usageFailure(commandText('Use cez message wait --peer <task-id>.')) };
  }
  const operation = argv[0]!;
  if (!WORKER_OPERATIONS.includes(operation)) {
    console.log(JSON.stringify({ code: 'invalid_input', error: `unknown operation '${operation}'` }));
    return { earlyExit: 1 };
  }
  return { operation };
}

export async function runWorkerCommand(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const pre = checkWorkerPreconditions(argv);
  if (pre.earlyExit !== undefined) return pre.earlyExit;
  const operation = pre.operation!;
  let token: string | undefined;
  const print = (value: unknown) => {
    const json = JSON.stringify(value);
    console.log(token ? json.replaceAll(token, '[REDACTED]') : json);
  };
  try {
    const { values, positionals } = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      strict: true,
      options: { help: { type: 'boolean', short: 'h' }, ...COMMAND_OPTIONS[operation] },
    });
    if (values.help) {
      console.log(workerHelp(operation));
      return 0;
    }
    const spec = await buildWorkerApiSpec(operation, values as CliValues, positionals, argv);
    let origin: string;
    try {
      origin = sessionEndpoint(productEnv('DELEGATION_URL', env)).origin;
      token = sessionBearerToken(productEnv('DELEGATION_TOKEN', env));
    } catch {
      throw new DelegationPolicyError('unavailable_transport', 'Delegation session is unavailable');
    }
    return await executeWorkerRequest(operation, spec, origin, token, argv, print);
  } catch (error) {
    print(error instanceof DelegationPolicyError
      ? { code: error.code, error: error.message }
      : { code: 'invalid_input', error: formatWorkerCliError(error, argv) });
    return 1;
  }
}
