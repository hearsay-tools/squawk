import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { productEnv } from '@hearsay-tools/squawk/plugin';
import {
  EXIT, hasTaskSessionCredential, invalidResponse, refuse, request, resolveCockpit, resolveSessionCockpit, resolveTaskId,
  TaskCliError, workerParent, type Cockpit, type DiscoverOptions, type HttpResult,
} from '@hearsay-tools/squawk/plugin/cli';
import { AGENT_REPORT_MESSAGE_MAX_LENGTH, HANDOFF_MESSAGE_MAX_LENGTH } from './constants.ts';
import { agentWebhooksResponseSchema, sendAgentReportResponseSchema, type SendAgentReportInput } from './contract.ts';
import { WEBHOOKS_OPTION } from './new-task-option.ts';

/**
 * `hsq webhook`. An agent uses `list` and `send` for the webhooks that the owner opened to agents:
 * they reach the cockpit through `HSQ_COCKPIT_URL` and `HSQ_PROJECT_ID`, and a report names the
 * task in `HSQ_TASK_ID`. The owner uses `on` and `off` to start and stop the status deliveries of
 * one task. Inside a task these two use the session address, which refuses them.
 */

export interface WebhookIo {
  stdout(line: string): void;
  readFile?: (path: string) => Promise<string>;
  discover?: (options: DiscoverOptions) => Promise<Cockpit>;
  /** The transport; tests point it at a test app. */
  http?: (cockpit: Cockpit, path: string, init?: { method?: string; body?: unknown }) => Promise<HttpResult>;
}

const USAGE = `hsq webhook — the webhooks of a project: task deliveries and agent reports.
One JSON object per invocation; exit 0 ok, 1 not delivered, 2 refused or no cockpit, 64 usage.

  list                                     the webhooks open to agents: id, name and what each is for
  send <name|id> (--message <text> | --message-file <path>) [--title <text>] [--data '<json object>']
                                           POST one report (Markdown message) to that webhook; the
                                           report names this task when HSQ_TASK_ID is set
  on <task> [--message <text> | --message-file <path>]
                                           deliver the status changes of the task, a finished one
                                           too; the note goes with the first delivery. For a worker,
                                           name its parent task
  off <task>                               stop these deliveries

on and off are for the operator: a task cannot use them.

Address: HSQ_COCKPIT_URL + HSQ_PROJECT_ID (set inside a task). --url <origin> or --repo <dir> look
for a cockpit instead; on and off look for the one of the current folder by default.`;

const NO_COCKPIT = 'no cockpit address — this command works inside a task run by a cockpit';

const ADDRESS_FLAGS = { url: { type: 'string' }, repo: { type: 'string' } } as const;
const MESSAGE_FLAGS = { message: { type: 'string' }, 'message-file': { type: 'string' } } as const;
const SEND_FLAGS = { ...MESSAGE_FLAGS, title: { type: 'string' }, data: { type: 'string' } } as const;

function usageError(error: string, extra: Record<string, unknown> = {}): never {
  throw new TaskCliError(EXIT.usage, { code: 'invalid_input', error, ...extra });
}

/** The verbs `hsq webhook` accepts. */
export const WEBHOOK_COMMANDS = ['list', 'send', 'on', 'off'] as const;
type WebhookCommand = (typeof WEBHOOK_COMMANDS)[number];
const isWebhookCommand = (name: string | undefined): name is WebhookCommand => (WEBHOOK_COMMANDS as readonly (string | undefined)[]).includes(name);

const VERBS: Record<WebhookCommand, { flags: NonNullable<Parameters<typeof parseArgs>[0]>['options']; positionals: 0 | 1; error: string }> = {
  list: { flags: {}, positionals: 0, error: 'list takes no positional arguments' },
  send: { flags: SEND_FLAGS, positionals: 1, error: 'send takes one webhook name or id' },
  on: { flags: MESSAGE_FLAGS, positionals: 1, error: 'on takes one task id' },
  off: { flags: {}, positionals: 1, error: 'off takes one task id' },
};

interface Values { url?: string; repo?: string; message?: string; 'message-file'?: string; title?: string; data?: string }
interface Parsed {
  command: WebhookCommand;
  /** The webhook of `send`, the task of `on` and `off`. */
  target: string;
  values: Values;
}

function parse(argv: string[]): Parsed {
  const [name, ...rest] = argv;
  if (!isWebhookCommand(name)) usageError(name === undefined ? `missing command (${WEBHOOK_COMMANDS.join(', ')})` : `unknown command "${name}"`);
  const verb = VERBS[name];
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, strict: true, options: { ...ADDRESS_FLAGS, ...verb.flags } });
  } catch (error) {
    usageError(error instanceof Error ? error.message : String(error));
  }
  if (parsed.positionals.length !== verb.positionals) usageError(verb.error);
  return { command: name, target: parsed.positionals[0] ?? '', values: parsed.values };
}

