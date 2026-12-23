import { hasNonEmptyProductEnv, inTaskContext, productEnv } from '../core/product-env.ts';
import { open as openFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { controlLocation } from '@open-mercato/cezar-contract/control-locations';
import { WAKE_LIMIT_DEFAULT, WAKE_LIMIT_MAX, wakeLimitSchema, type WakeLimit } from '@open-mercato/cezar-contract/task-options';
import { TASK_ADDRESS_HELP } from '@open-mercato/cezar-contract/run-requests';
import { runStatusSchema } from '@open-mercato/cezar-contract/runs';
import { taskWorkspaceKindSchema, type TaskWorkspaceKind } from '@open-mercato/cezar-contract/task-workspace';
import {
  TASK_RESULT_DIFF_DEFAULT_MAX_CHARS,
  TASK_RESULT_DIFF_MAX_CHARS,
  taskResultAddressSchema,
} from '@open-mercato/cezar-contract/task-result';
import {
  TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS,
  TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS,
  taskWaitHttpModeSchema,
} from '@open-mercato/cezar-contract/task-wait';
import { openUrl } from '../open-url.ts';
import { knownRunnerIds } from '../core/runner-registry.ts';
import { runnerFlag, skillFlagIssue } from '../workflows/types.ts';
import { discoverCockpit, resolveUrlOverride, type DiscoverOptions } from './discovery.ts';
import { resolveSessionCockpit, TaskCliError, threadUrl, type Cockpit, type FetchFn } from './http.ts';
import {
  archiveFinishedTasks,
  archiveTask,
  finishTask,
  getRun,
  getTaskBrief,
  getTaskDiff,
  getTaskResult,
  getTaskStatus,
  listTasks,
  removeTask,
  resolveTaskId,
  sendTaskMessage,
  setTaskNotify,
  startTask,
  stopTask,
  waitForTasks,
  webhooksOn,
  workerParent,
} from './operations.ts';
import { DEFAULT_WAIT_FOR, DEFAULT_WAIT_MODE, parkedWaitFields, readLog, type WaitFor, type WaitMode } from './watch.ts';

/**
 * `hsq task` — start, watch and steer cockpit tasks from a terminal or a bot (#504, spec
 * 2026-09-24-cez-task-cli). A thin JSON client over the cockpit's own run routes: one JSON
 * object per invocation, and an exit code a caller can branch on without parsing a status.
 */

export const EXIT = { ok: 0, failed: 1, refused: 2, timeout: 3, usage: 64 } as const;

export interface TaskIo {
  stdout(line: string): void;
  /** The whole of stdin, for `--task-file -` / `--text-file -`. */
  stdin?: () => Promise<string>;
  discover?: (options: DiscoverOptions) => Promise<Cockpit>;
  fetch?: FetchFn | undefined;
  open?: (url: string) => void;
}

type FlagSpec = { type: 'string' | 'boolean'; multiple?: boolean; help: string };

const COMMON: Record<string, FlagSpec> = {
  url: { type: 'string', help: '<origin>          Cockpit to use instead of discovery (also HSQ_URL; HSQ_COCKPIT_URL is session-only).' },
  repo: { type: 'string', help: '<dir>            Checkout whose cockpit to find (default: cwd).' },
  help: { type: 'boolean', help: '                 Show help; needs no cockpit.' },
};

interface Operation {
  args: string;
  description: string;
  positionals: [min: number, max: number];
  flags: Record<string, FlagSpec>;
}

const STATUS_VALUES = runStatusSchema.options.join(', ');
const TASK_TEXT_MAX_CHARS = 100_000;
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS;
const TIMEOUT_FLAG: FlagSpec = { type: 'string', help: `<1-${MAX_TIMEOUT_SECONDS}>  Give up after this many seconds (default ${DEFAULT_TIMEOUT_SECONDS}).` };
/** Shared by `wait`, `start --wait` and `log --follow` (E3 Decision 3): attention is the default, settled the opt-in. */
const FOR_FLAG: FlagSpec = {
  type: 'string',
  multiple: true,
  help: '<attention|settled>[,…] attention (default): stop when the task needs you or ends; settled: terminal status (plus execution ended on wait / start --wait). Repeatable or comma-separated.',
};

export const OPERATIONS: Record<string, Operation> = {
  start: {
    args: "--task-file <path|-> | '<task>'",
    description: 'Start a task in the cockpit serving this checkout.',
    positionals: [0, 1],
    flags: {
      'task-file': { type: 'string', help: '<path|->     Read the task from a file, or stdin with -.' },
      'request-id': { type: 'string', help: '<UUID>     Retry-safe id; reuse it when retrying this start.' },
      workflow: { type: 'string', help: '<name>       Workflow (default quick-task).' },
      skill: { type: 'string', help: '<name>          Run one discovered skill instead of a workflow.' },
      runner: { type: 'string', get help() { return `<id>           ${knownRunnerIds().join(' | ')}.`; } },
      backend: { type: 'string', help: '<id>          Alias of --runner.' },
      model: { type: 'string', help: '<model>         Model override.' },
      effort: { type: 'string', help: '<level>       Reasoning effort.' },
      autonomous: { type: 'boolean', help: '         Never park for input; run to completion.' },
      'archive-when-done': { type: 'boolean', help: '  Archive after Done (default off); with --auto-merge-pr, merge first.' },
      'auto-merge-pr': { type: 'boolean', help: '      Merge the task PR after Done when current-head CI and GitHub rules pass (default off); may mark a draft ready.' },
      'no-worktree': { type: 'boolean', help: '      Run in the repo working tree, not a worktree.' },
      workspace: { type: 'string', help: '<owned|shared|project>  Workspace mode (owned: worktree; shared: parent worktree inside a task; project: repo root).' },
      baseline: { type: 'string', help: '<ref>       Committed baseline ref for an owned supervised task (default parent-head).' },
      context: { type: 'string', help: "'<text>'     Selected context text for a supervised task; mutually exclusive with --context-file." },
      'context-file': { type: 'string', help: '<path|->  Read selected context text from a file, or stdin with -.' },
      workers: { type: 'boolean', help: `          Let this task start or resume Squawk workers (overrides project default).` },
      'no-workers': { type: 'boolean', help: `       Do not let this task start or resume Squawk workers (default from project config, or on).` },
      messaging: { type: 'boolean', help: '        Allow new peer-task messages (overrides project default).' },
      'no-messaging': { type: 'boolean', help: '     Block new peer-task messages; worker messages and replies to earlier requests stay (default from project config, or on).' },
      'wake-limit': { type: 'string', help: `<n|none>  Timer wake-ups before the task waits for you, 1-${WAKE_LIMIT_MAX} or none (default from the workflow or project, or ${WAKE_LIMIT_DEFAULT}). For you only: a task cannot set it.` },
      wait: { type: 'boolean', help: '               Then wait until the task needs you or ends (see wait).' },
      for: FOR_FLAG,
      'timeout-seconds': TIMEOUT_FLAG,
      notify: { type: 'boolean', help: '             POST status changes to the project webhook (default off).' },
      'no-notify': { type: 'boolean', help: '          Do not notify the project webhook (the default).' },
    },
  },
  list: {
    args: '',
    description: 'List tasks, newest first: currentStepId when running, pullRequestUrl when done/review, error when failed (first line, 200 characters including … when cut). Workers are left out; address one by id.',
    positionals: [0, 0],
    flags: {
      status: { type: 'string', help: `<s>[,<s>…]     Only these statuses: ${STATUS_VALUES}.` },
      limit: { type: 'string', help: '<n>             At most n rows (default 20).' },
      all: { type: 'boolean', help: '                Include archived tasks.' },
      full: { type: 'boolean', help: '               Print contract ApiRun rows.' },
    },
  },
  status: {
    args: '<id>',
    description: 'Show one task, including the full error when set.',
    positionals: [1, 1],
    flags: { full: { type: 'boolean', help: '               Print the contract ApiRun.' } },
  },
  brief: {
    args: '<id>',
    description: "Print a task's brief as Markdown: its report, what changed since, and what Squawk knows about it. Inside a task: its own or a supervised task's.",
    positionals: [1, 1],
    flags: {},
  },
  log: {
    args: '<id>',
    description: "Print a task's recent transcript as JSON lines, oldest first.",
    positionals: [1, 1],
    flags: {
      since: { type: 'string', help: '<seq>           Only events after this seq.' },
      'max-chars': { type: 'string', help: '<n>        Keep the newest lines within n characters (default 8000).' },
      follow: { type: 'boolean', help: '             Keep streaming until the task needs you or ends (see wait), or the timeout.' },
      for: FOR_FLAG,
      'timeout-seconds': TIMEOUT_FLAG,
    },
  },
  wait: {
    args: '<id>...',
    description: 'Block on the server until the tasks need you (default) or settle; exit 0 done/review/attention, 1 failed/cancelled, 3 timeout.',
    positionals: [1, 32],
    flags: {
      mode: { type: 'string', help: '<one|any|all>    Return on one task (requires 1 id), on the first matching task (default any), or on all of them.' },
      for: FOR_FLAG,
      'timeout-seconds': TIMEOUT_FLAG,
    },
  },
  send: {
    args: "<id> '<text>' | <id> --text-file <path|->",
    description: 'Human input (or supervised task steering/answering inside a task): steer or answer a task. Delivered to a live session, queued before it starts, resumed from a closed session with --resume (examples below).',
    positionals: [1, 2],
    flags: {
      'text-file': { type: 'string', help: '<path|->     Read the text from a file, or stdin with -.' },
      'ask-seq': { type: 'string', help: '<seq>        Answer the pending question with this sequence number.' },
      resume: { type: 'boolean', help: '             Reopen a closed session with this text.' },
      model: { type: 'string', help: '<model>         Model override when reopening with --resume.' },
      effort: { type: 'string', help: '<level>       Reasoning effort override when reopening with --resume.' },
      notify: { type: 'boolean', help: '             Also turn the project webhook on for this task.' },
    },
  },
  notify: {
    args: "<id> [--message '<note>' | --message-file <path|->]",
    description: 'Hand a task to the project webhook (on), or stop notifying it (--off). A worker is refused: notify its parent.',
    positionals: [1, 1],
    flags: {
      off: { type: 'boolean', help: '                Stop notifying the webhook about this task.' },
      message: { type: 'string', help: "'<note>'       Note for the webhook's task.subscribed delivery." },
      'message-file': { type: 'string', help: '<path|->  Read the note from a file, or stdin with -.' },
    },
  },
  stop: { args: '<id>', description: 'Cancel a task.', positionals: [1, 1], flags: {} },
  remove: {
    args: '<id>',
    description: 'Remove a task. Operators delete worktree and history (discarding unlanded work by default); inside a task, removes a supervised task worktree (refusing unlanded work unless --discard-work) and keeps its retained result.',
    positionals: [1, 1],
    flags: {
      'discard-work': { type: 'boolean', help: '      Delete uncommitted changes and unlanded commits.' },
    },
  },
  finish: { args: '<id>', description: 'Close a waiting session as done.', positionals: [1, 1], flags: {} },
  archive: { args: '<id>', description: 'Archive a task.', positionals: [1, 1], flags: {} },
  unarchive: { args: '<id>', description: 'Restore an archived task.', positionals: [1, 1], flags: {} },
  'archive-finished': { args: '', description: 'Archive finished tasks (scheduled runs and owned workers excluded).', positionals: [0, 0], flags: {} },
  diff: {
    args: '<id>',
    description: "Show a task's changes.",
    positionals: [1, 1],
    flags: { stat: { type: 'boolean', help: '               Per-file counts instead of the patch.' } },
  },
  result: {
    args: '<id>',
    description: "Show a task's result (live or stored after worktree removal).",
    positionals: [1, 1],
    flags: {
      diff: { type: 'boolean', help: '               Include bounded diff patch (omitted by default).' },
      'max-chars': { type: 'string', help: `<1-${TASK_RESULT_DIFF_MAX_CHARS}>   Max characters for diff patch (default ${TASK_RESULT_DIFF_DEFAULT_MAX_CHARS}; requires --diff).` },
    },
  },
  open: {
    args: '<id>',
    description: "Print (and open) a task's thread URL.",
    positionals: [1, 1],
    flags: { 'no-open': { type: 'boolean', help: '         Print the URL only.' } },
  },
};

/**
 * The clear contract (#553, #609), printed on every command a bot reads a run's state from.
 * `attention` and `attentionLabel` come from the cockpit's own attention function (the
 * contract's `deriveAttention`), so what the CLI says a run needs is what Needs You shows.
 */
const ATTENTION_HELP_OPERATIONS = new Set(['start', 'wait', 'status', 'list', 'log']);
const ATTENTION_HELP = [
  'Attention — when a task needs you:',
  '  status, list, wait and log --follow carry `attention` (the cockpit bucket) and',
  '  `attentionLabel` (its phrase), derived by the same function as the cockpit\'s Needs You.',
  '  Read those, not the raw status:',
  '  - `waiting` is attention even when no question is pending (a finished turn parks the task);',
  '    a pending question also shows as `question` on status, its context as `questionContext`.',
  '  - `waiting` on its own open PR or timer wait (attentionLabel "waiting for CI", "waiting for merge" or "monitoring")',
  '    is neither settled nor attention: the agent is still watching what it registered. attention: running.',
  '  - a task parked on its own workers ("waiting on 2 workers") is attention: none; keep waiting.',
  '  - a task held by a provider usage limit ("usage limit, resumes <ISO time>") is attention: none;',
  '    it resumes itself at that time.',
  '  - attention: waiting | error | permission ends a wait or a follow; attentionLabel says why',
  '    ("needs you", "needs review", "failed").',
  '  --for attention (default) stops when the task needs you or ends. --for settled is the',
  '  opt-in for autonomous runs and bots that want terminal state only (done/review/failed/cancelled;',
  '  wait and start --wait also wait for execution to end). Repeat --for or pass comma-separated values to combine conditions.',
  '  wait defaults to --mode any (or --mode one for 1 id, --mode all for every id).',
  '  hsq task wait <id>                   # default: stops when the task needs you',
  '  hsq task wait <id> --for settled     # terminal status only',
  "  hsq task start '…' --wait            # returns as soon as the agent parks for follow-up",
  "  hsq task start '…' --wait --autonomous --for settled   # runs to completion, then returns",
  '  hsq task log <id> --follow             # default: stops when the task needs you',
  '  hsq task log <id> --follow --for settled   # streams until a terminal status',
  '',
];

function usage() {
  return { operations: Object.entries(OPERATIONS).map(([name, op]) => ({ name, synopsis: `hsq task ${name} ${op.args}`.trim() })) };
}

function usageError(error: string, detail: Record<string, unknown> = {}): never {
  throw new TaskCliError(EXIT.usage, { code: 'invalid_input', error, ...detail, usage: usage() });
}

export function taskHelp(operation?: string): string {
  const names = operation ? [operation] : Object.keys(OPERATIONS);
  const flags = new Map<string, FlagSpec>();
  for (const name of names) for (const [flag, spec] of Object.entries(OPERATIONS[name]!.flags)) flags.set(flag, spec);
  for (const [flag, spec] of Object.entries(COMMON)) flags.set(flag, spec);
  return [
    `Squawk task — start, watch and steer cockpit tasks from the terminal`, '', 'Usage:',
    '  hsq task [--url <origin> | --repo <dir>] <operation> …',
    ...names.flatMap((name) => {
      const op = OPERATIONS[name]!;
      return [`  hsq task ${name} ${op.args}`.trimEnd(), `    ${op.description}`];
    }), '', 'Options:',
    ...[...flags].map(([flag, spec]) => `  --${flag} ${spec.help}`), '',
    TASK_ADDRESS_HELP,
    ...(names.some((name) => ATTENTION_HELP_OPERATIONS.has(name)) ? ATTENTION_HELP : []),
    ...(names.includes('start') ? [
      'Safe task input (file or stdin):',
      '  hsq task start --task-file task.md',
      "  hsq task start --task-file - <<'EOF'",
      'Fix the `hsq task` docs; keep $(example) literal.',
      'EOF', '',
      'POSIX shells expand backticks and $() in double-quoted arguments',
      'before the CLI receives the text. Do not put raw backticks in double-quoted task arguments.',
      'Use --task-file PATH or --task-file - with a quoted heredoc delimiter as above.',
      "For short tasks, a single-quoted positional argument still works: hsq task start 'Fix the typo'.", '',
    ] : []),
    ...(names.includes('send') ? [
      'Send — steer, answer or reopen:',
      '  delivery: delivered means the live session accepted the text; queued means it is saved',
      '  for a task that has not started; resumed means --resume reopened a closed session.',
      '  Steer while running:',
      "    hsq task send <id> 'Use the retry helper instead'",
      '  Answer a pending question after wait ends with attention: waiting, or status shows question:',
      "    hsq task send <id> 'Use option A'",
      '  Reopen a settled session:',
      "    hsq task send <id> --resume '…'",
      '  Without --resume a closed session returns delivery: not-delivered and a next command.',
      '  Use --text-file <path|-> for multi-line or shell-sensitive text; --text-file - reads stdin.',
      '  See the safe task input / quoting note in hsq task start --help; the same shell rules apply.',
      '',
    ] : []),
    'Commands find the running cockpit that serves this checkout (ports 4321-4370) and print JSON; brief prints Markdown.',
    `notify: start notifies the task webhook set in ${controlLocation('general')} only with --notify;`,
    'the webhook gets task.status, task.question and task.subscribed POSTs.',
    'Exit codes: 0 ok (wait/start --wait: done, review, or stopped for attention) · 1 task failed/cancelled',
    'or message not delivered · 2 no cockpit or refused · 3 timed out · 64 usage error.',
  ].join('\n');
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > TASK_TEXT_MAX_CHARS * 4) usageError('stdin is larger than the 100000-character limit');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

async function readTextFile(path: string): Promise<string> {
  let handle;
  try { handle = await openFile(path, 'r'); } catch { usageError(`cannot read ${path}`); }
  try {
    const buffer = Buffer.alloc(TASK_TEXT_MAX_CHARS * 4 + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > TASK_TEXT_MAX_CHARS * 4) usageError(`${path} is larger than the 100000-character limit`);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}

/** A positional, or `--*-file <path|->`; never both, never empty. */
async function textArgument(io: TaskIo, operation: string, positional: string | undefined, file: string | undefined, what: string): Promise<string> {
  if (positional !== undefined && file !== undefined) usageError(`${operation} takes the ${what} as an argument or a file, not both`);
  const text = file === undefined ? positional : file === '-' ? await (io.stdin ?? readStdin)() : await readTextFile(file);
  if (text === undefined || !text.trim()) usageError(`${operation} is missing the ${what}`);
  if (text.length > TASK_TEXT_MAX_CHARS) usageError(`${what} is longer than ${TASK_TEXT_MAX_CHARS} characters`);
  return text;
}

/** Every `--flag` before the operation must be COMMON; a value is `--flag=value` or the next token. */
function leadingOptions(argv: string[]): { leading: Values; index: number } {
  // Only COMMON belongs before the operation. Keep the operation's existing strict
  // parseArgs path below, including its handling of positionals and repeated flags.
  const leading: Values = {};
  let index = 0;
  while (argv[index]?.startsWith('-')) {
    const token = argv[index]!;
    const equals = token.indexOf('=');
    const option = equals === -1 ? token : token.slice(0, equals);
    const flag = option === '-h' ? 'help' : option.startsWith('--') ? option.slice(2) : option;
    if (!Object.hasOwn(COMMON, flag)) {
      usageError(`unknown option '${option}' before the operation; only --url, --repo and --help go there`);
    }
    if (leading[flag] !== undefined) usageError(`duplicate option '--${flag}'`);
    if (COMMON[flag]!.type === 'boolean') {
      if (equals !== -1) usageError(`option '${option}' does not take a value`);
      leading[flag] = true;
    } else {
      const value = equals === -1 ? argv[++index] : token.slice(equals + 1);
      if (value === undefined || value === '' || value.startsWith('--')) usageError(`option '${option}' requires a value`);
      leading[flag] = value;
    }
    index += 1;
  }
  return { leading, index };
}

/** The operation's strict parseArgs path: only its flags plus COMMON, positionals allowed. */
function strictParse(name: string, argv: string[], index: number, operation: Operation): ReturnType<typeof parseArgs> {
  const options = Object.fromEntries(
    Object.entries({ ...operation.flags, ...COMMON }).map(([flag, spec]) => [flag, { type: spec.type, ...(spec.multiple ? { multiple: true } : {}) }]),
  ) as Record<string, { type: 'string' | 'boolean' }>;
  try {
    return parseArgs({ args: argv.slice(index + 1), options, allowPositionals: true, strict: true });
  } catch (error) {
    usageError(`${name}: ${error instanceof Error ? error.message : 'invalid arguments'}`);
  }
}

/** Leading COMMON options fill gaps only: a same-named operation flag already present is a duplicate. */
function applyLeading(values: Values, leading: Values): void {
  for (const [flag, value] of Object.entries(leading)) {
    if (values[flag] !== undefined) usageError(`duplicate option '--${flag}'`);
    values[flag] = value;
  }
}

function parseOperation(argv: string[]) {
  const { leading, index } = leadingOptions(argv);
  const name = argv[index];
  if (name === undefined) usageError('missing operation');
  const operation = OPERATIONS[name];
  if (!operation) usageError(`unknown operation '${name}'`);
  const parsed = strictParse(name, argv, index, operation);
  const values = parsed.values as Values;
  applyLeading(values, leading);
  if (!values.help) {
    const [min, max] = operation.positionals;
    if (parsed.positionals.length < min) usageError(`${name} is missing a positional`);
    if (parsed.positionals.length > max) usageError(`${name} has an extra argument`);
  }
  return { name, values, positionals: parsed.positionals };
}

function positiveInt(value: Values[string], flag: string, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) {
    usageError(`--${flag} must be an integer from 1 to ${max}`);
  }
  return Number(value);
}

function nonNegativeInt(value: Values[string], flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) usageError(`--${flag} must be a non-negative integer`);
  return Number(value);
}

