import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { autosaveCommit } from '../../autosave-commit.ts';
import type { AgentSession, ContentBlock } from '../../core/agent-runner.ts';
import { root, store, useScratchCleanupFixture, worker } from '../../runs/scratch-cleanup.testkit.ts';
import { provisionTaskNotes } from '../../task-notes.ts';
import { unused } from '../unused.testkit.ts';
import {
  autosaveNotice, launchNotices, liveNotices, openingWithNotices, reportOpeningNotices, withNotices, type InputNotices,
} from './input-notices.ts';

useScratchCleanupFixture();

const IDENTITY = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
const git = (cwd: string, ...args: string[]) => execFileSync('git', [...IDENTITY, ...args], { cwd, encoding: 'utf8' }).trim();
const commit = (cwd: string, subject: string) => {
  git(cwd, 'commit', '--allow-empty', '-qm', subject);
  return { sha: git(cwd, 'rev-parse', 'HEAD'), short: git(cwd, 'rev-parse', '--short', 'HEAD') };
};
const AUTOSAVE = 'squawk autosave (turn end)';
const made = (count: number, short: string) => `Squawk made ${count} autosave commit(s) on your branch, newest \`${short}\`.`;
const fold = (short: string) => ` To fold it into your next commit, run \`git reset --soft ${short}~1\`.`;
const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });
const context = (disposed = () => false) => ({ store, repoRoot: root, dataDir: join(root, '.ai/squawk'), disposed });
const session = (openingReady?: Promise<void>) => unused<AgentSession>('session', { openingReady });

/** A root task with its own worktree and branch, from the first commit. */
function ownedTask() {
  const run = store.createRun({ title: 'A task', task: 'Build', workflow: 'quick-task', steps: [] });
  const path = join(root, 'worktree');
  const branch = 'cez/task';
  const baselineSha = git(root, 'rev-parse', 'HEAD');
  git(root, 'worktree', 'add', '-q', '-b', branch, path);
  store.updateRun(run.id, { worktreePath: path, branch, workspace: { kind: 'owned', resourceId: 'resource', path, branch, baselineSha } });
  return { id: run.id, path, branch, baselineSha };
}
const notice = (id: string) => autosaveNotice(root, store.getRun(id)!);

describe('the autosave notice (hearsay-tools/squawk#5693)', () => {
  it('is absent without an autosave commit, and then names the newest one and the count', () => {
    const task = ownedTask();
    commit(task.path, 'feat: the agent committed');
    expect(notice(task.id)).toBeUndefined();
    const first = commit(task.path, 'cezar autosave (turn end)');
    expect(notice(task.id)).toEqual({ sha: first.sha, text: made(1, first.short) + fold(first.short) });
    const second = commit(task.path, 'squawk autosave (periodic)');
    expect(notice(task.id)).toEqual({ sha: second.sha, text: made(2, second.short) + fold(second.short) });
  });

  it.each(['perl', 'extended'])('is found when the user\'s Git reads patterns as %s', type => {
    const task = ownedTask();
    git(root, 'config', 'grep.patternType', type);
    const saved = commit(task.path, AUTOSAVE);
    expect(notice(task.id)?.sha).toBe(saved.sha);
  });

  it('reads only a subject that Squawk writes', () => {
    const task = ownedTask();
    git(task.path, 'commit', '--allow-empty', '-qm', 'docs: a body', '-m', AUTOSAVE);
    commit(task.path, 'note squawk autosave (turn end)');
    expect(notice(task.id)).toBeUndefined();
  });

  it('gives no fold command once the agent committed on top of the autosave', () => {
    const task = ownedTask();
    const saved = commit(task.path, AUTOSAVE);
    commit(task.path, 'feat: more');
    expect(notice(task.id)?.text).toBe(made(1, saved.short));
  });

  it.each(['another branch', 'a detached HEAD', 'no worktree'])('gives no fold command on %s', state => {
    const task = ownedTask();
    const saved = commit(task.path, AUTOSAVE);
    if (state === 'another branch') git(task.path, 'checkout', '-q', '-b', 'other');
    if (state === 'a detached HEAD') git(task.path, 'checkout', '-q', '--detach');
    if (state === 'no worktree') git(root, 'worktree', 'remove', '--force', task.path);
    expect(notice(task.id)?.text).toBe(made(1, saved.short));
  });

  it('does not name a commit that the agent folded away', () => {
    const task = ownedTask();
    const saved = commit(task.path, AUTOSAVE);
    git(task.path, 'reset', '-q', '--soft', `${saved.short}~1`);
    expect(notice(task.id)).toBeUndefined();
  });

  it('does not repeat a commit that the run was told of, and names the next one', () => {
    const task = ownedTask();
    const first = commit(task.path, AUTOSAVE);
    store.updateRun(task.id, { autosaveNoticeSha: first.sha });
    expect(notice(task.id)).toBeUndefined();
    const second = commit(task.path, AUTOSAVE);
    expect(notice(task.id)?.text).toBe(made(2, second.short) + fold(second.short));
  });

  it.each(['a missing branch', 'an unsafe base', 'no base'])('is absent with %s', state => {
    const task = ownedTask();
    commit(task.path, AUTOSAVE);
    const run = store.getRun(task.id)!;
    const changed = {
      'a missing branch': { ...run, branch: 'cez/gone', workspace: { ...run.workspace, branch: 'cez/gone' } },
      'an unsafe base': { ...run, workspace: undefined, baseBranch: '--output=stolen' },
      'no base': { ...run, workspace: undefined, baseBranch: undefined },
    }[state] as typeof run;
    expect(autosaveNotice(root, changed)).toBeUndefined();
    expect(existsSync(join(root, 'stolen'))).toBe(false);
  });

  it('measures a task saved before workspaces from its base branch', () => {
    const task = ownedTask();
    const saved = commit(task.path, AUTOSAVE);
    const run = { ...store.getRun(task.id)!, workspace: undefined, baseBranch: 'main' };
    expect(autosaveNotice(root, run)?.text).toBe(made(1, saved.short) + fold(saved.short));
  });

  it('goes to a worker with its own worktree and never to one that shares it', async () => {
    const parent = ownedTask();
    store.commitDelegation([{ id: parent.id, delegation: { role: 'root', permissions: ['spawn'], receipts: [] } }]);
    const own = await worker(parent.id);
    const workspace = own.delegation?.role === 'worker' ? own.delegation.workspace : undefined;
    if (workspace?.kind !== 'owned-isolated') throw new Error('expected an isolated worker');
    git(root, 'worktree', 'add', '-q', '-b', workspace.branch, workspace.path, workspace.baselineSha);
    const saved = commit(workspace.path, AUTOSAVE);
    commit(parent.path, AUTOSAVE);
    expect(notice(own.id)?.text).toBe(made(1, saved.short) + fold(saved.short));
    const shared = { ...store.getRun(parent.id)!, workspace: {
      kind: 'shared' as const, resourceId: 'resource', path: parent.path, hostRunId: parent.id, baselineSha: parent.baselineSha,
    } };
    expect(autosaveNotice(root, shared)).toBeUndefined();
  });
});

