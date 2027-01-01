// real-clock: runs two real Squawk HTTP servers in one process tree with HSQ_DRY_RUN=1 mock agents
import '../github/built-in-forges.testkit.ts';
import '../../built-in-run-slots.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
sealTestRunners(claudeRunner);

import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTS_CHANGED_EVENT,
  HOST_RUN_SUMMARY_EVENT,
  hostRunSummaryEventSchema,
  hostsChangedEventSchema,
  hostsProjectsResponseSchema,
  hostsRunsIndexResponseSchema,
  hostsRunsSearchResponseSchema,
  type HostsChangedEvent,
} from '@open-mercato/cezar-contract/hosts';
import { acquireCiResources } from '../../ci-wait/resources.ts';
import { createRunner } from '../../core/runner-registry.ts';
import { Home } from '../../home/home.ts';
import { projectPaths } from '../../project-paths.ts';
import { RunStore } from '../../runs/store.ts';
import { WorkspaceEventBus } from '../../server/server.ts';
import { startServer } from '../../server/start-server.ts';
import { RunManager } from '../../workflows/run.ts';
import { mergeWriteWorkspaceConfig } from '../../workspace/config.ts';
import { runProjectsCommand } from '../../workspace/projects-cli.ts';
import { invalidateProjectProbe, registerProject } from '../../workspace/projects.ts';
import { forwardToConnectedHost } from './gateway.ts';
import { createHostGatewayHttpRoute } from './gateway-routes.ts';
import { GatewayTestRig, waitForProjectDetails } from './gateway.testkit.ts';
import { createHostsHttpRoute } from './index.ts';
import { addHost } from './registry.ts';
import { getHostRunsIndexManager, type HostIndexFetcher } from './runs-index.ts';
import { FakeReactiveSupervisor, openTestWorkspaceSse } from './runs-index.testkit.ts';

type WorkspaceSse = Awaited<ReturnType<typeof openTestWorkspaceSse>>;

