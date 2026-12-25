import type { AskErrorCode, DoneDeliveredInput, DoneErrorCode, DoneOwedInput, WaitErrorCode, Wait } from '@open-mercato/cezar-contract/waits';
import { NOTE_MAX, TIMER_MAX_SECONDS, TIMER_MIN_SECONDS, WAIT_MESSAGE_MAX } from '@open-mercato/cezar-contract/wait-limits';
import { MESSAGING_OFF } from '../core/delegation-error.ts';
import { ASK_LIMITS } from '@open-mercato/cezar-contract/ask-schema';
import { REPORT_ISSUES_MAX, TASK_REPORT_LIMITS, type SquawkReportAnswer } from '@open-mercato/cezar-contract/task-report';
import { CARD_OPEN_LIMIT } from '@open-mercato/cezar-contract/cards';
import type { CiWaitErrorCode } from '@open-mercato/cezar-contract';
import { advertisedWaitInputs, hasRegisteredWaitKind, type WaitInputDescriptor } from '../workflows/run/wait-kind-registry.ts';
import type { z } from 'zod';

/** Safe diagnostics shared by the manager and private transport. Never forward raw errors. */
const messages: Record<CiWaitErrorCode, string> = {
  wait_conflict: 'A different CI wait is already active for this run.',
  unsupported_host: 'No forge serves the host of this pull request URL. Squawk waits on pull requests of github.com and of the hosts its forge plugins add.',
  gh_missing: 'Install GitHub CLI (gh) to wait for CI.',
  authentication: 'Authenticate GitHub CLI with gh auth login and retry.',
  inaccessible_pr: 'The pull request is inaccessible; check its URL and GitHub permissions.',
  capacity: 'CI wait registration capacity is exhausted; retry later.',
  persistence: 'CI wait could not be saved; check local storage and retry.',
  query_timeout: 'GitHub metadata lookup timed out; check connectivity and retry.',
  invalid_request: 'Invalid squawk_wait arguments, and Squawk cannot tell which field is the cause. Check every field against the squawk_wait input schema.',
  malformed_data: 'GitHub returned invalid CI metadata; check the pull request and retry.',
  output_limit: 'GitHub CI metadata exceeded the output limit; inspect the pull request before retrying.',
  command_failed: 'The GitHub CI query failed; check GitHub CLI connectivity and retry.',
  unavailable: 'CI tool unavailable: registration failed. Retry from the current session.',
  unauthorized: 'CI tool unavailable: session capability is missing or revoked. Use the current session tool.',
  manager_disposed: 'The run manager was disposed. Resume the task in a running cockpit before waiting for CI.',
  capability_revoked: 'The CI session capability was revoked. Use the current session tool.',
  run_missing: 'The run no longer exists. Start or resume an existing task before waiting for CI.',
  run_not_running: 'The run is not running or waiting. Resume it before registering a CI wait.',
  run_stopping: 'The run is stopping. Wait for it to stop, then resume before registering a CI wait.',
  session_replaced: 'The session was replaced or there is no active session. Use the current session tool after resuming.',
  session_closed: 'The agent session is closed. Resume the task before registering a CI wait.',
  run_cancelled: 'The run was cancelled. Resume it before registering a CI wait.',
  finish_requested: 'Run finish was requested. Complete that transition before resuming and registering a CI wait.',
  generation_mismatch: 'This CI tool belongs to an earlier session. Use the current session tool.',
  worker_wait_pending: 'A worker wait is still pending, including any result awaiting delivery. End your turn to receive its result, then retry the CI wait.',
  worker_execution_stopped: 'Worker execution has stopped. Ask the parent to resume the worker before waiting for CI.',
  root_finish_pending: 'The parent is finishing. Complete that transition before resuming and registering a CI wait.',
  registration_aborted: 'CI registration was interrupted during lookup. Retry from the current turn if a wait is still needed.',
  turn_changed: 'The agent turn changed during CI lookup. Register the wait again from the current turn.',
};

export function ciErrorMessage(code: CiWaitErrorCode): string {
  return messages[code];
}

/** hearsay-tools/cezarion#2397: a launch refused because the lifecycle tools could not start. */
export function toolsUnavailableMessage(detail: string, directory: string | undefined): string {
  const where = directory ? `a private socket directory in ${directory}` : 'a private named pipe';
  const fix = directory ? `Free space in ${directory} or fix its permissions` : 'Fix the cause';
  return `Squawk tools could not start: ${detail}. Every agent session needs ${where}. ${fix}, then Continue the task.`;
}

