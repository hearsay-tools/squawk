import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { projectPaths } from '../project-paths.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lifecycleListeners } from '../runs/lifecycle-listeners.testkit.ts';
import type { ProviderAuthService } from '../core/provider-auth.ts';
import { ProviderRuntimeAuthObserver } from './provider-auth-runtime.ts';
import { ProjectContextError, ProjectContexts, type ProjectContextSource, type RunManagerFactory } from './project-context.ts';
import { createFakeRunManager } from './fake-run-manager.testkit.ts';
import { seedRuns, readPersistedRuns } from '../runs/run-store.testkit.ts';
import { createRunner } from '../core/runner-registry.ts';
// Its runs are deleted, reclaimed or archived, or start worker executions: the shipped removal slots.
import '../built-in-run-slots.testkit.ts';

sealTestRunners(claudeRunner);

const createManager: RunManagerFactory = createFakeRunManager;

/**
 * Lazy per-project context map (spec 2026-07-20-multi-project-workspace,
 * step 2.1): nothing instantiated until first access, one instance per id,
 * and missing roots never built. `project-context-engine.test.ts` proves a
 * disposed context's manager stops receiving usage-sampler ticks. The
 * registry is injected as a plain `listProjects` resolver so nothing here
 * touches `~/.cezar`.
 */
