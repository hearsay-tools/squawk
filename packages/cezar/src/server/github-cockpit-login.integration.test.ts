import '../features/github/built-in-forges.testkit.ts';
import '../features/pull-requests/merge-pr-card.testkit.ts';
import '../features/automations/http-routes.testkit.ts';
import { createRunManager } from './engine-run-manager.testkit.ts';
import '../core-registries.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import type { AddressInfo } from 'node:net';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { unsupervisedSettlement } from '../workflows/run/unsupervised-settlement.testkit.ts';
import { BOT, githubLoginFixture } from '../core/github-login.testkit.ts';
import { projectLogins } from '../core/project-forge-login.ts';
import { createRunner } from '../core/runner-registry.ts';
import { useTestHome } from '../home/test-home.testkit.ts';
import { AutomationStore } from '../features/automations/store.ts';
import { RunStore } from '../runs/store.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import type { RunManager } from '../workflows/run.ts';
import { CardController } from '../workflows/run/card-controller.ts';
import { createCoreCardForgeServices } from '../workflows/run/card-forge.ts';
import { RunMemory } from '../workflows/run/run-memory.ts';
import { clearProjectProbeCache, listProjects, registerProject } from '../workspace/projects.ts';
import { ArchiveOnMergeCoordinator } from './archive-on-merge.ts';
import { CardAutoClearCoordinator } from './card-auto-clear.ts';
import { CompletionActionCoordinator } from './completion-actions.ts';
import { ProjectContexts } from './project-context.ts';
import { liveProjectForgeResolver } from './project-forge.ts';
import { startServer } from './start-server.ts';

sealTestRunners(claudeRunner);

/** Hang guard for the waits below: each ends the moment its condition holds. */
const HANG_GUARD_MS = 15_000;
const CREATED_AT = new Date(0).toISOString();
const PR_URL = (number: number) => `https://github.com/acme/demo/pull/${number}`;

let f: ReturnType<typeof githubLoginFixture>;
const cleanup: (() => unknown)[] = [];
beforeEach(() => { f = githubLoginFixture(); f.answers('proxied', BOT); });
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  vi.restoreAllMocks(); clearProjectProbeCache(); useTestHome(undefined); f.dispose();
});

/** GitHub: an open pull request that may merge, whatever its number. */
function answerGithub(head: string): void {
  const pull = (number: number) => ({
    number, title: 'Work', url: PR_URL(number), state: 'OPEN', isDraft: false, headRefName: 'cez/task', baseRefName: 'main', headRefOid: head,
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  });
  f.reply('repos/acme/demo', { allow_squash_merge: true });
  f.reply('/branches/main', { name: 'main', protected: false });
  f.reply('/rules/branches/', [[]]);
  f.reply('repo view', 'acme/demo\n');
  for (const number of [12, 13, 14]) {
    f.reply(`view ${number} `, pull(number));
    f.reply(`pulls/${number}/merge`, { merged: true, sha: 'b'.repeat(40) });
  }
  f.reply('pr create', `${PR_URL(16)}\n`);
  f.reply('actions/runs?head_sha=', { total_count: 0, workflow_runs: [] });
  f.reply('/search/issues', { items: [] });
}