/**
 * hearsay-tools/cezarion#2397: every agent session needs the lifecycle tools, so a controller that
 * cannot start fails the launch with this error. Its message names the cause and the fix.
 */
export class ToolsUnavailableError extends Error {
  constructor(readonly detail: string, readonly directory: string | undefined) {
    super(toolsUnavailableMessage(detail, directory));
    this.name = 'ToolsUnavailableError';
  }
}

// hearsay-tools/cezarion#1233: `squawk_wait` refusals. Each names what the agent can do next.
const waitMessages: Partial<Record<WaitErrorCode, string>> = {
  duplicate_deadline: 'Deadline change refused. The retained wait is still active with its original deadline. Do not cancel it to remove a duplicate.',
  operation_conflict: 'This operation_id belongs to different arguments. Retry the original arguments or use a new operation_id.',
  outcome_unknown: 'Registration outcome is unknown. Retry the same operation_id and arguments to recover its receipt; do not assume nothing was created or add a fallback wait.',
  timers_disabled: 'Automatic re-checks are turned off for this workspace (Park until resumed). Do not register a timer; end your turn and the user resumes the task.',
  wake_budget_spent: 'This run spent its automatic wakes. Do not register another timer; call squawk_ask if you need the user, or end your turn. Only a message from the user continues the task and starts the count again. The user can also raise the timer wake-up limit in Task settings, for the timers after that message.',
  capacity: `Squawk cannot open another wait now: this run has the maximum open waits, or the CI watcher is full. Cancel a wait you no longer need with squawk_cancel_wait, or retry later.`,
  messaging_off: MESSAGING_OFF,
  denied_scope: 'This run cannot wait on those tasks or requests: wait only on workers you own (a parent with the wait permission), on peer root tasks of this project without mixing supervised and peer ids, or on requests you sent that are still accepted.',
  // hearsay-tools/cezarion#1446: process waits.
  exit_file_outside: `exit_file must be the \`exitFile\` that \`hsq job start\` printed for this pid, or inside the task worktree or the Squawk temp directory that $TMPDIR names, with no symlink leading out. If $TMPDIR is not under .ai/squawk or a cez-agent directory, use a git-ignored path in the worktree. For a command that writes its own status file somewhere else, leave exit_file out: wait on pid alone, and read that file after the wake.`,
  process_not_allowed: `Squawk cannot wait on that PID: it is Squawk itself or an agent session, which ends only with the session. Pass the \`pid\` that the job start command printed for the background command.`,
  process_not_owned: `That PID belongs to another user, so Squawk cannot tell whether it is the process you started. Pass the PID of a command you started yourself.`,
};

export function waitErrorMessage(code: WaitErrorCode): string {
  if (code === 'denied_scope' && !hasRegisteredWaitKind('request')) {
    return 'This run cannot wait on those tasks: wait only on workers you own (a parent with the wait permission), or on peer root tasks of this project without mixing supervised and peer ids.';
  }
  return waitMessages[code] ?? messages[code as CiWaitErrorCode];
}

// hearsay-tools/cezarion#1234: `squawk_ask` refusals. A question never meets a CI lookup, so none
// borrows the CI wording.
const askMessages: Record<AskErrorCode, string> = {
  autonomous_run: 'This is an autonomous run: do not wait for the user. Make a reasonable assumption and continue; the user can steer you at any time.',
  capacity: `Squawk cannot open another wait now: this run has the maximum open waits. Cancel a wait you no longer need with squawk_cancel_wait, then ask again.`,
  cards_full: `This task has the maximum open supervisor cards (${CARD_OPEN_LIMIT}); open_cards lists them. Clear a card you no longer need with squawk_action clear, or end your turn and ask again after the user answers.`,
  invalid_request: 'Invalid squawk_ask arguments.',
  persistence: 'Your question could not be saved; retry once, and if it fails again ask it in your final message.',
  unavailable: `Squawk could not show your question now. Retry once; if it fails again, ask it in your final message.`,
  unauthorized: `This session's Squawk tools are missing or revoked. Use the current session tool.`,
  manager_disposed: 'The run manager was disposed. Ask your question in your final message.',
  capability_revoked: `This session's Squawk tools were revoked. Use the current session tool.`,
  run_missing: 'The run no longer exists.',
  run_not_running: 'The run is not running or waiting. Resume it before asking.',
  run_stopping: 'The run is stopping. End your turn; it stops without your question.',
  session_replaced: 'The session was replaced or there is no active session. Use the current session tool after resuming.',
  session_closed: 'The agent session is closed. Resume the task before asking.',
  run_cancelled: 'The run was cancelled.',
  finish_requested: 'Finish was already requested for this run. End your turn.',
  generation_mismatch: 'This tool belongs to an earlier session. Use the current session tool.',
  worker_wait_pending: 'A worker wait is still pending, including any result awaiting delivery. End your turn to receive its result, then ask again if you still need the user.',
  worker_execution_stopped: 'Worker execution has stopped. Ask the parent to resume the worker before asking.',
  root_finish_pending: 'The parent is finishing. End your turn; the parent completes that transition.',
  attachment_not_found: 'An attachment names no published artifact of this task or of a worker it owns.',
};