describe('ProjectContexts', () => {
  let rootA: string;
  let rootB: string;

  beforeEach(() => {
    rootA = mkdtempSync(join(tmpdir(), 'cez-ctx-a-'));
    rootB = mkdtempSync(join(tmpdir(), 'cez-ctx-b-'));
  });

  afterEach(() => {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  });

  function makeContexts(projects: ProjectContextSource[]): ProjectContexts {
    return new ProjectContexts({ createRunner, createManager, home: testHome(), listProjects: async () => projects });
  }

  it('leases a cold store without recovery, and context build waits for its release', async () => {
    const dataDir = join(rootA, '.ai/squawk');
    seedRuns(dataDir, [{ id: 'interrupted', title: 'task', task: 'task', workflow: 'quick-task', steps: [], status: RUN_STATUS.running, tokensUsed: 0, archived: false, createdAt: '2026-01-01T00:00:00.000Z' }]);
    const prepared = vi.fn();
    const contexts = new ProjectContexts({ createRunner, createManager, home: testHome(), listProjects: async () => [{ id: 'a', root: rootA, status: 'not-git' }], prepareManager: prepared });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let leased!: () => boolean;
    const lease = contexts.withMaintenanceStore('a', async (store, current) => {
      leased = current;
      expect(current()).toBe(true);
      expect(store.getRun('interrupted')?.status).toBe('running');
      entered(); await gate;
      expect(contexts.peek('a')).toBeUndefined();
    });
    await started;
    expect(prepared).not.toHaveBeenCalled();
    expect(contexts.ids()).toEqual([]);
    expect(readPersistedRuns(dataDir)[0].status).toBe('running');
    const build = contexts.context('a');
    release(); await lease; await build;
    expect(leased()).toBe(false);
    expect(prepared).toHaveBeenCalledTimes(1);
    contexts.disposeAll();
  });

  it('imports a legacy-only cold store without normalizing live work or building a manager', async () => {
    const dataDir = join(rootA, '.ai/squawk');
    mkdirSync(dataDir, { recursive: true });
    const legacy = [{ id: 'interrupted', title: 'task', task: 'task', workflow: 'quick-task', steps: [], status: RUN_STATUS.running, tokensUsed: 0, archived: false, createdAt: '2026-01-01T00:00:00.000Z' }];
    writeFileSync(join(dataDir, 'runs.json'), JSON.stringify(legacy));
    const prepared = vi.fn();
    const contexts = new ProjectContexts({ createRunner, createManager, home: testHome(), listProjects: async () => [{ id: 'a', root: rootA, status: 'not-git' }], prepareManager: prepared });
    const visited = vi.fn();
    await contexts.withMaintenanceStore('a', async store => {
      visited();
      expect(store.getRun('interrupted')?.status).toBe('running');
    });
    expect(visited).toHaveBeenCalledOnce();
    expect(readPersistedRuns(dataDir)).toEqual([{ ...legacy[0], squawkCode: expect.stringMatching(/^\d{4}$/) }]);
    expect(prepared).not.toHaveBeenCalled();
    expect(contexts.ids()).toEqual([]);
    contexts.disposeAll();
  });

  it('builds lazily: nothing on construction, first access builds, second returns the same instance', async () => {
    const contexts = makeContexts([
      { id: 'a', root: rootA, status: 'not-git' },
      { id: 'b', root: rootB, status: 'not-git' },
    ]);

    // Construction instantiated nothing — no store dir.
    expect(existsSync(join(rootA, '.ai/squawk'))).toBe(false);
    expect(existsSync(join(rootB, '.ai/squawk'))).toBe(false);
    expect(contexts.ids()).toEqual([]);

    const first = await contexts.context('a');
    expect(first.id).toBe('a');
    expect(first.dataDir).toBe(projectPaths(rootA).write);
    // Only the accessed project was built.
    expect(existsSync(join(rootB, '.ai/squawk'))).toBe(false);
    expect(contexts.ids()).toEqual(['a']);

    const second = await contexts.context('a');
    expect(second).toBe(first);
  });

  it('dedupes concurrent builds of the same project into one instance', async () => {
    const contexts = makeContexts([{ id: 'a', root: rootA, status: 'not-git' }]);
    const [one, two] = await Promise.all([contexts.context('a'), contexts.context('a')]);
    expect(one).toBe(two);
  });

  it('arms project cleanup only after recovery and once per live context, and undoes it on disposal', async () => {
    const order: string[] = [];
    const seen: unknown[] = [];
    const contexts = new ProjectContexts({ createRunner, createManager, home: testHome(),
      listProjects: async () => [{ id: 'a', root: rootA, status: 'not-git' }],
      prepareManager: (project) => { order.push('prepare'); seen.push(project); return () => { order.push('released'); }; },
      afterRecover: (project) => { order.push('recovered'); seen.push(project); },
    });
    const ctx = await contexts.context('a');
    await contexts.context('a');
    expect(order).toEqual(['prepare', 'recovered']);
    const project = { id: 'a', root: rootA, store: ctx.store, manager: ctx.manager, home: ctx.home };
    expect(seen).toEqual([project, project]);
    contexts.disposeAll();
    expect(order).toEqual(['prepare', 'recovered', 'released']);
  });

  it('provides per-project plugin state and notifies onContextDisposed before teardown', async () => {
    const contexts = makeContexts([{ id: 'a', root: rootA, status: 'not-git' }]);
    const disposed: string[] = [];
    contexts.onContextDisposed((ctx) => { disposed.push(`${ctx.id}:${String(ctx.state.get('tag'))}`); });
    const context = await contexts.context('a');
    context.state.set('tag', 'live');
    expect(context.state.get('tag')).toBe('live');
    contexts.dispose('a');
    expect(disposed).toEqual(['a:live']);
    contexts.disposeAll();
  });

  it('never instantiates a missing-root project (even when the directory happens to exist)', async () => {
    const contexts = makeContexts([{ id: 'gone', root: rootA, status: 'missing' }]);
    await expect(contexts.context('gone')).rejects.toMatchObject({
      name: 'ProjectContextError',
      reason: 'missing-root',
      projectId: 'gone',
    });
    // Not built, and nothing written under the root.
    expect(contexts.peek('gone')).toBeUndefined();
    expect(existsSync(join(rootA, '.ai/squawk'))).toBe(false);
  });

  it('throws unknown-project for an id the registry does not hold', async () => {
    const contexts = makeContexts([{ id: 'a', root: rootA, status: 'not-git' }]);
    const error = await contexts.context('nope').catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ProjectContextError);
    expect(error).toMatchObject({
      name: 'ProjectContextError',
      reason: 'unknown-project',
      projectId: 'nope',
    });
    expect(contexts.ids()).toEqual([]);
  });

  it('onContextBuilt: fires once per build (not cached hits), unsubscribes cleanly, and a throwing listener never fails the build', async () => {
    const contexts = makeContexts([
      { id: 'a', root: rootA, status: 'not-git' },
      { id: 'b', root: rootB, status: 'not-git' },
    ]);
    const built: string[] = [];
    const off = contexts.onContextBuilt((ctx) => built.push(ctx.id));
    contexts.onContextBuilt(() => {
      throw new Error('subscriber boom');
    });

    await contexts.context('a');
    expect(built).toEqual(['a']); // the throwing listener didn't fail the build
    await contexts.context('a');
    expect(built).toEqual(['a']); // cached hit — no re-notify

    off();
    const b = await contexts.context('b');
    expect(b.id).toBe('b'); // built fine with only the throwing listener left
    expect(built).toEqual(['a']); // unsubscribed — not notified for b
    contexts.disposeAll();
  });

  it("runs a store listener's returned cleanup right after teardown closes the store", async () => {
    const contexts = makeContexts([{ id: 'a', root: rootA, status: 'not-git' }]);
    const observer = new ProviderRuntimeAuthObserver({} as ProviderAuthService, () => {}, undefined, testHome());
    let listeners!: ReturnType<typeof lifecycleListeners>;
    const order: string[] = [];
    contexts.onStoreCreated((store) => {
      listeners = lifecycleListeners(store.lifecycle);
      store.lifecycle.subscribe({ 'store.closed': () => { order.push('closed'); } });
      const unwatch = observer.watch(store);
      return () => { order.push('cleanup'); unwatch(); };
    });
    const ctx = await contexts.context('a');
    // A repeat watch, as the context-built hook makes, holds no second subscription.
    observer.watch(ctx.store)();
    expect(listeners('run.event')).toBe(1);
    expect(contexts.dispose('a')).toBe(true);
    expect(listeners('run.event')).toBe(0);
    expect(order).toEqual(['closed', 'cleanup']);
  });

  it('dispose() of a never-built project is a no-op returning false', () => {
    const contexts = makeContexts([{ id: 'a', root: rootA, status: 'not-git' }]);
    expect(contexts.dispose('a')).toBe(false);
  });
});