function timeoutMs(values: Values, maxSeconds = MAX_TIMEOUT_SECONDS): number {
  return (positiveInt(values['timeout-seconds'], 'timeout-seconds', maxSeconds) ?? DEFAULT_TIMEOUT_SECONDS) * 1_000;
}

function oneOf<T extends string>(value: Values[string], flag: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value as T)) usageError(`--${flag} must be one of ${allowed.join(', ')}`);
  return value as T;
}

const WAIT_FOR_VALUES: readonly WaitFor[] = ['attention', 'settled'];
const TASK_ACTOR_WAIT_FOR_VALUES: readonly WaitFor[] = ['attention', 'settled', 'message'];

function parseWaitFor(values: Values, allowMessage: boolean): WaitFor[] | undefined {
  const raw = values.for;
  if (raw === undefined) return undefined;
  const allowed = allowMessage ? TASK_ACTOR_WAIT_FOR_VALUES : WAIT_FOR_VALUES;
  const inputs = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const seen = new Set<WaitFor>();
  for (const chunk of inputs) {
    const parts = chunk.split(',').map((entry) => entry.trim()).filter(Boolean);
    if (parts.length === 0) usageError(`--for must be one of ${allowed.join(', ')}`);
    for (const part of parts) {
      if (!allowed.includes(part as WaitFor)) usageError(`--for must be one of ${allowed.join(', ')}`);
      seen.add(part as WaitFor);
    }
  }
  if (seen.size === 0) usageError(`--for must be one of ${allowed.join(', ')}`);
  return [...seen];
}