export function askErrorMessage(code: AskErrorCode): string {
  return askMessages[code];
}

const L = ASK_LIMITS;
const ASK_FIELDS = `squawk_ask takes context and questions: context of 1–${L.context} characters of Markdown, shown above the card, and 1–${L.questions} questions with unique texts, each with a header of 1–${L.header} characters, a question of 1–${L.question} characters, an optional id of 1–${L.id} characters, and either ${L.minOptions}–${L.maxOptions} options with unique labels of 1–${L.label} characters and descriptions of at most ${L.description} characters, or no options for an open question`;
/** hearsay-tools/cezarion#1428: a rejected call never reaches the user. hearsay-tools/cezarion#1458:
 *  the detail cut from a question belongs in `context`, which the user reads above the card. */
const ASK_CONTEXT = 'The user never sees a rejected call. Put the draft, findings, evidence and option meanings in context, and keep each question short.';
const ASK_FIELD_RULES: Record<string, string> = {
  context: `must be 1–${L.context} characters of Markdown`,
  questions: `must be a list of 1–${L.questions} questions with unique texts`,
  question_entry: 'must be an object with a header and a question',
  id: `must be 1–${L.id} characters`,
  header: `must be 1–${L.header} characters`,
  question: `must be 1–${L.question} characters`,
  options: `must be ${L.minOptions}–${L.maxOptions} options with unique labels, or left out for an open question`,
  option_entry: 'must be an object with a label and an optional description',
  label: `must be 1–${L.label} characters`,
  description: `must be at most ${L.description} characters`,
  multiSelect: 'must be true or false',
};

/** The rule for one failing path: its last field, or the entry of the list an index points into. */
function askFieldRule(path: readonly PropertyKey[]): string | undefined {
  const last = path.at(-1);
  if (typeof last === 'number') return ASK_FIELD_RULES[path.at(-2) === 'options' ? 'option_entry' : 'question_entry'];
  return typeof last === 'string' ? ASK_FIELD_RULES[last] : undefined;
}

/** One schema issue with its field first. Zod's texts name limits and keys, never the value sent. */
function namedIssue(issue: z.core.$ZodIssue): string {
  const field = issue.path.join('.');
  const message = issue.message.slice(0, 400);
  return field ? `\`${field}\`: ${message}` : message;
}

/** `squawk_action`: every failing field, by name. */
export function actionInvalidInput(error: z.ZodError): string {
  return error.issues.slice(0, REPORT_ISSUES_MAX).map(namedIssue).join('; ') || 'Invalid squawk_action arguments.';
}

/** Names every failing field with its limit, never the value the agent sent. */
export function askInvalidInput(error?: z.ZodError): string {
  const tail = `${ASK_CONTEXT} ${ASK_FIELDS}.`;
  const issue = error?.issues[0];
  if (issue?.code === 'unrecognized_keys' && issue.path[0] !== 'attachments') return `Unknown field ${issue.keys.map(key => JSON.stringify(key.slice(0, 64))).join(', ')}. ${tail}`;
  const failures = new Map<string, string>();
  for (const entry of error?.issues ?? []) {
    if (entry.path[0] === 'attachments') { failures.set(entry.path.join('.'), namedIssue(entry)); continue; }
    const rule = entry.path[0] === 'questions' ? askFieldRule(entry.path) : entry.path[0] === 'context' ? ASK_FIELD_RULES.context : undefined;
    const name = entry.path.filter(part => typeof part === 'string' || typeof part === 'number').join('.');
    if (rule && !failures.has(name)) failures.set(name, `\`${name}\` ${rule}`);
  }
  if (failures.size) return `${[...failures.values()].join('; ')}. ${tail}`;
  return `The arguments must be a JSON object. ${tail}`;
}

