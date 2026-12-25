import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, APP_BOT, APP_ID, APP_KEYS, githubAppServer, pem, type GithubAppServer } from './github-app.testkit.ts';
import { githubAppState, saveGithubApp } from '../../core/github-app-store.ts';
import { githubLoginFixture } from '../../core/github-login.testkit.ts';
import { githubAppSupport } from '../../core/github-login-folder.ts';
import { githubCockpitProjectLogin } from '../../core/github-login-runtime.ts';
import { mergeWriteGithubLogins } from '../../core/github-logins.ts';
import { GithubPoller } from '../automations/github-poller.ts';
import { GithubCiClient } from './ci-wait/github.ts';
import { createGithubBranchForge } from './github-branch-forge.ts';
import { createGithubPullRequest } from './github-create-pr.ts';
import { mergePullRequest } from './github-mutations.ts';

/** Each way in which the cockpit starts `gh`, with a token of an App that GitHub refuses before its end. */

const REPO = { owner: 'acme', repo: 'demo' };
const HEAD = 'a'.repeat(40);
const URL = 'https://github.com/acme/demo/pull/12';

let f: ReturnType<typeof githubLoginFixture>;
let app: GithubAppServer;
const project = () => ({ repoRoot: f.repo, login: githubCockpitProjectLogin(f.repo, f.home, githubAppSupport(f.repo)!) });
const calls = (match: string) => f.requests().filter(({ args }) => args.includes(match)).length;

beforeEach(async () => {
  f = githubLoginFixture();
  app = await githubAppServer(f);
  saveGithubApp(f.home, { appId: APP_ID, privateKey: pem(APP_KEYS.privateKey), account: APP_BOT }, githubAppState(f.home, APP_ID));
  await mergeWriteGithubLogins(f.home, store => ({ ...store, projects: { [f.repo]: { agents: {}, cockpit: { login: `app-${APP_ID}`, level: 'contribute' } } } }));
  f.reply('repo view', 'acme/demo\n');
  await project().login.environment();
});
afterEach(async () => { await app.close(); f.dispose(); });
const revoke = () => app.revoke(app.tokens.at(-1)!);

it('gh pr create makes the pull request once', async () => {
  f.reply('pr create', `${URL}\n`);
  revoke();
  const input = { branch: 'topic', title: 'Say HTTP 401', body: 'text', draft: true };
  expect(await createGithubPullRequest(project(), REPO, input)).toEqual({ ok: true, url: URL });
  expect([calls('pr create'), app.tokens.length]).toEqual([2, 2]);
  f.refuse('pr create', 'pull request create failed: GraphQL: a pull request for "HTTP 401" exists');
  expect(await createGithubPullRequest(project(), REPO, input)).toMatchObject({ ok: false });
  expect([calls('pr create'), app.tokens.length]).toEqual([3, 2]);
});

it('a pull request wait reads its data', async () => {
  f.reply('pr view', { url: URL, number: 12, headRefOid: HEAD, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  revoke();
  const client = new GithubCiClient({ login: project().login });
  await expect(client.resolve(URL, new AbortController().signal)).resolves.toMatchObject({ prNumber: 12, headSha: HEAD });
  expect([calls('pr view'), app.tokens.length]).toEqual([2, 2]);
});

it('a list of the branch view is read', async () => {
  f.reply('pullRequests(states', { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } });
  revoke();
  await expect(createGithubBranchForge(project().login, { handle: async () => ({ owner: 'acme', name: 'demo' }) }).openPrs(f.repo)).resolves.toEqual({ available: true, prs: [] });
  expect(app.tokens).toHaveLength(2);
});

it('an automation poll reads its data', async () => {
  f.reply('repos/acme/demo/issues/7', { state: 'open', labels: [] });
  revoke();
  const candidate = { eventId: 'e', event: 'issue.opened', timestamp: '', tieBreaker: 'I', repo: 'acme/demo', nodeId: 'I', number: 7, title: 'Issue', url: '', author: 'a', assignees: [], labels: [] } as const;
  await new GithubPoller({ login: project().login }).matchesCurrentLabels(candidate as never, { filters: {} } as never);
  expect([calls('issues/7'), app.tokens.length]).toEqual([2, 2]);
});

describe('a merge', () => {
  beforeEach(() => {
    app.github.permissions = { ...ALL_PERMISSIONS };
    f.reply('repos/acme/demo', { allow_squash_merge: true });
    f.reply('/branches/main', { name: 'main', protected: false });
    f.reply('/rules/branches/', [[]]);
    f.reply('view 12 ', { number: 12, title: 'Work', url: URL, state: 'OPEN', isDraft: false, headRefName: 'topic', baseRefName: 'main', headRefOid: HEAD, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', statusCheckRollup: [] });
    f.reply('pulls/12/merge', { merged: true, sha: 'b'.repeat(40) });
  });

  /** GitHub ends the token directly before the write. `allowed` answers the question that comes before the second one. */
  const merge = async (allowed: boolean) => {
    let asked = 0;
    const result = await mergePullRequest(project(), REPO, 12, {
      method: 'squash', expectedHeadSha: HEAD,
      canProceed: () => {
        asked += 1;
        if (asked === 3) revoke();
        return asked < 4 || allowed;
      },
    });
    return { result, asked, writes: calls('pulls/12/merge') };
  };

  it('is sent once more with a new token, after the permission was asked again', async () => {
    expect(await merge(true)).toMatchObject({ result: { merged: true }, asked: 4, writes: 2 });
  });

  it('is not sent again when the user took the permission back', async () => {
    expect(await merge(false)).toMatchObject({ result: { merged: false, code: 'cancelled' }, asked: 4, writes: 1 });
  });
});