describe('where a notice goes in an input', () => {
  const added: InputNotices = { text: 'NOTICE', sent: () => undefined, accepted: () => undefined };
  const image: ContentBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  const text = (value: string): ContentBlock => ({ type: 'text', text: value });

  it.each<[string, ContentBlock[], ContentBlock[]]>([
    ['after plain text', [text('go')], [text('go\n\nNOTICE')]],
    ['after a slash command, which stays first', [text('/compact now')], [text('/compact now\n\nNOTICE')]],
    ['in the arguments of a skill', [{ type: 'skill', id: 'review', args: 'main' }, text('more')], [{ type: 'skill', id: 'review', args: 'main\n\nNOTICE' }, text('more')]],
    ['as the arguments of a bare skill', [{ type: 'skill', id: 'review', args: '' }], [{ type: 'skill', id: 'review', args: 'NOTICE' }]],
    ['after the last text of a message with images', [text('one'), image, text('two')], [text('one'), image, text('two\n\nNOTICE')]],
    ['after a message of images only', [image], [image, text('NOTICE')]],
  ])('%s', (_name, content, expected) => {
    expect(withNotices(content, added)).toEqual(expected);
    expect(withNotices(content, undefined)).toEqual(content);
  });

  it('goes after the text of an opening, or into its skill', () => {
    expect(openingWithNotices({ userPrompt: '/plan it' }, added)).toEqual({ userPrompt: '/plan it\n\nNOTICE' });
    const skill = { id: 'review', args: 'main' };
    expect(openingWithNotices({ userPrompt: '/review main', skill }, added)).toEqual({ userPrompt: '/review main', skill: { id: 'review', args: 'main\n\nNOTICE' } });
    expect(openingWithNotices({ userPrompt: 'go', skill: undefined }, undefined)).toEqual({ userPrompt: 'go' });
  });
});

