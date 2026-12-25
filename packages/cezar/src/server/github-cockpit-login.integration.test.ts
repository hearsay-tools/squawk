import '../features/github/built-in-forges.testkit.ts';
import '../features/pull-requests/merge-pr-card.testkit.ts';
import '../features/automations/http-routes.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import '../core-registries.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import type { AddressInfo } from 'node:net';
import { mkdirSync } from 'node:fs';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

async function start() {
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
  task('auto-merge', 12, { autoMergePr: true, completionAction: { id: 'a', phase: 'pending' } });
  task('archive', 15, {});
  const carded = store.createRun({ title: 'card', workflow: 'quick-task', task: 'card', steps: [] });
  setRunStatus(store, carded.id, RUN_STATUS.running, { branch: 'cez/task' });
  const session = { session: { open: true }, cancelled: false, finishRequested: false, ciGeneration: 'gen' };
  const cards = new CardController({ store, disposed: () => false } as never, new RunMemory(), {
    active: new Map([[carded.id, { liveSession: session } as never]]),
    forge: createCoreCardForgeServices(f.repo, projectLogins(f.repo, f.home)), deliverConversationInput: vi.fn(), continueRun: vi.fn(() => ({ ok: true })) as never,
  });
  const created = await cards.handleAction(carded.id, { action: 'set', kind: 'merge_pr', title: 'Merge', payload: { prNumber: 13, branch: 'cez/task', expectedHeadSha: head, brief: { summary: 'Fix', verified: [{ how: 'Tests' }] } } }, 'gen');
  if (!created.ok) throw new Error(created.message);
  const automation = AutomationStore.open(f.dataDir).create({
    name: 'Issues', events: ['issue.opened'], intervalSeconds: 300, filters: { lookbackDays: 7, maxRecords: 25 }, task: { prompt: 'Look' },
  } as never);
  const contexts = new ProjectContexts({ createRunner, home: f.home, listProjects: () => listProjects(f.home) });
  cleanup.push(() => contexts.disposeAll());
  const ticks = [ArchiveOnMergeCoordinator, CompletionActionCoordinator, CardAutoClearCoordinator].map((kind) => {
    const seen: { tick(): Promise<void> }[] = [];
    const tick = kind.prototype.tick;
    vi.spyOn(kind.prototype, 'tick').mockImplementation(function (this: { tick(): Promise<void> }) { seen.push(this); return tick.call(this as never); });
    return () => seen[0]?.tick();
  });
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
  return { api, head, carded, card: created.card, automation, tickAll: () => Promise.all(ticks.map(run => run())) };
}

it.each([['set', true], ['not set', false]] as const)('sends every gh call of a project with its Cockpit login: %s', async (_name, set) => {
  if (set) f.cockpit({ [f.repo]: 'bot' });
  const s = await start();
  for (const path of ['', '/checks?prs=14', '/comments/pr/14', '/items/pr/14', '/comment-counts?kind=pr&numbers=14', '/search?kind=issue&q=bug', '/ref-status?prs=14', '/prs/14/merge-state', '/prs/14/facts', '/prs/14/changes']) await s.api(`/github${path}`);
  expect(await s.api('/github/prs/14/merge', { method: 'squash', expectedHeadSha: s.head })).toMatchObject({ status: 200, body: { merged: true } });
  expect(await s.api(`/runs/${s.carded.id}/cards/${s.card.id}/submit`, { updatedAt: s.card.updatedAt })).toMatchObject({ status: 200 });
  expect((await s.api(`/automations/${s.automation.id}/check`, { mode: 'preview' })).status).toBe(202);
  await (await liveProjectForgeResolver(f.home)(f.repo))!.client.createPullRequest({ branch: 'cez/task', base: 'main', title: 'Work', body: '', draft: true });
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
