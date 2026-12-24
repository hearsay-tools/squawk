import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { TASK_ADDRESS_HELP } from '@hearsay-tools/squawk/plugin/contract/run-requests';
import { z } from '@hearsay-tools/squawk/plugin';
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
} from '@hearsay-tools/squawk/plugin/contract/conversations';
import {
  delegationCancelWaitResultSchema,
  delegationErrorResponseSchema,
  delegationWaitResultSchema,
  peerWaitRequestSchema,
  workerCancelWaitRequestSchema,
} from '@hearsay-tools/squawk/plugin/contract/delegation';
import { discoveredTasksSchema, discoveryRequestSchema } from '@hearsay-tools/squawk/plugin/contract/discovery';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import {
  cliUsageFailure,
  expectPositionals,
  formatSessionCliError,
  optionArguments,
  parseCliInteger,
  repeatedFlag,
  resolveSessionOriginAndToken,
  runSessionCliOperation,
  SessionCliError,
  stringFlag,
  type SessionCliValues,
} from '../../core/session-cli.ts';
import { boundedJson } from '../../core/session-http.ts';
import { CONVERSATIONS_ROUTE_PREFIX } from './routes.ts';

const MAX_CONVERSATION_MESSAGE_CHARS = 100_000;
// A valid UTF-8 encoding of up to 100,000 UTF-16 code units never exceeds 400,000 bytes.
const MAX_MESSAGE_TEXT_BYTES = MAX_CONVERSATION_MESSAGE_CHARS * 4;
const MESSAGE_READ_CHUNK_BYTES = 16_384;

const MESSAGE_HELP: Record<string, string> = {
  request: '<task-id> ("<text>" | --text-file <path|->) --id <UUID> [--timeout-seconds <1-7200>]',
  progress: '<task-id> ("<text>" | --text-file <path|->) --id <UUID>',
  'follow-up': '<task-id> ("<text>" | --text-file <path|->) --id <UUID> --request-id <UUID>',
  reply: '<task-id> ("<text>" | --text-file <path|->) --id <UUID> --request-id <UUID>',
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
    ...entries.map(([name, args]) => `  hsq message ${name} ${args}`), '',
    TASK_ADDRESS_HELP,
    'Commands require an active session and return JSON.',
  ].join('\n');
}

class InboxHttpError extends Error {
  constructor(readonly status: number) { super('Inbox operation failed'); }
}

const CLI_FLAG: Record<string, string> = {
  requestId: '--request-id', timeoutSeconds: '--timeout-seconds', offset: '--offset',
  mode: '--mode', kind: '--kind', id: '--id', requestIds: '--request', peerIds: '--peer',
  waitId: 'wait-id', recipientRunId: 'recipient-run-id', text: 'text',
};

const messageOptions = { id: stringFlag, 'request-id': stringFlag, 'timeout-seconds': stringFlag, 'text-file': stringFlag };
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

async function readBoundedMessageFile(filePath: string, operation: string): Promise<Buffer> {
  let file;
  try {
    file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new SessionCliError(`${operation} --text-file not found: ${filePath}`);
    if (code === 'EISDIR') throw new SessionCliError(`${operation} --text-file is not a regular file: ${filePath}`);
    throw new SessionCliError(`${operation} --text-file cannot be read: ${filePath}`);
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new SessionCliError(`${operation} --text-file is not a regular file: ${filePath}`);
    if (info.size > MAX_MESSAGE_TEXT_BYTES) {
      throw new SessionCliError(`${operation} --text-file exceeds maximum message size (${MAX_CONVERSATION_MESSAGE_CHARS} characters)`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const remaining = MAX_MESSAGE_TEXT_BYTES + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(MESSAGE_READ_CHUNK_BYTES, remaining));
      const { bytesRead } = await file.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_MESSAGE_TEXT_BYTES) {
        throw new SessionCliError(`${operation} --text-file exceeds maximum message size (${MAX_CONVERSATION_MESSAGE_CHARS} characters)`);
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof SessionCliError) throw error;
    throw new SessionCliError(`${operation} --text-file cannot be read: ${filePath}`);
  } finally {
    await file.close();
  }
}

function readBoundedStdin(stream: NodeJS.ReadableStream, operation: string): Promise<Buffer> {
  if ('readableEnded' in stream && stream.readableEnded) return Promise.resolve(Buffer.alloc(0));
  if ('destroyed' in stream && stream.destroyed) return Promise.reject(new SessionCliError(`${operation} --text-file stdin closed before end`));
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      stream.removeListener('close', onClose);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if ('pause' in stream && typeof stream.pause === 'function') stream.pause();
      reject(error);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > MAX_MESSAGE_TEXT_BYTES) {
        fail(new SessionCliError(`${operation} --text-file exceeds maximum message size (${MAX_CONVERSATION_MESSAGE_CHARS} characters)`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };
    const onError = (error: Error) => {
      fail(new SessionCliError(`${operation} --text-file cannot read stdin: ${error.message}`));
    };
    const onClose = () => {
      if (!settled) fail(new SessionCliError(`${operation} --text-file stdin closed before end`));
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.on('close', onClose);
  });
}

