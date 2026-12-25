import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GithubAppLevel } from '@open-mercato/cezar-contract/github-login-requests';
import { APP_BOT, APP_ID, APP_KEYS, githubAppServer, INSTALLATION, pem, type GithubAppServer } from '../features/github/github-app.testkit.ts';
import { githubAppState, saveGithubApp } from '../core/github-app-store.ts';
import { githubLoginFixture } from '../core/github-login.testkit.ts';
import { mergeWriteGithubLogins } from '../core/github-logins.ts';
import type { RunRecord } from '../runs/store.ts';
import { cockpitGitLogin, gitOnRemote } from './cockpit-git-login.ts';
import { createDraftPr } from './draft-pr.ts';
import { fakeForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { pushCurrentBranch } from './git-changes.ts';
import { pullRepoCheckout } from './repo-pull.ts';

/** The `git` buttons of the cockpit when GitHub refuses the saved token of an App before its end. */

let f: ReturnType<typeof githubLoginFixture>;
let app: GithubAppServer;
let main: string;
let before: number;

const choose = (level: GithubAppLevel) => mergeWriteGithubLogins(f.home, store => ({ ...store, projects: { [f.repo]: { agents: {}, cockpit: { login: `app-${APP_ID}`, level } } } }));
const project = () => ({ root: f.repo, dataDir: f.dataDir, home: f.home });
const login = () => cockpitGitLogin(project());
const sent = () => f.sent().slice(before);

beforeEach(async () => {
  f = githubLoginFixture();
  app = await githubAppServer(f);
  saveGithubApp(f.home, { appId: APP_ID, privateKey: pem(APP_KEYS.privateKey), account: APP_BOT }, githubAppState(f.home, APP_ID));
  main = f.git(['branch', '--show-current']);
  f.serve();
  f.git(['push', '-q', '-u', 'origin', main]);
  writeFileSync(join(f.repo, '.git/info/exclude'), '.ai/\n');
  await choose('contribute');
  // The check passes, and GitHub ends the token after it.
  await login()();
  app.revoke(app.tokens[0]!);
  before = f.sent().length;
});
afterEach(async () => { await app.close(); f.dispose(); });

describe('a git action with a token that GitHub refuses', () => {
  it('pushes once more with a new token', async () => {
    f.git(['commit', '-q', '--allow-empty', '-m', 'work']);
    expect(await pushCurrentBranch(f.repo, login())).toMatchObject({ ok: true });
    expect(sent()).toEqual(['origin git-receive-pack refused', 'origin git-receive-pack bot']);
    expect(app.tokens).toHaveLength(2);
  });

  it('pulls once more with a new token', async () => {
    expect(await pullRepoCheckout(f.repo, {} as never, main, () => false, login())).toMatchObject({ ok: true });
    expect(sent()).toEqual(['origin git-upload-pack refused', 'origin git-upload-pack bot']);
  });

  it('pushes the branch of a draft PR once more, and opens one PR', async () => {
    const worktree = join(f.root, 'wt');
    f.git(['worktree', 'add', '-q', '-b', 'cez/task', worktree]);
    const forge = fakeForge();
    const run = { id: 'r', title: 'work', task: 'work', worktreePath: worktree, branch: 'cez/task' } as RunRecord;
    expect(await createDraftPr({ run, project: project(), projectForge: await projectForgeOf(forge)(f.repo), note: () => undefined })).toMatchObject({ ok: true });
    expect(sent()).toEqual(['origin git-receive-pack refused', 'origin git-receive-pack bot']);
  });

  it('names the login when GitHub gives no new token, and changes nothing', async () => {
    app.reply(INSTALLATION, 503);
    expect(await pushCurrentBranch(f.repo, login())).toEqual({ ok: false, error: expect.stringMatching(/The Cockpit login acme\[bot\] .* cannot be used: .*HTTP 503/) });
    expect(sent()).toEqual(['origin git-receive-pack refused']);
  });

  it('shows the error of git when the token works: a refused push asks GitHub and runs once', async () => {
    f.git(['commit', '-q', '--allow-empty', '-m', 'one']);
    expect(await pushCurrentBranch(f.repo, login())).toMatchObject({ ok: true });
    f.git(['commit', '-q', '--amend', '--allow-empty', '-m', 'two']);
    before = f.sent().length;
    expect(await pushCurrentBranch(f.repo, login())).toEqual({ ok: false, error: expect.stringMatching(/rejected/) });
    expect(sent()).toEqual(['origin git-receive-pack bot']);
    expect(app.tokens).toHaveLength(2);
  });

  it.each([
    ['the user changed the level', true, () => choose('read')],
    ['git ran into a timeout', false, async () => undefined],
  ])('does not run again when %s', async (_label, exited, change) => {
    const as = await login()();
    if (!as.ok) throw new Error(as.error);
    let count = 0;
    const answer = await gitOnRemote(as, login(), async () => { count += 1; await change(); return { exited, text: 'first' }; });
    expect([count, answer]).toEqual([1, { ok: true, result: { exited, text: 'first' } }]);
  });
});