function waitFor(values: Values, allowMessage = false): WaitFor[] {
  return parseWaitFor(values, allowMessage) ?? [...DEFAULT_WAIT_FOR];
}

function waitMode(values: Values): WaitMode {
  return oneOf<WaitMode>(values.mode, 'mode', taskWaitHttpModeSchema.options, DEFAULT_WAIT_MODE);
}

function listLimit(values: Values): number {
  return positiveInt(values.limit, 'limit', 1_000) ?? 20;
}

function logSince(values: Values): number {
  return nonNegativeInt(values.since, 'since') ?? 0;
}

function logMaxChars(values: Values): number {
  return positiveInt(values['max-chars'], 'max-chars', 1_000_000) ?? 8_000;
}

function resultMaxChars(values: Values): number | undefined {
  return positiveInt(values['max-chars'], 'max-chars', TASK_RESULT_DIFF_MAX_CHARS);
}

function validateResultFlags(values: Values, positionals: string[]): void {
  const id = positionals[0];
  if (!id || !taskResultAddressSchema.safeParse(id).success) usageError(`invalid task id '${id ?? ''}'`);
  if (values['max-chars'] !== undefined && !values.diff) usageError('--max-chars needs --diff');
  resultMaxChars(values);
}

function statuses(value: Values[string]) {
  if (typeof value !== 'string') return undefined;
  const list = value.split(',').map((entry) => entry.trim()).filter(Boolean);
  const invalid = list.find((entry) => !runStatusSchema.safeParse(entry).success);
  if (invalid) usageError(`unknown status '${invalid}'; one of ${STATUS_VALUES}`);
  return new Set(list);
}

