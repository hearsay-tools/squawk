import { agentToolMetadata, enabledAgentTools } from './tool-registry.ts';
import { squawkAskRequestSchema, squawkCancelWaitRequestSchema, squawkDoneRequestSchema } from '@open-mercato/cezar-contract/wait-tools';
import { ASK_LIMITS } from '@open-mercato/cezar-contract/ask-schema';
import { CARD_CONTEXT_MAX, CARD_KEY_MAX, CARD_KIND_MAX, CARD_OPEN_LIMIT, CARD_TITLE_MAX } from '@open-mercato/cezar-contract/cards';
import { hasRegisteredWaitKind, registeredWaitKinds } from '../workflows/run/wait-kind-registry.ts';
import { cliCommandAdvertised } from '../core/cli-registry.ts';
import { z } from 'zod';

/**
 * The Anthropic tool API refuses a top-level `oneOf`/`anyOf`/`allOf`, so `squawk_wait` advertises
 * one flat object: every kind's fields side by side, with `kind` as an enum. Each field's bounds
 * come from its kind's own schema; the discriminated union validates on the server.
 */
export function flatWaitInputSchema() {
  const inputs = registeredWaitKinds().flatMap(row => row.inputs ?? []).sort((a, b) => a.order - b.order);
  const properties: Record<string, unknown> = {};
  for (const input of [...inputs].reverse()) Object.assign(properties, input.properties);
  for (const input of inputs) for (const [key, description] of Object.entries(input.descriptions ?? {})) {
    if (key in properties) properties[key] = { ...(properties[key] as object), description };
  }
  properties.kind = { type: 'string', enum: inputs.map(input => input.kind), description: inputs.map(input => input.description).join('; ') };
  return { type: 'object' as const, properties, required: ['kind'], additionalProperties: false };
}

function waitIntro(): string {
  const requestClause = hasRegisteredWaitKind('request') ? 'the replies to requests you sent (kind "request"), ' : '';
  return `Open a wait on something outside this turn: a pull request's checks, merge, or standing watch (kind "pr"), ${requestClause}a timer (kind "timer"), or a background command (kind "process"). End your turn after it answers; Squawk wakes you when any open wait resolves, with its result. For a PR you own, pass \`watch: { wake_on, checks?, seen? }\` to maintain one standing PR watch per PR across turns without holding conversation input or a watcher slot; call again on the same PR to update \`wake_on\` or acknowledge \`seen\`, and call \`squawk_cancel_wait\` to withdraw it. To wait on supervised tasks or peer tasks, call task_wait instead (it holds briefly and returns inline on a match so you can keep working, or parks with parked: true when unmatched — end your turn only when it parks). A human message wakes you too and closes no wait; only a message from a peer that a peer task wait names closes that wait. Several waits can be open at once; the answer lists them. To wait for the user, call squawk_ask. A checks wait waits on the checks GitHub requires for the PR (checks "required", the default; every check when none is required) or on every check (checks "all"); its result names the checks it left out that are not done. A checks wait wakes with "stuck" when it has observed a check as queued for at least 15 minutes; its result names the checks, queued minutes and recovery. It ends "startup_failure" when a workflow run on the head created no job. A checks observation is not merge approval; only a PR wait's "merged" outcome means the PR merged. Times in the answers, such as \`deadline\`, are UTC. `;
}
// hearsay-tools/cezarion#3097: Codex ends a command's process group when the command returns,
// so a plain `&` job dies there, and `setsid … & echo $!` prints a dead PID under Claude.
const JOB_PROCESS_TEXT = 'kind "process" wakes you when a background command ends. To start one yourself, run ' +
  '`hsq job start <name> -- <command> [args...]` (your instructions give the full command for this session under "Long commands") ' +
  'and pass the `pid` and `exitFile` it prints as `pid` and `exit_file`, so the wake reports the exit code. ' +
  'To end a job early, run `hsq job stop <name>`; never `kill` its `pid`, which leaves its children running. ' +
  `It writes the command's output to the \`log\` file it prints, refuses a name that still runs, and the job outlives this session; Squawk does not stop it. ` +
  `Its files are in $TMPDIR, the task's temp directory, which Squawk keeps across its own restart and, after the task ends, while a job in it runs, so \`hsq job status <name>\` still finds the job after a Continue. ` +
  'For files that must outlive the task, pass `--dir` with a directory you keep; a process wait accepts that job\'s `exitFile` too. ' +
  'Do not start a long command with `&`, `nohup`, `setsid` or your own background-task tool: it can end with the shell call or the session, or leave you a PID that is not the command\'s. ';