async function resolveMessageText(
  operation: string,
  values: SessionCliValues,
  positionals: string[],
  stdin: NodeJS.ReadableStream,
): Promise<string> {
  const textFile = values['text-file'];
  if (textFile === undefined) {
    expectPositionals(operation, positionals, 2);
    return positionals[1]!;
  }
  if (positionals.length === 0) throw new SessionCliError(`${operation} is missing a positional`);
  if (positionals.length === 2) throw new SessionCliError(`${operation} cannot combine positional text with --text-file`);
  if (positionals.length > 2) throw new SessionCliError(`${operation} has extra argument`);
  const source = String(textFile);
  if (source.length === 0) throw new SessionCliError(`${operation} --text-file requires a file path or - for stdin`);
  const bytes = source === '-' ? await readBoundedStdin(stdin, operation) : await readBoundedMessageFile(source, operation);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SessionCliError(`${operation} --text-file must be valid UTF-8`);
  }
  if (text.length > MAX_CONVERSATION_MESSAGE_CHARS) {
    throw new SessionCliError(`${operation} --text-file exceeds maximum message size (${MAX_CONVERSATION_MESSAGE_CHARS} characters)`);
  }
  if (text.trim().length === 0) {
    throw new SessionCliError(`${operation} --text-file must not be empty`);
  }
  return text;
}

async function buildPayload(
  operation: string,
  values: SessionCliValues,
  positionals: string[],
  stdin: NodeJS.ReadableStream,
): Promise<{ path: string; body: unknown; messageId?: string }> {
  if (operation === 'request' || operation === 'progress' || operation === 'follow-up' || operation === 'reply') {
    const text = await resolveMessageText(operation, values, positionals, stdin);
    const body = conversationSendRequestSchema.parse({
      id: values.id,
      recipientRunId: positionals[0],
      text,
      kind: operation,
      requestId: values['request-id'],
      timeoutSeconds: parseCliInteger(operation, 'timeout-seconds', values['timeout-seconds']),
    });
    const path = operation === 'request' || operation === 'progress' ? 'send' : operation;
    return { path, body, messageId: body.id };
  }
  if (operation === 'wait') {
    if (values.peer !== undefined) {
      if (positionals.length > 0) throw new SessionCliError('wait has extra argument');
      if (values.request !== undefined) throw new SessionCliError('wait has extra argument --request');
      if (values.mode !== undefined) throw new SessionCliError('wait has extra argument --mode');
      return { path: 'wait', body: peerWaitRequestSchema.parse({ peerIds: values.peer, timeoutSeconds: parseCliInteger('wait', 'timeout-seconds', values['timeout-seconds']) }) };
    }
    if (positionals.length > 0) throw new SessionCliError('wait has extra argument');
    return { path: 'wait', body: requestWaitRequestSchema.parse({ requestIds: values.request, mode: values.mode, timeoutSeconds: parseCliInteger('wait', 'timeout-seconds', values['timeout-seconds']) }) };
  }
  if (operation === 'tasks') {
    expectPositionals('tasks', positionals, 0);
    return { path: 'tasks', body: discoveryRequestSchema.parse({ kind: 'tasks', all: values.all, offset: parseCliInteger('tasks', 'offset', values.offset) }) };
  }
  if (operation === 'conversation') {
    expectPositionals('conversation', positionals, 1);
    return { path: 'conversation', body: conversationInspectRequestSchema.parse({ recipientRunId: positionals[0], before: values.before }) };
  }
  if (operation === 'inbox') {
    expectPositionals('inbox', positionals, 0);
    return { path: 'inbox', body: {} };
  }
  expectPositionals(operation, positionals, 1);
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
    return cliUsageFailure('Use hsq message --help for task messaging commands.');
  }
  if (flags.some(arg => arg === '--resume' || arg.startsWith('--resume='))) {
    return cliUsageFailure('Use hsq worker resume <worker-id> "<instruction>" to resume an owned worker.');
  }
  if (flags.some(arg => /^--(?:model|effort)(?:=|$)/.test(arg))) {
    return cliUsageFailure('Use hsq worker resume <worker-id> "<instruction>" [--model <model>] [--effort <level>] to override model or effort.');
  }
  if (flags.some(arg => arg === '--kind' || arg.startsWith('--kind='))) {
    return cliUsageFailure('In hsq message, the verb selects the kind; use request, progress, follow-up or reply.');
  }
  return undefined;
}

export async function runMessageCommand(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io?: { stdin?: NodeJS.ReadableStream },
): Promise<number> {
  const operation = argv[0];
  if (argv.length === 1 && (operation === '--help' || operation === '-h')) {
    console.log(messageHelp());
    return 0;
  }
  const flags = optionArguments(argv);
  const pre = checkMessagePreconditions(operation, flags);
  if (pre !== undefined) return pre;
  const op = operation!;
  return runSessionCliOperation({
    argv,
    options: COMMAND_OPTIONS[op],
    help: () => messageHelp(op),
    formatError: error => formatSessionCliError(error, op, path => CLI_FLAG[String(path[0] ?? '')] ?? String(path[0] ?? 'argument'), 'Invalid message command arguments'),
    async execute({ values, positionals, setToken, print }) {
      if (op === 'wait' && !flags.some(arg => /^--(?:request|peer)(?:=|$)/.test(arg))) {
        return cliUsageFailure('Use hsq message wait --request <UUID>, or hsq message wait --peer <task-id>.');
      }
      const payload = await buildPayload(op, values, positionals, io?.stdin ?? process.stdin);
      const session = resolveSessionOriginAndToken(env);
      const baseUrl = `${session.origin}${CONVERSATIONS_ROUTE_PREFIX}`;
      setToken(session.token);
      try {
        if (op === 'inbox') return await runInbox(baseUrl, session.token, print);
        const response = await fetch(`${baseUrl}/${payload.path}`, {
          method: 'POST', redirect: 'error',
          headers: { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' },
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
    },
  });
}
