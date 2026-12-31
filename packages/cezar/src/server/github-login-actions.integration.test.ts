import '../built-in-wait-kinds.testkit.ts';
import '../features/github/built-in-forges.testkit.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { BOT, githubLoginFixture, HOST_USER, type Account } from '../core/github-login.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { fakeForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

/** Which login the cockpit's `git` buttons use, through the routes and with real Git (spec 2026-12-23-github-logins). */

const BRANCH = 'cez/task';
const AGENT: Account = { login: 'agent-bot', id: 99 };
const authorOf = ({ login, id }: Account): string => `${login} <${id}+${login}@users.noreply.github.com>`;
const HOST_AUTHOR = 'Host User <host@example.com>';
const REFUSED = /^The Cockpit login acme-bot\[bot\] \('bot'\) cannot be used: /;

let f: ReturnType<typeof githubLoginFixture>;
let store: RunStore;
let app: Hono;
let worktree: string;
let bare: string;
let main: string;
let run: string;
let forge: ReturnType<typeof fakeForge>;
let sentBefore: number;

beforeEach(() => {
  f = githubLoginFixture();
  f.answers('proxied', BOT);
  main = f.git(['branch', '--show-current']);
  bare = f.serve();
  f.git(['push', '-q', '-u', 'origin', main]);
  mkdirSync(f.dataDir, { recursive: true });
  writeFileSync(join(f.repo, '.git/info/exclude'), '.ai/\n');
  f.git(['config', 'pull.rebase', 'false']);
  worktree = join(f.root, 'wt');
  f.git(['worktree', 'add', '-q', '-b', BRANCH, worktree]);
  store = RunStore.open(f.dataDir);
  run = store.createRun({ title: 'work', task: 'work', workflow: 'quick-task', steps: [] }).id;
  setRunStatus(store, run, RUN_STATUS.review, { worktreePath: worktree, branch: BRANCH });
  forge = fakeForge();
  app = createApp({
    home: f.home, repoRoot: f.repo, store, version: 'test', projectForge: projectForgeOf(forge),
    manager: { isActive: () => false, claimForPublish: () => () => undefined } as unknown as RunManager,
  });
  sentBefore = f.sent().length;
});
afterEach(() => { store.close(); f.dispose(); });

const sent = (): string[] => f.sent().slice(sentBefore);
async function post(path: string, body: unknown = {}): Promise<{ status: number; body: { error?: string } }> {
  const response = await apiRequest(app, `/api/v1${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as { error?: string } };
}
const ACTIONS = {
  Commit: () => post(`/runs/${run}/git/commit`, { message: 'by hand' }),
  Push: () => post(`/runs/${run}/git/push`),
  'Draft PR': () => post(`/runs/${run}/pr`),
  Pull: () => post('/repo/pull'),
} as const;
type Action = keyof typeof ACTIONS;
const NAMES = Object.keys(ACTIONS) as Action[];
const last = (cwd = worktree): string => f.git(['log', '-1', '--format=%s: %an <%ae>|%cn <%ce>'], cwd);
const by = (subject: string, author: string): string => `${subject}: ${author}|${author}`;
const branches = (dir = bare): string[] => f.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], dir).split('\n');
const notes = (): string[] => store.eventLog.readEvents(run).flatMap(event => event.type === 'note' ? [String(event.message)] : []);
/** Work to commit in the worktree, and a commit on the remote's `main` that the checkout does not have. */
function work(): void {
  writeFileSync(join(worktree, 'work'), 'done');
  const other = join(f.root, 'other');
  f.git(['clone', '-q', '-b', main, bare, other]);
  f.git(['-c', 'user.name=o', '-c', 'user.email=o@example.com', 'commit', '-q', '--allow-empty', '-m', 'theirs'], other);
  f.git(['push', '-q'], other);
}
const state = () => ({
  head: f.git(['rev-parse', 'HEAD'], worktree), status: f.git(['status', '--porcelain'], worktree),
  main: f.git(['rev-parse', 'HEAD']), remote: f.git(['for-each-ref'], bare),
});

describe('the host login, when the project has no Cockpit login', () => {
  it('does each action as before and asks GitHub nothing', async () => {
    work();
    f.git(['commit', '-q', '--allow-empty', '-m', 'ours']);
    expect((await ACTIONS.Commit()).status).toBe(200);
    expect(last()).toBe(by('by hand', HOST_AUTHOR));
    expect((await ACTIONS.Push()).status).toBe(200);
    writeFileSync(join(worktree, 'more'), 'done');
    expect((await ACTIONS['Draft PR']()).status).toBe(201);
    expect(last()).toBe(by('squawk autosave (pre-PR)', HOST_AUTHOR));
    expect((await ACTIONS.Pull()).status).toBe(200);
    expect(last(f.repo)).toMatch(/^Merge .*: Host User <host@example\.com>\|Host User <host@example\.com>$/);
    expect(sent()).toEqual(['origin git-receive-pack host', 'origin git-receive-pack host', 'origin git-upload-pack host']);
    expect(f.calls()).toEqual([]);
  });

  it('commits as author.* and committer.* of the Git config', async () => {
    f.configureAuthor('--global');
    writeFileSync(join(worktree, 'work'), 'done');
    expect((await ACTIONS.Commit()).status).toBe(200);
    expect(last()).toBe('by hand: Host author <author@example.com>|Host committer <committer@example.com>');
  });

  it('commits in a project with no remote', async () => {
    f.git(['remote', 'remove', 'origin']);
    writeFileSync(join(worktree, 'work'), 'done');
    expect((await ACTIONS.Commit()).status).toBe(200);
    expect(last()).toBe(by('by hand', HOST_AUTHOR));
  });
});

describe('the Cockpit login', () => {
  beforeEach(() => f.select(BOT, 'cockpit'));

  it('is the author and committer of a Commit, over an author that the host sets', async () => {
    for (const name of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) vi.stubEnv(name, 'Host Variable');
    writeFileSync(join(worktree, 'work'), 'done');
    expect((await ACTIONS.Commit()).status).toBe(200);
    expect(last()).toBe(by('by hand', authorOf(BOT)));
  });

  it.each(['--global', '--local'] as const)('is the author and committer of a Commit over author.* and committer.* in the %s Git config', async scope => {
    f.configureAuthor(scope);
    writeFileSync(join(worktree, 'work'), 'done');
    expect((await ACTIONS.Commit()).status).toBe(200);
    expect(last()).toBe(by('by hand', authorOf(BOT)));
  });

  it('pushes', async () => {
    expect((await ACTIONS.Push()).status).toBe(200);
    expect(sent()).toEqual(['origin git-receive-pack bot']);
    expect(branches()).toContain(BRANCH);
  });

  it('pulls, and is the author of the merge', async () => {
    work();
    f.git(['commit', '-q', '--allow-empty', '-m', 'ours']);
    expect((await ACTIONS.Pull()).status).toBe(200);
    expect(sent()).toEqual(['origin git-upload-pack bot']);
    expect(last(f.repo)).toMatch(/^Merge /);
    expect(last(f.repo).split(': ')[1]).toBe(`${authorOf(BOT)}|${authorOf(BOT)}`);
  });

  it('pushes a Draft PR, whose last save keeps the login of the task\'s last launch', async () => {
    store.updateRun(run, { agentsLogin: AGENT });
    writeFileSync(join(worktree, 'work'), 'done');
    expect((await ACTIONS['Draft PR']()).status).toBe(201);
    expect(last()).toBe(by('squawk autosave (pre-PR)', authorOf(AGENT)));
    expect(sent()).toEqual(['origin git-receive-pack bot']);
    expect(forge.created).toMatchObject([{ branch: BRANCH }]);
  });

  it('does not push a Draft PR when the folder gets the token of another account during the save', async () => {
    const other = join(f.root, 'other');
    mkdirSync(other);
    f.token('ghs_1_other', HOST_USER.login, other);
    for (const route of ['proxied', 'direct'] as const) f.answers(route, HOST_USER, other);
    // The save moves the branch with `git update-ref`, which runs no commit hook.
    writeFileSync(join(f.repo, '.git/hooks/reference-transaction'), `#!/bin/sh\ncp '${other}'/* '${f.configDir}'\n`, { mode: 0o755 });
    writeFileSync(join(worktree, 'work'), 'done');
    const { status, body } = await ACTIONS['Draft PR']();
    expect(status).toBe(409);
    expect(body.error).toMatch(REFUSED);
    expect([sent(), forge.created]).toEqual([[], []]);
  });

  it('opens no Draft PR when the login changes during the push', async () => {
    const changed = join(f.root, 'changed.json');
    writeFileSync(changed, readFileSync(f.home.githubLogins, 'utf8').replace(/"cockpit":\s*\{[^}]*\}/, '"cockpit":{}'));
    writeFileSync(join(f.repo, '.git/hooks/pre-push'), `#!/bin/sh\ncp '${changed}' '${f.home.githubLogins}'\n`, { mode: 0o755 });
    const { status, body } = await ACTIONS['Draft PR']();
    expect([status, body.error]).toEqual([409, 'the Cockpit login changed during the push — create the draft PR again']);
    expect([sent(), forge.created]).toEqual([['origin git-receive-pack bot'], []]);
  });

  it('does not bring a reclaimed checkout back for a Draft PR that it refuses', async () => {
    f.git(['worktree', 'remove', '--force', worktree]);
    const worktreeReclaimedAt = store.getRun(run)!.createdAt;
    store.updateRun(run, { worktreeReclaimedAt });
    for (const route of ['proxied', 'direct'] as const) f.answers(route, HOST_USER);
    expect((await ACTIONS['Draft PR']()).body.error).toMatch(REFUSED);
    expect([existsSync(worktree), store.getRun(run)?.worktreeReclaimedAt]).toEqual([false, worktreeReclaimedAt]);
  });

  it.each(['Push', 'Draft PR'] as const)('refuses %s when only the worktree has a push address that chooses its own login', async action => {
    f.git(['config', 'extensions.worktreeConfig', 'true']);
    f.git(['config', '--worktree', 'remote.origin.pushurl', 'git@github-work:acme/demo.git'], worktree);
    const { status, body } = await ACTIONS[action]();
    expect(status).toBe(409);
    expect(body.error).toContain('git@github-work:acme/demo.git for the remote origin, which chooses its own login');
    expect([sent(), forge.created]).toEqual([[], []]);
  });

  it.each(NAMES)('changes nothing on %s when GitHub answers as another account, and names both', async action => {
    work();
    for (const route of ['proxied', 'direct'] as const) f.answers(route, HOST_USER);
    const before = state();
    const { status, body } = await ACTIONS[action]();
    expect(status).toBe(409);
    expect(body.error).toMatch(REFUSED);
    expect(body.error).toContain('answered as host-user');
    expect([state(), sent(), forge.created]).toEqual([before, [], []]);
  });

  it.each(NAMES)('changes nothing on %s when the remote chooses its own login', async action => {
    work();
    f.git(['remote', 'set-url', 'origin', 'git@github-work:acme/demo.git']);
    const before = state();
    const { status, body } = await ACTIONS[action]();
    expect(status).toBe(409);
    expect(body.error).toMatch(REFUSED);
    expect(body.error).toContain('git@github-work:acme/demo.git for the remote origin, which chooses its own login');
    expect([state(), sent(), f.calls()]).toEqual([before, [], []]);
  });
});