function startWorkspace(values: Values): TaskWorkspaceKind | undefined {
  if (values.workspace === undefined) return undefined;
  return oneOf<TaskWorkspaceKind>(values.workspace, 'workspace', taskWorkspaceKindSchema.options, 'owned');
}

const CONFLICTING_BOOLEAN_FLAGS = [
  ['notify', 'no-notify'],
  ['workers', 'no-workers'],
  ['messaging', 'no-messaging'],
] as const;

function validateConflictingToggleFlags(values: Values): void {
  for (const [on, off] of CONFLICTING_BOOLEAN_FLAGS) {
    if (values[on] && values[off]) usageError(`--${on} and --${off} cannot be used together`);
  }
}

function validateStartFlags(values: Values): void {
  const issue = skillFlagIssue({
    skill: values.skill as string | undefined,
    workflow: values.workflow as string | undefined,
  });
  if (issue) usageError(issue);
  const runner = runnerFlag({ runner: values.runner as string | undefined, backend: values.backend as string | undefined });
  if (runner.issue) usageError(runner.issue);
  const workspace = startWorkspace(values);
  if (values['no-worktree'] && workspace !== undefined && workspace !== 'project') {
    usageError(`--no-worktree cannot be combined with --workspace ${workspace}`);
  }
  if (values.baseline !== undefined) {
    const trimmed = typeof values.baseline === 'string' ? values.baseline.trim() : '';
    if (!trimmed || trimmed.length > 256) usageError('--baseline must be 1 to 256 non-whitespace characters');
  }
  if (values.context !== undefined && values['context-file'] !== undefined) {
    usageError('start takes context as --context or --context-file, not both');
  }
  if (values['task-file'] === '-' && values['context-file'] === '-') {
    usageError('start cannot read both --task-file and --context-file from stdin');
  }
  validateConflictingToggleFlags(values);
  if (values['wake-limit'] !== undefined) wakeLimitFlag(values['wake-limit'] as string);
  if (values.for !== undefined && !values.wait) usageError('--for needs --wait');
}