/** Real host requests, except that the first task snapshot waits for `release`. */
function holdFirstSnapshot() {
  let markRequested!: () => void;
  let release!: () => void;
  const requested = new Promise<void>((resolve) => { markRequested = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const fetchHost: HostIndexFetcher = async (port, path, options) => {
    const response = await forwardToConnectedHost(port, path, options);
    if (path === '/api/v1/workspace/runs-index') {
      markRequested();
      await released;
    }
    return response;
  };
  return { fetchHost, requested, release };
}

/** A project event can arrive before the first snapshot. It must not count as the load. */
async function waitForFirstLoad(
  feed: WorkspaceSse,
  mainOrigin: string,
  remote: { port: number; projectId: string },
  snapshot: ReturnType<typeof holdFirstSnapshot>,
  connect: () => void,
): Promise<void> {
  const waitForChange = (matches: (event: HostsChangedEvent) => boolean) => feed.waitFor((frame) => {
    if (frame.event !== HOSTS_CHANGED_EVENT) return false;
    const event = hostsChangedEventSchema.parse(JSON.parse(frame.data));
    return event.hostIds.includes('remote-b') && matches(event);
  });
  let loaded = false;
  const loadedEvent = waitForChange((event) => event.indexChanged && !event.stateChanged).then(() => { loaded = true; });
  try {
    connect();
    await snapshot.requested;
    const origin = `http://127.0.0.1:${remote.port}`;
    const renamed = await fetch(`${origin}/api/v1/projects/${remote.projectId}`, {
      method: 'PATCH', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Before load' }),
    });
    expect(renamed.status).toBe(200);
    await renamed.body?.cancel();
    await waitForChange((event) => event.projectsChanged === true);
    const response = await fetch(`${mainOrigin}/api/v1/hosts/runs-index?hostId=remote-b`);
    expect(hostsRunsIndexResponseSchema.parse(await response.json()).hosts[0]).toMatchObject({ id: 'remote-b', loaded: false });
    expect(loaded, 'a project event counted as the first load').toBe(false);
  } finally {
    snapshot.release();
  }
  await loadedEvent;
}

/** No task rows change, so only a project notification can prompt these reads. */
async function checkProjectEvents(mainOrigin: string, remotePort: number, root: string): Promise<void> {
  const feed = await openTestWorkspaceSse(mainOrigin, true);
  const origin = `http://127.0.0.1:${remotePort}`;
  async function mutate(method: string, path: string, body?: unknown) {
    feed.frames.length = 0;
    const response = await fetch(`${origin}/api/v1/projects${path}`, {
      method, headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(response.status, `${method} ${path}`).toBe(200);
    await response.body?.cancel();
    await feed.waitFor((frame) => frame.event === HOSTS_CHANGED_EVENT && JSON.parse(frame.data).projectsChanged === true);
    const list = await fetch(`${mainOrigin}/api/v1/hosts/projects`);
    return hostsProjectsResponseSchema.parse(await list.json()).hosts[0]!.projects!;
  }
  try {
    const added = (await mutate('POST', '', { root })).find((p) => p.root === root)!;
    expect(added).toBeDefined();
    const path = `/${added.id}`;
    const renamed = await mutate('PATCH', path, { name: 'New name' });
    expect(renamed.find((p) => p.id === added.id)?.name).toBe('New name');
    const tagged = await mutate('PATCH', path, { tags: ['api'] });
    expect(tagged.find((p) => p.id === added.id)?.tags).toEqual(['api']);
    expect((await mutate('DELETE', path)).some((p) => p.id === added.id)).toBe(false);
  } finally {
    feed.close();
  }
}

describe('two-server host task index and search integration (hearsay-tools/squawk#4541)', () => {
  const rig = new GatewayTestRig();

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rig.cleanup();
  });

  it(
    'follows a task started on server B through server A runs-index, delta SSE, runs-search, and hosts-changed',
    { timeout: 45_000 },
    async () => {
      vi.stubEnv('HSQ_DRY_RUN', '1');
      vi.stubEnv('HSQ_AUTONAME', '0');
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
      if (!remoteServer.listening) await new Promise<void>((r) => remoteServer.once('listening', r));
      const remotePort = (remoteServer.address() as AddressInfo).port;

      const localProject = await registerProject(localRepo, 'local', mainHome);
      mkdirSync(projectPaths(localRepo).write, { recursive: true });
      const localStore = RunStore.open(projectPaths(localRepo).write);
      rig.stores.push(localStore);

      addHost(mainHome, { id: 'remote-b', sshAlias: 'remote-b.internal', label: 'Remote B' });
      const supervisor = new FakeReactiveSupervisor(mainHome);
      const workspaceBus = new WorkspaceEventBus();
      const firstSnapshot = holdFirstSnapshot();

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
            createHostsHttpRoute({ supervisorManager: supervisor }),
            createHostGatewayHttpRoute({ supervisor }),
          ],
          serverHooks: [{
            id: 'hosts-s5a-integration',
            onAppCreated: (ctx) => { getHostRunsIndexManager(ctx, { supervisor, coalesceMs: 50, fetchHost: firstSnapshot.fetchHost }); },
            onServerStart: (ctx) => { getHostRunsIndexManager(ctx).start(); },
            onServerStop: (ctx) => { getHostRunsIndexManager(ctx).stop(); },
          }],
          detectEnvironment: async () => [],
        },
        0,
      );
      rig.squawkServers.push(mainServer);
      if (!mainServer.listening) await new Promise<void>((r) => mainServer.once('listening', r));
      const mainOrigin = `http://127.0.0.1:${(mainServer.address() as AddressInfo).port}`;

      const summarySse = await openTestWorkspaceSse(mainOrigin, true);
      let legacySse: WorkspaceSse | undefined;
      try {
        legacySse = await openTestWorkspaceSse(mainOrigin, false);
        // Connect remote-b and wait on its `hosts-changed` fresh-load event (zero polling).
        await waitForFirstLoad(
          summarySse, mainOrigin, { port: remotePort, projectId: remoteProject.id }, firstSnapshot,
          () => supervisor.setState('remote-b', 'connected', { localPort: remotePort }),
        );

        const initSnap = hostsRunsIndexResponseSchema.parse(
          await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index?hostId=remote-b`)).json(),
        );
        expect(initSnap.hosts[0]).toMatchObject({ id: 'remote-b', loaded: true, stale: false });

        const idleRoot = rig.makeGitRepo('idle-project');
        await mergeWriteWorkspaceConfig((config) => { config.browseRoot = idleRoot; }, remoteHome);
        await checkProjectEvents(mainOrigin, remotePort, idleRoot);

        // A CLI edit bypasses the remote server's event bus but changes its next task snapshot.
        const remoteOrigin = `http://127.0.0.1:${remotePort}`;
        const digest = async () => {
          await waitForProjectDetails(remoteOrigin);
          const response = await fetch(`${remoteOrigin}/api/v1/workspace/runs-index`);
          return (await response.json() as { projectsDigest: string }).projectsDigest;
        };
        const before = await digest();
        expect(before).toMatch(/^[a-f0-9]{64}$/);
        expect(await runProjectsCommand(['tag', remoteProject.id, 'from-cli'], {
          home: remoteHome, defaultRoot: remoteRepo,
        })).toBe(0);
        const tagged = await digest();
        expect(tagged).not.toBe(before);

        // Only the Git remote changes; branch, registry and task rows stay the same.
        execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/team/project.git'], { cwd: remoteRepo });
        invalidateProjectProbe(remoteRepo);
        await waitForProjectDetails(remoteOrigin);
        const linkedList = await fetch(`${mainOrigin}/api/v1/hosts/projects`);
        expect(hostsProjectsResponseSchema.parse(await linkedList.json()).hosts[0]!.projects).toContainEqual(
          expect.objectContaining({ id: remoteProject.id, repoIdentity: 'github.com/team/project', branch: 'main' }),
        );
        const linked = await digest();
        expect(linked).not.toBe(tagged);
        execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/team/other.git'], { cwd: remoteRepo });
        invalidateProjectProbe(remoteRepo);
        expect(await digest()).not.toBe(linked);
        execFileSync('git', ['remote', 'remove', 'origin'], { cwd: remoteRepo });
        invalidateProjectProbe(remoteRepo);
        expect(await digest()).toBe(tagged);

        // Observe local seq BEFORE remote host deltas so any accidental seq advance is caught.
        const localRun1 = localStore.createRun({ title: 'L1', workflow: 'quick-task', task: 't', steps: [] });
        const localFrame1 = await summarySse.waitFor(
          (f) => f.event === 'run-summary' && JSON.parse(f.data).run?.id === localRun1.id,
        );
        const seqBeforeHostDelta = (JSON.parse(localFrame1.data) as { seq: number }).seq;

        // Start a real dry-run task on Server B through the gateway and wait on `host-run-summary`.
        const createRes = await fetch(`${mainOrigin}/api/v1/hosts/remote-b/api/v1/p/${remoteProject.id}/runs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: mainOrigin },
          body: JSON.stringify({ workflow: 'quick-task', task: 'unique-needle-s5a mock:cezar-done', runner: 'claude' }),
        });
        expect(createRes.status).toBe(201);
        const { id: runId } = (await createRes.json()) as { id: string };

        const settledFrame = await summarySse.waitFor((f) => {
          if (f.event !== HOST_RUN_SUMMARY_EVENT) return false;
          const ev = hostRunSummaryEventSchema.parse(JSON.parse(f.data));
          return ev.hostId === 'remote-b' && ev.run.id === runId && (ev.run.status === 'review' || ev.run.status === 'done');
        });
        const settledEvent = hostRunSummaryEventSchema.parse(JSON.parse(settledFrame.data));
        expect(settledEvent.project).toBe(remoteProject.id);

        // Local run written AFTER host deltas still gets seqBeforeHostDelta + 1 (no gap from host deltas).
        const localRun2 = localStore.createRun({ title: 'L2', workflow: 'quick-task', task: 't', steps: [] });
        const localFrame2 = await summarySse.waitFor(
          (f) => f.event === 'run-summary' && JSON.parse(f.data).run?.id === localRun2.id,
        );
        const seqAfterHostDelta = (JSON.parse(localFrame2.data) as { seq: number }).seq;
        expect(seqAfterHostDelta).toBe(seqBeforeHostDelta + 1);
        expect(legacySse.frames.some((f) => f.event === HOST_RUN_SUMMARY_EVENT)).toBe(false);

        const idxSnap = hostsRunsIndexResponseSchema.parse(
          await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index?hostId=remote-b`)).json(),
        );
        expect(idxSnap.eventSeq).toBeGreaterThanOrEqual(settledEvent.seq);
        expect(idxSnap.runs.some((r) => r.hostId === 'remote-b' && r.id === runId)).toBe(true);

        const searchBody = hostsRunsSearchResponseSchema.parse(
          await (await fetch(`${mainOrigin}/api/v1/hosts/runs-search?q=unique-needle-s5a`)).json(),
        );
        expect(searchBody.runs.map((r) => [r.hostId, r.projectId, r.id])).toEqual([['remote-b', remoteProject.id, runId]]);
        expect(searchBody.unanswered).toEqual([]);

        // Disconnect marks remote-b stale while retaining its task row.
        supervisor.setState('remote-b', 'unreachable', { reason: 'tunnel dropped' });
        const staleSnap = hostsRunsIndexResponseSchema.parse(
          await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index`)).json(),
        );
        expect(staleSnap.hosts[0]).toMatchObject({ id: 'remote-b', state: 'unreachable', stale: true, loaded: true });
        expect(staleSnap.runs.some((r) => r.hostId === 'remote-b' && r.id === runId)).toBe(true);
      } finally {
        legacySse?.close();
        summarySse.close();
      }
    },
  );
});
