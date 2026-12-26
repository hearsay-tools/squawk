import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../features/github/built-in-forges.testkit.ts';
import { BOT, githubLoginFixture, HOST_USER, type Account } from '../../core/github-login.testkit.ts';
import { createActiveRun } from '../active-run.ts';
import { WorktreeAutosave } from './worktree-autosave.ts';

let f: ReturnType<typeof githubLoginFixture>;
let worktree: string;
beforeEach(() => {
  notes.mockReset();
  f = githubLoginFixture();
  worktree = join(f.root, 'wt');
  f.git(['worktree', 'add', '-q', '-b', 'cez/test', worktree]);
});
afterEach(() => f.dispose());

const notes = vi.fn();
/** The author of the commit that an autosave makes. `launched` is what this session's launch resolved. */
async function savedBy(launched: Account | undefined | 'no launch', recorded?: Account | null): Promise<string> {
  const context = {
    repoRoot: f.repo, dataDir: f.dataDir, home: f.home,
    store: { getRun: () => ({ branch: 'cez/test', agentsLogin: recorded }), eventLog: { appendEvent: (_run: string, event: { message: string }) => notes(event.message) } },
    work: { track: (_name: string, task: Promise<void>) => task },
  } as never;
  const autosave = new WorktreeAutosave(context, { holdForMaintenance: () => () => undefined, reapTerminalScratch: () => undefined, releaseSlot: () => undefined, trackTurn: () => undefined });
  const run = createActiveRun({ cwd: worktree, pendingHumanAsk: false, autonomous: false });
  if (launched !== 'no launch') run.liveSession.captureAgentsLogin(launched);
  writeFileSync(join(worktree, 'work'), 'done');
  await autosave.saveWorktree('run', run, 'run finalize');
  expect(f.git(['log', '-1', '--format=%s'], worktree)).toMatch(/autosave/);
  return f.git(['log', '-1', '--format=%an|%ae|%cn'], worktree);
}
const BOT_AUTHOR = `${BOT.login}|${BOT.id}+${BOT.login}@users.noreply.github.com|${BOT.login}`;

describe('the author of an autosave', () => {
  it('is the login of the launch, with no token and over a host author variable', async () => {
    vi.stubEnv('GIT_AUTHOR_NAME', 'Host User');
    await expect(savedBy(BOT)).resolves.toBe(BOT_AUTHOR);
    expect(f.calls()).toEqual([]);
  });

  it.each(['--global', '--local'] as const)('is the login over author.* and committer.* in the %s Git config, and the host keeps them without a login', async scope => {
    f.configureAuthor(scope);
    await expect(savedBy(BOT)).resolves.toBe(BOT_AUTHOR);
    expect(f.git(['log', '-1', '--format=%ce'], worktree)).toBe(`${BOT.id}+${BOT.login}@users.noreply.github.com`);
    f.git(['reset', '-q', '--hard', 'HEAD~1'], worktree);
    await expect(savedBy(undefined)).resolves.toBe('Host author|author@example.com|Host committer');
  });

  it('stays the host when the session launched with the host login and the setting changed later', async () => {
    f.select();
    await expect(savedBy(undefined)).resolves.toBe('Host User|host@example.com|Host User');
  });

  it('is the login of the last launch when this launch stopped on its login', async () => {
    f.select(HOST_USER);
    await expect(savedBy('no launch', BOT)).resolves.toBe(BOT_AUTHOR);
  });

  it('stays the host when the last launch used the host login and this launch stopped on its login', async () => {
    f.select();
    await expect(savedBy('no launch', null)).resolves.toBe('Host User|host@example.com|Host User');
  });

  it('is the selected login when no launch succeeded', async () => {
    f.select();
    await expect(savedBy('no launch')).resolves.toBe(BOT_AUTHOR);
    expect(notes).not.toHaveBeenCalledWith(expect.stringMatching(/warning/));
  });

  it('is the selected GitHub App when no launch succeeded, with no request to GitHub', async () => {
    const account = { login: 'acme[bot]', id: 987 };
    writeFileSync(f.home.githubLogins, JSON.stringify({ version: 1, logins: [{ id: 'app-5', kind: 'github-app', appId: 5, account }], projects: { [f.repo]: { agents: { login: 'app-5', level: 'contribute' } } } }));
    await expect(savedBy('no launch')).resolves.toBe('acme[bot]|987+acme[bot]@users.noreply.github.com|acme[bot]');
    expect(f.calls()).toEqual([]);
  });

  it.each([
    ['is corrupt', '{'],
    ['names a login that is gone', JSON.stringify({ version: 1, logins: [], projects: {} })],
  ])('is neutral, with a warning, when no launch succeeded and the login store %s', async (_label, store) => {
    f.select();
    const { projects } = JSON.parse(readFileSync(f.home.githubLogins, 'utf8'));
    writeFileSync(f.home.githubLogins, store === '{' ? store : JSON.stringify({ ...JSON.parse(store), projects }));
    await expect(savedBy('no launch')).resolves.toBe('squawk|squawk@local|squawk');
    expect(notes).toHaveBeenCalledWith(expect.stringMatching(/^warning: .*author squawk <squawk@local>/));
  });

  it('stays the login of the last launch when the login store is corrupt', async () => {
    f.select();
    writeFileSync(f.home.githubLogins, '{');
    await expect(savedBy('no launch', BOT)).resolves.toBe(BOT_AUTHOR);
  });

  it('stays the host when the project has no login', async () => {
    await expect(savedBy('no launch')).resolves.toBe('Host User|host@example.com|Host User');
    expect(notes).not.toHaveBeenCalledWith(expect.stringMatching(/warning/));
  });
});