function validateSendFlags(values: Values): void {
  nonNegativeInt(values['ask-seq'], 'ask-seq');
  if ((values.model !== undefined || values.effort !== undefined) && !values.resume) {
    usageError('--model and --effort need --resume');
  }
}

function validateLogFlags(values: Values, inSession: boolean): void {
  if (values.for !== undefined && !values.follow) usageError('--for needs --follow');
  if (inSession && values.follow) {
    usageError('log --follow is not available inside a task; use hsq task wait and hsq task log instead');
  }
  logMaxChars(values);
}

/** Every flag check `execute` makes, run up front so a bad flag never waits on discovery. */
function validateFlags(name: string, values: Values, positionals: string[], inSession: boolean): void {
  if (name === 'start') validateStartFlags(values);
  if (name === 'send') validateSendFlags(values);
  if (name === 'log') validateLogFlags(values, inSession);
  if (name === 'result') validateResultFlags(values, positionals);
  // Strict parseArgs gives each flag only to the operations that list it.
  if (values.off && (values.message !== undefined || values['message-file'] !== undefined)) usageError('--off takes no note');
  statuses(values.status);
  listLimit(values);
  const mode = waitMode(values);
  if (name === 'wait' && mode === 'one' && positionals.length !== 1) usageError('--mode one requires exactly one task id');
  waitFor(values, inSession && name === 'wait');
  logSince(values);
  const maxTimeout = inSession && name !== 'log' ? TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS : MAX_TIMEOUT_SECONDS;
  if (name === 'wait' || name === 'log' || values.wait) timeoutMs(values, maxTimeout);
}