async function messageText(values: Values, io: WebhookIo, maxLength: number): Promise<string> {
  let message = values.message;
  if (values['message-file'] !== undefined) {
    try {
      message = await (io.readFile ?? ((path: string) => readFile(path, 'utf8')))(values['message-file']);
    } catch (error) {
      usageError(`cannot read ${values['message-file']}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!message?.trim()) usageError('the message is empty');
  if (message.length > maxLength) usageError(`the message is longer than ${maxLength} characters`);
  return message;
}

function reportData(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    usageError('--data must be a JSON object');
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) usageError('--data must be a JSON object');
  return data as Record<string, unknown>;
}

async function reportBody(values: Values, env: NodeJS.ProcessEnv, io: WebhookIo): Promise<SendAgentReportInput> {
  if ((values.message === undefined) === (values['message-file'] === undefined)) usageError('give the report as --message OR --message-file');
  const message = await messageText(values, io, AGENT_REPORT_MESSAGE_MAX_LENGTH);
  const data = reportData(values.data);
  const runId = productEnv('TASK_ID', env)?.trim();
  return {
    message,
    ...(values.title?.trim() ? { title: values.title.trim() } : {}),
    ...(data ? { data } : {}),
    ...(runId ? { runId } : {}),
  };
}

async function handoffNote(values: Values, io: WebhookIo): Promise<string | undefined> {
  if (values.message === undefined && values['message-file'] === undefined) return undefined;
  if (values.message !== undefined && values['message-file'] !== undefined) usageError('give the note as --message OR --message-file');
  return messageText(values, io, HANDOFF_MESSAGE_MAX_LENGTH);
}

type Http = NonNullable<WebhookIo['http']>;

async function list(cockpit: Cockpit, http: Http) {
  const result = await http(cockpit, '/agent-webhooks');
  if (result.status !== 200) refuse(result);
  const parsed = agentWebhooksResponseSchema.safeParse(result.data);
  return parsed.success ? parsed.data : invalidResponse('webhook list');
}

async function send(cockpit: Cockpit, http: Http, webhook: string, body: SendAgentReportInput) {
  const result = await http(cockpit, `/agent-webhooks/${encodeURIComponent(webhook)}`, { method: 'POST', body });
  if (result.status !== 200) refuse(result);
  const parsed = sendAgentReportResponseSchema.safeParse(result.data);
  return parsed.success ? parsed.data : invalidResponse('webhook send');
}

/** The session address knows that a task asks, so the cockpit refuses the change there. */
async function operatorCockpit(env: NodeJS.ProcessEnv, values: Values, io: WebhookIo): Promise<Cockpit> {
  if (productEnv('TASK_ID', env)?.trim() || hasTaskSessionCredential(env)) return resolveSessionCockpit(env);
  return resolveCockpit(env, { repo: '.', ...values }, io.discover, NO_COCKPIT);
}

type TaskAnswer = Parameters<typeof workerParent>[0] & { id: string; pluginOptions?: Record<string, unknown> };

async function taskAnswer(cockpit: Cockpit, http: Http, path: string, init?: { method: string; body: unknown }): Promise<TaskAnswer> {
  const result = await http(cockpit, path, init);
  if (result.status !== 200) refuse(result);
  const task = result.data as Partial<TaskAnswer> | null;
  return typeof task?.id === 'string' ? task as TaskAnswer : invalidResponse('task');
}

async function setDeliveries(cockpit: Cockpit, http: Http, address: string, notify: boolean, message: string | undefined) {
  const id = await resolveTaskId(cockpit, address, 'inspect');
  const path = `/runs/${encodeURIComponent(id)}`;
  // `off` stays open for a worker, so a subscription made before this rule can still end.
  const parentId = notify ? workerParent(await taskAnswer(cockpit, http, path)) : undefined;
  if (parentId !== undefined) {
    usageError(`task ${id} is a worker of task ${parentId}; use the parent instead: hsq webhook on ${parentId}`, { parentId });
  }
  const task = await taskAnswer(cockpit, http, `${path}/notify`, { method: 'POST', body: { notify, message } });
  return { id: task.id, notify: task.pluginOptions?.[WEBHOOKS_OPTION] === true, ...(message === undefined ? {} : { message: true }) };
}

async function runVerb(argv: string[], env: NodeJS.ProcessEnv, io: WebhookIo): Promise<{ answer: unknown; exitCode: number }> {
  // Input is judged before any cockpit is looked for: a usage error is 64 with or without one.
  const { command, target, values } = parse(argv);
  const http = io.http ?? request;
  if (command === 'on' || command === 'off') {
    const note = await handoffNote(values, io);
    return { answer: await setDeliveries(await operatorCockpit(env, values, io), http, target, command === 'on', note), exitCode: EXIT.ok };
  }
  const body = command === 'send' ? await reportBody(values, env, io) : undefined;
  const cockpit = await resolveCockpit(env, values, io.discover, NO_COCKPIT);
  if (body === undefined) return { answer: await list(cockpit, http), exitCode: EXIT.ok };
  const answer = await send(cockpit, http, target, body);
  return { answer, exitCode: answer.ok ? EXIT.ok : EXIT.failed };
}

export async function runWebhookCommand(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: WebhookIo = { stdout: (line) => console.log(line) },
): Promise<number> {
  if (argv.length === 0 || argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) {
    io.stdout(USAGE);
    return argv.length === 0 ? EXIT.usage : EXIT.ok;
  }
  try {
    const { answer, exitCode } = await runVerb(argv, env, io);
    io.stdout(JSON.stringify(answer));
    return exitCode;
  } catch (error) {
    if (!(error instanceof TaskCliError)) throw error;
    io.stdout(JSON.stringify(error.body));
    return error.exitCode;
  }
}
