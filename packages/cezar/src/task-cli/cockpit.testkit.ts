import { testHome } from '../home/test-home.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { AutomationStore } from '../features/automations/store.ts';
import { RunStore } from '../runs/store.ts';
import { connectedProviderAuth } from '../server/provider-auth.testkit.ts';
import { AUTOMATIONS_STORE_STATE_KEY } from '../features/automations/automations-routes.ts';
import { createApp } from '../server/server.ts';
import { createFakeRunManager } from '../server/fake-run-manager.testkit.ts';
import type { ProjectRunManager, RunManagerFactory } from '../server/project-context.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import type { Cockpit } from './http.ts';
import { createRunner } from '../core/runner-registry.ts';
// Its stores reach worker executions: the shipped ones (hearsay-tools/squawk#4039).
import '../delegation/worker-executions.testkit.ts';
import '../built-in-http-routes.testkit.ts';


/**
 * A real cockpit app on a real loopback socket for `cez task` tests (#504). It runs on `FakeRunManager`
 * (hearsay-tools/squawk#3937) unless a test passes the engine factory: every run stays `queued` and nothing
 * spawns (the engine gets no free slot); tests move runs to other states through the store, the way the
 * engine would.
 */
export interface TestCockpit {
  repoRoot: string;
  store: RunStore;
  automationStore: AutomationStore;
  manager: ProjectRunManager;
  cockpit: Cockpit;
  close(): Promise<void>;
}

export async function startTestCockpit(createManager: RunManagerFactory = createFakeRunManager): Promise<TestCockpit> {
  const savedDryRun = process.env.CEZ_DRY_RUN;
  process.env.CEZ_DRY_RUN = '1';
  const repoRoot = mkdtempSync(join(tmpdir(), 'cez-task-cli-'));
  const store = RunStore.open(join(repoRoot, '.ai/cezar'));
  const manager = createManager(store, repoRoot, { createRunner, home: testHome(), semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 0 } }) });
  const automationStore = AutomationStore.open(join(repoRoot, '.ai/cezar'));
  const app = createApp({ home: testHome(), repoRoot, store, manager, bootProjectState: { [AUTOMATIONS_STORE_STATE_KEY]: automationStore }, version: '0.0.0-test', providerAuth: connectedProviderAuth() });
  const server = await new Promise<ServerType>((resolve) => {
    const started = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(started));
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    repoRoot, store, manager, automationStore,
    cockpit: { origin, projectId: 'default', api: `${origin}/api/v1/p/default` },
    async close() {
      // SSE handlers hold connections open; drop them so close() can finish.
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      manager.dispose();
      store.close();
      rmSync(repoRoot, { recursive: true, force: true });
      if (savedDryRun === undefined) delete process.env.CEZ_DRY_RUN;
      else process.env.CEZ_DRY_RUN = savedDryRun;
    },
  };
}
