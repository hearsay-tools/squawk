import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { Home } from '../home/home.ts';
import { useTestHome } from '../home/test-home.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { clearProjectProbeCache, listProjects, registerProject } from '../workspace/projects.ts';
import { prepareProjects } from '../project-migration/auto.ts';
import { ProjectContexts } from './project-context.ts';
import { startServer } from './start-server.ts';
import { createRunner } from '../core/runner-registry.ts';
import { createFakeRunManager } from './fake-run-manager.testkit.ts';
import { contextBuilt } from './context-built.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';

sealTestRunners(claudeRunner);

// The post-listen chain reads the registry, prepares the projects, then decides on the warm-up
// in the same continuation: the settled preparation is the test's signal that it decided.
vi.mock('../project-migration/auto.ts', async (original) => {
  const actual = await original<typeof import('../project-migration/auto.ts')>();
  return { ...actual, prepareProjects: vi.fn(actual.prepareProjects) };
});

/** Resolves once the background start's warm-up decision has run. */
async function warmupDecided(): Promise<void> {
  // bound: hang guard; the registry read and the preparation answer at once on a sandbox home.
  await vi.waitFor(() => expect(prepareProjects).toHaveBeenCalled(), { timeout: 10_000, interval: 20 });
  // The chain awaited this promise first, so its continuation runs before ours.
  await vi.mocked(prepareProjects).mock.results[0]!.value;
}

/**
 * Boot warm-up (#667), asserted at `startServer` because that is where it is wired: once the
 * server listens, every registered project other than the boot one gets its context built with
 * no request, so the first click on it finds the project ready. `HSQ_PROJECT_WARMUP=0` turns it
 * off and leaves every project lazy, as before. The server binds an ephemeral loopback port.
 */
describe('startServer project warm-up', () => {
  const saved = { home: process.env.HSQ_HOME, dryRun: process.env.HSQ_DRY_RUN, warmup: process.env.HSQ_PROJECT_WARMUP };
  let home: string;
  let bootRoot: string;
  let otherRoot: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cez-warmup-home-'));
    bootRoot = mkdtempSync(join(tmpdir(), 'cez-warmup-boot-'));
    otherRoot = mkdtempSync(join(tmpdir(), 'cez-warmup-other-'));
    mkdirSync(join(bootRoot, '.ai/squawk'), { recursive: true });
    useTestHome(home ? Home.sandbox(home) : undefined);
    process.env.HSQ_DRY_RUN = '1';
    delete process.env.HSQ_PROJECT_WARMUP;
    clearProjectProbeCache();
    vi.mocked(prepareProjects).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of [home, bootRoot, otherRoot]) rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of [['HSQ_HOME', saved.home], ['HSQ_DRY_RUN', saved.dryRun], ['HSQ_PROJECT_WARMUP', saved.warmup]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const boot = async (): Promise<{ contexts: ProjectContexts; bootId: string; otherId: string; close: () => void }> => {
    const bootId = (await registerProject(bootRoot, undefined, testHome())).id;
    const otherId = (await registerProject(otherRoot, undefined, testHome())).id;
    const store = RunStore.open(join(bootRoot, '.ai/squawk'), { keepLive: true });
    const contexts = new ProjectContexts({ createRunner, createManager: createFakeRunManager, home: testHome(), listProjects: () => listProjects(testHome())});
    const server = startServer({ home: testHome(),
      repoRoot: bootRoot,
      bootProjectId: bootId,
      store,
      manager: { isActive: () => false } as unknown as RunManager,
      version: '0.0.0-test',
      contexts,
    }, 0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    return {
      contexts,
      bootId,
      otherId,
      close: () => {
        server.close();
        contexts.disposeAll();
        store.close();
      },
    };
  };

  it('builds every other registered project after listening, with no request', async () => {
    const { contexts, bootId, otherId, close } = await boot();
    try {
      await contextBuilt(contexts, otherId);
      expect(contexts.peek(otherId)).toBeDefined();
      // The boot project already has its context; the map never opens a second store for it.
      expect(contexts.peek(bootId)).toBeUndefined();
    } finally {
      close();
    }
  }, 15_000);

  it('leaves every project lazy under HSQ_PROJECT_WARMUP=0', async () => {
    process.env.HSQ_PROJECT_WARMUP = '0';
    const warmAll = vi.spyOn(ProjectContexts.prototype, 'warmAll');
    const { contexts, otherId, close } = await boot();
    try {
      // The background services started ...
      await warmupDecided();
      // ... and skipped the warm-up.
      expect(warmAll).not.toHaveBeenCalled();
      expect(contexts.peek(otherId)).toBeUndefined();
    } finally {
      close();
    }
  }, 15_000);

  it('starts nothing when the server closes before the project list arrives', async () => {
    const warmAll = vi.spyOn(ProjectContexts.prototype, 'warmAll');
    const bootId = (await registerProject(bootRoot, undefined, testHome())).id;
    const otherId = (await registerProject(otherRoot, undefined, testHome())).id;
    const store = RunStore.open(join(bootRoot, '.ai/squawk'), { keepLive: true });
    const contexts = new ProjectContexts({ createRunner, createManager: createFakeRunManager, home: testHome(), listProjects: () => listProjects(testHome())});
    const server = startServer({ home: testHome(),
      repoRoot: bootRoot,
      bootProjectId: bootId,
      store,
      manager: { isActive: () => false } as unknown as RunManager,
      version: '0.0.0-test',
      contexts,
    }, 0);
    // Registered after startServer's own listener: the background start has asked for the
    // registry, and the server closes in the same tick, before that read can answer.
    await new Promise<void>((resolve) => server.once('listening', () => { server.close(); resolve(); }));
    try {
      await warmupDecided();
      expect(warmAll).not.toHaveBeenCalled();
      expect(contexts.peek(otherId)).toBeUndefined();
    } finally {
      contexts.disposeAll();
      store.close();
    }
  }, 15_000);
});