// hearsay-tools/cezarion#1234: `squawk_done` refusals that name no worker. The worker refusals list
// their workers and the commands that clear them, so the run manager writes those.
const doneMessages: Record<Exclude<DoneErrorCode, 'workers_outstanding' | 'workers_uncollected' | 'worker_questions' | 'requests_outstanding' | 'requests_unanswered'>, string> = {
  human_question_pending: 'Your question to the user is still unanswered. End your turn to wait for the answer; call squawk_done after it if the task is then complete.',
  blocking_card_pending: 'A required supervisor card is still open. End your turn to wait for completion, or clear the card with squawk_action before finishing.',
  process_wait_active: 'A command you wait for is still running. If you need its result, do not call squawk_done: end your turn, and Squawk wakes you when it ends. If you do not need it, cancel the wait with squawk_cancel_wait, then call squawk_done again.',
  pr_watch_active: 'An active standing PR watch cannot enter Pending Finish yet: either no merge in flight has been observed yet, or more than one unmerged standing watch is open (only a single eligible standing watch can enter Pending Finish). End your turn to keep watching until the PR enters the merge queue or auto-merge is armed, or withdraw extra or unwanted watches with squawk_cancel_wait before calling squawk_done.',
  pr_unwatched_open: 'This task created a pull request that is not known to be merged and has no active PR watch. Register a standing watch with squawk_wait (kind: "pr", watch: ...) to supervise it, or call squawk_done again to confirm human hand-off.',
  worker_wait_pending: 'A worker wait is still pending, including any result awaiting delivery. End your turn to receive its result, then call squawk_done again.',
  // Never returned since hearsay-tools/cezarion#1620: every agent step accepts squawk_done.
  not_final_step: 'This workflow step is not the last one. Call squawk_done again once this step\'s work is complete.',
  root_finish_pending: 'The parent is finishing. End your turn; the parent completes that transition.',
  manager_disposed: 'The run manager was disposed. Resume the task in a running cockpit before finishing.',
  capability_revoked: `This session's Squawk tools were revoked. Use the current session tool.`,
  run_missing: 'The run no longer exists.',
  run_not_running: 'The run is not running or waiting. Resume it before finishing.',
  run_stopping: 'The run is stopping. End your turn; it stops without squawk_done.',
  session_replaced: 'The session was replaced or there is no active session. Use the current session tool after resuming.',
  session_closed: 'The agent session is closed. Resume the task before finishing.',
  run_cancelled: 'The run was cancelled.',
  finish_requested: 'Finish was already requested for this run. End your turn.',
  generation_mismatch: 'This tool belongs to an earlier session. Use the current session tool.',
  invalid_request: 'Invalid squawk_done arguments.',
  unavailable: `Squawk could not accept squawk_done now. Retry once; if it fails again, end your turn and say the task is complete.`,
  native_subagent: 'You are a subagent, so you cannot finish this task. Return your result to the agent that started you. Only that agent calls squawk_done.',
  // hearsay-tools/squawk#4697: deliverable results and messages arrive directly in `delivered`.
  input_pending: 'Pending input was delivered in `delivered`. Handle it in this turn, then call squawk_done again if the task is still complete.',
};

export function doneErrorMessage(code: keyof typeof doneMessages): string {
  if (code === 'pr_unwatched_open' && !hasRegisteredWaitKind('pr')) {
    return 'This task created a pull request that is not known to be merged. Call squawk_done again to confirm human hand-off.';
  }
  return doneMessages[code];
}

/** Guidance for an `input_pending` refusal (hearsay-tools/squawk#2587, hearsay-tools/squawk#4697). */
export function doneInputPendingMessage(delivered: readonly DoneDeliveredInput[], remainingOwed: readonly DoneOwedInput[]): string {
  if (!delivered.length) {
    return 'Input for you is still to be delivered: the results and messages in `owed`. End your turn to receive it, handle it, then call squawk_done again if the task is still complete.';
  }
  if (!remainingOwed.length) return doneMessages.input_pending;
  const harnessHeld = remainingOwed.some(item => item.kind === 'in_flight' || item.kind === 'unread');
  if (harnessHeld) {
    return 'Some pending input was delivered in `delivered`, while `owed` still awaits delivery by the harness. Handle `delivered`, end your turn to receive `owed`, then call squawk_done again if the task is still complete.';
  }
  return 'Pending input was delivered in `delivered`, and more input remains in `owed`. Handle this batch, then call squawk_done again to receive the rest.';
}

