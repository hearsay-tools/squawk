import { parseArgs } from 'node:util';
import { z } from 'zod';
import {
  conversationCancelRequestSchema,
  conversationInspectRequestSchema,
  conversationInspectResultSchema,
  conversationSendEffectSchema,
  conversationSendRequestSchema,
  conversationSendResultSchema,
  inboxReceiptResultSchema,
  inboxReserveResultSchema,
  requestOutcomeSchema,
  requestWaitRequestSchema,
} from '@open-mercato/cezar-contract/conversations';
import {
  delegationCancelWaitResultSchema,
  delegationErrorResponseSchema,
  delegationWaitResultSchema,
  peerWaitRequestSchema,
  workerCancelWaitRequestSchema,
} from '@open-mercato/cezar-contract/delegation';
import { discoveredTasksSchema, discoveryRequestSchema } from '@open-mercato/cezar-contract/discovery';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { productEnv } from '../../core/product-env.ts';
import { boundedJson, sessionBearerToken, sessionEndpoint } from '../../core/session-http.ts';
import { commandText } from '../../home/command.ts';
import { CONVERSATIONS_ROUTE_PREFIX } from './routes.ts';

const MESSAGE_HELP: Record<string, string> = {
  request: '<task-id> "<text>" --id <UUID> [--timeout-seconds <1-7200>]',
  progress: '<task-id> "<text>" --id <UUID>',
  'follow-up': '<task-id> "<text>" --id <UUID> --request-id <UUID>',
  reply: '<task-id> "<text>" --id <UUID> --request-id <UUID>',
  conversation: '<task-id> [--before <cursor>]',
  inbox: '',
  'cancel-request': '<UUID>',
  wait: '--request <UUID> [--request <UUID>...] [--mode one|any|all] [--timeout-seconds <1-7200>] | --peer <task-id> [--peer <task-id>...] [--timeout-seconds <1-7200>]',
  'cancel-wait': '<wait-id>',
  tasks: '[--all] [--offset <n>]',
};

/** The verbs `hsq message` accepts; skills and docs are checked against it. */
export const MESSAGE_OPERATIONS: readonly string[] = Object.keys(MESSAGE_HELP);

function messageHelp(operation?: string): string {
  const entries = operation === undefined ? Object.entries(MESSAGE_HELP) : [[operation, MESSAGE_HELP[operation]!]];
  return [
    'Squawk message — task conversations', '', 'Usage:',
    ...entries.map(([name, args]) => commandText(`  cez message ${name} ${args}`)), '',
    'Commands require an active session and return JSON.',
  ].join('\n');
}

class MessageCliError extends Error {}
class InboxHttpError extends Error {
  constructor(readonly status: number) { super('Inbox operation failed'); }
}

const CLI_FLAG: Record<string, string> = {
  requestId: '--request-id', timeoutSeconds: '--timeout-seconds', offset: '--offset',
  mode: '--mode', kind: '--kind', id: '--id', requestIds: '--request', peerIds: '--peer',
  waitId: 'wait-id', recipientRunId: 'recipient-run-id', text: 'text',
};

function expectCount(operation: string, positionals: string[], count: number): void {
  if (positionals.length === count) return;
  throw new MessageCliError(positionals.length > count ? `${operation} has extra argument` : `${operation} is missing a positional`);
}

function formatMessageCliError(error: unknown, operation: string): string {
  if (error instanceof MessageCliError) return error.message;
  if (error instanceof z.ZodError) {
    const missing = error.issues.filter(issue => issue.code === 'invalid_type' && issue.message.includes('undefined'));
    if (missing.length) return `${operation} is missing ${missing.map(issue => CLI_FLAG[String(issue.path[0] ?? '')] ?? String(issue.path[0] ?? 'argument')).join(' and ')}`;
    const first = error.issues[0];
    if (first?.path[0] === 'timeoutSeconds') return `${operation} --timeout-seconds must be an integer between 1 and 7200`;
    return first ? `${operation} has invalid ${CLI_FLAG[String(first.path[0] ?? '')] ?? String(first.path[0] ?? 'argument')}` : 'Invalid message command arguments';
  }
  if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const unknown = error.message.match(/Unknown option ['"]([^'"]+)['"]/);
    return `${operation} has extra argument ${unknown?.[1] ?? 'flag'}`;
  }
  return 'Invalid message command arguments';
}

type CliValues = Record<string, string | boolean | string[] | undefined>;
const stringFlag = { type: 'string' } as const;
const repeatedFlag = { type: 'string', multiple: true } as const;
const messageOptions = { id: stringFlag, 'request-id': stringFlag, 'timeout-seconds': stringFlag };
const waitOptions = { request: repeatedFlag, peer: repeatedFlag, 'timeout-seconds': stringFlag, mode: stringFlag };

