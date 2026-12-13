import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { projectPaths } from '../../project-paths.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processStartToken } from '../../core/process-stat.ts';
import type { ServerPluginContext } from '../../core/server-hook-registry.ts';
import { lifecycleListeners } from '../../runs/lifecycle-listeners.testkit.ts';
import { ProjectContexts } from '../../server/project-context.ts';
import type { RunStore } from '../../runs/store.ts';
import { createFakeRunManager } from '../../server/fake-run-manager.testkit.ts';
import { createRunner } from '../../core/runner-registry.ts';
import type { PreviewHost } from './host.ts';
import { previewServerHook } from './index.ts';
import { closePreviewRuntime, previewRuntime, startPreviewRuntime } from './runtime.ts';
// Its runs are deleted: the shipped removal slots.
import '../../built-in-run-slots.testkit.ts';

sealTestRunners(claudeRunner);

// Every preview sweep a store's arming starts, so a test can await the one that decides its outcome.
const previewSweeps = vi.hoisted(() => [] as Promise<number>[]);
vi.mock('./dev-server.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('./dev-server.ts')>();
  return { ...actual, sweepPreviewLeftovers: (...args: Parameters<typeof actual.sweepPreviewLeftovers>) => {
    const sweep = actual.sweepPreviewLeftovers(...args);
    previewSweeps.push(sweep);
    return sweep;
  } };
});

const plugin = {} as ServerPluginContext;

/**
 * The bundled feature's server hook against a real lazy project map (#781): the one process-wide
 * host is armed on every store a context build opens, a removed project's previews go with it,
 * and shutdown leaves running previews to the host's own close.
 */
describe('previewServerHook', () => {
  let root: string;
  let host: { release: ReturnType<typeof vi.fn>; releaseStore: ReturnType<typeof vi.fn>; beginRemoval: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; settle: ReturnType<typeof vi.fn>; ownsServer: () => boolean; ownsBrowser: () => boolean; hasAgents: () => boolean };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cez-preview-hook-'));
    host = { release: vi.fn(async () => undefined), releaseStore: vi.fn(async () => undefined), beginRemoval: vi.fn(async () => () => undefined), close: vi.fn(async () => undefined), settle: vi.fn(async () => undefined), ownsServer: () => false, ownsBrowser: () => false, hasAgents: () => false };
    startPreviewRuntime({ home: testHome(), env: {}, cockpitPort: () => 4321 }, () => host as unknown as PreviewHost);
  });

  afterEach(async () => {
    await closePreviewRuntime();
    rmSync(root, { recursive: true, force: true });
  });

  /** A lazy project map wired to the hook as the server's plugin host wires it. */
  function contexts(observe?: (store: RunStore) => void): ProjectContexts {
    const map = new ProjectContexts({ createRunner, createManager: createFakeRunManager, home: testHome(), listProjects: async () => [{ id: 'a', root, status: 'not-git' }] });
    if (observe) map.onStoreCreated(observe);
    map.onStoreCreated(store => { previewServerHook.onProjectStoreOpened!({ home: testHome(), id: 'a', root, dataDir: projectPaths(root).write, store }); });
    map.onContextDisposed(ctx => { previewServerHook.onProjectContextDisposed!({ ...ctx, state: undefined as never }, plugin); });
    return map;
  }

  it('starts no second runtime while one is live', () => {
    const first = previewRuntime();
    previewServerHook.onServeBoot!({ home: testHome(), env: {}, cockpitPort: () => 1 });
    expect(previewRuntime()).toBe(first);
  });

  it("releases a deleted run's profile, a removed project's runs, and nothing at shutdown", async () => {
    let listeners!: ReturnType<typeof lifecycleListeners>;
    const map = contexts(store => { listeners = lifecycleListeners(store.lifecycle); });
    try {
      const ctx = await map.context('a');
      const deleted = ctx.store.createRun({ title: 't', workflow: 'quick-task', task: 't', steps: [] });
      ctx.store.retention.deleteRun(deleted.id);
      expect(host.release).toHaveBeenCalledWith(deleted.id, { deleteProfile: true, dataDir: ctx.dataDir, store: ctx.store });

      ctx.store.createRun({ title: 'finished, server still up', workflow: 'quick-task', task: 't', steps: [] });
      expect(map.dispose('a')).toBe(true);
      // Only this store's entries: another project's run with the same id is not released.
      expect(host.releaseStore).toHaveBeenCalledWith(ctx.store);
      expect(host.releaseStore.mock.calls.every(([store]) => store === ctx.store)).toBe(true);

      const rebuilt = await map.context('a');
      const running = rebuilt.store.createRun({ title: 'still previewing', workflow: 'quick-task', task: 't', steps: [] });
      expect(listeners('run.deleted')).toBeGreaterThan(0);
      // Shutdown: the server stops first, so the close owns every pane and dev server.
      previewServerHook.onServerStop!(plugin);
      await map.disposeAll();
      expect(host.release).not.toHaveBeenCalledWith(running.id);
      expect(host.releaseStore).not.toHaveBeenCalledWith(rebuilt.store);
      expect(host.close).toHaveBeenCalledTimes(1);
      // Teardown removes the subscription with the store's other listeners.
      expect(listeners('run.deleted')).toBe(0);
    } finally {
      await map.disposeAll();
    }
  });

  it('a rebuild never sweeps a server this process runs (#781)', async () => {
    const fixture = fileURLToPath(new URL('./__fixtures__/fake-dev-server.mjs', import.meta.url));
    const child: ChildProcess = spawn(process.execPath, [fixture, '--port', '0', '--delay', '600000'], { detached: true, stdio: 'ignore' });
    const map = contexts();
    try {
      const ctx = await map.context('a');
      const run = ctx.store.createRun({ title: 't', workflow: 'quick-task', task: 't', steps: [] });
      // A dev server this process started after the boot sweep: its pid record is on disk.
      const dir = join(ctx.dataDir, 'preview', run.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, '5173.pid.json'), JSON.stringify({ pid: child.pid, pgid: child.pid, startToken: processStartToken(child.pid!) }));

      expect(map.dispose('a')).toBe(true);
      expect(host.releaseStore).toHaveBeenCalledWith(ctx.store);

      await map.context('a');
      // Any sweep the rebuild started has removed the record and killed the group by now.
      await Promise.all(previewSweeps);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      expect(existsSync(join(dir, '5173.pid.json'))).toBe(true);
    } finally {
      await map.disposeAll();
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it('runs the removal release through the live host, and none once the runtime closed', async () => {
    const { previewRemovalRelease } = await import('./index.ts');
    const target = { runId: 'run-1', worktreePath: join(root, 'wt') };
    const end = await previewRemovalRelease.beforeRemove(target);
    expect(host.beginRemoval).toHaveBeenCalledExactlyOnceWith(target);
    expect(end).toEqual(expect.any(Function));
    await closePreviewRuntime();
    await expect(previewRemovalRelease.beforeRemove({ runId: 'run-2', worktreePath: join(root, 'wt2') })).resolves.toBeUndefined();
    expect(host.beginRemoval).toHaveBeenCalledOnce();
  });
});