describe('Git settings that apply in one place only', () => {
  beforeEach(() => f.select(BOT, 'cockpit'));

  it('opens a Draft PR when only the main checkout has a push address that chooses its own login', async () => {
    f.git(['config', 'extensions.worktreeConfig', 'true']);
    f.git(['config', '--worktree', 'remote.origin.pushurl', 'git@github-work:acme/demo.git']);
    expect((await ACTIONS['Draft PR']()).status).toBe(201);
    expect(sent()).toEqual(['origin git-receive-pack bot']);
  });

  it('does not pull a branch on which git sends a saved header', async () => {
    const settings = join(f.root, 'on-release');
    writeFileSync(settings, '[http "https://github.com/acme/demo.git"]\n\textraheader = Authorization: Basic other\n');
    f.git(['config', 'includeIf.onbranch:release.path', settings]);
    f.git(['branch', '-q', '--track', 'release', `origin/${main}`]);
    const { status, body } = await post('/repo/pull', { branch: 'release' });
    expect(status).toBe(409);
    expect(body.error).toContain('http.extraheader');
    expect(sent()).toEqual([]);
  });
});

describe('the author of the last save of a Draft PR', () => {
  const save = async (): Promise<string> => {
    writeFileSync(join(worktree, 'work'), 'done');
    expect((await ACTIONS['Draft PR']()).status).toBe(201);
    return last();
  };

  it('is the Agents login when no launch recorded one, and the push stays with the host', async () => {
    f.select(BOT, 'agents');
    expect(await save()).toBe(by('squawk autosave (pre-PR)', authorOf(BOT)));
    expect(sent()).toEqual(['origin git-receive-pack host']);
    expect(notes().join()).not.toMatch(/warning/);
  });

  it('is the host when the last launch used the host login, also after a change of the setting', async () => {
    f.select(BOT, 'agents');
    store.updateRun(run, { agentsLogin: null });
    expect(await save()).toBe(by('squawk autosave (pre-PR)', HOST_AUTHOR));
  });

  it('is neutral, with a warning on the task, when the Agents setting names a login that is gone', async () => {
    writeFileSync(f.home.githubLogins, JSON.stringify({ version: 1, logins: [], projects: { [f.repo]: { agents: { login: 'gone' } } } }));
    expect(await save()).toBe(by('squawk autosave (pre-PR)', 'squawk <squawk@local>'));
    expect(notes()).toContainEqual(expect.stringMatching(/^warning: .*author squawk <squawk@local>/));
  });
});