describe('when a run counts as told', () => {
  function opening() {
    let accept!: () => void;
    let refuse!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { accept = resolve; refuse = reject; });
    ready.catch(() => undefined);
    return { session: session(ready), accept, refuse };
  }

  it('is after the runner took the opening, so a refused or crashed launch sends the notice again', async () => {
    const task = ownedTask();
    const saved = commit(task.path, AUTOSAVE);
    const refused = opening();
    reportOpeningNotices(refused.session, launchNotices(context(), task.id, undefined));
    await settle();
    expect(store.getRun(task.id)?.autosaveNoticeSha).toBeUndefined();
    refused.refuse(new Error('closed'));
    await settle();
    expect(store.getRun(task.id)?.autosaveNoticeSha).toBeUndefined();

    const taken = opening();
    const again = launchNotices(context(), task.id, undefined);
    expect(again?.text).toBe(`Squawk notice: ${made(1, saved.short)}${fold(saved.short)}`);
    reportOpeningNotices(taken.session, again);
    taken.accept();
    await settle();
    expect(store.getRun(task.id)?.autosaveNoticeSha).toBe(saved.sha);
    expect(launchNotices(context(), task.id, undefined)).toBeUndefined();
  });

  it('is not recorded by a manager that is gone', async () => {
    const task = ownedTask();
    commit(task.path, AUTOSAVE);
    const taken = opening();
    reportOpeningNotices(taken.session, launchNotices(context(() => true), task.id, undefined));
    taken.accept();
    await settle();
    expect(store.getRun(task.id)?.autosaveNoticeSha).toBeUndefined();
  });

  it('is once per autosave for a live session, also before the runner accepts the input', async () => {
    const task = ownedTask();
    const live = session();
    expect(liveNotices(context(), task.id, live)).toBeUndefined();
    writeFileSync(join(task.path, 'work.txt'), 'one\n');
    await autosaveCommit(task.path, 'turn end');
    const first = liveNotices(context(), task.id, live);
    expect(first?.text).toContain('Squawk made 1 autosave commit(s)');
    expect(liveNotices(context(), task.id, live)?.text).toBe(first?.text);
    first?.sent(live);
    expect(liveNotices(context(), task.id, live)).toBeUndefined();
    expect(store.getRun(task.id)?.autosaveNoticeSha).toBeUndefined();
    first?.accepted();
    expect(store.getRun(task.id)?.autosaveNoticeSha).toBe(git(task.path, 'rev-parse', 'HEAD'));

    writeFileSync(join(task.path, 'work.txt'), 'two\n');
    await autosaveCommit(task.path, 'turn end');
    expect(liveNotices(context(), task.id, live)?.text).toContain('Squawk made 2 autosave commit(s)');
  });
});

describe('the notice of a retired handoff file', () => {
  const NOTICE = 'Squawk notice: The handoff file is retired. Your earlier notes are in `$HSQ_TASK_DIR/handoff.md`.';
  const WRITTEN = '## Goal\nBuild\n\n## Progress log\n- done half\n';
  function savedTask(text: string) {
    const run = store.createRun({ title: 'A task', task: 'Build', workflow: 'quick-task', steps: [] });
    const file = join(context().dataDir, 'runs', `${run.id}.handoff.md`);
    mkdirSync(join(context().dataDir, 'runs'), { recursive: true });
    writeFileSync(file, text);
    return { id: run.id, file, taskDir: provisionTaskNotes(context().dataDir, run.id) };
  }

  it('is sent once, with a copy of the notes, and leaves the file where it is', async () => {
    const task = savedTask(WRITTEN);
    const added = launchNotices(context(), task.id, task.taskDir);
    expect(added?.text).toBe(NOTICE);
    expect(readFileSync(join(task.taskDir!, 'handoff.md'), 'utf8')).toContain('- done half');
    expect(launchNotices(context(), task.id, task.taskDir)?.text).toBe(NOTICE);
    reportOpeningNotices(session(Promise.resolve()), added);
    await settle();
    expect(store.getRun(task.id)?.handoffRetiredNoticeAt).toEqual(expect.any(String));
    expect(launchNotices(context(), task.id, task.taskDir)).toBeUndefined();
    expect(readFileSync(task.file, 'utf8')).toContain('- done half');
  });

  it('comes before the autosave notice in one input', () => {
    const task = ownedTask();
    const saved = commit(task.path, AUTOSAVE);
    const file = join(context().dataDir, 'runs', `${task.id}.handoff.md`);
    mkdirSync(join(context().dataDir, 'runs'), { recursive: true });
    writeFileSync(file, WRITTEN);
    expect(launchNotices(context(), task.id, provisionTaskNotes(context().dataDir, task.id))?.text)
      .toBe(`${NOTICE}\n\nSquawk notice: ${made(1, saved.short)}${fold(saved.short)}`);
  });

  it('waits for a launch that has a notes folder', () => {
    const task = savedTask(WRITTEN);
    expect(launchNotices(context(), task.id, undefined)).toBeUndefined();
    expect(store.getRun(task.id)?.handoffRetiredNoticeAt).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)('is not sent when the copy fails', () => {
    const task = savedTask(WRITTEN);
    chmodSync(task.taskDir!, 0o500);
    try { expect(launchNotices(context(), task.id, task.taskDir)).toBeUndefined(); } finally { chmodSync(task.taskDir!, 0o700); }
  });
});