async function refuseWorkerNotify(cockpit: Cockpit, id: string): Promise<void> {
  const parentId = workerParent(await getRun(cockpit, id));
  if (parentId !== undefined) {
    usageError(`task ${id} is a worker of task ${parentId}; notify the parent instead: hsq task notify ${parentId}`, { parentId });
  }
}

type Values = Record<string, string | boolean | string[] | undefined>;

function wakeLimitFlag(value: string): WakeLimit {
  const parsed = wakeLimitSchema.safeParse(value === 'none' ? value : /^\d+$/.test(value) ? Number(value) : undefined);
  return parsed.success ? parsed.data : usageError(`--wake-limit must be none or an integer between 1 and ${WAKE_LIMIT_MAX}`);
}

/** The start flags that set a task option, each sent only when given, so an absent flag keeps the server default. */
function startToggles(values: Values) {
  return {
    ...(values.autonomous ? { autonomous: true } : {}),
    ...(values['archive-when-done'] ? { archiveWhenDone: true } : {}),
    ...(values['auto-merge-pr'] ? { autoMergePr: true } : {}),
    ...(values['no-worktree'] ? { worktree: false } : {}),
    ...(values['no-workers'] ? { allowWorkers: false } : values.workers ? { allowWorkers: true } : {}),
    ...(values['no-messaging'] ? { allowMessaging: false } : values.messaging ? { allowMessaging: true } : {}),
    ...(values['wake-limit'] === undefined ? {} : { wakeLimit: wakeLimitFlag(values['wake-limit'] as string) }),
  };
}
/** Text is printed as it is, anything else as JSON. */
type Printer = (value: unknown) => void;

function parkedFields(waited: Awaited<ReturnType<typeof waitForTasks>>) {
  return parkedWaitFields(waited, { includeMessage: true });
}

async function readStartContext(io: TaskIo, values: Values, task: string): Promise<{ text: string } | undefined> {
  if (values.context === undefined && values['context-file'] === undefined) return undefined;
  const file = values['context-file'] as string | undefined;
  const text = file === undefined
    ? (values.context as string)
    : file === '-'
      ? await (io.stdin ?? readStdin)()
      : await readTextFile(file);
  if (task.length + text.length > TASK_TEXT_MAX_CHARS) {
    usageError(`task and context text must be at most ${TASK_TEXT_MAX_CHARS} characters`);
  }
  return { text };
}

async function start(cockpit: Cockpit, values: Values, task: string, context: { text: string } | undefined, print: Printer): Promise<number> {
  const isTask = cockpit.actor === 'task';
  const waitMs = values.wait ? timeoutMs(values, isTask ? TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS : MAX_TIMEOUT_SECONDS) : undefined;
  const { runner } = runnerFlag({ runner: values.runner as string | undefined, backend: values.backend as string | undefined });
  // The webhook is opt-in: only `--notify` subscribes the task, and the server refuses it on a
  // project with no webhook (400 with a hint). `--no-notify` stays accepted for older scripts.
  const notify = values['no-notify'] ? false : values.notify ? true : undefined;
  const started = await startTask(cockpit, {
    task,
    requestId: values['request-id'] as string | undefined,
    workflow: values.workflow as string | undefined,
    skill: values.skill as string | undefined,
    runner,
    model: values.model as string | undefined,
    effort: values.effort as string | undefined,
    workspace: startWorkspace(values),
    baseline: typeof values.baseline === 'string' ? values.baseline.trim() : undefined,
    context,
    ...startToggles(values),
    notify,
  });
  if (waitMs === undefined) { print(started); return EXIT.ok; }
  const explicitFor = parseWaitFor(values, isTask);
  const waited = await waitForTasks(cockpit, {
    ids: [started.id],
    mode: DEFAULT_WAIT_MODE,
    ...(explicitFor !== undefined ? { for: explicitFor } : isTask ? {} : { for: [...DEFAULT_WAIT_FOR] }),
    timeoutMs: waitMs,
  });
  const { matched: _matched, reason: _reason, ...final } = waited.runs[0]!;
  print({ ...started, ...final, for: waited.for, timedOut: waited.timedOut, ...parkedFields(waited) });
  return waited.exitCode;
}

