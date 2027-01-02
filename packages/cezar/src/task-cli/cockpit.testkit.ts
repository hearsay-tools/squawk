import { testHome } from '../home/test-home.testkit.ts';
import { registerAdmission } from '../core/maintenance-admission.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { RunStore } from '../runs/store.ts';
import { connectedProviderAuth } from '../server/provider-auth.testkit.ts';
import { createApp } from '../server/server.ts';
import { createFakeRunManager } from '../server/fake-run-manager.testkit.ts';
import type { ProjectRunManager, RunManagerFactory } from '../server/project-context.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import type { Cockpit } from './http.ts';
import { createRunner } from '../core/runner-registry.ts';
// Its stores reach worker executions: the shipped ones (hearsay-tools/squawk#4039).


/**
 * A real cockpit app on a real loopback socket for `cez task` tests (#504). It runs on `FakeRunManager`
 * (hearsay-tools/squawk#3937) unless a test passes the engine factory: every run stays `queued` and nothing
 * spawns (the engine gets no free slot); tests move runs to other states through the store, the way the
 * engine would.
 */
export interface TestCockpit {
  repoRoot: string;
  store: RunStore;
  manager: ProjectRunManager;
  cockpit: Cockpit;
  close(): Promise<void>;
}

/** Options for {@link startTestCockpit}. */
export interface TestCockpitOptions {
  /** Project state the app's boot project starts with, built from its data directory. */
  bootProjectState?: (dataDir: string) => Record<string, unknown>;
}

export async function startTestCockpit(createManager: RunManagerFactory = createFakeRunManager, options: TestCockpitOptions = {}): Promise<TestCockpit> {
  const savedDryRun = process.env.HSQ_DRY_RUN;
  process.env.HSQ_DRY_RUN = '1';
  const repoRoot = mkdtempSync(join(tmpdir(), 'cez-task-cli-'));
  const store = RunStore.open(join(repoRoot, '.ai/squawk'));
  registerAdmission(store, testHome());
  const manager = createManager(store, repoRoot, { createRunner, home: testHome(), semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 0 } }) });
  const bootProjectState = options.bootProjectState?.(join(repoRoot, '.ai/squawk'));
  const app = createApp({ home: testHome(), repoRoot, store, manager, bootProjectState, version: '0.0.0-test', providerAuth: connectedProviderAuth() });
  const server = await new Promise<ServerType>((resolve) => {
    const started = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(started));
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    repoRoot, store, manager,
    cockpit: { origin, projectId: 'default', api: `${origin}/api/v1/p/default` },
    async close() {
      // SSE handlers hold connections open; drop them so close() can finish.
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      manager.dispose();
      store.close();
      rmSync(repoRoot, { recursive: true, force: true });
      if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
      else process.env.HSQ_DRY_RUN = savedDryRun;
    },
  };
}