const DONE_FIELDS = 'squawk_done takes only an optional summary of at most 2000 characters';

/** Names the unknown field or the failing summary, never the value the agent sent. */
export function doneInvalidInput(error?: z.ZodError): string {
  const issue = error?.issues[0];
  if (issue?.code === 'unrecognized_keys') return `Unknown field ${issue.keys.map(key => JSON.stringify(key.slice(0, 64))).join(', ')}: ${DONE_FIELDS}.`;
  if (error?.issues.some(entry => entry.path[0] === 'summary')) return '`summary` must be a string of at most 2000 characters.';
  return `The arguments must be a JSON object: ${DONE_FIELDS}.`;
}

/** The answer to an accepted `squawk_done` of a root task that sent no report. */
export const REPORT_REMINDER = 'This task has no report. Call squawk_report before you end the turn, so a person who returns later sees where it stands.';

type InvalidReport = Extract<SquawkReportAnswer, { code: 'invalid_report' }>;
/** Every failing field with its rule, never the value the agent sent. */
export function reportInvalidInput(error: z.ZodError): InvalidReport {
  return { ok: false, code: 'invalid_report', issues: error.issues.slice(0, REPORT_ISSUES_MAX)
    .map(issue => ({ path: issue.path.join('.'), message: issue.message.slice(0, 300) })) };
}
export const reportOversized = (): InvalidReport =>
  ({ ok: false, code: 'invalid_report', issues: [{ path: '', message: `The whole report must be at most ${TASK_REPORT_LIMITS.bytes} bytes of JSON` }] });

// #781: `squawk_preview_serve` results. Every one carries the agent's next step; none quotes a
// secret, an environment value or another task's path.
// hearsay-tools/cezarion#1233: `squawk_wait` and `squawk_cancel_wait` refusals name the first
// failing field and its rule, never the value the agent sent.
function formatQuotedKinds(kinds: readonly string[]): string {
  const quoted = kinds.map(kind => `"${kind}"`);
  if (quoted.length <= 1) return quoted[0] ?? '';
  return `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}`;
}

function waitFieldRules(): Record<string, string> {
  const hasRequest = hasRegisteredWaitKind('request');
  const advertised = advertisedWaitInputs().map(input => input.kind);
  const kinds = advertised.length > 0 ? advertised : ['timer', 'process'];
  const hasPr = kinds.includes('pr');
  const timed = [...(hasPr ? ['pr'] : []), 'process', ...(hasRequest ? ['request'] : [])];
  return {
    operation_id: 'must be a UUID (every kind)',
    note: `must be a string of at most ${NOTE_MAX} characters (every kind)`,
    // hearsay-tools/cezarion#1425, hearsay-tools/squawk#4808: agents using removed kinds learn the current spelling here.
    kind: `must be ${formatQuotedKinds(kinds)} (wait on tasks with task_wait${hasPr ? ', and kind "ci" was replaced by kind "pr"' : ''}); ask the user with squawk_ask`,
    ...(hasPr ? {
      pr: 'must be an HTTPS pull request URL (kind "pr")',
      head_sha: 'must be a full 40-digit commit SHA (kind "pr")',
      until: 'must be "checks" or "merge" (kind "pr"; use `watch` for standing merge-block supervision)',
      wake_on_conflict: 'must be true or false (kind "pr")',
      checks: 'must be "required" or "all" (kind "pr")',
      watch: 'must be `{ wake_on: [...], checks?: "required" | "all", seen?: string }` with 1–6 unique triggers (kind "pr")',
    } : {}),
    timeout_seconds: `must be an integer between 1 and 7200 (kind ${formatQuotedKinds(timed)})`,
    ...(hasRequest ? {
      request_ids: 'must be 1 to 32 unique ids of requests you sent (kind "request")',
      mode: 'must be "one", "any" or "all"; "one" takes exactly one id (kind "request")',
    } : {}),
    seconds: `must be an integer between ${TIMER_MIN_SECONDS} and ${TIMER_MAX_SECONDS} (kind "timer")`,
    close_session: 'must be true or false (kind "timer")',
    pid: 'must be an integer of at least 2: the `pid` that the job start command printed (kind "process")',
    exit_file: 'must be a path of 1 to 4096 characters (kind "process")',
    wait_id: 'must be a wait_id that squawk_wait or task_wait answered',
  };
}

