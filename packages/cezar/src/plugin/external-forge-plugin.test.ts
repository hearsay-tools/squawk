import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { ForgeDefinition, ForgePullRequestIdentity } from '../core/forge-registry.ts';
import { runtimeImports } from '../core/module-imports.testkit.ts';
import { spawnCapacityRefusal } from '../runs/task-capacity.ts';
import { Home } from '../home/home.ts';
import { projectPaths } from '../project-paths.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { loadPluginFolder } from './loader.ts';
import { submitAsShown } from '../workflows/run/submit-card.testkit.ts';
import { unsupervisedSettlement } from '../workflows/run/unsupervised-settlement.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';

// real-clock: the PR merges at the real time, because archive-on-merge refuses a merge time after
// its own clock; the comment time is a stored fact that nothing compares.

/**
 * A host forge plugin, end to end (spec 2026-11-28-forge-plugin-seam, S6). The plugin is plain JS
 * in `<config>/plugins/ext-forge/`, outside the repository, and imports nothing from Squawk. It
 * serves a custom host with `/pulls/N` PR URLs and keeps its PRs in memory. Through Squawk's own
 * routes and tools it opens a draft PR, reads its state and comments, refuses a checks wait it
 * cannot serve, resolves a merge wait, and archives the task family once it reports the merge.
 * The in-process server uses only the host forge. The CLI subprocess boots the default bundle.
 */

const pkg = fileURLToPath(new URL('../..', import.meta.url));
const cli = fileURLToPath(new URL('../index.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./__fixtures__/external-forge', import.meta.url));
const FORGE_ID = 'ext-forge';
const HOST = 'forge.example.org';
const BRANCH = 'cez/forge-task';
const PR_URL = `https://${HOST}/team/app/pulls/1`;
const PR: ForgePullRequestIdentity = { host: HOST, owner: 'team', repo: 'app', number: 1 };

/** The fixture's own controls, next to the forge definition members. */
interface FixtureForge extends ForgeDefinition {
  pullRequests(): { number: number; title: string; draft: boolean; headRef: string; headSha: string; state: string }[];
  ready(identity: ForgePullRequestIdentity): void;
  mergedAt(identity: ForgePullRequestIdentity): string;
}

// Hold the merge wait's 30-second poll, and keep every other timer real. Releasing a held probe
// stands for the next poll.
const probes = vi.hoisted(() => new Set<{ resume(): void }>());
vi.mock('node:timers/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return { ...actual, setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) => {
    if (ms !== 30_000) return actual.setTimeout(ms, value, options);
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      const cleanup = () => { probes.delete(probe); signal?.removeEventListener('abort', abort); };
      const probe = { resume: () => { cleanup(); resolve(value); } };
      const abort = () => { cleanup(); reject(signal?.reason); };
      if (signal?.aborted) { reject(signal.reason); return; }
      probes.add(probe); signal?.addEventListener('abort', abort, { once: true });
    });
  } };
});

// bound: a hang guard for one `hsq` process (a cold tsx start); the process exit is the signal.
const CLI_TIMEOUT_MS = 60_000;
// bound: a hang guard for a wait on the product's own signal; each wait ends when its condition holds.
const HANG_GUARD_MS = 15_000;

