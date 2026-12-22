import '../built-in-run-slots.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import '../core/created-runners.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { autosaveCommit } from '../autosave-commit.ts';
import { HARNESS_ADAPTERS } from '../core/harness-parity-core.testkit.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { ciNativeMessages } from './waits-parity.testkit.ts';
import { manager, restart, root, store, timeline, until, useWorkerWaitFixture } from './worker-wait-core.testkit.ts';

sealTestRunners(claudeRunner);

// hearsay-tools/squawk#5693: the notices of `run/input-notices.ts` on the Claude wire, through the
// real run manager, store, worktree and autosave. The mock's `notes.md` is the agent's work.
useWorkerWaitFixture({ mockNotes: true });

const AUTOSAVES = /\n\nSquawk notice: Squawk made (\d+) autosave commit\(s\) on your branch, newest `([0-9a-f]+)`\.(?: To fold it into your next commit, run `git reset --soft \2~1`\.)?$/;
const RETIRED = 'Squawk notice: The handoff file is retired. Your earlier notes are in `$HSQ_TASK_DIR/handoff.md`.';
const messages = () => ciNativeMessages('claude', root);
const events = (id: string, type: string) => store.eventLog.readEvents(id).filter(event => event.type === type);
const settled = (id: string) => store.getRun(id)?.status === RUN_STATUS.done && !manager.isActive(id);

function claudeWire() {
  Object.assign(process.env, {
    HSQ_DRY_RUN: '0', HSQ_CLAUDE_BIN: HARNESS_ADAPTERS.claude!.mockBin,
    HSQ_MOCK_ARGS_FILE: join(root, 'args'), HSQ_MOCK_STDIN_FILE: join(root, 'stdin'),
  });
}
const start = (scenario: 'cezar-ask' | 'cezar-done') => {
  claudeWire();
  return manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS.claude!.scenarios[scenario]!, runner: 'claude' }).id;
};
const head = (id: string) => execFileSync('git', ['rev-parse', store.getRun(id)!.branch!], { cwd: root, encoding: 'utf8' }).trim();
/** What the periodic timer does for a session that is still open. */
async function autosave(id: string) {
  const worktree = store.getRun(id)!.worktreePath!;
  writeFileSync(join(worktree, 'work.txt'), 'progress\n');
  expect(await autosaveCommit(worktree, 'periodic')).toBe('committed');
}
async function finished() {
  const id = start('cezar-done');
  await until(() => settled(id), () => timeline(id));
  return id;
}
/** Continue `id` with `text`, and the message that the agent got. */
async function continued(id: string, text: string) {
  const before = messages().length;
  expect(manager.continueRun(id, { text })).toEqual({ ok: true });
  await until(() => messages().length > before, () => timeline(id));
  return messages()[before]!;
}

describe('the autosave notice of a real task', () => {
  it('starts no turn, and follows the text of the next message, also after a slash command', async () => {
    const id = await finished();
    expect(messages()).toHaveLength(1);
    expect(events(id, 'turn.started')).toHaveLength(1);
    expect(store.getRun(id)?.autosaveNoticeSha).toBeUndefined();
    const saved = head(id);

    const text = '/compact mock:cezar-done keep the plan';
    const message = await continued(id, text);
    expect(message.startsWith(text)).toBe(true);
    expect(AUTOSAVES.exec(message.slice(text.length))?.[1]).toBe('1');
    expect(message).toContain(`git reset --soft ${saved.slice(0, 7)}`);
    await until(() => store.getRun(id)?.autosaveNoticeSha === saved, () => timeline(id));
    // The transcript keeps what the person wrote.
    expect(events(id, 'user-message').at(-1)?.text).toBe(text);
  });

  it('follows a message into the live session', async () => {
    const id = start('cezar-ask');
    await until(() => store.getRun(id)?.status === RUN_STATUS.waiting, () => timeline(id));
    await autosave(id);
    expect(messages()).toHaveLength(1);
    const saved = head(id);
    const askSeq = events(id, 'ask.requested').at(-1)!.seq;
    expect(manager.answerPendingQuestion(id, { askSeq, text: 'mock:cezar-done Vitest', source: 'user' })).toMatchObject({ ok: true });
    await until(() => messages().length > 1, () => timeline(id));
    expect(messages()[1]).toMatch(AUTOSAVES);
    await until(() => store.getRun(id)?.autosaveNoticeSha === saved, () => timeline(id));
  });
});

describe('the notes folder of a launch', () => {
  const launchArguments = () => readFileSync(join(root, 'args'), 'utf8');

  it('is named in the system prompt', async () => {
    await finished();
    expect(launchArguments()).toContain('HSQ_TASK_DIR');
  });

  it('is left out when Squawk cannot make it, and the session starts as usual', async () => {
    const id = start('cezar-done');
    const folder = join(root, '.ai/squawk/runs', `${id}-notes`);
    mkdirSync(join(root, '.ai/squawk/runs'), { recursive: true });
    writeFileSync(folder, 'occupied');
    await until(() => settled(id), () => timeline(id));
    expect(launchArguments()).not.toContain('HSQ_TASK_DIR');
    expect(readFileSync(folder, 'utf8')).toBe('occupied');
    expect(messages()).toHaveLength(1);
  });
});

describe('a run saved before the notes folder', () => {
  it('opens, continues with its old notes in the folder, and leaves with its old file', async () => {
    const id = await finished();
    const file = join(root, '.ai/squawk/runs', `${id}.handoff.md`);
    const folder = join(root, '.ai/squawk/runs', `${id}-notes`);
    const old = `# Handoff — a task\n\n## Goal\n${store.getRun(id)!.task}\n\n## Progress log\n- OLD-PROGRESS\n\n## Resume notes\nOLD-NOTES\n`;
    writeFileSync(file, old);
    await restart();
    expect(store.getRun(id)?.status).toBe(RUN_STATUS.done);

    const first = await continued(id, 'mock:cezar-done go on');
    expect(first).toContain(`mock:cezar-done go on\n\n${RETIRED}`);
    expect(first).not.toMatch(/OLD-PROGRESS|OLD-NOTES/);
    await until(() => settled(id) && store.getRun(id)?.handoffRetiredNoticeAt !== undefined, () => timeline(id));
    expect(readFileSync(join(folder, 'handoff.md'), 'utf8')).toBe(old);
    expect(readFileSync(file, 'utf8')).toBe(old);
    expect(await continued(id, 'mock:cezar-done once more')).not.toContain(RETIRED);
    await until(() => settled(id), () => timeline(id));
    expect(JSON.stringify(store.eventLog.readEvents(id))).not.toMatch(/OLD-PROGRESS|OLD-NOTES/);

    expect(store.retention.deleteRun(id)).toBe(true);
    store.persistence.flush();
    expect([existsSync(file), existsSync(folder)]).toEqual([false, false]);
  });
});
