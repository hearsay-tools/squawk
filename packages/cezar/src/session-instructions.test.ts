import './features/pull-requests/boot.testkit.ts';
import './built-in-wait-kinds.testkit.ts';
import { describe, expect, it } from 'vitest';
import { sessionInstructions } from './session-instructions.ts';

// hearsay-tools/cezarion#1234, hearsay-tools/cezarion#2397: every session is taught the tools,
// never the lifecycle markers.
describe('sessionInstructions', () => {
  // hearsay-tools/cezarion#1428: agents asked about drafts and findings they never sent, once
  // after a plain ask and once after the content lived only in rejected tool-call arguments.
  // hearsay-tools/cezarion#1458: on Claude, assistant text between tool calls may never arrive, so
  // the content goes in the call's context.
  it('teaches squawk_report right after the lifecycle tools', () => {
    const text = sessionInstructions();
    expect(text).toContain('\n\nCall `squawk_report` when the task reaches a milestone: plan settled, PR opened, blocker found or cleared, before finishing. Write for a person returning after hours: a one-line headline, where it stands, done, next, decisions with their reasons, risks. One line per item. Do not repeat what Squawk shows: checks, workers, cards and commits are added for you.\n\n');
    expect(text.indexOf('Lifecycle tools (Squawk)')).toBeLessThan(text.indexOf('Call `squawk_report`'));
  });
  it('the tool variant teaches squawk_done, squawk_ask, squawk_wait and squawk_action', () => {
    const text = sessionInstructions();
    expect(text).toContain(`Lifecycle tools (Squawk): End every turn with a Squawk tool call that says what happens next. When the goal is fully achieved and verified and you have no question for the user, call squawk_done, then end your turn.`);
    expect(text).toContain(`When a user decision or missing input is needed, call squawk_ask with the complete decision context and short questions. Put the full draft, findings, evidence and option meanings in context. Squawk shows context as Markdown above the card. Reasoning and rejected calls are hidden. Give a question 2–4 options to show them as choices, or leave its options out and the user types the answer. Once the call accepts the context and questions, end the turn and wait for the user.`);
    // The task list shows a card, never the message text, so the user's own step needs a card.
    expect(text).toContain('When the user must do something themselves outside this session, attach a card with squawk_action: kind "merge_pr" for a pull request they must merge, kind "manual" for any other step.');
    expect(text).toContain('A card asks the user to act now, so attach it only when they can: a merge_pr card when the pull request is ready to merge, not while its checks run. Such a card does not block, so keep your other waits open.');
    expect(text).toContain('call squawk_wait with kind "pr" for a pull request\'s checks or its merge, or kind "timer" to re-check later');
    // A reply settles the question; only CI waits and timers wait for a result or a cancel.
    expect(text).toContain("A human message or any resolved wait wakes you. The user's reply answers your question; PR waits and timers stay open until they resolve or you cancel them with squawk_cancel_wait.");
    expect(text).toContain('Never call squawk_done while anything is unfinished or unverified.');
    expect(text).toContain('HSQ:PR=');
    expect(text).toContain('## Pasted attachments');
  });

  // hearsay-tools/cezarion#1994: at shipped defaults, native cross-session tools stay callable
  // on some runners, so every session learns that tasks talk only through `cez message`.
  it('steers agents off native cross-session messaging', () => {
    const text = sessionInstructions();
    expect(text).toContain('## Messaging other tasks');
    expect(text).toContain(`Squawk tasks talk to each other only through \`hsq message\`, which needs task messaging on; with it, your delegation instructions give the full command and its verbs (\`tasks\`, \`request\`, \`progress\`, \`reply\`).`);
    expect(text).toContain("Never use your runner's native cross-session tools to reach another task or agent session, for example Claude's SendMessage or ListAgents for other sessions.");
    expect(text).toContain('When task messaging is off, no agent channel to another task exists: tell the user instead.');
    expect(text).toContain('`hsq task send` is human input and refuses to run inside a task.');
    expect(text).toContain("Native subagents inside your own session are not tasks: you may start them and message them with your runner's tools.");
  });

  // hearsay-tools/cezarion#2431: a runner that reports its native subagents is told Squawk waits for
  // them; every other runner keeps the timer guidance alone.
  it('adds the native subagent paragraph only for a runner that reports them', () => {
    const plain = sessionInstructions({});
    const native = sessionInstructions({ nativeSubagents: true });
    expect(plain).not.toContain('Native subagents:');
    expect(native).toContain('Native subagents: ');
    expect(native).toContain('spends no automatic wake and wakes you once when they have all ended');
    expect(native).toContain('Use squawk_wait for other background work.');
    expect(native.replace(/\n\nNative subagents: [^\n]*/, '')).toBe(plain);
  });

  // Agents read UTC from Squawk's tools and local time from `date`, and told users UTC times as
  // local ones. Every session learns that Squawk's times are UTC and which zone the user is in.
  it('names the user\'s time zone and that Cezar tool times are UTC', () => {
    const text = sessionInstructions({ timeZone: 'Europe/Warsaw' });
    expect(text).toContain(`Times: Squawk tools take and answer times in UTC, ending in Z, such as a wait's \`deadline\` or a scheduled task's \`due_at\`. The user's time zone is Europe/Warsaw.`);
    expect(text).toContain('Before you tell the user a time, convert it to Europe/Warsaw and name the zone.');
    expect(text).toContain('`TZ=Europe/Warsaw date`');
    expect(sessionInstructions()).toContain(`The user's time zone is ${Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'}.`);
  });

  it('names the notes folder only for a launch that has one', () => {
    const note = '\n\n`HSQ_TASK_DIR` is a folder that outlives this session and its worktree. Keep files there that a later session would need; Squawk lists them in this task\'s brief.';
    expect(sessionInstructions()).not.toContain('HSQ_TASK_DIR');
    expect(sessionInstructions({ taskDir: true })).toContain(note);
    expect(sessionInstructions({ taskDir: true }).replace(note, '')).toBe(sessionInstructions());
  });

  it('keeps the brief sentence, and has no text about a handoff file', () => {
    const text = sessionInstructions({ taskDir: true, nativeSubagents: true });
    expect(text).toContain('When your opening message has a `brief` block, it is how this task stood when this session started.');
    expect(text).not.toMatch(/HANDOFF|handoff (?:file|journal)|Resume notes|Progress log|Squawk records/);
  });
});