/** A second checkout of the same repository, as a project of its own. */
async function secondProject(): Promise<{ root: string; id: string }> {
  const root = join(f.root, 'second');
  mkdirSync(root);
  f.git(['init', '-q'], root);
  f.git(['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], root);
  return { root, id: (await registerProject(root, undefined, f.home)).id };
}

/** What each GitHub read of a project answers, by path under `/github`: a value that one login alone gives. */
const READS: Record<string, (body: any) => unknown> = {
  '': body => [body.viewerLogin, body.repo, body.prs?.[0]?.title],
  '/items/pr/42': body => body.item?.title,
  '/comments/pr/42': body => body.comments?.[0]?.author,
  '/comment-counts?kind=pr&numbers=42': body => body.counts?.[42],
  '/checks?prs=42': body => body.checks?.[42],
  '/ref-status?issues=42': body => body.issues?.[42],
  '/prs/42/changes': body => body.headSha,
  '/prs/42/merge-state': body => body.mergeState?.title,
};

/** GitHub as one login sees it. Answers with what `READS` gives for that login. */
function answerReads(folder: string, name: string, seen: { count: number; checks: 'SUCCESS' | 'FAILURE'; state: 'OPEN' | 'CLOSED'; head: string }): Record<string, unknown> {
  const page = { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null } };
  const url = `https://github.com/acme/${name}/pull/42`;
  const item = { number: 42, title: `Seen by ${name}`, author: { login: name }, createdAt: CREATED_AT, url, body: '' };
  const node = { ...item, labels: { nodes: [] }, assignees: { nodes: [] }, isDraft: false, additions: 1, deletions: 0 };
  const repository = (fields: object) => ({ data: { repository: fields } });
  const reply = (match: string, body: unknown) => f.reply(match, body, folder);
  reply(`repos/acme/${name}`, { allow_squash_merge: true });
  reply('/branches/main', { name: 'main', protected: false });
  reply('/rules/branches/', [[]]);
  reply('/issues/42 ', String(seen.count));
  reply('/issues/42/timeline', [{ event: 'commented', id: 1, user: { login: name }, created_at: CREATED_AT, body: 'hi', html_url: url }]);
  reply('/pulls/42/reviews', []);
  reply('/pulls/42/files', [{ filename: 'a.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n-a\n+b' }]);
  reply('repo view', `acme/${name}\n`);
  reply('issues(first', repository({ nameWithOwner: `acme/${name}`, issues: { ...page, nodes: [node] } }));
  reply('pullRequests(first', repository({ nameWithOwner: `acme/${name}`, pullRequests: { ...page, nodes: [node] } }));
  reply('viewer { login }', { data: { viewer: { login: name } } });
  reply('comments { totalCount }', repository({ n42: { comments: { totalCount: seen.count } } }));
  reply('p0: pullRequest(number: 42)', repository({ p0: { commits: { nodes: [{ commit: { statusCheckRollup: { state: seen.checks } } }] } } }));
  reply('r0: issueOrPullRequest(number: 42)', repository({ nameWithOwner: `acme/${name}`, r0: { __typename: 'Issue', state: seen.state, stateReason: seen.state === 'CLOSED' ? 'COMPLETED' : null } }));
  reply('pr view 42 ', { ...item, labels: [], state: 'OPEN', isDraft: false, additions: 1, deletions: 0, headRefName: 'topic', baseRefName: 'main', headRefOid: seen.head, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', statusCheckRollup: [] });
  return {
    '': [name, `acme/${name}`, item.title], '/items/pr/42': item.title, '/comments/pr/42': name, '/comment-counts?kind=pr&numbers=42': seen.count,
    '/checks?prs=42': seen.checks === 'SUCCESS' ? 'passing' : 'failing', '/ref-status?issues=42': seen.state === 'OPEN' ? 'open' : 'completed',
    '/prs/42/changes': seen.head, '/prs/42/merge-state': item.title,
  };
}

async function start(beforeServer?: () => void) {
  useTestHome(f.home);
  for (const [name, value] of [['HSQ_PROJECT_WARMUP', '0'], ['HSQ_ARCHIVE_ON_MERGE', '1'], ['HSQ_AUTOMATIONS', '1']] as const) vi.stubEnv(name, value);
  f.git(['branch', 'cez/task']);
  const head = f.git(['rev-parse', 'cez/task']);
  answerGithub(head);
  mkdirSync(f.dataDir, { recursive: true });
  const project = await registerProject(f.repo, undefined, f.home);
  const store = RunStore.open(f.dataDir, { keepLive: true });
  cleanup.push(() => store.close());
  const task = (title: string, number: number, extra: object) => {
    const run = store.createRun({ title, workflow: 'quick-task', task: title, steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.done, { branch: 'cez/task', worktreePath: f.repo, pullRequests: [{ number, url: PR_URL(number), source: 'created' }], ...extra });
    return run;
  };
  const autoMerged = task('auto-merge', 12, { autoMergePr: true, completionAction: { id: 'a', phase: 'pending' } });
  task('archive', 15, {});
  const carded = store.createRun({ title: 'card', workflow: 'quick-task', task: 'card', steps: [] });
  setRunStatus(store, carded.id, RUN_STATUS.running, { branch: 'cez/task' });
  const session = { session: { open: true }, cancelled: false, finishRequested: false, ciGeneration: 'gen' };
  const cards = new CardController({ store, disposed: () => false } as never, new RunMemory(), {
    active: new Map([[carded.id, { liveSession: session } as never]]),
    forge: createCoreCardForgeServices(f.repo, projectLogins(f.repo, f.home)), questionSettlement: unsupervisedSettlement(store, new Map()), deliverConversationInput: vi.fn(), continueRun: vi.fn(() => ({ ok: true })) as never,
  });
  const created = await cards.handleAction(carded.id, { action: 'set', kind: 'merge_pr', title: 'Merge', payload: { prNumber: 13, branch: 'cez/task', expectedHeadSha: head, brief: { summary: 'Fix', verified: [{ how: 'Tests' }] } } }, 'gen');
  if (!created.ok) throw new Error(created.message);
  const automation = AutomationStore.open(f.dataDir).create({
    name: 'Issues', events: ['issue.opened'], intervalSeconds: 300, filters: { lookbackDays: 7, maxRecords: 25 }, task: { prompt: 'Look' },
  } as never);
  const contexts = new ProjectContexts({ createManager: createRunManager, createRunner, home: f.home, listProjects: () => listProjects(f.home) });
  cleanup.push(() => contexts.disposeAll());
  const ticks = [ArchiveOnMergeCoordinator, CompletionActionCoordinator, CardAutoClearCoordinator].map((kind) => {
    const seen: { tick(): Promise<void> }[] = [];
    const tick = kind.prototype.tick;
    vi.spyOn(kind.prototype, 'tick').mockImplementation(function (this: { tick(): Promise<void> }) { seen.push(this); return tick.call(this as never); });
    return () => seen[0]?.tick();
  });
  beforeServer?.();
  const server = startServer({
    home: f.home, repoRoot: f.repo, bootProjectId: project.id, store, version: 'test', contexts,
    manager: { isActive: () => false, submitCard: cards.submitCard.bind(cards) } as unknown as RunManager,
  }, 0);
  cleanup.push(() => new Promise(resolve => { server.close(resolve); if ('closeAllConnections' in server) server.closeAllConnections(); }));
  await new Promise<void>(resolve => { server.once('listening', resolve); });
  const { port } = server.address() as AddressInfo;
  const api = async (path: string, body?: unknown) => {
    const answer = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: answer.status, body: await answer.json() as Record<string, unknown> };
  };
  const reads = async (project: string) => Object.fromEntries(await Promise.all(Object.entries(READS).map(async ([path, value]) =>
    [path, value((await api(`/p/${project}/github${path}`)).body)] as const)));
  return {
    api, reads, client: async () => (await liveProjectForgeResolver(f.home)(f.repo))!.client, autoMerge: () => store.getRun(autoMerged.id)?.completionAction, project: project.id, head, carded, card: created.card, automation, tickAll: () => Promise.all(ticks.map(run => run())) };
}

it.each([['set', true], ['not set', false]] as const)('sends every gh call of a project with its Cockpit login: %s', async (_name, set) => {
  if (set) f.cockpit({ [f.repo]: 'bot' });
  const s = await start();
  for (const path of ['', '/checks?prs=14', '/comments/pr/14', '/items/pr/14', '/comment-counts?kind=pr&numbers=14', '/search?kind=issue&q=bug', '/ref-status?prs=14', '/prs/14/merge-state', '/prs/14/facts', '/prs/14/changes']) await s.api(`/github${path}`);
  expect(await s.api('/github/prs/14/merge', { method: 'squash', expectedHeadSha: s.head })).toMatchObject({ status: 200, body: { merged: true } });
  expect(await s.api(`/runs/${s.carded.id}/cards/${s.card.id}/submit`, { updatedAt: s.card.updatedAt })).toMatchObject({ status: 200 });
  expect((await s.api(`/automations/${s.automation.id}/check`, { mode: 'preview' })).status).toBe(202);
  await (await s.client()).createPullRequest({ branch: 'cez/task', base: 'main', title: 'Work', body: '', draft: true });
  const merged = (number: number) => `pulls/${number}/merge`;
  await vi.waitFor(async () => {
    await s.tickAll();
    const seen = f.requests().map(request => request.args).join('\n');
    for (const call of [
      'viewer { login }', 'pr view 14 ', '/rules/branches/', merged(14), merged(13), merged(12), 'pr create', '/search/issues', 'pr15: pullRequest(number: 15)',
    ]) expect(seen).toContain(call);
  }, { timeout: HANG_GUARD_MS });
  // `gh auth token` is the host's own Copilot probe: it reads no project.
  expect([...new Set(f.requests().filter(request => request.args !== 'auth token').map(request => request.folder))]).toEqual([set ? f.configDir : 'host']);
  expect(f.calls()).toEqual(set ? ['proxied token=[]'] : []);
});

it('never shows a project the data of another login on the same repository', async () => {
  const other = f.addLogin('second', { login: 'second-user', id: 99 });
  const s = await start();
  const byBot = answerReads(f.configDir, 'bot', { count: 3, checks: 'SUCCESS', state: 'OPEN', head: 'a'.repeat(40) });
  const bySecond = answerReads(other, 'second', { count: 9, checks: 'FAILURE', state: 'CLOSED', head: 'c'.repeat(40) });
  const second = await secondProject();
  f.cockpit({ [f.repo]: 'bot', [second.root]: 'second' });
  expect(await Promise.all([s.reads(s.project), s.reads(second.id)])).toEqual([byBot, bySecond]);
  // The same answers from the caches.
  expect(await Promise.all([s.reads(s.project), s.reads(second.id)])).toEqual([byBot, bySecond]);
  // A change of the setting applies at the next read.
  f.cockpit({ [f.repo]: 'second', [second.root]: 'bot' });
  expect(await Promise.all([s.reads(s.project), s.reads(second.id)])).toEqual([bySecond, byBot]);
});

const REFUSED = expect.stringMatching(/^The Cockpit login acme-bot\[bot\] \('bot'\) cannot be used: .*HTTP 401/);

it('gives an App one name, as the viewer and as the author of its pull requests', async () => {
  const s = await start();
  answerReads(f.configDir, 'acme-bot', { count: 0, checks: 'SUCCESS', state: 'OPEN', head: 'a'.repeat(40) });
  f.reply('viewer { login }', { data: { viewer: { login: BOT.login } } });
  const row = { number: 42, title: 'Work', createdAt: CREATED_AT, url: 'https://github.com/acme/acme-bot/pull/42', body: '', additions: 1, deletions: 0 };
  f.reply('pullRequests(first', { data: { repository: { nameWithOwner: 'acme/acme-bot', pullRequests: {
    totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...row, author: { __typename: 'Bot', login: 'acme-bot' }, labels: { nodes: [] } }],
  } } } });
  f.reply('pr view 42 ', { ...row, author: { login: 'app/acme-bot' }, labels: [], state: 'OPEN' });
  f.cockpit({ [f.repo]: 'bot' });
  expect((await s.api('/github')).body).toMatchObject({ viewerLogin: BOT.login, prs: [{ author: BOT.login }] });
  expect((await s.api('/github/items/pr/42')).body).toMatchObject({ item: { author: BOT.login } });
});

it('names the reason and sends no request when GitHub refuses the login', async () => {
  f.answers('proxied', null);
  const s = await start(() => { f.clearRequests(); f.cockpit({ [f.repo]: 'bot' }); });
  for (const path of ['', '/checks?prs=14', '/comments/pr/14', '/items/pr/14', '/prs/14/merge-state']) {
    expect((await s.api(`/github${path}`)).body, path).toMatchObject({ available: false, reason: REFUSED });
  }
  const merge = { method: 'squash', expectedHeadSha: s.head } as const;
  expect(await s.api('/github/prs/14/merge', merge)).toEqual({ status: 502, body: { error: REFUSED } });
  expect((await s.api(`/runs/${s.carded.id}/cards/${s.card.id}/submit`, { updatedAt: s.card.updatedAt })).body).toMatchObject({ error: REFUSED });
  const client = await s.client();
  expect(await client.enqueuePR!(14, merge)).toMatchObject({ queued: false, error: REFUSED });
  expect(await client.enableAutoMerge!(14, merge)).toMatchObject({ enabled: false, error: REFUSED });
  expect(await client.createPullRequest({ branch: 'cez/task', title: 'Work', body: '', draft: true })).toEqual({ ok: false, error: REFUSED });
  const { checkId } = (await s.api(`/automations/${s.automation.id}/check`, { mode: 'preview' })).body;
  await vi.waitFor(async () => {
    await s.tickAll();
    expect(s.autoMerge()).toMatchObject({ phase: 'blocked', message: REFUSED });
    expect((await s.api(`/automation-checks/${checkId}`)).body).toMatchObject({ status: 'error', error: REFUSED });
  }, { timeout: HANG_GUARD_MS });
  expect(f.requests().filter(request => request.args !== 'auth token')).toEqual([]);
});

it('shows the cached data of the login while GitHub is offline, and starts no write without a check of the last hour', async () => {
  const s = await start();
  answerReads(f.configDir, 'bot', { count: 3, checks: 'SUCCESS', state: 'OPEN', head: 'a'.repeat(40) });
  f.cockpit({ [f.repo]: 'bot' });
  const list = { available: true, viewerLogin: 'bot', prs: [{ title: 'Seen by bot' }] };
  expect((await s.api('/github')).body).toMatchObject(list);
  f.goOffline();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
  cleanup.push(() => vi.useRealTimers());
  expect((await s.api('/github')).body).toMatchObject(list);
  expect((await s.api('/github?refresh=1')).body).toMatchObject(list);
  expect(await s.api('/github/prs/14/merge', { method: 'squash', expectedHeadSha: s.head }))
    .toEqual({ status: 502, body: { error: expect.stringMatching(/^The Cockpit login .* cannot be used: error connecting to api\.github\.com/) } });
});

it('pauses the login that GitHub limits, and no other', async () => {
  const limited = f.addLogin('limited', { login: 'limited-user', id: 98 });
  const s = await start();
  const second = await secondProject();
  f.cockpit({ [f.repo]: 'limited', [second.root]: 'bot' });
  const byBot = answerReads(f.configDir, 'bot', { count: 3, checks: 'SUCCESS', state: 'OPEN', head: 'a'.repeat(40) });
  f.refuse('api', 'gh: API rate limit exceeded for user ID 98. (HTTP 403)', limited);
  expect((await s.api('/github')).body).toMatchObject({ available: false, reason: expect.stringMatching(/rate limit/i) });
  f.clearRequests();
  expect((await s.api('/github/checks?prs=14')).body).toMatchObject({ available: false });
  expect(await s.reads(second.id)).toEqual(byBot);
  expect([...new Set(f.requests().filter(request => request.args !== 'auth token').map(request => request.folder))]).toEqual([f.configDir]);
});