let root: string;
let homeDir: string;
let home: Home;
let repo: string;
let worktree: string;
let store: RunStore;
let app: Hono;
let forge: FixtureForge;
let rootId: string;
let workerId: string;
/** When the fixture merged the PR. */
let mergedAt: string;
let modules: {
  forges: typeof import('../core/forge-registry.ts');
  server: typeof import('../server/server.ts');
  request: typeof import('../server/loopback-request.testkit.ts');
  projectForge: typeof import('../server/project-forge.ts');
  archive: typeof import('../server/archive-on-merge.ts');
  supervisor: typeof import('../features/pull-requests/supervisor.ts');
  waits: typeof import('../workflows/ci-wait-registration.testkit.ts');
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** One `hsq` process on the sandbox home. The task env of the test runner does not leak into it. */
async function hsq(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, HSQ_HOME: homeDir };
  for (const key of Object.keys(env)) {
    if (/^(?:CEZ|HSQ)_(?:TOOL_|TASK_|DELEGATION|ARTIFACTS_|PROJECT_|COCKPIT_|DRY_RUN|AGENT_MODELS_LOCKED|REVIEW_GATE|REMOTE)/.test(key)) delete env[key];
  }
  return new Promise(resolve => {
    execFile(process.execPath, ['--import', 'tsx', cli, ...args], { cwd: pkg, env, timeout: CLI_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

const api = (path: string, init?: RequestInit) => modules.request.apiRequest(app, `/api/v1${path}`, init);

async function submitMergeCard() {
  const { CardController } = await import('../workflows/run/card-controller.ts');
  const { RunMemory } = await import('../workflows/run/run-memory.ts');
  const { createCoreCardForgeServices } = await import('../workflows/run/card-forge.ts');
  const { OPERATOR_ACTOR } = await import('../core/task-actor-policy.ts');
  const run = store.createRun({ title: 'Merge', workflow: 'quick-task', task: 'merge', steps: [] });
  setRunStatus(store, run.id, RUN_STATUS.running, { branch: BRANCH });
  const session = { session: { open: true }, cancelled: false, finishRequested: false, ciGeneration: 'gen' };
  const cards = new CardController({ store, disposed: () => false } as never, new RunMemory(), {
    active: new Map([[run.id, { liveSession: session } as never]]),
    forge: createCoreCardForgeServices(repo, () => undefined), questionSettlement: unsupervisedSettlement(store, new Map()), deliverConversationInput: vi.fn(), continueRun: vi.fn(),
  });
  const created = await cards.handleAction(run.id, {
    action: 'set', kind: 'merge_pr', title: 'Merge', payload: { prNumber: PR.number, branch: BRANCH, expectedHeadSha: forge.pullRequests()[0]!.headSha, brief: { summary: 'Fix', verified: [{ how: 'Tests' }] } },
  }, 'gen');
  if (!created.ok) throw new Error(created.message);
  expect(created.card.pr).toEqual(PR);
  await submitAsShown(cards, store, run.id, created.card.id, {}, OPERATOR_ACTOR);
  expect(store.getRun(run.id)?.cards?.[0]?.phase).toBe('submitted');
}

// bound: a hang guard for the suite, whose first case starts one `hsq` process.
describe('a plain-JS host forge plugin in <config>/plugins/', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-external-forge-')));
    homeDir = join(root, 'home');
    home = Home.sandbox(homeDir);
    const plugin = join(home.plugins, FORGE_ID);
    // The plugin folder is a copy outside the repository: nothing resolves a repository path from it.
    mkdirSync(home.plugins, { recursive: true });
    cpSync(fixture, plugin, { recursive: true });
    expect(relative(fileURLToPath(new URL('../../../..', import.meta.url)), plugin).startsWith('..')).toBe(true);
    // It imports no Squawk module at all, only Node built-ins.
    expect(runtimeImports(readFileSync(join(plugin, 'index.mjs'), 'utf8'), 'index.mjs')).toEqual(['node:child_process']);

    const warnings: string[] = [];
    const report = await loadPluginFolder({ dir: home.plugins, source: 'host', warn: line => { warnings.push(line); } });
    expect(warnings).toEqual([]);
    expect(report.failed).toEqual([]);
    (await import('../core/forge-registry.ts')).sealForges();
    await import('../features/pull-requests/boot.testkit.ts');
    await import('../features/pull-requests/merge-pr-card.testkit.ts');
    (await import('../core/card-kind-registry.ts')).sealCardKinds();
    await import('../built-in-wait-kinds.testkit.ts');
    modules = {
      forges: await import('../core/forge-registry.ts'),
      server: await import('../server/server.ts'),
      request: await import('../server/loopback-request.testkit.ts'),
      projectForge: await import('../server/project-forge.ts'),
      archive: await import('../server/archive-on-merge.ts'),
      supervisor: await import('../features/pull-requests/supervisor.ts'),
      waits: await import('../workflows/ci-wait-registration.testkit.ts'),
    };
    forge = modules.forges.registeredForges().find(definition => definition.id === FORGE_ID) as FixtureForge;
    expect(modules.forges.registeredForges().map(definition => definition.id)).toEqual([FORGE_ID]);

    // The project's origin names the custom host; its push URL is a local bare repository, so the
    // Draft PR push needs no network.
    repo = join(root, 'repo');
    const bare = join(root, 'origin.git');
    git(root, 'init', '-q', '--bare', bare);
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'test');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'remote', 'add', 'origin', `https://${HOST}/team/app.git`);
    git(repo, 'config', 'remote.origin.pushurl', bare);
    worktree = join(root, 'worktree');
    git(repo, 'worktree', 'add', '-q', '-b', BRANCH, worktree, 'main');
    writeFileSync(join(worktree, 'CHANGE.md'), 'the task\'s work\n');

    store = RunStore.open(projectPaths(repo).write, { keepLive: true, maintenance: true });
    const manager = { isActive: () => false, claimForPublish: () => () => {} } as unknown as RunManager;
    app = modules.server.createApp({ home, repoRoot: repo, store, manager, version: '0.0.0-test' });

    // A root task with one finished worker: the family archive-on-merge archives.
    rootId = store.createRun({ title: 'Add the change', task: 'add the change', workflow: 'quick-task', steps: [] }).id;
    setRunStatus(store, rootId, RUN_STATUS.review, { worktreePath: worktree, branch: BRANCH });
    store.updateRun(rootId, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const owner = randomUUID();
    mkdirSync(join(root, 'worker-worktree'));
    workerId = store.createOwnedRun({ title: 'worker', task: 'worker', workflow: 'quick-task', runner: 'claude', steps: [] }, rootId, randomUUID(), {
      role: 'worker', permissions: [], parentRunId: rootId,
      workspace: { ownerRunId: owner, resourceId: randomUUID(), kind: 'owned-isolated', path: join(root, 'worker-worktree'), branch: `cez/${owner.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
    }, 'a'.repeat(64), spawnCapacityRefusal).id;
    store.move(workerId, 'stop-worker');
    expect(store.taskExecutions.commitTaskExecutionComplete(workerId, store.taskExecutions.readTaskExecution(workerId)!.generation)).toBe(true);
    store.persistence.flush();
  });

  afterAll(() => {
    store?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('lists the host forge next to the bundled GitHub forge, and serves the project', async () => {
    const result = await hsq('plugins', '--json');
    expect(result.code, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { loaded: { name: string; source: string; contributions: { forges: string[] } }[]; failed: unknown[] };
    expect(report.failed).toEqual([]);
    expect(report.loaded).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'github', source: 'bundled', contributions: expect.objectContaining({ forges: ['github'] }) }),
      expect.objectContaining({ name: FORGE_ID, source: 'host', contributions: expect.objectContaining({ forges: [FORGE_ID] }) }),
    ]));

    const health = healthResponseSchema.parse(await (await api('/health')).json());
    expect(health.forge).toMatchObject({ kind: FORGE_ID });
  });

  it('opens a draft PR through the Draft PR route: Squawk pushes, the forge creates the PR', async () => {
    const res = await api(`/runs/${rootId}/pr`, { method: 'POST' });
    expect(res.status, await res.clone().text()).toBe(201);
    expect(store.getRun(rootId)).toMatchObject({ status: RUN_STATUS.done, pullRequestUrl: PR_URL, pullRequests: [expect.objectContaining({ number: 1, url: PR_URL })] });
    // Squawk's autosave committed the work and its push published the branch before the forge call.
    const pushed = git(join(root, 'origin.git'), 'rev-parse', `refs/heads/${BRANCH}`).trim();
    expect(git(worktree, 'status', '--porcelain')).toBe('');
    expect(forge.pullRequests()).toEqual([expect.objectContaining({ number: 1, title: 'Add the change', draft: true, headRef: BRANCH, headSha: pushed, state: 'open' })]);
  });

  it('reads the PR state and comments through the cockpit routes', async () => {
    expect(await (await api('/github/ref-status?prs=1')).json()).toMatchObject({ available: true, prs: { 1: 'open' } });
    expect(await (await api('/github/comments/pr/1')).json()).toEqual({
      available: true,
      sync: { status: 'fresh', syncedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) },
      comments: [{ id: 101, author: 'reviewer', createdAt: '2026-11-29T09:00:00.000Z', body: 'Looks good once CI passes.', kind: 'review', url: `${PR_URL}#review-1` }],
    });
  });

  it('refuses unsupported checks and resolves the wait when the operator submits the merge card without GitHub', async () => {
    const f = modules.waits.waitRegistryFixture({ supervisor: new modules.supervisor.CiWatcherSupervisor() });
    const signal = new AbortController().signal;

    const checks = await f.tools().registerWait({ kind: WAIT_KIND.pr, pr: PR_URL, until: 'checks', timeout_seconds: 600 }, WAIT_VIA.squawk_wait, signal);
    expect(checks.answer).toMatchObject({ ok: false, code: 'unsupported_host', message: expect.stringMatching(/^Forge `ext-forge` cannot report checks/) });

    const opened = await f.tools().registerWait({ kind: WAIT_KIND.pr, pr: PR_URL, until: 'merge', timeout_seconds: 600 }, WAIT_VIA.squawk_wait, signal);
    if (!('wait' in opened)) throw new Error(JSON.stringify(opened.answer));
    expect(opened.wait).toMatchObject({ kind: WAIT_KIND.pr, phase: WAIT_PHASE.open, prUrl: PR_URL, prNumber: 1 });
    // The first read found the PR open; the wait polls again at its interval.
    await vi.waitFor(() => expect(probes.size).toBe(1), { timeout: HANG_GUARD_MS });

    forge.ready(PR);
    await submitMergeCard();
    mergedAt = forge.mergedAt(PR);
    expect(mergedAt).toBeTruthy();
    for (const probe of [...probes]) probe.resume();

    await vi.waitFor(() => expect(f.waitById(opened.wait.id)).toMatchObject({ phase: WAIT_PHASE.resolved, result: { outcome: 'merged', mergedAt } }), { timeout: HANG_GUARD_MS });
  });

  it('archives the task family once the forge reports the PR merged', async () => {
    const { liveProjectForgeResolver, projectForgeWebRoot } = modules.projectForge;
    const coordinator = new modules.archive.ArchiveOnMergeCoordinator({
      projects: async () => [{ id: 'project', root: repo, status: 'ok' }],
      enabled: async () => true,
      // What start-server.ts reads: the project's forge, and its repository's web root.
      repository: async project => {
        const projectForge = await liveProjectForgeResolver(testHome())(project.root);
        return projectForge ? projectForgeWebRoot(projectForge) : undefined;
      },
      withStore: async (_project, work) => work(store, () => false, () => true),
      lookup: (_root, identities, signal) => modules.archive.mergedPullRequestsByHost(identities, signal, () => undefined),
    });

    // The candidate page reads the database, which the store writes behind; production flushes on its own.
    store.persistence.flush();
    await coordinator.tick();

    expect(store.getRun(rootId)?.archiveBlocker).toBeUndefined();
    expect(store.getRun(rootId)).toMatchObject({ archived: true });
    expect(store.getRun(workerId)).toMatchObject({ archived: true });
  });
});