function waitFieldsSummary(): string {
  const requestPart = hasRegisteredWaitKind('request') ? 'kind "request" takes request_ids, mode and timeout_seconds; ' : '';
  const prPart = hasRegisteredWaitKind('pr') ? 'kind "pr" takes pr, head_sha, timeout_seconds and either watch or any of until, wake_on_conflict and checks; ' : '';
  return `${prPart}${requestPart}kind "timer" takes seconds and close_session; kind "process" takes pid, exit_file and timeout_seconds; every kind takes note and operation_id`;
}

export function waitInvalidInput(error?: z.ZodError): string {
  const rules = waitFieldRules();
  const fields = waitFieldsSummary();
  const issue = error?.issues[0];
  // An unknown key inside a field, such as `watch`, is that field's failure.
  if (issue?.code === 'unrecognized_keys' && !issue.path.length) return `Unknown field ${unknownKeys(issue)}: ${fields}.`;
  const field = error?.issues.map(entry => entry.path[0]).find((key): key is string => typeof key === 'string' && Object.hasOwn(rules, key));
  if (field) return waitFieldRefusal(field);
  return `The arguments must be a JSON object: ${fields}.`;
}

/** The refusal of one built-in field: its name and its rule. */
export function waitFieldRefusal(field: string): string {
  return `\`${field}\` ${waitFieldRules()[field]}.`;
}

const unknownKeys = (issue: z.core.$ZodIssueUnrecognizedKeys) => issue.keys.slice(0, 8).map(key => JSON.stringify(key.slice(0, 64))).join(', ');

/** Zod's text for a rule that its schema gives no message. It says nothing about the rule. */
const BARE_ZOD_MESSAGE = 'Invalid input';

/** One failure of a registered kind's own schema: the field first, or the rule between fields. */
function registeredWaitIssue(issue: z.core.$ZodIssue, input: WaitInputDescriptor | undefined): string {
  const path = issue.path.map(String).join('.').slice(0, 128);
  if (issue.code === 'unrecognized_keys') {
    if (path) return `Unknown field ${unknownKeys(issue)} in \`${path}\``;
    const own = Object.keys(input?.properties ?? {}).filter(field => field !== 'kind' && field !== 'operation_id');
    return `Unknown field ${unknownKeys(issue)}: this kind takes ${[...own, 'note', 'operation_id'].join(', ')}`;
  }
  const help = issue.path.length ? input?.descriptions?.[String(issue.path[0])] : input?.description;
  const message = (issue.message === BARE_ZOD_MESSAGE && help ? help : issue.message).slice(0, 400);
  return path ? `\`${path}\`: ${message}` : message;
}

/** Room for the last separator and the count of the failures left out. */
const LEFT_OUT_MAX = 64;

/** Refuse a registered kind's request with its failing fields, from the kind's own schema and help.
 *  The text stays inside the answer's limit: a longer answer would read as an unknown outcome. */
export function registeredWaitInvalidInput(input: WaitInputDescriptor | undefined, error: z.ZodError): string {
  const first = new Map<string, z.core.$ZodIssue>();
  for (const issue of error.issues) {
    const key = issue.path.length ? issue.path.join('.') : issue.message;
    if (!first.has(key)) first.set(key, issue);
  }
  const failures = [...first.values()].map(issue => registeredWaitIssue(issue, input).replace(/\.$/, '').slice(0, WAIT_MESSAGE_MAX - LEFT_OUT_MAX));
  let named = 1;
  let text = failures[0] ?? 'Invalid arguments';
  while (named < failures.length && text.length + failures[named]!.length < WAIT_MESSAGE_MAX - LEFT_OUT_MAX) text += `; ${failures[named++]}`;
  return named < failures.length ? `${text}; and ${failures.length - named} more.` : `${text}.`;
}

/** A `squawk_wait` request that names its failing field or broken rule, never the value sent. */
export class InvalidWaitRequest extends Error {
  readonly code = 'invalid_request';
}

/** A safe refusal shared by tool and delegation transports. */
export class WaitDeadlineConflict extends Error {
  readonly code = 'duplicate_deadline';
  constructor(readonly retainedWait: Wait) {
    super(`Deadline change refused. Wait ${retainedWait.id} remains active until ${'deadline' in retainedWait ? retainedWait.deadline : 'its original deadline'}. Do not cancel it to remove a duplicate.`);
  }
}