/** Without the jobs feature no command starts a background command for the agent: name only the wait. */
const GENERIC_PROCESS_TEXT = 'kind "process" wakes you when a background command ends. Pass its `pid`, and as `exit_file` a file that the command writes its exit code to, in $TMPDIR or the worktree, with a new name for each command, so the wake reports the exit code. ';
const WAIT_OUTRO =
  // A batch that writes its exit file outside $TMPDIR made agents start a watcher to copy it in.
  'For a command that is already running, or that writes its own status file somewhere else, pass only its `pid` and leave `exit_file` out. ' +
  'The wake then reports `exited` without a code: read the command\'s own log or status file after it. ' +
  'Never start a watcher or helper process to copy a file into $TMPDIR. ' +
  'An unchanged repeat names the retained wait. A changed timeout is refused and keeps that wait active; do not cancel it as a duplicate. On an unknown outcome retry the same operation_id and arguments, without a fallback timer.';

export const waitToolDefinition = {
  name: 'squawk_wait',
  /** Names `hsq job` only while that command can run here (spec 2026-11-26-launch-slot-and-bundled-jobs). */
  get description() { return waitIntro() + (cliCommandAdvertised('job') ? JOB_PROCESS_TEXT : GENERIC_PROCESS_TEXT) + WAIT_OUTRO; },
  get inputSchema() { return flatWaitInputSchema(); },
};
/**
 * hearsay-tools/cezarion#1234: the user's answer gets its own tool, so its card is required and
 * `squawk_wait` never has to explain a field only one kind takes. hearsay-tools/cezarion#1458: the
 * texts are research task 77dfb5c4's tested ones; on Claude, prose between tool calls may never
 * reach the user, so the content rides in `context`.
 */
export const askToolDefinition = {
  name: 'squawk_ask',
  description: `Ask the user for a decision or missing input. Put the full draft, findings, evidence and option meanings needed for the decision in context. Squawk renders context as Markdown above the question card. The user cannot see your reasoning or rejected tool calls. The question is a short choice, not the place for supporting detail. Each question takes a header of at most ${ASK_LIMITS.header} characters, a short question of at most ${ASK_LIMITS.question} characters, and ${ASK_LIMITS.minOptions}–${ASK_LIMITS.maxOptions} options shown as choices; leave the options out to let the user type the answer. The user can always type a reply of their own. The question opens a blocking question card at once; the answer gives its card_id and the barrier wait_id. Asking the same thing again returns the same card. Several questions may be open at once, up to the open card limit; you wake once, when every open question is answered or cleared, with all answers together. To withdraw a question, clear its card with squawk_action clear or pass its card_id to squawk_cancel_wait. Other open waits keep running while you wait. Then end your turn; the answers wake you.`,
  inputSchema: { ...z.toJSONSchema(squawkAskRequestSchema, { io: 'input' }), type: 'object' as const },
};

export const cancelWaitToolDefinition = {
  name: 'squawk_cancel_wait',
  get description() {
    const kinds = hasRegisteredWaitKind('request') ? 'PR, request, process or timer' : 'PR, process or timer';
    return `Close a wait you opened with squawk_wait (${kinds}), task_wait, or squawk_ask, by its wait_id, so it never wakes you. To withdraw a squawk_ask question, pass its card_id (or the barrier wait_id when that question is the only open blocking card); other blocking cards are cleared with squawk_action. A native question the user already sees cannot be cancelled; only their answer ends it. A wait that already resolved is delivered with your next wake anyway; the answer says so and lists the waits still open.`;
  },
  inputSchema: { ...z.toJSONSchema(squawkCancelWaitRequestSchema, { io: 'input' }), type: 'object' as const },
};

