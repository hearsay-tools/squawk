import '../../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
sealTestRunners();
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTS_CHANGED_EVENT,
  hostsChangedEventSchema,
  hostsRunsIndexResponseSchema,
  hostsRunsSearchResponseSchema,
} from '@open-mercato/cezar-contract/hosts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { Home } from '../../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import { projectPaths } from '../../project-paths.ts';
import { RunStore } from '../../runs/store.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { createApp } from '../../server/server.ts';
import { startServer } from '../../server/start-server.ts';
import type { RunManager } from '../../workflows/run.ts';
import { registerProject } from '../../workspace/projects.ts';
import { createHostsHttpRoute } from './index.ts';
import { addHost, removeHost } from './registry.ts';
import {
  HOST_INDEX_EVENT_COALESCE_MS,
  HostRunsIndexManager,
} from './runs-index.ts';
import { SseEventParser } from './runs-index-patch.ts';
import {
  FakeReactiveSupervisor,
  MockHostTransport,
  createMemoryWorkspaceEvents,
  flushMicrotasks,
  flushUntil,
  hangingUntilAbort,
  makeRunIndexEntry,
  makeRunSummary,
  makeRunsIndexSnapshot,
  startTrackedRemoteHttpServer,
} from './runs-index.testkit.ts';
import { HOST_RUNS_SEARCH_TIMEOUT_MS, searchConnectedHosts } from './runs-search.ts';

const FIXED_NOW = new Date('2026-12-01T05:00:00.000Z');

