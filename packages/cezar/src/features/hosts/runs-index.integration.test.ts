// real-clock: runs two real Squawk HTTP servers in one process tree with HSQ_DRY_RUN=1 mock agents
import '../../built-in-run-slots.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
sealTestRunners(claudeRunner);

import { mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTS_CHANGED_EVENT,
  hostsChangedEventSchema,
  hostsRunsIndexResponseSchema,
  hostsRunsSearchResponseSchema,
} from '@open-mercato/cezar-contract/hosts';
import { acquireCiResources } from '../../ci-wait/resources.ts';
import { createRunner } from '../../core/runner-registry.ts';
import { Home } from '../../home/home.ts';
import { projectPaths } from '../../project-paths.ts';
import { RunStore } from '../../runs/store.ts';
import { WorkspaceEventBus } from '../../server/server.ts';
import { startServer } from '../../server/start-server.ts';
import { RunManager } from '../../workflows/run.ts';
import { registerProject } from '../../workspace/projects.ts';
import { createHostGatewayHttpRoute } from './gateway-routes.ts';
import { GatewayTestRig } from './gateway.testkit.ts';
import { createHostsHttpRoute } from './index.ts';
import { addHost } from './registry.ts';
import { HostRunsIndexManager } from './runs-index.ts';
import { FakeReactiveSupervisor } from './runs-index.testkit.ts';

async function waitUntil<T>(fn: () => Promise<T | undefined>, message: string, timeoutMs = 15_000): Promise<T> {
  // bound: two-server loopback HTTP + dry-run task settles well within 15 s on CI.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(message);
}

describe('two-server host task index and search integration (hearsay-tools/squawk#4541)', () => {
  const rig = new GatewayTestRig();

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rig.cleanup();
  });

  it(
    'follows a task started on server B through server A runs-index, runs-search, and hosts-changed workspace events',
    { timeout: 45_000 },
    async () => {
      vi.stubEnv('HSQ_DRY_RUN', '1');
      vi.stubEnv('CEZ_DRY_RUN', '1');
      vi.stubEnv('CEZ_AUTONAME', '0');
      vi.stubEnv('HSQ_REMOTE', '1');

      const mainHome = Home.sandbox(rig.makeTempDir('hsq-s5a-main-'));
      const remoteHome = Home.sandbox(rig.makeTempDir('hsq-s5a-remote-'));
      const localRepo = rig.makeGitRepo('local-repo');
      const remoteRepo = rig.makeGitRepo('remote-repo');

      const remoteProject = await registerProject(remoteRepo, 'local', remoteHome);
      const remoteServer = startServer(
        {
          home: remoteHome,
          version: '0.19.0-test',
          createRunner,
          createManager: (store, root, options) => new RunManager(store, root, { ...options, acquireCiResources }),
          detectEnvironment: async () => [],
        },
        0,
      );
      rig.squawkServers.push(remoteServer);
      if (!remoteServer.listening) {
        await new Promise<void>((resolve) => remoteServer.once('listening', resolve));
      }
      const remotePort = (remoteServer.address() as AddressInfo).port;

      const localProject = await registerProject(localRepo, 'local', mainHome);
      mkdirSync(projectPaths(localRepo).write, { recursive: true });
      const localStore = RunStore.open(projectPaths(localRepo).write);
      rig.stores.push(localStore);

      addHost(mainHome, { id: 'remote-b', sshAlias: 'remote-b.internal', label: 'Remote B' });
      const supervisor = new FakeReactiveSupervisor();
      const workspaceBus = new WorkspaceEventBus();
      const observedEvents: Array<{ event: string; data: unknown }> = [];
      workspaceBus.on((event, data) => {
        if (event === HOSTS_CHANGED_EVENT) observedEvents.push({ event, data });
      });

      const indexManager = new HostRunsIndexManager(mainHome, supervisor, workspaceBus, {
        coalesceMs: 50,
      });

      const mainServer = startServer(
        {
          home: mainHome,
          repoRoot: localRepo,
          bootProjectId: localProject.id,
          store: localStore,
          manager: { isActive: () => false } as unknown as RunManager,
          version: '0.19.0-test',
          workspaceEvents: workspaceBus,
          httpRoutes: [
            createHostsHttpRoute({ supervisorManager: supervisor, runsIndexManager: indexManager }),
            createHostGatewayHttpRoute({ supervisor }),
          ],
          serverHooks: [{
            id: 'hosts-s5a-integration',
            onServerStart: () => { indexManager.start(); },
            onServerStop: () => { indexManager.stop(); },
          }],
          detectEnvironment: async () => [],
        },
        0,
      );
      rig.squawkServers.push(mainServer);
      if (!mainServer.listening) {
        await new Promise<void>((resolve) => mainServer.once('listening', resolve));
      }
      const mainPort = (mainServer.address() as AddressInfo).port;
      const mainOrigin = `http://127.0.0.1:${mainPort}`;

      // Connect remote-b and wait for its initial empty index to load.
      supervisor.setState('remote-b', 'connected', { localPort: remotePort });
      await waitUntil(async () => {
        const snap = hostsRunsIndexResponseSchema.parse(
          await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index`)).json(),
        );
        return snap.hosts[0]?.loaded && !snap.hosts[0]?.stale ? snap : undefined;
      }, 'Timed out waiting for remote-b initial runs-index load');

      // Start a real dry-run task on Server B through the gateway.
      const createRes = await fetch(`${mainOrigin}/api/v1/hosts/remote-b/api/v1/p/${remoteProject.id}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: mainOrigin },
        body: JSON.stringify({
          workflow: 'quick-task',
          task: 'unique-needle-s5a mock:cezar-done',
          runner: 'claude',
        }),
      });
      expect(createRes.status).toBe(201);
      const { id: runId } = (await createRes.json()) as { id: string };

      // Main server's runs-index follows the task live via remote SSE and reaches terminal/review status.
      const settled = await waitUntil(async () => {
        const snap = hostsRunsIndexResponseSchema.parse(
          await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index`)).json(),
        );
        const row = snap.runs.find((r) => r.hostId === 'remote-b' && r.id === runId);
        return row && (row.status === 'review' || row.status === 'done') ? row : undefined;
      }, 'Timed out waiting for remote task to appear and settle in /api/v1/hosts/runs-index');

      expect(settled.projectId).toBe(remoteProject.id);
      expect(observedEvents.length).toBeGreaterThan(0);
      for (const item of observedEvents) {
        expect(hostsChangedEventSchema.parse(item.data).hostIds).toContain('remote-b');
      }

      // Main server's runs-search finds the remote task.
      const searchRes = await fetch(`${mainOrigin}/api/v1/hosts/runs-search?q=unique-needle-s5a`);
      expect(searchRes.status).toBe(200);
      const searchBody = hostsRunsSearchResponseSchema.parse(await searchRes.json());
      expect(searchBody.runs.map((r) => [r.hostId, r.projectId, r.id])).toEqual([
        ['remote-b', remoteProject.id, runId],
      ]);
      expect(searchBody.unanswered).toEqual([]);

      // Disconnect marks remote-b stale while retaining the task row.
      supervisor.setState('remote-b', 'unreachable', { reason: 'tunnel dropped' });
      const staleSnap = hostsRunsIndexResponseSchema.parse(
        await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index`)).json(),
      );
      expect(staleSnap.hosts[0]).toMatchObject({ id: 'remote-b', state: 'unreachable', stale: true, loaded: true });
      expect(staleSnap.runs.some((r) => r.hostId === 'remote-b' && r.id === runId)).toBe(true);
    },
  );
});