const COMMAND_OPTIONS: Record<string, NonNullable<Parameters<typeof parseArgs>[0]>['options']> = {
  request: messageOptions,
  progress: messageOptions,
  'follow-up': messageOptions,
  reply: messageOptions,
  conversation: { before: stringFlag },
  tasks: { all: { type: 'boolean' }, offset: stringFlag },
  wait: waitOptions,
  inbox: {},
  'cancel-request': {},
  'cancel-wait': {},
};

const RESPONSE_SCHEMAS: Record<string, z.ZodType> = {
  request: conversationSendResultSchema,
  progress: conversationSendResultSchema,
  'follow-up': conversationSendResultSchema,
  reply: conversationSendResultSchema,
  conversation: conversationInspectResultSchema,
  'cancel-request': requestOutcomeSchema,
  wait: delegationWaitResultSchema,
  'cancel-wait': delegationCancelWaitResultSchema,
  tasks: discoveredTasksSchema,
};

function cliInteger(operation: string, flag: string, value: CliValues[string]): number | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new MessageCliError(flag === 'timeout-seconds'
      ? `${operation} --${flag} must be an integer between 1 and 7200`
      : `${operation} has invalid --${flag}`);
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

function buildPayload(operation: string, values: CliValues, positionals: string[]): { path: string; body: unknown; messageId?: string } {
  if (operation === 'request' || operation === 'progress' || operation === 'follow-up' || operation === 'reply') {
    expectCount(operation, positionals, 2);
    const body = conversationSendRequestSchema.parse({
      id: values.id,
      recipientRunId: positionals[0],
      text: positionals[1],
      kind: operation,
      requestId: values['request-id'],
      timeoutSeconds: cliInteger(operation, 'timeout-seconds', values['timeout-seconds']),
    });
    const path = operation === 'request' || operation === 'progress' ? 'send' : operation;
    return { path, body, messageId: body.id };
  }
  if (operation === 'wait') {
    if (values.peer !== undefined) {
      if (positionals.length > 0) throw new MessageCliError('wait has extra argument');
      if (values.request !== undefined) throw new MessageCliError('wait has extra argument --request');
      if (values.mode !== undefined) throw new MessageCliError('wait has extra argument --mode');
      return { path: 'wait', body: peerWaitRequestSchema.parse({ peerIds: values.peer, timeoutSeconds: cliInteger('wait', 'timeout-seconds', values['timeout-seconds']) }) };
    }
    if (positionals.length > 0) throw new MessageCliError('wait has extra argument');
    return { path: 'wait', body: requestWaitRequestSchema.parse({ requestIds: values.request, mode: values.mode, timeoutSeconds: cliInteger('wait', 'timeout-seconds', values['timeout-seconds']) }) };
  }
  if (operation === 'tasks') {
    expectCount('tasks', positionals, 0);
    return { path: 'tasks', body: discoveryRequestSchema.parse({ kind: 'tasks', all: values.all, offset: cliInteger('tasks', 'offset', values.offset) }) };
  }
  if (operation === 'conversation') {
    expectCount('conversation', positionals, 1);
    return { path: 'conversation', body: conversationInspectRequestSchema.parse({ recipientRunId: positionals[0], before: values.before }) };
  }
  if (operation === 'inbox') {
    expectCount('inbox', positionals, 0);
    return { path: 'inbox', body: {} };
  }
  expectCount(operation, positionals, 1);
  if (operation === 'cancel-request') return { path: 'cancel-request', body: conversationCancelRequestSchema.parse({ requestId: positionals[0] }) };
  return { path: 'cancel-wait', body: workerCancelWaitRequestSchema.parse({ waitId: positionals[0] }) };
}

async function writeInboxOutput(text: string): Promise<void> {
  const stream = process.stdout;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let callbackFailure: NodeJS.Immediate | undefined;
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      clearImmediate(callbackFailure);
      stream.removeListener('error', onError);
      if (error) reject(error); else resolve();
    };
    const onError = (error: Error) => finish(error);
    stream.on('error', onError);
    try {
      stream.write(text, error => {
        if (settled) return;
        if (error) callbackFailure = setImmediate(() => finish(error));
        else finish();
      });
    } catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
  });
}