describe('multi-host task index, search, and workspace events (hearsay-tools/squawk#4541)', () => {
  const dirs: string[] = [];
  const stores: RunStore[] = [];
  const managers: HostRunsIndexManager[] = [];
  const prevHsqRemote = process.env.HSQ_REMOTE;
  const prevCezRemote = process.env.CEZ_REMOTE;

  const makeTempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    delete process.env.HSQ_REMOTE;
    delete process.env.CEZ_REMOTE;
  });

  afterEach(() => {
    vi.useRealTimers();
    while (managers.length > 0) managers.pop()!.stop();
    while (stores.length > 0) stores.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
    cleanStoreRoots();
    if (prevHsqRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = prevHsqRemote;
    if (prevCezRemote === undefined) delete process.env.CEZ_REMOTE;
    else process.env.CEZ_REMOTE = prevCezRemote;
  });

  const setupIndex = (options: ConstructorParameters<typeof HostRunsIndexManager>[3] = {}) => {
    const home = Home.sandbox(storeRoot());
    const supervisor = new FakeReactiveSupervisor();
    const workspace = createMemoryWorkspaceEvents();
    const transport = new MockHostTransport();
    const manager = new HostRunsIndexManager(home, supervisor, workspace.bus, {
      fetchHost: transport.fetchHost,
      streamIdleTimeoutMs: 0,
      ...options,
    });
    managers.push(manager);
    return { home, supervisor, workspace, transport, manager };
  };

  it('parses SSE frames across arbitrary chunk and CRLF boundaries', () => {
    const parser = new SseEventParser();
    const first = parser.pushText(': keepalive\r\nevent: ready\r');
    expect(first).toEqual([]);
    const second = parser.pushText('\ndata: {"generation":"g1","seq":0}\r\n\r\nevent: run-summary\ndata: line1\ndata: line2\n\n');
    expect(second).toEqual([
      { event: 'ready', data: '{"generation":"g1","seq":0}' },
      { event: 'run-summary', data: 'line1\nline2' },
    ]);
  });

  it('merges several hosts, keeps identical (projectId, runId) apart by hostId, and leaves local workspace routes unchanged', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, transport, manager } = setupIndex();
    addHost(home, { id: 'host-a', sshAlias: 'a.internal', label: 'Host A' });
    addHost(home, { id: 'host-b', sshAlias: 'b.internal', label: 'Host B' });

    const repoRoot = join(makeTempDir('hsq-idx-local-'), 'shared-proj');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    const localProject = await registerProject(repoRoot, 'local', home);
    expect(localProject.id).toBe('shared-proj');
    const store = RunStore.open(projectPaths(repoRoot).write);
    stores.push(store);
    const localRun = store.createRun({
      title: 'Local run',
      workflow: 'quick-task',
      task: 'Local task',
      steps: [],
    });

    transport.registerHost(10001, makeRunsIndexSnapshot({
      generation: 'gen-a',
      eventSeq: 2,
      truncated: ['shared-proj'],
      runs: [
        makeRunIndexEntry('shared-proj', { id: localRun.id, title: 'From A', createdAt: '2026-12-01T02:00:00.000Z' }),
      ],
    }));
    transport.registerHost(10002, makeRunsIndexSnapshot({
      generation: 'gen-b',
      eventSeq: 5,
      runs: [
        makeRunIndexEntry('shared-proj', { id: localRun.id, title: 'From B', createdAt: '2026-12-01T03:00:00.000Z' }),
        makeRunIndexEntry('other-proj', { id: 'run-b2', title: 'Earlier B', createdAt: '2026-12-01T01:00:00.000Z' }),
      ],
    }));

    manager.start();
    supervisor.setState('host-a', 'connected', { localPort: 10001 });
    supervisor.setState('host-b', 'connected', { localPort: 10002 });
    await flushMicrotasks();

    process.env.HSQ_REMOTE = '1'; // non-settingsAdmin hosted session
    const app = createApp({
      home,
      repoRoot,
      bootProjectId: localProject.id,
      store,
      manager: {} as RunManager,
      version: '0.19.0-test',
      httpRoutes: [createHostsHttpRoute({ supervisorManager: supervisor, runsIndexManager: manager })],
    });

    const res = await apiRequest(app, '/api/v1/hosts/runs-index');
    expect(res.status).toBe(200);
    const raw = await res.json() as { hosts: Array<Record<string, unknown>> };
    const parsed = hostsRunsIndexResponseSchema.parse(raw);

    // Local row is excluded; both remote hosts' identical (shared-proj, localRun.id) rows stay distinct.
    expect(parsed.runs.map((r) => [r.hostId, r.projectId, r.id, r.title])).toEqual([
      ['host-b', 'shared-proj', localRun.id, 'From B'],
      ['host-a', 'shared-proj', localRun.id, 'From A'],
      ['host-b', 'other-proj', 'run-b2', 'Earlier B'],
    ]);
    expect(parsed.hosts.map((h) => ({ id: h.id, state: h.state, stale: h.stale, loaded: h.loaded, truncated: h.truncated }))).toEqual([
      { id: 'host-a', state: 'connected', stale: false, loaded: true, truncated: ['shared-proj'] },
      { id: 'host-b', state: 'connected', stale: false, loaded: true, truncated: [] },
    ]);
    // Non-settingsAdmin session learns no alias, port, or reason.
    for (const host of raw.hosts) {
      expect(Object.keys(host)).not.toEqual(expect.arrayContaining(['reason', 'sshAlias', 'port', 'installId', 'kind', 'addedAt']));
    }
    // Local /api/v1/workspace/runs-index is unchanged and carries no hostId.
    const localRes = await apiRequest(app, '/api/v1/workspace/runs-index');
    expect(localRes.status).toBe(200);
    const localBody = await localRes.json() as { runs: Array<Record<string, unknown>> };
    expect(localBody.runs.map((r) => r.title)).toEqual(['Local run']);
    expect('hostId' in localBody.runs[0]!).toBe(false);
  });

  it('marks rows stale on disconnect, recovers on reconnect, and drops rows on main-server restart with offline host', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, transport, manager } = setupIndex();
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10010, makeRunsIndexSnapshot({
      generation: 'g1',
      eventSeq: 1,
      runs: [makeRunIndexEntry('proj', { id: 'r1', title: 'Initial' })],
    }));

    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10010 });
    await flushMicrotasks();

    expect(manager.getSnapshot().hosts[0]).toMatchObject({ id: 'box-1', state: 'connected', stale: false, loaded: true });
    expect(manager.getSnapshot().runs).toHaveLength(1);

    // Disconnect -> keeps last rows, marks stale: true, emits hosts-changed immediately.
    workspace.clear();
    supervisor.setState('box-1', 'unreachable', { reason: 'ssh exited' });
    const staleSnap = manager.getSnapshot();
    expect(staleSnap.hosts[0]).toMatchObject({ id: 'box-1', state: 'unreachable', stale: true, loaded: true });
    expect(staleSnap.runs.map((r) => r.id)).toEqual(['r1']);
    expect(workspace.events).toHaveLength(1);
    expect(workspace.events[0]!.event).toBe(HOSTS_CHANGED_EVENT);
    expect(hostsChangedEventSchema.parse(workspace.events[0]!.data)).toEqual({
      hostIds: ['box-1'],
      stateChanged: true,
      indexChanged: true,
    });

    // Reconnect with updated snapshot -> clears stale and replaces rows.
    remote.setSnapshot(makeRunsIndexSnapshot({
      generation: 'g1',
      eventSeq: 2,
      runs: [makeRunIndexEntry('proj', { id: 'r1', title: 'Recovered', status: RUN_STATUS.done })],
    }));
    supervisor.setState('box-1', 'connected', { localPort: 10010 });
    await flushMicrotasks();
    expect(manager.getSnapshot().hosts[0]).toMatchObject({ id: 'box-1', state: 'connected', stale: false, loaded: true });
    expect(manager.getSnapshot().runs[0]?.title).toBe('Recovered');

    // Main-server restart with host offline -> fresh manager holds zero rows and loaded: false.
    manager.stop();
    const restartedSupervisor = new FakeReactiveSupervisor();
    restartedSupervisor.setState('box-1', 'unreachable', { silent: true });
    const restarted = new HostRunsIndexManager(home, restartedSupervisor, workspace.bus, {
      fetchHost: transport.fetchHost,
      streamIdleTimeoutMs: 0,
    });
    managers.push(restarted);
    restarted.start();
    const afterRestart = restarted.getSnapshot();
    expect(afterRestart.runs).toEqual([]);
    expect(afterRestart.hosts[0]).toMatchObject({ id: 'box-1', state: 'unreachable', stale: true, loaded: false });
  });

  it('re-fetches the index on a feed seq gap and on a changed generation, and coalesces row bursts', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, transport, manager } = setupIndex({
      coalesceMs: HOST_INDEX_EVENT_COALESCE_MS,
    });
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10020, makeRunsIndexSnapshot({
      generation: 'gen-1',
      eventSeq: 1,
      runs: [makeRunIndexEntry('proj', { id: 'r1', title: 'V1', createdAt: '2026-12-01T01:00:00.000Z' })],
    }));

    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10020 });
    await flushUntil(() => manager.getSnapshot().hosts[0]?.stale === false);
    expect(remote.indexRequests).toHaveLength(1);
    workspace.clear();

    // Burst of 5 sequential run-summary updates within 250 ms -> coalesced into ONE hosts-changed event.
    const stream = remote.latestStream()!;
    for (let i = 2; i <= 6; i += 1) {
      stream.send('run-summary', {
        project: 'proj',
        seq: i,
        run: makeRunSummary({ id: 'r1', title: `V${i}`, createdAt: '2026-12-01T01:00:00.000Z' }),
        relationships: `rel-${i}`,
      });
    }
    await flushMicrotasks();
    expect(manager.getSnapshot().runs[0]?.title).toBe('V6');
    expect(workspace.events).toEqual([]);
    vi.advanceTimersByTime(HOST_INDEX_EVENT_COALESCE_MS);
    expect(workspace.events).toHaveLength(1);
    expect(workspace.events[0]!.data).toEqual({
      hostIds: ['box-1'],
      stateChanged: false,
      indexChanged: true,
    });

    // Feed gap (seq jumps 6 -> 9) -> triggers a full /workspace/runs-index re-fetch.
    remote.setSnapshot(makeRunsIndexSnapshot({
      generation: 'gen-1',
      eventSeq: 9,
      runs: [
        makeRunIndexEntry('proj', { id: 'r1', title: 'V9', createdAt: '2026-12-01T01:00:00.000Z' }),
        makeRunIndexEntry('proj', { id: 'r-missed', title: 'Missed 7-8', createdAt: '2026-12-01T02:00:00.000Z' }),
      ],
    }));
    stream.send('run-summary', {
      project: 'proj',
      seq: 9,
      run: makeRunSummary({ id: 'r1', title: 'V9', createdAt: '2026-12-01T01:00:00.000Z' }),
      relationships: 'rel-9',
    });
    await flushMicrotasks();
    expect(remote.indexRequests).toHaveLength(2);
    expect(manager.getSnapshot().runs.map((r) => r.id)).toEqual(['r-missed', 'r1']);

    // Changed generation on ready -> triggers a full re-fetch and replaces rows with new generation.
    remote.setSnapshot(makeRunsIndexSnapshot({
      generation: 'gen-2',
      eventSeq: 0,
      runs: [makeRunIndexEntry('proj', { id: 'r-new-gen', title: 'After remote restart' })],
    }));
    stream.send('ready', { generation: 'gen-2', seq: 0 });
    await flushMicrotasks();
    expect(remote.indexRequests).toHaveLength(3);
    expect(manager.getSnapshot().runs.map((r) => r.id)).toEqual(['r-new-gen']);

    // Worker rows stay excluded; usage updates attach and clear; run-deleted and project-removed drop rows;
    // unexpected stream drop marks stale and reconnects after backoff.
    stream.send('run-summary', {
      project: 'proj',
      seq: 1,
      run: makeRunSummary({
        id: 'w1',
        delegation: { role: 'worker', parentRunId: '00000000-0000-4000-8000-000000000001' },
      }),
      relationships: 'rel-w1',
    });
    stream.send('usage', { project: 'proj', usage: { 'r-new-gen': { cpuPct: 12, rssBytes: 4096, procCount: 1 } } });
    await flushMicrotasks();
    expect(manager.getSnapshot().runs.map((r) => r.id)).toEqual(['r-new-gen']);
    expect(manager.getSnapshot().runs[0]?.usage).toEqual({ cpuPct: 12, rssBytes: 4096, procCount: 1 });

    stream.send('run-deleted', { project: 'proj', seq: 2, id: 'r-new-gen' });
    stream.send('project-removed', { id: 'proj' });
    await flushMicrotasks();
    expect(manager.getSnapshot().runs).toEqual([]);

    // Unexpected stream drop while connected -> marks stale and reconnects after initial retry backoff (1 s).
    stream.close();
    await flushMicrotasks();
    expect(manager.getSnapshot().hosts[0]).toMatchObject({ state: 'connected', stale: true, loaded: true });
    vi.advanceTimersByTime(1_000);
    await flushUntil(() => manager.getSnapshot().hosts[0]?.stale === false);
    expect(remote.indexRequests).toHaveLength(4);
  });

  it('aborts an in-flight reader request cleanly when a host is removed and never writes rows back', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, transport, manager } = setupIndex();
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10030);

    let capturedSignal: AbortSignal | undefined;
    remote.setSnapshotHandler((signal) => {
      capturedSignal = signal;
      return hangingUntilAbort(signal);
    });

    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10030 });
    await flushMicrotasks();
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);
    expect(manager.activeReaderCount()).toBe(1);

    workspace.clear();
    removeHost(home, 'box-1');
    manager.reconcile();
    await flushMicrotasks();

    expect(capturedSignal!.aborted).toBe(true);
    expect(remote.latestStream()!.aborted).toBe(true);
    expect(manager.activeReaderCount()).toBe(0);
    expect(manager.getSnapshot()).toEqual({ runs: [], hosts: [] });
    expect(workspace.events.some((e) => e.event === HOSTS_CHANGED_EVENT)).toBe(true);
    // Advancing timers must not schedule any retry for the removed host.
    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(manager.activeReaderCount()).toBe(0);
    expect(remote.indexRequests).toHaveLength(1);
  });

  it('fans out search across connected hosts with fake-timer deadline, classifies unanswered hosts, and starts no connection', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const home = Home.sandbox(storeRoot());
    const supervisor = new FakeReactiveSupervisor();
    const transport = new MockHostTransport();

    addHost(home, { id: 'fast', sshAlias: 'fast', label: 'Fast Host' });
    addHost(home, { id: 'same-id', sshAlias: 'same', label: 'Same ID Host' });
    addHost(home, { id: 'slow', sshAlias: 'slow', label: 'Slow Host' });
    addHost(home, { id: 'broken', sshAlias: 'broken', label: 'Broken Host' });
    addHost(home, { id: 'offline', sshAlias: 'offline', label: 'Offline Host' });

    supervisor.setState('fast', 'connected', { localPort: 20001, silent: true });
    supervisor.setState('same-id', 'connected', { localPort: 20002, silent: true });
    supervisor.setState('slow', 'connected', { localPort: 20003, silent: true });
    supervisor.setState('broken', 'connected', { localPort: 20004, silent: true });
    supervisor.setState('offline', 'paused', { reason: 'paused by operator', silent: true });

    const fastHost = transport.registerHost(20001);
    fastHost.setSearchHandler(() => Response.json({
      runs: [makeRunIndexEntry('proj-1', { id: 'run-1', title: 'Fix login (fast)', createdAt: '2026-12-01T02:00:00.000Z' })],
      truncated: ['proj-1'],
    }));
    const sameHost = transport.registerHost(20002);
    sameHost.setSearchHandler(() => Response.json({
      runs: [makeRunIndexEntry('proj-1', { id: 'run-1', title: 'Fix login (same)', createdAt: '2026-12-01T03:00:00.000Z' })],
      truncated: [],
    }));
    const slowHost = transport.registerHost(20003);
    let slowSignal: AbortSignal | undefined;
    slowHost.setSearchHandler((_path, signal) => {
      slowSignal = signal;
      return hangingUntilAbort(signal);
    });
    const brokenHost = transport.registerHost(20004);
    brokenHost.setSearchHandler(() => Response.json({ error: 'boom' }, { status: 500 }));

    const promise = searchConnectedHosts(
      { q: 'login', limit: 25 },
      {
        home,
        supervisorManager: supervisor,
        requestSignal: new AbortController().signal,
        timeoutMs: HOST_RUNS_SEARCH_TIMEOUT_MS,
        fetchHost: transport.fetchHost,
      },
    );

    await flushMicrotasks();
    expect(slowSignal?.aborted).toBe(false);

    vi.advanceTimersByTime(HOST_RUNS_SEARCH_TIMEOUT_MS);
    const result = hostsRunsSearchResponseSchema.parse(await promise);

    expect(slowSignal?.aborted).toBe(true);
    expect(supervisor.ensureCalls).toEqual([]);
    expect(result.runs.map((r) => [r.hostId, r.projectId, r.id, r.title])).toEqual([
      ['same-id', 'proj-1', 'run-1', 'Fix login (same)'],
      ['fast', 'proj-1', 'run-1', 'Fix login (fast)'],
    ]);
    expect(result.truncated).toEqual([{ hostId: 'fast', projectId: 'proj-1' }]);
    expect(result.unanswered).toEqual([
      { hostId: 'slow', label: 'Slow Host', state: 'connected', reason: 'deadline' },
      { hostId: 'broken', label: 'Broken Host', state: 'connected', reason: 'error' },
      { hostId: 'offline', label: 'Offline Host', state: 'paused', reason: 'not-connected' },
    ]);
  });

  it('preserves zero-host behavior on both routes (empty lists, zero readers/timers/events)', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, manager } = setupIndex();
    manager.start();

    const repoRoot = makeTempDir('hsq-idx-empty-');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    const store = RunStore.open(projectPaths(repoRoot).write);
    stores.push(store);
    const app = createApp({
      home,
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.19.0-test',
      httpRoutes: [createHostsHttpRoute({ supervisorManager: supervisor, runsIndexManager: manager })],
    });

    const idxRes = await apiRequest(app, '/api/v1/hosts/runs-index');
    expect(idxRes.status).toBe(200);
    expect(hostsRunsIndexResponseSchema.parse(await idxRes.json())).toEqual({ runs: [], hosts: [] });

    const searchRes = await apiRequest(app, '/api/v1/hosts/runs-search?q=login');
    expect(searchRes.status).toBe(200);
    expect(hostsRunsSearchResponseSchema.parse(await searchRes.json())).toEqual({
      runs: [],
      truncated: [],
      unanswered: [],
    });

    expect(manager.activeReaderCount()).toBe(0);
    expect(workspace.events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tears down every reader socket and timer on server.close() and strips credentials on real HTTP requests', async () => {
    const home = Home.sandbox(storeRoot());
    const repoRoot = makeTempDir('hsq-idx-close-');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    const store = RunStore.open(projectPaths(repoRoot).write);
    stores.push(store);
    addHost(home, { id: 'real-box', sshAlias: 'real-box', label: 'Real Box' });

    const remote = await startTrackedRemoteHttpServer(makeRunsIndexSnapshot({
      generation: 'real-gen',
      eventSeq: 1,
      runs: [makeRunIndexEntry('p1', { id: 'r1', title: 'Live remote task' })],
    }));

    const supervisor = new FakeReactiveSupervisor();
    const workspace = createMemoryWorkspaceEvents();
    const indexManager = new HostRunsIndexManager(home, supervisor, workspace.bus);
    managers.push(indexManager);

    const server = startServer(
      {
        home,
        repoRoot,
        store,
        manager: {} as RunManager,
        version: '0.19.0-test',
        httpRoutes: [createHostsHttpRoute({ supervisorManager: supervisor, runsIndexManager: indexManager })],
        serverHooks: [{
          id: 'hosts-test',
          onServerStart: () => { indexManager.start(); },
          onServerStop: () => { indexManager.stop(); },
        }],
        detectEnvironment: async () => [],
      },
      0,
    );

    try {
      if (!server.listening) {
        await new Promise<void>((resolve) => server.once('listening', resolve));
      }
      const loadedFresh = new Promise<void>((resolve, reject) => {
        // bound: loopback HTTP snapshot on localhost completes well within 5 s.
        const limit = setTimeout(() => {
          off();
          reject(new Error('Timed out waiting for real-box runs-index to become fresh'));
        }, 5_000);
        const off = workspace.bus.on((event) => {
          if (event === HOSTS_CHANGED_EVENT && indexManager.getSnapshot().hosts[0]?.stale === false) {
            clearTimeout(limit);
            off();
            resolve();
          }
        });
      });
      supervisor.setState('real-box', 'connected', { localPort: remote.port });
      await loadedFresh;
      expect(indexManager.getSnapshot().hosts[0]).toMatchObject({ id: 'real-box', loaded: true, stale: false });
      expect(indexManager.getSnapshot().runs).toHaveLength(1);
      expect(remote.openSseCount()).toBe(1);

      // Verify zero credentials/Origin headers crossed to the remote host.
      for (const req of remote.receivedHeaders) {
        expect(req.headers.cookie).toBeUndefined();
        expect(req.headers.authorization).toBeUndefined();
        expect(req.headers.origin).toBeUndefined();
        expect(req.headers.host).toBe(`127.0.0.1:${remote.port}`);
      }

      // Close server -> reader must stop immediately and close its upstream SSE socket.
      await server.shutdownForRestart();
      expect(indexManager.isRunning()).toBe(false);
      expect(indexManager.activeReaderCount()).toBe(0);
      expect(supervisor.listenerCount()).toBe(0);
      await remote.waitAllSseClosed();
      expect(remote.openSseCount()).toBe(0);
    } finally {
      if (server.listening) await server.shutdownForRestart();
      await remote.close();
    }
  });

  it('omits corrupt hosts.json rows and returns a path-free warning on both routes', async () => {
    const { home, supervisor, manager } = setupIndex();
    writeFileSync(home.hosts, '{ broken', 'utf8');

    const repoRoot = makeTempDir('hsq-idx-corrupt-');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    const store = RunStore.open(projectPaths(repoRoot).write);
    stores.push(store);
    const app = createApp({
      home,
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.19.0-test',
      httpRoutes: [createHostsHttpRoute({ supervisorManager: supervisor, runsIndexManager: manager })],
    });

    const idxBody = hostsRunsIndexResponseSchema.parse(await (await apiRequest(app, '/api/v1/hosts/runs-index')).json());
    expect(idxBody.runs).toEqual([]);
    expect(idxBody.hosts).toEqual([]);
    expect(idxBody.warning).toBeDefined();
    expect(idxBody.warning).not.toContain(home.config);

    const searchBody = hostsRunsSearchResponseSchema.parse(
      await (await apiRequest(app, '/api/v1/hosts/runs-search?q=task')).json(),
    );
    expect(searchBody.runs).toEqual([]);
    expect(searchBody.unanswered).toEqual([]);
    expect(searchBody.warning).toBeDefined();
    expect(searchBody.warning).not.toContain(home.config);
  });
});
