import './boot.testkit.ts';
import '../../built-in-run-slots.testkit.ts';
import '../../core-registries.testkit.ts';
import type { Home } from '../../home/home.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { openTestRunStore } from '../../runs/run-store-open.testkit.ts';
import { fakeRunManager, type FakeRunManager } from '../../server/fake-run-manager.testkit.ts';
import { registerRunner } from '../../core/runner-registry.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, vi } from 'vitest';
import type { RunStore, RunRecord } from '../../runs/store.ts';
import { CredentialRegistry, type Caller } from '../../core/session-credentials.ts';
import type { TaskCleanupFactory, TaskCleanupProject } from '../../workspaces/task-cleanup.ts';
import { TaskSessionClient } from '../../server/task-session-client.testkit.ts';

export async function removeAfterOwnedWork(root: string, ownedWork: Promise<void>): Promise<void> {
  try {
    await ownedWork;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** An open worker wait in the list, as `cez worker wait` registers one from an executing parent. */
export function seedWorkerWait(store: RunStore, parentId: string, workerIds: string[]): string {
  const id = randomUUID();
  const now = Date.now();
  store.commitWait(parentId, {
    kind: WAIT_KIND.task, id, source: WAIT_SOURCE.agent, via: WAIT_VIA['cez-worker-wait'],
    registeredAt: new Date(now).toISOString(), deadline: new Date(now + 600_000).toISOString(),
    timeoutSeconds: 600, phase: WAIT_PHASE.open, turnId: 'turn-1', mode: 'all',
    ids: workerIds, for: ['settled'], relation: 'supervised',
    revisions: workerIds.map(taskId => ({ taskId, revision: 0 })), outcomes: [],
  });
  return id;
}

type CleanupInternals = {
  destroyRetryTimers: Map<string, Map<string, NodeJS.Timeout>>;
  destroyAttempt: (project: TaskCleanupProject, workerId: string, check: () => RunRecord, mode: 'manual' | 'scheduled') => Promise<unknown>;
};

/** The single typed test read of the client's project cleanup instances. */
export function workerCleanupInternals(service: TaskSessionClient): Iterable<CleanupInternals> {
  return service.cleanups() as unknown as Iterable<CleanupInternals>;
}

/** The scheduled destroy attempts the client starts from now on, in start order. `started(n)` resolves
 *  when the n-th attempt has started: the attempt's own call is the signal, not a poll of the list. */
export function scheduledDestroyAttempts(service: TaskSessionClient): Array<Promise<unknown>> & { started(n: number): Promise<void> } {
  const attempts: Array<Promise<unknown>> = [];
  const waiters: Array<{ n: number; resolve: () => void }> = [];
  for (const target of workerCleanupInternals(service)) {
    const original = target.destroyAttempt.bind(target);
    target.destroyAttempt = (...args) => {
      const attempt = original(...args);
      if (args[3] === 'scheduled') {
        attempts.push(attempt.then(result => result, (error: unknown) => error));
        for (const waiter of waiters.filter(entry => entry.n <= attempts.length)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(); }
      }
      return attempt;
    };
  }
  return Object.assign(attempts, {
    started: (n: number) => n <= attempts.length ? Promise.resolve() : new Promise<void>(resolve => { waiters.push({ n, resolve }); }),
  });
}

let repositoryTemplate: { root: string; sha: string } | undefined;

/** Copy only the empty base repository; stores and worktrees always belong to each fixture. */
export function copyServiceRepository(destination: string): string {
  if (!repositoryTemplate) {
    const root = mkdtempSync(join(tmpdir(), 'cez-service-template-'));
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
      execFileSync('git', ['config', 'gc.auto', '0'], { cwd: root });
      execFileSync('git', ['config', 'maintenance.auto', 'false'], { cwd: root });
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'base'], { cwd: root });
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      repositoryTemplate = { root, sha };
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }
  }
  cpSync(repositoryTemplate.root, destination, { recursive: true });
  return repositoryTemplate.sha;
}

afterAll(() => {
  if (repositoryTemplate) rmSync(repositoryTemplate.root, { recursive: true, force: true });
});

registerRunner(claudeRunner);

export function fixture(cleanup?: TaskCleanupFactory, home: Home = testHome()): {
  root: string; sha: string; store: RunStore; manager: FakeRunManager; parent: RunRecord;
  credentials: CredentialRegistry; caller: Caller; token: string; service: TaskSessionClient;
  close(): Promise<void>;
} {
  const root = mkdtempSync(join(tmpdir(), 'cez-delegation-service-'));
  const sha = copyServiceRepository(root);
  const store = openTestRunStore(join(root, '.ai/squawk'), { keepLive: true });
  const manager = fakeRunManager(store, root, home);
  const parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', runner: 'claude', model: 'opus', effort: 'high', steps: [] });
  setRunStatus(store, parent.id, RUN_STATUS.running, {
    worktreePath: root,
    delegation: { role: 'root', permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'], receipts: [] },
  });
  const credentials = new CredentialRegistry();
  const token = credentials.issue('project', parent.id, randomUUID());
  const caller = credentials.authenticate(token)!;
  vi.spyOn(manager, 'delegationExecutionSettings').mockReturnValue({
    cwd: root, runner: 'claude', model: 'opus', effort: 'high', agentProfile: 'default',
    accountBinding: { provider: 'claude', profileId: 'default', homePath: root, claudeLayout: { kind: 'relocated' } },
  });
  const service = new TaskSessionClient(cleanup);
  const unregister = service.registerProject({ home, id: 'project', root, store, manager });
  return {
    root, sha, store, manager, parent, credentials, caller, token, service,
    async close() {
      unregister();
      credentials.close();
      for (const id of store.queries.listWorkerIds()) if (manager.isActive(id)) manager.cancel(id);
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
