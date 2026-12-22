import { localTimeZone } from '@open-mercato/cezar-contract/zoned-time';
import { prLifecycle } from './workflows/run/wait-kind-registry.ts';

/** hearsay-tools/cezarion#2431: a runner that reports its native subagents. Squawk waits on them, so
 *  the agent just ends its turn; other background work keeps the timer guidance. */
const NATIVE_SUBAGENTS_TOOLS = `Native subagents: when you end a turn while subagents you started in the background inside this session still run, just end the turn, with no squawk_wait timer for them. Squawk waits for them itself: it spends no automatic wake and wakes you once when they have all ended. Use squawk_wait for other background work.`;

/** hearsay-tools/cezarion#1234: the lifecycle as tool calls. Every session has the tools
 *  (hearsay-tools/cezarion#2397). */
function lifecycleTools(): string {
  const guidance = prLifecycle()?.guidance;
  return `Lifecycle tools (Squawk): End every turn with a Squawk tool call that says what happens next. When the goal is fully achieved and verified and you have no question for the user, call squawk_done, then end your turn. When a user decision or missing input is needed, call squawk_ask with the complete decision context and short questions. Put the full draft, findings, evidence and option meanings in context. Squawk shows context as Markdown above the card. Reasoning and rejected calls are hidden. Give a question 2–4 options to show them as choices, or leave its options out and the user types the answer. Once the call accepts the context and questions, end the turn and wait for the user. When the user must do something themselves outside this session, attach a card with squawk_action: ${guidance?.handoffCard ?? 'kind "manual". Attach a card only when the user can act.'} Such a card does not block, so keep your other waits open. A worker tells its parent instead: its cards reach the parent, not the user. When you are waiting on something else, call squawk_wait with ${guidance?.handoffWait ?? ''}kind "timer" to re-check later, then end your turn. A human message or any resolved wait wakes you. The user's reply answers your question; ${guidance ? 'PR waits and timers' : 'Timers'} stay open until they resolve or you cancel them with squawk_cancel_wait. Never call squawk_done while anything is unfinished or unverified.`;
}

const TASK_REPORT = 'Call `squawk_report` when the task reaches a milestone: plan settled, PR opened, blocker found or cleared, before finishing. Write for a person returning after hours: a one-line headline, where it stands, done, next, decisions with their reasons, risks. One line per item. Do not repeat what Squawk shows: checks, workers, cards and commits are added for you.';

const BRIEF_BLOCK = 'When your opening message has a `brief` block, it is how this task stood when this session started.';

/** Agents read UTC from Squawk's tools and local time from \`date\`, and told users UTC times
 *  as if they were local. Every Squawk tool speaks UTC; this names the user's zone. */
const timeZoneNote = (zone: string) => `Times: Squawk tools take and answer times in UTC, ending in Z, such as a wait's \`deadline\` or a scheduled task's \`due_at\`. The user's time zone is ${zone}. Before you tell the user a time, convert it to ${zone} and name the zone. \`date -u\` prints the current time in UTC, and \`TZ=${zone} date\` prints it in the user's zone.`;

const REFERENCES_AND_ATTACHMENTS = `Task reference markers: as soon as you know which GitHub pull request or issue this task is ABOUT (it was named in the task, or you just opened it), declare it by emitting, on its own line in your message text: HSQ:PR=<number> and/or HSQ:ISSUE=<number>. Declare each PR this task opens, even when it opens several. Earlier declarations remain associated with the task; the last declaration selects the current subject. For issues, an issue directly identified as the task subject in its prompt remains the primary attribution; later issue declarations and discovered links do not replace it. Re-emit with the new number if the subject changes (e.g. you open a PR later in the task). Declare only the task's own subject — never a PR/issue you merely mention, list, or compare against. You may also emit HSQ:TITLE=<terse gerund phrase, max 40 chars, e.g. "implementing comment threads"> once the work has a clearer shape than its current title; Squawk uses these instead of guessing from the transcript. Put markers in plain message text, never inside a code fence.

## Messaging other tasks
Squawk tasks talk to each other only through \`hsq message\`, which needs task messaging on; with it, your delegation instructions give the full command and its verbs (\`tasks\`, \`request\`, \`progress\`, \`reply\`). Never use your runner's native cross-session tools to reach another task or agent session, for example Claude's SendMessage or ListAgents for other sessions. Squawk does not record those messages: they carry no sender, receipt or deadline. When task messaging is off, no agent channel to another task exists: tell the user instead. \`hsq task send\` is human input and refuses to run inside a task. Native subagents inside your own session are not tasks: you may start them and message them with your runner's tools.

## Pasted attachments
User-attached screenshots and files (PDF, TXT, MD) are saved as real files; their absolute paths are listed in the message that carries them. Read a file from its path when you need its contents, and use the path when a task needs the file itself (saving, uploading, attaching to issues/PRs). An image also rides along inline, but that copy is for viewing only; a non-image attachment exists ONLY as the file at that path.`;

/** Only for a launch whose environment has `HSQ_TASK_DIR` (`.ai/specs/2026-12-22-retire-the-handoff-journal.md` §2). */
const TASK_DIR_NOTE = "`HSQ_TASK_DIR` is a folder that outlives this session and its worktree. Keep files there that a later session would need; Squawk lists them in this task's brief.";

/**
 * What Squawk asks of one agent session: the lifecycle tools, the task report, the notes folder,
 * then task references and attachments. It names the user's time zone (the host's, as `localTimeZone`
 * reads it, unless `timeZone` is given): the cockpit's zone, the one one-time schedules default to.
 * With `nativeSubagents` (a runner that reports them, hearsay-tools/cezarion#2431) it adds that Squawk waits for native subagents. With `taskDir`
 * (the launch has `HSQ_TASK_DIR`) it names the notes folder.
 */
export function sessionInstructions(opts: { nativeSubagents?: boolean; timeZone?: string; taskDir?: boolean } = {}): string {
  const subagents = opts.nativeSubagents ? `\n\n${NATIVE_SUBAGENTS_TOOLS}` : '';
  const taskDir = opts.taskDir ? `\n\n${TASK_DIR_NOTE}` : '';
  const times = timeZoneNote(opts.timeZone ?? localTimeZone());
  return `${lifecycleTools()}\n\n${TASK_REPORT}\n\n${BRIEF_BLOCK}${taskDir}${subagents}\n\n${times}\n\n${REFERENCES_AND_ATTACHMENTS}`;
}