async function send(cockpit: Cockpit, values: Values, id: string, text: string, print: Printer): Promise<number> {
  if (values.notify) await refuseWorkerNotify(cockpit, id);
  // Before the message, so the status change it causes is already reported.
  const notified = values.notify ? { notify: webhooksOn(await setTaskNotify(cockpit, id, true, undefined)) } : {};
  const result = await sendTaskMessage(cockpit, {
    id,
    text,
    resume: values.resume === true,
    askSeq: nonNegativeInt(values['ask-seq'], 'ask-seq'),
    model: values.model as string | undefined,
    effort: values.effort as string | undefined,
  }, { closedHintStyle: 'cli' });
  print({ ...result, ...notified });
  return result.delivery === 'not-delivered' ? EXIT.failed : EXIT.ok;
}

async function notify(cockpit: Cockpit, id: string, values: Values, text: string | undefined, print: Printer): Promise<number> {
  // --off stays open so a subscription made before this guard can still be undone.
  if (!values.off) await refuseWorkerNotify(cockpit, id);
  const run = await setTaskNotify(cockpit, id, !values.off, text);
  print({ id: run.id, notify: webhooksOn(run), ...(text === undefined ? {} : { message: true }) });
  return EXIT.ok;
}

async function wait(cockpit: Cockpit, values: Values, positionals: string[], print: Printer): Promise<number> {
  const isTask = cockpit.actor === 'task';
  const explicitFor = parseWaitFor(values, isTask);
  const waited = await waitForTasks(cockpit, {
    ids: positionals,
    mode: waitMode(values),
    ...(explicitFor !== undefined ? { for: explicitFor } : isTask ? {} : { for: [...DEFAULT_WAIT_FOR] }),
    timeoutMs: timeoutMs(values, isTask ? TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS : MAX_TIMEOUT_SECONDS),
  });
  print({ for: waited.for, runs: waited.runs, timedOut: waited.timedOut, ...parkedFields(waited) });
  return waited.exitCode;
}

async function log(cockpit: Cockpit, id: string, io: TaskIo, values: Values): Promise<number> {
  const since = logSince(values);
  const maxChars = logMaxChars(values);
  // An unknown run is the history route's 404, passed through. Without --follow the replay
  // ends at its boundary; the deadline is only a backstop there.
  return readLog(cockpit, await resolveTaskId(cockpit, id, 'inspect'), {
    afterSeq: since, maxChars, follow: values.follow === true, for: waitFor(values),
    deadline: Date.now() + (values.follow ? timeoutMs(values) : 45_000),
    print: (line) => io.stdout(line),
  });
}

async function status(cockpit: Cockpit, id: string, values: Values, print: Printer): Promise<number> {
  print(await getTaskStatus(cockpit, { id, full: values.full === true }));
  return EXIT.ok;
}

async function brief(cockpit: Cockpit, id: string, print: Printer): Promise<number> {
  print((await getTaskBrief(cockpit, id)).trimEnd());
  return EXIT.ok;
}

async function list(cockpit: Cockpit, values: Values, print: Printer): Promise<number> {
  print(await listTasks(cockpit, {
    statuses: statuses(values.status),
    limit: listLimit(values),
    all: values.all === true,
    full: values.full === true,
  }));
  return EXIT.ok;
}

async function stop(cockpit: Cockpit, id: string, print: Printer): Promise<number> {
  print(await stopTask(cockpit, id));
  return EXIT.ok;
}

async function remove(cockpit: Cockpit, id: string, values: Values, print: Printer): Promise<number> {
  const removed = await removeTask(cockpit, {
    id,
    ...(values['discard-work'] ? { discardWork: true } : {}),
  });
  print(removed);
  return removed.state === 'incomplete' ? EXIT.failed : EXIT.ok;
}

async function finish(cockpit: Cockpit, id: string, print: Printer): Promise<number> {
  print(await finishTask(cockpit, id));
  return EXIT.ok;
}

async function archive(cockpit: Cockpit, name: string, id: string, print: Printer): Promise<number> {
  print(await archiveTask(cockpit, id, name === 'archive'));
  return EXIT.ok;
}

async function archiveFinished(cockpit: Cockpit, print: Printer): Promise<number> {
  print(await archiveFinishedTasks(cockpit));
  return EXIT.ok;
}

async function diff(cockpit: Cockpit, id: string, values: Values, print: Printer): Promise<number> {
  print(await getTaskDiff(cockpit, { id, stat: values.stat === true }));
  return EXIT.ok;
}

async function result(cockpit: Cockpit, id: string, values: Values, print: Printer): Promise<number> {
  const includeDiff = values.diff === true;
  print(await getTaskResult(cockpit, {
    id,
    includeDiff,
    ...(includeDiff ? { maxChars: resultMaxChars(values) } : {}),
  }));
  return EXIT.ok;
}

async function open(cockpit: Cockpit, io: TaskIo, id: string, values: Values, print: Printer): Promise<number> {
  const run = await getRun(cockpit, id);
  const url = threadUrl(cockpit, run.id);
  if (!values['no-open']) (io.open ?? openUrl)(url);
  print({ id: run.id, url, opened: !values['no-open'] });
  return EXIT.ok;
}

