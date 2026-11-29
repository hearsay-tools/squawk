import '../features/github/built-in-forges.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { Home } from '../home/home.ts';
import { useTestHome } from '../home/test-home.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { ArchivePullRequestIdentity } from '@open-mercato/cezar-contract';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { RunStore } from '../runs/store.ts';
import { seedRuns, readPersistedRuns } from '../runs/run-store.testkit.ts';
import { RunManager } from '../workflows/run.ts';
import { registerProject, listProjects, clearProjectProbeCache } from '../workspace/projects.ts';
import { ProjectContexts } from './project-context.ts';
import { ArchiveOnMergeCoordinator } from './archive-on-merge.ts';
import { createGithubDriver } from '../features/github/github.ts';
import { githubProjectForge } from '../features/github/forge-fixture.testkit.ts';
const discoverRepoHandle = vi.fn();
// The merged-PR lookup is the GitHub forge definition's (one batch per host), not the project's.
const merged = vi.hoisted(() => ({
  lookup: vi.fn(async (_root: string, prs: ArchivePullRequestIdentity[], _signal?: AbortSignal) =>
    prs.filter(pr => pr.repo === 'r').map(pr => ({ ...pr, mergedAt: '2026-01-02T00:00:00Z' }))),
}));
vi.mock('../features/github/github-mutations.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../features/github/github-mutations.ts')>(),
  lookupMergedPullRequests: merged.lookup,
}));
const lookupMergedPullRequests = merged.lookup;
const projectForge = githubProjectForge((root) => ({
  ...createGithubDriver(root, null),
  discoverRepository: () => discoverRepoHandle(),
}), { host: 'github.com', owner: 'o', repo: 'r' });
import { startServer } from './start-server.ts';
import { createRunner } from '../core/runner-registry.ts';
import { claudeRunner } from '../runners/claude/definition.ts';

sealTestRunners(claudeRunner);

/** Hang guard for the waits below: each ends the moment its condition holds, so the bound only ends a hang. */
const HANG_GUARD_MS = 15_000;

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); dirs.splice(0).forEach(d => rmSync(d, { force: true, recursive: true })); clearProjectProbeCache(); });
function dir() { const path = mkdtempSync(join(tmpdir(), 'cez-merge-boot-')); dirs.push(path); return path; }
it.each([{ repository: 'r' }, { repository: 'upstream' }])('uses the verified gh default repository without recovery: %j', async ({ repository }) => {
  vi.mocked(discoverRepoHandle).mockResolvedValue({ status: 'resolved', handle: { owner: 'o', name: repository } });
  vi.mocked(lookupMergedPullRequests).mockClear();
  useTestHome(dir() ? Home.sandbox(dir()) : undefined); vi.stubEnv('CEZ_PROJECT_WARMUP', '0'); vi.stubEnv('CEZ_DRY_RUN', '1');
  vi.stubEnv('CEZ_ARCHIVE_ON_MERGE', '1');
  const boot = dir(), cold = dir();
  for (const root of [boot, cold]) {
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'initial']);
    execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/o/r.git']);
  }
  const bootProject = await registerProject(boot, undefined, testHome()), other = await registerProject(cold, undefined, testHome());
  const id = randomUUID(), dataDir = projectPaths(cold).write;
  seedRuns(dataDir, [{ id, title: 't', task: 't', workflow: 'quick-task', steps: [], tokensUsed: 0, status: RUN_STATUS.done, archived: false, createdAt: '2026-01-01T00:00:00Z', pullRequests: [{ number: 42, source: 'declared' }] }]);
  const recover = vi.spyOn(RunManager.prototype, 'recover');
  const contexts = new ProjectContexts({ createRunner, home: testHome(), listProjects: () => listProjects(testHome())});
  const store = RunStore.open(projectPaths(boot).write, { keepLive: true });
  // The real post-listen hook starts the coordinator; drive an additional tick to avoid
  // waiting a minute for the project cursor to move beyond the empty boot project.
  let coordinator: ArchiveOnMergeCoordinator | undefined;
  const tick = ArchiveOnMergeCoordinator.prototype.tick;
  vi.spyOn(ArchiveOnMergeCoordinator.prototype, 'tick').mockImplementation(function (this: ArchiveOnMergeCoordinator) { coordinator = this; return tick.call(this); });
  const server = startServer({ home: testHome(), repoRoot: boot, bootProjectId: bootProject.id, store, manager: { isActive: () => false } as unknown as RunManager, version: 'test', contexts, projectForge }, 0);
  try {
    await new Promise<void>(resolve => server.once('listening', () => resolve()));
    await vi.waitFor(() => expect(coordinator).toBeDefined(), { timeout: HANG_GUARD_MS });
    await vi.waitFor(async () => {
      await coordinator!.tick();
      expect(readPersistedRuns(projectPaths(cold).write)[0].archived).toBe(repository === 'r');
    }, { timeout: HANG_GUARD_MS });
    expect(contexts.peek(other.id)).toBeUndefined(); expect(recover).not.toHaveBeenCalled();
    await vi.waitFor(async () => {
      await coordinator!.tick();
      expect(lookupMergedPullRequests).toHaveBeenCalledWith(expect.any(String), [{ owner: 'o', repo: repository, number: 42 }], expect.any(AbortSignal));
    }, { timeout: HANG_GUARD_MS });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve())); contexts.disposeAll(); store.close();
  }
});