async function runInbox(baseUrl: string, token: string, print: (value: unknown, stderr?: boolean) => void): Promise<number> {
  const postInbox = async (action: '' | '/ack' | '/release', payload: object) => {
    const response = await fetch(`${baseUrl}/inbox${action}`, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(45_000),
    });
    const data = await boundedJson(response);
    if (!response.ok) throw new InboxHttpError(response.status);
    return data;
  };
  const snapshot = inboxReserveResultSchema.parse(await postInbox('', {}));
  try {
    await writeInboxOutput(`${JSON.stringify(snapshot).replaceAll(token, '[REDACTED]')}\n`);
  } catch {
    if (snapshot.receiptId) {
      try { inboxReceiptResultSchema.parse(await postInbox('/release', { receiptId: snapshot.receiptId })); } catch { /* receipt expires */ }
    }
    print({ code: 'unavailable_transport', error: 'Inbox output failed; the receipt was released or will expire' }, true);
    return 1;
  }
  if (!snapshot.receiptId) return 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = inboxReceiptResultSchema.parse(await postInbox('/ack', { receiptId: snapshot.receiptId }));
      if (result.receiptId === snapshot.receiptId && (result.status === 'acknowledged' || result.status === 'already-acknowledged')) return 0;
    } catch (error) {
      if (error instanceof InboxHttpError && [400, 401, 403].includes(error.status)) break;
    }
  }
  throw new DelegationPolicyError('unavailable_transport', `Inbox acknowledgement failed for receipt ${snapshot.receiptId}; messages may reappear after expiry`);
}

function checkMessagePreconditions(operation: string | undefined, flags: string[]): number | undefined {
  if (!operation || !Object.hasOwn(MESSAGE_HELP, operation)) {
    return usageFailure(commandText('Use cez message --help for task messaging commands.'));
  }
  if (flags.some(arg => arg === '--resume' || arg.startsWith('--resume='))) {
    return usageFailure(commandText('Use cez worker resume <worker-id> "<instruction>" --id <UUID> to resume an owned worker.'));
  }
  if (flags.some(arg => /^--(?:model|effort)(?:=|$)/.test(arg))) {
    return usageFailure(commandText('Use cez worker resume <worker-id> "<instruction>" --id <UUID> [--model <model>] [--effort <level>] to override model or effort.'));
  }
  if (flags.some(arg => arg === '--kind' || arg.startsWith('--kind='))) {
    return usageFailure(commandText('In cez message, the verb selects the kind; use request, progress, follow-up or reply.'));
  }
  return undefined;
}

export async function runMessageCommand(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const operation = argv[0];
  if (argv.length === 1 && (operation === '--help' || operation === '-h')) {
    console.log(messageHelp());
    return 0;
  }
  const flags = optionArguments(argv);
  const pre = checkMessagePreconditions(operation, flags);
  if (pre !== undefined) return pre;
  const op = operation!;
  let token: string | undefined;
  const print = (value: unknown, stderr = false) => {
    const json = JSON.stringify(value);
    (stderr ? console.error : console.log)(token ? json.replaceAll(token, '[REDACTED]') : json);
  };
  try {
    const { values, positionals } = parseArgs({
      args: argv.slice(1), allowPositionals: true, strict: true,
      options: { help: { type: 'boolean', short: 'h' }, ...COMMAND_OPTIONS[op] },
    });
    if (values.help) {
      console.log(messageHelp(op));
      return 0;
    }
    if (op === 'wait' && !flags.some(arg => /^--(?:request|peer)(?:=|$)/.test(arg))) {
      return usageFailure(commandText('Use cez message wait --request <UUID>, or cez message wait --peer <task-id>.'));
    }
    const payload = buildPayload(op, values as CliValues, positionals);
    let baseUrl: string;
    try {
      baseUrl = `${sessionEndpoint(productEnv('DELEGATION_URL', env)).origin}${CONVERSATIONS_ROUTE_PREFIX}`;
      token = sessionBearerToken(productEnv('DELEGATION_TOKEN', env));
    } catch {
      throw new DelegationPolicyError('unavailable_transport', 'Delegation session is unavailable');
    }
    try {
      if (op === 'inbox') return await runInbox(baseUrl, token, print);
      const response = await fetch(`${baseUrl}/${payload.path}`, {
        method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload.body), signal: AbortSignal.timeout(45_000),
      });
      const data = await boundedJson(response);
      if (!response.ok) {
        print(delegationErrorResponseSchema.parse(data));
        return 1;
      }
      const result = RESPONSE_SCHEMAS[op]!.parse(data);
      print(result);
      return typeof result === 'object' && result !== null && 'delivery' in result && result.delivery === 'not-delivered' ? 1 : 0;
    } catch (error) {
      if (error instanceof DelegationPolicyError) throw error;
      print({
        code: 'unavailable_transport',
        error: 'Delegation transport failed or returned an invalid response',
        ...(payload.messageId ? {
          effect: conversationSendEffectSchema.enum.unknown,
          messageId: payload.messageId,
          instruction: `Message acceptance is unknown. Retry the exact same command with --id ${payload.messageId}; keep all arguments unchanged.`,
        } : {}),
      });
      return 1;
    }
  } catch (error) {
    print(error instanceof DelegationPolicyError
      ? { code: error.code, error: error.message }
      : { code: 'invalid_input', error: formatMessageCliError(error, op) });
    return 1;
  }
}