describe('a branch with another remote than origin', () => {
  beforeEach(() => {
    f.select(BOT, 'cockpit');
    f.git(['branch', '-q', '--set-upstream-to', `origin/${main}`, BRANCH]);
    f.git(['config', 'push.default', 'current']);
  });
  /** Which setting names the remote that `git push` uses. A later one wins over an earlier one. */
  const PUSH_SETTINGS = [`branch.${BRANCH}.remote`, 'remote.pushDefault', `branch.${BRANCH}.pushRemote`];

  it.each(PUSH_SETTINGS)('pushes with the login to the remote that %s names', async setting => {
    f.git(['remote', 'add', 'fork', 'https://github.com/me/demo.git']);
    const fork = f.serve('fork');
    // Git needs a tracking ref to see an upstream.
    f.git(['update-ref', `refs/remotes/fork/${main}`, 'HEAD']);
    f.git(['config', setting, 'fork']);
    // Origin is not the remote of this push, so its address does not matter.
    f.git(['remote', 'set-url', 'origin', 'git@github-work:acme/demo.git']);
    expect(await ACTIONS.Push()).toMatchObject({ status: 200 });
    expect(sent()).toEqual(['fork git-receive-pack bot']);
    expect(branches(fork)).toEqual([BRANCH]);
  });

  it.each(PUSH_SETTINGS)('refuses a push when %s names a remote that chooses its own login', async setting => {
    f.git(['remote', 'add', 'work', 'git@github-work:me/demo.git']);
    f.git(['update-ref', `refs/remotes/work/${main}`, 'HEAD']);
    f.git(['config', setting, 'work']);
    const { status, body } = await ACTIONS.Push();
    expect(status).toBe(409);
    expect(body.error).toContain('git@github-work:me/demo.git for the remote work, which chooses its own login');
    expect(sent()).toEqual([]);
  });

  it('refuses a push when the setting holds an address, and shows no password of it', async () => {
    f.git(['config', `branch.${BRANCH}.pushRemote`, 'https://me:secret@github.com/me/demo.git']);
    const { status, body } = await ACTIONS.Push();
    expect(status).toBe(409);
    expect(body.error).toMatch(/needs a remote named https:\/\/\*\*\*@github\.com\/me\/demo\.git, and git has none/);
    expect(body.error).not.toContain('secret');
    expect(sent()).toEqual([]);
  });

  it('checks the remote of the pulled branch, and leaves the checkout as it is', async () => {
    f.git(['remote', 'add', 'work', 'git@github-work:me/demo.git']);
    f.git(['branch', '-q', 'release']);
    f.git(['update-ref', `refs/remotes/work/${main}`, 'HEAD']);
    f.git(['branch', '-q', '--set-upstream-to', `work/${main}`, 'release']);
    const { status, body } = await post('/repo/pull', { branch: 'release' });
    expect(status).toBe(409);
    expect(body.error).toContain('for the remote work, which chooses its own login');
    expect(f.git(['branch', '--show-current'])).toBe(main);
  });

  it('pulls a branch that follows a local branch', async () => {
    f.git(['branch', '-q', '--track', 'next', main]);
    f.git(['commit', '-q', '--allow-empty', '-m', 'ours']);
    expect((await post('/repo/pull', { branch: 'next' })).status).toBe(200);
    expect(f.git(['rev-parse', 'next'])).toBe(f.git(['rev-parse', main]));
    expect(sent()).toEqual([]);
  });
});