/** hearsay-tools/cezarion#1234: the agent declares the task (or step) done; since
 *  hearsay-tools/cezarion#2397 it is the only way to. */
export const doneToolDefinition = {
  name: 'squawk_done',
  description: `Finish the task, or in a workflow step that is not the last, finish that step. Call it when the goal is fully achieved and verified and you have no question for the user; end your turn after it answers. Squawk closes the session at the end of this turn and cancels every open wait; after a step, Squawk starts the next step, and the answer names it. It refuses, naming what to do first, while owned workers are live or uncollected, a worker question is unanswered, one of your questions or another blocking card is still open, or input for you is still to be delivered (input_pending: ready wait results and queued messages are returned directly in delivered to handle in this turn before calling squawk_done again; items already handed to the harness stay listed in owed until your turn ends). A result or message that arrives after it is accepted is delivered with a note, and the task still finishes when that turn ends; a new message from the user, a new request or instruction, a failed result, or a wait or question you register withdraws it, so call squawk_done again when the task is complete.`,
  inputSchema: { ...z.toJSONSchema(squawkDoneRequestSchema, { io: 'input' }), type: 'object' as const },
};

/** Flat object schema for Anthropic API compatibility; server validates the discriminated union. */
export const actionToolDefinition = {
  name: 'squawk_action',
  description: `Attach or clear a Supervisor Card on this task (at most ${CARD_OPEN_LIMIT} open cards per task). Use action "set" with kind (e.g. "manual", "start_task", "merge_pr"), title, optional key (updates an existing open card with the same key in place), optional context (Markdown), optional payload, optional blocking (boolean), and optional notify ("never" | "while-open" | "always"). Use action "clear" with cardId or key to close an open card you attached. Attach a card whenever the user must do something themselves outside this session; text in your message does not reach the task list. A card asks the user to act now: attach it only when they can, and clear it when they no longer can. For a pull request the user must merge, wait with squawk_wait until it is ready to merge, then use kind "merge_pr" with payload { "prNumber": <number>, "expectedHeadSha": "<full head SHA>" } and the reason as context ("prUrl" may replace "prNumber"; without "branch" the card takes the branch from the pull request, and without "expectedHeadSha" it does not pin the head you checked). The card is refused while the pull request cannot merge (a pending or failing check, a conflict, a draft), and the error names the reason; when only optional checks do not pass and they do not matter, add "requirePassingChecks": false to the payload so the card follows the checks GitHub requires. The card gives the user a Merge button. Squawk clears it when the pull request merges, or when two reads in a row find that it can no longer merge. For any other step use kind "manual", with an optional payload { "url", "linkLabel" }, and clear it when the step is no longer needed.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      action: { type: 'string', enum: ['set', 'clear'], description: '"set" creates or updates a card by key; "clear" closes an open card.' },
      kind: { type: 'string', minLength: 1, maxLength: CARD_KIND_MAX, description: 'Registered card kind (e.g. "manual", "start_task", "merge_pr"). Required for action "set".' },
      title: { type: 'string', minLength: 1, maxLength: CARD_TITLE_MAX, description: 'Short card title. Required for action "set".' },
      key: { type: 'string', minLength: 1, maxLength: CARD_KEY_MAX, description: 'Optional per-run deduplication key for "set", or target key for "clear".' },
      context: { type: 'string', maxLength: CARD_CONTEXT_MAX, description: 'Optional Markdown context shown with the card.' },
      payload: { type: 'object', description: 'Optional kind-specific payload object.' },
      blocking: { type: 'boolean', description: 'Whether the card blocks task progress (defaults to kind default).' },
      notify: { type: 'string', enum: ['never', 'while-open', 'always'], description: 'How card submission notifies this task (defaults to kind default).' },
      cardId: { type: 'string', minLength: 1, description: 'ID of an open card to close when action is "clear".' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

/** Tool definitions in registration order, evaluated only after boot seals. */
export function squawkToolDefinitions(env: NodeJS.ProcessEnv = process.env) {
  return enabledAgentTools(env).map(agentToolMetadata);
}