/** One helper per operation, so this switch stays a dispatcher under the complexity limit. */
async function execute(
  name: string, cockpit: Cockpit, io: TaskIo, values: Values, positionals: string[], text: string | undefined, context: { text: string } | undefined, print: Printer,
): Promise<number> {
  const id = positionals[0]!;
  switch (name) {
    case 'start':
      return start(cockpit, values, text!, context, print);
    case 'send':
      return send(cockpit, values, id, text!, print);
    case 'notify':
      return notify(cockpit, id, values, text, print);
    case 'wait':
      return wait(cockpit, values, positionals, print);
    case 'log':
      return log(cockpit, id, io, values);
    case 'status':
      return status(cockpit, id, values, print);
    case 'brief':
      return brief(cockpit, id, print);
    case 'list':
      return list(cockpit, values, print);
    case 'stop':
      return stop(cockpit, id, print);
    case 'remove':
      return remove(cockpit, id, values, print);
    case 'finish':
      return finish(cockpit, id, print);
    case 'archive':
    case 'unarchive':
      return archive(cockpit, name, id, print);
    case 'archive-finished':
      return archiveFinished(cockpit, print);
    case 'diff':
      return diff(cockpit, id, values, print);
    case 'result':
      return result(cockpit, id, values, print);
    case 'open':
      return open(cockpit, io, id, values, print);
    default:
      return usageError(`unknown operation '${name}'`);
  }
}

/** True whenever task-context or session-controller env vars pin this process to a task session. */
function hasTaskSessionEnv(env: NodeJS.ProcessEnv): boolean {
  return inTaskContext(env)
    || hasNonEmptyProductEnv('DELEGATION_URL', env)
    || hasNonEmptyProductEnv('DELEGATION_TOKEN', env);
}

function createRedactingPrinter(env: NodeJS.ProcessEnv, stdout: (line: string) => void): Printer {
  const token = productEnv('DELEGATION_TOKEN', env);
  return (value) => {
    let line = typeof value === 'string' ? value : JSON.stringify(value);
    if (token) line = line.replaceAll(token, '[REDACTED]');
    stdout(line);
  };
}

function readOperationText(name: string, io: TaskIo, values: Values, positionals: string[]): Promise<string | undefined> {
  if (name === 'start') return textArgument(io, 'start', positionals[0], values['task-file'] as string | undefined, 'task');
  if (name === 'send') return textArgument(io, 'send', positionals[1], values['text-file'] as string | undefined, 'text');
  if (values.message !== undefined || values['message-file'] !== undefined) {
    return textArgument(io, 'notify', values.message as string | undefined, values['message-file'] as string | undefined, 'note');
  }
  return Promise.resolve(undefined);
}

const IGNORED_COCKPIT_URL_HINT = 'HSQ_COCKPIT_URL is ignored outside a task session; pass --url or set HSQ_URL to target a specific cockpit';

function withIgnoredCockpitUrlHint(error: unknown, env: NodeJS.ProcessEnv, hasExplicitUrl: boolean): unknown {
  if (hasExplicitUrl || !hasNonEmptyProductEnv('COCKPIT_URL', env)) return error;
  if (!(error instanceof TaskCliError) || error.body.code !== 'no-cockpit') return error;
  const existing = typeof error.body.hint === 'string' && error.body.hint ? `${error.body.hint}; ` : '';
  return new TaskCliError(error.exitCode, { ...error.body, hint: `${existing}${IGNORED_COCKPIT_URL_HINT}` }, error.retryable);
}

async function resolveCommandCockpit(inSession: boolean, env: NodeJS.ProcessEnv, values: Values, io: TaskIo): Promise<Cockpit> {
  if (inSession) return resolveSessionCockpit(env, io.fetch);
  const override = resolveUrlOverride(values.url as string | undefined, env);
  try {
    return await (io.discover ?? discoverCockpit)({
      url: override.url,
      ...(override.urlSource ? { urlSource: override.urlSource } : {}),
      repoDir: resolve((values.repo as string | undefined) ?? process.cwd()),
    });
  } catch (error) {
    throw withIgnoredCockpitUrlHint(error, env, override.url !== undefined);
  }
}

export async function runTaskCommand(argv: string[], env: NodeJS.ProcessEnv, io: TaskIo = { stdout: (line) => console.log(line) }): Promise<number> {
  const print = createRedactingPrinter(env, io.stdout);
  try {
    if (argv.length === 1 && (argv[0] === '-h' || argv[0] === '--help')) {
      io.stdout(taskHelp());
      return EXIT.ok;
    }
    const { name, values, positionals } = parseOperation(argv);
    if (values.help) {
      io.stdout(taskHelp(name));
      return EXIT.ok;
    }
    const inSession = hasTaskSessionEnv(env);
    if (inSession && (values.url !== undefined || values.repo !== undefined)) {
      usageError('A task session uses its own controller; --url and --repo are unavailable.');
    }
    // Input is judged before any cockpit is looked for: a usage error is exit 64 whether or not
    // a cockpit is running, and stdin is read once, here.
    const text = await readOperationText(name, io, values, positionals);
    validateFlags(name, values, positionals, inSession);
    const context = name === 'start' ? await readStartContext(io, values, text!) : undefined;
    const cockpit = await resolveCommandCockpit(inSession, env, values, io);
    return await execute(name, cockpit, io, values, positionals, text, context, print);
  } catch (error) {
    if (error instanceof TaskCliError) {
      print(error.body);
      return error.exitCode;
    }
    print({ code: 'internal', error: error instanceof Error ? error.message : String(error) });
    return EXIT.refused;
  }
}
