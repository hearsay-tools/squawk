import '../../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
sealTestRunners();
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTS_CHANGED_EVENT,
  HOST_RUN_DELETED_EVENT,
  HOST_RUN_SUMMARY_EVENT,
  HOST_USAGE_EVENT,
  hostRunDeletedEventSchema,
  hostRunSummaryEventSchema,
  hostUsageEventSchema,
  hostsChangedEventSchema,
  hostsRunsIndexResponseSchema,
  hostsRunsSearchResponseSchema,
  hostsSignalsResponseSchema,
} from '@open-mercato/cezar-contract/hosts';
import { cardOpenPhaseSchema } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { Home } from '../../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import type { RunStore } from '../../runs/store.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { startServer } from '../../server/start-server.ts';
import type { RunManager } from '../../workflows/run.ts';
import { registerProject } from '../../workspace/projects.ts';
import { forwardToConnectedHost } from './gateway.ts';
import { createHostsHttpRoute } from './index.ts';
import { HOST_REGISTRY_SYNC_INTERVAL_MS } from './registry-reconciler.ts';
import { addHost, removeHost } from './registry.ts';
import {
  HOST_INDEX_BACKSTOP_MS,
  HOST_INDEX_RETRY_INITIAL_MS,
  HOST_INDEX_RETRY_MAX_MS,
  HOST_INDEX_STABLE_RESET_MS,
  HostRunsIndexManager,
} from './runs-index.ts';
import { HostIndexStore, HostStreamOverlay, SseEventParser } from './runs-index-patch.ts';
import {
  FakeReactiveSupervisor,
  MockHostTransport,
  asFingerprintSupervisor,
  createExternalReconcileFixture,
  createHostsTestApp,
  createMemorySummaryFeed,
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
const WORKER_PARENT_ID = '00000000-0000-4000-8000-000000000001';

describe('multi-host task index, search, and workspace events (hearsay-tools/squawk#4541)', () => {
  const dirs: string[] = [];
  const stores: RunStore[] = [];
  const managers: HostRunsIndexManager[] = [];
  const prevHsqRemote = process.env.HSQ_REMOTE;
  const prevCezRemote = process.env.HSQ_REMOTE;

  const makeTempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    delete process.env.HSQ_REMOTE;
  });

  afterEach(() => {
    vi.useRealTimers();
    while (managers.length > 0) managers.pop()!.stop();
    while (stores.length > 0) stores.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
    cleanStoreRoots();
    if (prevHsqRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = prevHsqRemote;
    if (prevCezRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = prevCezRemote;
  });

  const setupIndex = (options: ConstructorParameters<typeof HostRunsIndexManager>[3] = {}) => {
    const home = Home.sandbox(storeRoot());
    const supervisor = new FakeReactiveSupervisor(home);
    const workspace = createMemoryWorkspaceEvents();
    const summaryFeed = createMemorySummaryFeed();
    const transport = new MockHostTransport();
    const manager = new HostRunsIndexManager(home, supervisor, workspace.bus, {
      fetchHost: transport.fetchHost,
      summaryFeed: summaryFeed.feed,
      streamIdleTimeoutMs: 0,
      backstopMs: 0,
      ...options,
    });
    managers.push(manager);
    return { home, supervisor, workspace, summaryFeed, transport, manager };
  };

  it.each([
    { name: 'split across chunks', chunks: ['event: re', 'ady\nda', 'ta: {"a":1}\n\n'], expected: [{ event: 'ready', data: '{"a":1}' }] },
    { name: 'CRLF with empty chunk between CR and LF', chunks: ['event: ready\r', '', '\ndata: ok\r\n\r\n'], expected: [{ event: 'ready', data: 'ok' }] },
    { name: 'multi-line data', chunks: ['event: run-summary\ndata: l1\ndata: l2\n\n'], expected: [{ event: 'run-summary', data: 'l1\nl2' }] },
    { name: 'comment line ignored', chunks: [': keepalive\n\n: ping\ndata: hi\n\n'], expected: [{ event: 'message', data: 'hi' }] },
    { name: 'malformed/field-only frames ignored', chunks: ['unknown: x\nno-colon\n\nevent: orphan\n\ndata: ok\n\n'], expected: [{ event: 'message', data: 'ok' }] },
  ])('SseEventParser handles $name', ({ chunks, expected }) => {
    const parser = new SseEventParser();
    expect(chunks.flatMap((chunk) => parser.pushText(chunk))).toEqual(expected);
  });

  it('merges hosts, supports ?hostId= and eventSeq fence, hides admin fields, and keeps local routes unchanged', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, summaryFeed, transport, manager } = setupIndex();
    addHost(home, { id: 'host-a', sshAlias: 'a.internal', label: 'Host A' });
    addHost(home, { id: 'host-b', sshAlias: 'b.internal', label: 'Host B' });

    const repoRoot = join(makeTempDir('hsq-idx-local-'), 'shared-proj');
    const { app, store } = createHostsTestApp(home, repoRoot, stores, { supervisorManager: supervisor, runsIndexManager: manager }, 'shared-proj');
    await registerProject(repoRoot, 'local', home);
    const localRun = store.createRun({ title: 'Local run', workflow: 'quick-task', task: 'Local task', steps: [] });

    const remoteA = transport.registerHost(10001, makeRunsIndexSnapshot({
      generation: 'gen-a', eventSeq: 2, truncated: ['shared-proj'],
      runs: [makeRunIndexEntry('shared-proj', { id: localRun.id, title: 'From A', createdAt: '2026-12-01T02:00:00.000Z' })],
    }));
    transport.registerHost(10002, makeRunsIndexSnapshot({
      generation: 'gen-b', eventSeq: 5,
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
    const raw = await (await apiRequest(app, '/api/v1/hosts/runs-index')).json() as { hosts: Array<Record<string, unknown>> };
    const parsed = hostsRunsIndexResponseSchema.parse(raw);
    expect(parsed.generation).toBe('main-gen-1');
    expect(parsed.eventSeq).toBe(0);
    expect(parsed.runs.map((r) => [r.hostId, r.projectId, r.id, r.title])).toEqual([
      ['host-b', 'shared-proj', localRun.id, 'From B'],
      ['host-a', 'shared-proj', localRun.id, 'From A'],
      ['host-b', 'other-proj', 'run-b2', 'Earlier B'],
    ]);
    for (const host of raw.hosts) {
      for (const field of ['reason', 'sshAlias', 'port', 'installId', 'kind', 'addedAt']) {
        expect(host).not.toHaveProperty(field);
      }
    }

    // Usage tick updates cached merged runs without mutating earlier snapshot references or changing order.
    const snapBeforeUsage = manager.getSnapshot();
    remoteA.latestStream()!.send('usage', { project: 'shared-proj', usage: { [localRun.id]: { cpuPct: 22, rssBytes: 2048, procCount: 1 } } });
    await flushMicrotasks();
    const snapAfterUsage = manager.getSnapshot();
    expect(snapBeforeUsage.runs[1]?.usage).toBeUndefined();
    expect(snapAfterUsage.runs[1]?.usage).toEqual({ cpuPct: 22, rssBytes: 2048, procCount: 1 });
    expect(snapAfterUsage.runs.map((r) => [r.hostId, r.id])).toEqual(snapBeforeUsage.runs.map((r) => [r.hostId, r.id]));
    summaryFeed.clear();

    // Event applied right before and right after a ?hostId= read fences strictly with eventSeq.
    remoteA.latestStream()!.send('run-summary', {
      project: 'shared-proj', seq: 3, relationships: 'r3',
      run: makeRunSummary({ id: localRun.id, title: 'From A v2', createdAt: '2026-12-01T02:00:00.000Z' }),
    });
    await flushMicrotasks();
    const single = hostsRunsIndexResponseSchema.parse(
      await (await apiRequest(app, '/api/v1/hosts/runs-index?hostId=host-a')).json(),
    );
    expect(single.hosts.map((h) => h.id)).toEqual(['host-a']);
    expect(single.runs.map((r) => [r.hostId, r.title])).toEqual([['host-a', 'From A v2']]);
    expect(single.eventSeq).toBe(1);

    remoteA.latestStream()!.send('run-summary', {
      project: 'shared-proj', seq: 4, relationships: 'r4',
      run: makeRunSummary({ id: localRun.id, title: 'From A v3', createdAt: '2026-12-01T02:00:00.000Z' }),
    });
    await flushMicrotasks();
    expect(summaryFeed.frames.map((f) => [f.event, (f.data as { seq: number }).seq])).toEqual([
      [HOST_RUN_SUMMARY_EVENT, 1],
      [HOST_RUN_SUMMARY_EVENT, 2],
    ]);

    // Local /api/v1/workspace/runs-index stays unchanged and carries no hostId.
    const localBody = await (await apiRequest(app, '/api/v1/workspace/runs-index')).json() as { runs: Array<Record<string, unknown>> };
    expect(localBody.runs.map((r) => r.title)).toEqual(['Local run']);
    expect('hostId' in localBody.runs[0]!).toBe(false);
  });

  it('never prunes tracked hosts on transient corrupt hosts.json and recovers automatically when stream drops during corruption', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, transport, manager } = setupIndex();
    addHost(home, { id: 'h1', sshAlias: 'h1', label: 'H1' });
    addHost(home, { id: 'h2', sshAlias: 'h2', label: 'H2' });
    const r1 = transport.registerHost(10005, makeRunsIndexSnapshot({ runs: [makeRunIndexEntry('p', { id: 'r1' })] }));
    transport.registerHost(10006, makeRunsIndexSnapshot({ runs: [makeRunIndexEntry('p', { id: 'r2' })] }));

    manager.start();
    supervisor.setState('h1', 'connected', { localPort: 10005 });
    supervisor.setState('h2', 'connected', { localPort: 10006 });
    await flushMicrotasks();
    expect(manager.getSnapshot().runs).toHaveLength(2);

    const savedJson = readFileSync(home.hosts, 'utf8');
    writeFileSync(home.hosts, '{ broken', 'utf8');
    const corrupt = manager.getSnapshot();
    expect(corrupt.runs).toEqual([]);
    expect(corrupt.warning).toBeDefined();
    expect(corrupt.warning).not.toContain(home.config);
    manager.reconcile();
    expect(manager.activeReaderCount()).toBe(2);

    // Stream drops while hosts.json is corrupt: retry timer stays armed (0 requests sent while corrupt),
    // and recovers automatically once hosts.json is readable again (round 2 D1).
    const reqsBeforeDrop = r1.indexRequests.length;
    r1.latestStream()!.close();
    await flushMicrotasks();
    vi.advanceTimersByTime(HOST_INDEX_RETRY_INITIAL_MS);
    await flushMicrotasks();
    expect(r1.indexRequests).toHaveLength(reqsBeforeDrop);

    writeFileSync(home.hosts, savedJson, 'utf8');
    vi.advanceTimersByTime(HOST_INDEX_RETRY_INITIAL_MS * 2);
    await flushUntil(() => manager.getSnapshot().hosts.every((h) => h.loaded && !h.stale));
    const recovered = manager.getSnapshot();
    expect(recovered.runs.map((r) => r.id).sort()).toEqual(['r1', 'r2']);
    expect(recovered.hosts).toHaveLength(2);
    expect(recovered.hosts.every((h) => h.loaded && !h.stale)).toBe(true);
  });

  it('coalesces metadata edits without rereading tasks or relaying malformed or nested host events', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, transport, manager } = setupIndex({ coalesceMs: 50 });
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10010, makeRunsIndexSnapshot({ generation: 'g1', eventSeq: 0, runs: [] }));
    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10010 });
    await flushMicrotasks();
    workspace.clear();
    const stream = remote.latestStream()!;
    stream.send('project-updated', { id: null });
    stream.send('project-added', { project: {} });
    stream.send(HOSTS_CHANGED_EVENT, { hostIds: ['nested'], projectsChanged: true });
    await flushMicrotasks();
    vi.advanceTimersByTime(50);
    expect(workspace.events).toEqual([]);
    for (const id of ['one', 'two']) stream.send('project-updated', { id });
    await flushMicrotasks();
    vi.advanceTimersByTime(50);
    expect(workspace.events).toEqual([{ event: HOSTS_CHANGED_EVENT, data: {
      hostIds: ['box-1'], stateChanged: false, indexChanged: false, projectsChanged: true,
    } }]);
    expect(remote.indexRequests).toHaveLength(1);
  });

  it('ignores a snapshot overtaken by a push, then detects a CLI reversal even with the original digest', () => {
    const overlay = new HostStreamOverlay();
    const original = 'a'.repeat(64);
    expect(overlay.beginProjectSnapshot()(original)).toBe(false);
    const late = overlay.beginProjectSnapshot();
    overlay.recordProjectEvent({ type: 'project-updated' });
    expect(late(original)).toBe(false);
    expect(overlay.beginProjectSnapshot()(original)).toBe(true);
    expect(overlay.beginProjectSnapshot()(original)).toBe(false);
  });

  function taggedReader() {
    vi.useFakeTimers({ now: FIXED_NOW });
    const fixture = setupIndex({ coalesceMs: 0, backstopMs: HOST_INDEX_BACKSTOP_MS });
    const { home, transport, manager, supervisor } = fixture;
    addHost(home, { id: 'box', sshAlias: 'box' });
    const initial = makeRunsIndexSnapshot({ runs: [makeRunIndexEntry('proj')] });
    const remote = transport.registerHost(10010, initial);
    const headers = { etag: 'W/"v1"' };
    remote.setSnapshotHandler(() => Response.json(initial, { headers }));
    manager.start();
    supervisor.setState('box', 'connected', { localPort: 10010 });
    const tick = async () => {
      vi.advanceTimersByTime(HOST_INDEX_BACKSTOP_MS);
      await flushMicrotasks();
    };
    const validators = () => remote.indexRequests.map((req) => req.headers?.['if-none-match']);
    return { ...fixture, remote, headers, tick, validators };
  }

  it('revalidates quiet snapshots, installs silent changes and stops validating untagged peers', async () => {
    const { remote, headers, workspace, manager, tick, validators } = taggedReader();
    await flushMicrotasks();
    workspace.clear();
    const previous = manager.getSnapshot();
    remote.setSnapshotHandler(() => new Response(null, { status: 304, headers }));
    await tick();
    expect(manager.getSnapshot()).toEqual(previous);
    expect(workspace.events).toEqual([]);
    remote.setSnapshotHandler(() => Response.json(makeRunsIndexSnapshot()));
    await tick();
    await tick();
    expect(validators()).toEqual([undefined, headers.etag, headers.etag, undefined]);
    expect(manager.getSnapshot().runs).toEqual([]);
    remote.setSnapshotHandler(() => new Response(null, { status: 304, headers }));
    await tick();
    expect(manager.getSnapshot().hosts[0]?.stale).toBe(true);
  });

  it('retries a raced 304 without a validator and reconciles a sequence gap and generation change', async () => {
    const { remote, headers, manager, tick, validators } = taggedReader();
    await flushMicrotasks();
    let resolve!: (response: Response) => void;
    remote.setSnapshotHandler(() => new Promise<Response>((done) => { resolve = done; }));
    await tick();
    const stream = remote.latestStream()!;
    stream.send('run-deleted', { project: 'proj', seq: 3, id: 'run-1' });
    await flushMicrotasks();
    expect(manager.getSnapshot().runs).toEqual([]);
    const recovered = makeRunsIndexSnapshot({ eventSeq: 3, runs: [makeRunIndexEntry('proj', { id: 'missed' })] });
    remote.setSnapshotHandler(() => Response.json(recovered, { headers: { etag: '"v2"' } }));
    resolve(new Response(null, { status: 304, headers }));
    await flushMicrotasks();
    expect(validators()).toEqual([undefined, headers.etag, undefined]);
    expect(manager.getSnapshot().runs[0]?.id).toBe('missed');
    expect(manager.pendingOverlayCount('box')).toBe(0);
    await tick();
    remote.setSnapshotHandler(() => Response.json(makeRunsIndexSnapshot({ generation: 'new' })));
    stream.send('ready', { generation: 'new', seq: 0 });
    await flushMicrotasks();
    expect(validators().at(-1)).toBeUndefined();
    expect(manager.getSnapshot().runs).toEqual([]);
  });

  it('never sends a snapshot validator across reconnects or host replacements', async () => {
    const { home, supervisor, manager, validators } = taggedReader();
    await flushMicrotasks();
    supervisor.setState('box', 'unreachable');
    supervisor.setState('box', 'connected', { localPort: 10010 });
    await flushMicrotasks();
    removeHost(home, 'box');
    supervisor.trackEntry(addHost(home, { id: 'box', sshAlias: 'other' }));
    manager.reconcile();
    await flushMicrotasks();
    expect(validators()).toEqual([undefined, undefined, undefined]);
    expect(manager.getSnapshot().hosts[0]?.stale).toBe(false);
  });

  it('uses the existing backstop to detect out-of-process project changes without task changes', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, transport, manager } = setupIndex({ coalesceMs: 0, backstopMs: HOST_INDEX_BACKSTOP_MS });
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const initial = { ...makeRunsIndexSnapshot(), projectsDigest: 'a'.repeat(64) };
    const remote = transport.registerHost(10010, initial);
    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10010 });
    await flushMicrotasks();
    workspace.clear();
    remote.setSnapshot({ ...initial, projectsDigest: 'b'.repeat(64) });
    for (let i = 0; i < 2; i++) {
      vi.advanceTimersByTime(HOST_INDEX_BACKSTOP_MS);
      await flushMicrotasks();
    }
    expect(remote.indexRequests).toHaveLength(3);
    expect(workspace.events).toEqual([{ event: HOSTS_CHANGED_EVENT, data: {
      hostIds: ['box-1'], stateChanged: false, indexChanged: false, projectsChanged: true,
    } }]);
  });

  it('marks stale on disconnect, recovers on reconnect, and drops rows on main-server restart', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, transport, manager } = setupIndex();
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10010, makeRunsIndexSnapshot({
      generation: 'g1', eventSeq: 1, runs: [makeRunIndexEntry('proj', { id: 'r1', title: 'Initial' })],
    }));

    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10010 });
    await flushMicrotasks();
    workspace.clear();

    supervisor.setState('box-1', 'unreachable', { reason: 'ssh exited' });
    expect(manager.getSnapshot().hosts[0]).toMatchObject({ id: 'box-1', state: 'unreachable', stale: true, loaded: true });
    expect(manager.getSnapshot().runs.map((r) => r.id)).toEqual(['r1']);
    expect(hostsChangedEventSchema.parse(workspace.events[0]!.data)).toEqual({
      hostIds: ['box-1'], stateChanged: true, indexChanged: true,
    });

    remote.setSnapshot(makeRunsIndexSnapshot({
      generation: 'g1', eventSeq: 2, runs: [makeRunIndexEntry('proj', { id: 'r1', title: 'Recovered', status: RUN_STATUS.done })],
    }));
    supervisor.setState('box-1', 'connected', { localPort: 10010 });
    await flushMicrotasks();
    expect(manager.getSnapshot().runs[0]?.title).toBe('Recovered');
    expect(manager.getSnapshot().hosts[0]?.stale).toBe(false);

    manager.stop();
    const restartedSup = new FakeReactiveSupervisor(home);
    restartedSup.setState('box-1', 'unreachable', { silent: true });
    const restarted = new HostRunsIndexManager(home, restartedSup, workspace.bus, { fetchHost: transport.fetchHost, streamIdleTimeoutMs: 0, backstopMs: 0 });
    managers.push(restarted);
    restarted.start();
    expect(restarted.getSnapshot().runs).toEqual([]);
    expect(restarted.getSnapshot().hosts[0]).toMatchObject({ id: 'box-1', state: 'unreachable', stale: true, loaded: false });
  });

  it('grows and caps retry backoff on unstable streams, resets only after stableResetMs, and skips removed hosts on retry', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, transport, manager } = setupIndex();
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10015, makeRunsIndexSnapshot({ generation: 'g1', eventSeq: 1 }));

    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10015 });
    const expectFreshSnapshot = async (requests: number) => {
      await flushUntil(() => manager.getSnapshot().hosts[0]?.stale === false);
      expect(remote.indexRequests).toHaveLength(requests);
      expect(manager.getSnapshot().hosts[0]).toMatchObject({ loaded: true, stale: false });
    };
    await expectFreshSnapshot(1);

    const expectRetryAfter = async (delayMs: number) => {
      const before = remote.indexRequests.length;
      remote.latestStream()!.close();
      await flushMicrotasks();
      expect(manager.getSnapshot().hosts[0]?.stale).toBe(true);
      vi.advanceTimersByTime(delayMs - 1);
      await flushMicrotasks();
      expect(remote.indexRequests).toHaveLength(before);
      vi.advanceTimersByTime(1);
      await expectFreshSnapshot(before + 1);
    };

    // Immediate drops grow the delay up to the cap. A full stable interval resets it.
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, HOST_INDEX_RETRY_MAX_MS]) {
      await expectRetryAfter(delay);
    }
    vi.advanceTimersByTime(HOST_INDEX_STABLE_RESET_MS - 1);
    await expectRetryAfter(HOST_INDEX_RETRY_MAX_MS);
    vi.advanceTimersByTime(HOST_INDEX_STABLE_RESET_MS);
    await expectRetryAfter(1_000);

    // Host removed on disk by another process while retry timer is pending -> zero requests sent.
    const countBeforeRemove = remote.indexRequests.length;
    const streamsBeforeRemove = remote.streams.length;
    remote.latestStream()!.close();
    await flushMicrotasks();
    removeHost(home, 'box-1');
    vi.advanceTimersByTime(HOST_INDEX_RETRY_MAX_MS * 2);
    await flushMicrotasks();
    expect(remote.indexRequests).toHaveLength(countBeforeRemove);
    expect(remote.streams).toHaveLength(streamsBeforeRemove);
  });

  it('streams deltas, gates stale seq, retains usage across refresh, prunes overlay/workers, replays pre-snapshot events, and runs backstop', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, summaryFeed, transport, manager } = setupIndex({
      coalesceMs: 0,
      backstopMs: HOST_INDEX_BACKSTOP_MS,
    });
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10020, makeRunsIndexSnapshot({
      generation: 'gen-1', eventSeq: 5,
      runs: [makeRunIndexEntry('proj', { id: 'r1', title: 'V5', createdAt: '2026-12-01T01:00:00.000Z' })],
    }));

    // Hold first snapshot so an event arrives before snapshot resolves (overlay replay) + needsRefresh keeps stale true.
    let resolveFirst!: (res: Response) => void;
    let firstSnapCalls = 0;
    remote.setSnapshotHandler(() => {
      firstSnapCalls += 1;
      if (firstSnapCalls === 1) return new Promise<Response>((r) => { resolveFirst = r; });
      return Response.json(makeRunsIndexSnapshot({
        generation: 'gen-1', eventSeq: 8,
        runs: [makeRunIndexEntry('proj', { id: 'r1', title: 'V8', createdAt: '2026-12-01T01:00:00.000Z' })],
      }));
    });

    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10020 });
    await flushMicrotasks();
    const stream = remote.latestStream()!;
    stream.send('run-summary', { project: 'proj', seq: 6, relationships: 'r6', run: makeRunSummary({ id: 'r1', title: 'Overlay6' }) });
    await flushMicrotasks();
    // Snapshot predates floor (eventSeq 4 < floor 5) -> needsRefresh: true must keep stale: true until follow-up.
    workspace.clear();
    resolveFirst(Response.json(makeRunsIndexSnapshot({ generation: 'gen-1', eventSeq: 4, runs: [] })));
    await flushUntil(() => firstSnapCalls === 2 && manager.getSnapshot().hosts[0]?.stale === false);
    expect(firstSnapCalls).toBe(2);
    expect(manager.getSnapshot().hosts[0]?.stale).toBe(false);
    expect(manager.getSnapshot().runs[0]?.title).toBe('V8');
    expect(manager.pendingOverlayCount('box-1')).toBe(0);

    // Older SSE frames (seq 7, 8 <= store.eventSeq=8, contiguous with lastSeq=6) must be ignored (B1).
    remote.setSnapshotHandler(() => Response.json(makeRunsIndexSnapshot({
      generation: 'gen-1', eventSeq: 8,
      runs: [makeRunIndexEntry('proj', { id: 'r1', title: 'V8', createdAt: '2026-12-01T01:00:00.000Z' })],
    })));
    summaryFeed.clear();
    workspace.clear();
    stream.send('run-summary', { project: 'proj', seq: 7, relationships: 'r7', run: makeRunSummary({ id: 'r1', title: 'Stale7' }) });
    stream.send('run-summary', { project: 'proj', seq: 8, relationships: 'r8', run: makeRunSummary({ id: 'r1', title: 'Stale8' }) });
    stream.send('run-summary', { project: 'proj', seq: 9, relationships: 'r9', run: makeRunSummary({ id: 'r1', title: 'Live9' }) });
    stream.send('run-summary', { project: 'proj', seq: 10, relationships: 'w1', run: makeRunSummary({ id: 'w1', delegation: { role: 'worker', parentRunId: WORKER_PARENT_ID } }) });
    stream.send('usage', { project: 'proj', usage: { r1: { cpuPct: 12, rssBytes: 4096, procCount: 1 } } });
    stream.send('run-deleted', { project: 'proj', seq: 11, id: 'r1' });
    await flushMicrotasks();

    expect(manager.getSnapshot().runs).toEqual([]);
    expect(manager.pendingOverlayCount('box-1')).toBe(0);
    // Single-row/usage deltas stream via summaryFeed only, never emitting hosts-changed.
    expect(workspace.events).toEqual([]);
    expect(summaryFeed.frames.map((f) => f.event)).toEqual([HOST_RUN_SUMMARY_EVENT, HOST_USAGE_EVENT, HOST_RUN_DELETED_EVENT]);
    expect(hostRunSummaryEventSchema.parse(summaryFeed.frames[0]!.data)).toMatchObject({ hostId: 'box-1', seq: 1, run: { title: 'Live9' } });
    expect(hostUsageEventSchema.parse(summaryFeed.frames[1]!.data)).toMatchObject({ hostId: 'box-1', project: 'proj' });
    expect(hostRunDeletedEventSchema.parse(summaryFeed.frames[2]!.data)).toMatchObject({ hostId: 'box-1', seq: 2, id: 'r1' });

    // Usage cleared during in-flight refresh overrides stale snapshot usage (B2),
    // and a project removed + re-registered during a fetch schedules a follow-up fetch restoring its rows.
    let releaseRefresh!: (res: Response) => void;
    remote.setSnapshotHandler(() => new Promise<Response>((r) => { releaseRefresh = r; }));
    stream.send('project-added', { project: { id: 'proj' } });
    await flushMicrotasks();
    stream.send('usage', { project: 'proj', usage: {} });
    await flushMicrotasks();
    releaseRefresh(Response.json(makeRunsIndexSnapshot({
      generation: 'gen-1', eventSeq: 14,
      runs: [makeRunIndexEntry('proj', { id: 'r2', usage: { cpuPct: 50, rssBytes: 100, procCount: 1 } })],
    })));
    await flushUntil(() => manager.getSnapshot().runs[0]?.id === 'r2');
    expect(manager.getSnapshot().runs[0]?.id).toBe('r2');
    expect(manager.getSnapshot().runs[0]!.usage).toBeUndefined();

    let refreshCalls = 0;
    remote.setSnapshotHandler(() => {
      refreshCalls += 1;
      if (refreshCalls === 1) return new Promise<Response>((r) => { releaseRefresh = r; });
      return Response.json(makeRunsIndexSnapshot({
        generation: 'gen-1', eventSeq: 15,
        runs: [makeRunIndexEntry('proj', { id: 'r2', title: 'Restored' })],
      }));
    });
    stream.send('project-added', { project: { id: 'proj' } });
    await flushMicrotasks();
    stream.send('project-removed', { id: 'proj' });
    await flushMicrotasks();
    releaseRefresh(Response.json(makeRunsIndexSnapshot({
      generation: 'gen-1', eventSeq: 14, runs: [makeRunIndexEntry('proj', { id: 'r2', title: 'Stale' })],
    })));
    await flushUntil(() => refreshCalls === 2 && manager.getSnapshot().runs[0]?.title === 'Restored');
    expect(refreshCalls).toBe(2);
    expect(manager.getSnapshot().runs).toMatchObject([{ id: 'r2', title: 'Restored' }]);

    // Archived window-edge tie requests refresh; SseEventParser enforces UTF-8 wire-byte cap (incl. delimiters & split CRLF) and preserves CR-only delivery.
    const edgeStore = new HostIndexStore('h1');
    edgeStore.replaceFromSnapshot(makeRunsIndexSnapshot({
      truncated: ['p'], perProjectLimit: 1,
      runs: [makeRunIndexEntry('p', { id: 'e1', archived: true, createdAt: '2026-12-01T01:00:00.000Z' })],
    }));
    expect(edgeStore.applyChange({
      type: 'run', project: 'p', seq: 2,
      run: makeRunSummary({ id: 'e2', archived: true, createdAt: '2026-12-01T01:00:00.000Z' }),
    })).toEqual({ changed: false, reconcile: true });
    for (const row of [
      { cap: 12, chunks: ['data: ééé\r\n'], throws: true },
      { cap: 9, chunks: ['data:x\r\n\r'], throws: true },
      { cap: 10, chunks: ['data:x\r\n\r', '\n', 'data:y\r\n\r\n'], perChunk: [['x'], [], ['y']] },
      { cap: 10, chunks: ['data:x\r\n\r', 'data:y\r\r'], perChunk: [['x'], ['y']] },
      { cap: 9, chunks: ['data:x\r\n\rdata:y'], perChunk: [['x']] },
    ]) {
      const parser = new SseEventParser(row.cap);
      if (row.throws) expect(() => row.chunks.forEach((c) => { parser.pushText(c); })).toThrow(/byte limit/);
      else expect(row.chunks.map((c) => parser.pushText(c).map((e) => e.data))).toEqual(row.perChunk);
    }

    // Feed gap & changed generation trigger full snapshot refresh; 60 s backstop catches foreign-process runs.
    remote.setSnapshotHandler(() => Response.json(makeRunsIndexSnapshot({
      generation: 'gen-1', eventSeq: 20, runs: [makeRunIndexEntry('proj', { id: 'r-gap', title: 'Snapshot' })],
    })));
    stream.send('run-summary', { project: 'proj', seq: 20, relationships: 'r20', run: makeRunSummary({ id: 'r-gap', title: 'Stream' }) });
    await flushUntil(() => manager.getSnapshot().runs[0]?.title === 'Snapshot');
    expect(manager.getSnapshot().runs).toMatchObject([{ id: 'r-gap', title: 'Snapshot' }]);

    remote.setSnapshotHandler(() => Response.json(makeRunsIndexSnapshot({
      generation: 'gen-2', eventSeq: 0, runs: [makeRunIndexEntry('proj', { id: 'r-gen2' })],
    })));
    stream.send('ready', { generation: 'gen-2', seq: 0 });
    await flushUntil(() => manager.getSnapshot().runs[0]?.id === 'r-gen2');
    expect(manager.getSnapshot().runs).toMatchObject([{ id: 'r-gen2' }]);

    // No-op backstop emits nothing; backstop with new foreign-process row updates index and emits hosts-changed.
    workspace.clear();
    vi.advanceTimersByTime(HOST_INDEX_BACKSTOP_MS);
    await flushMicrotasks();
    expect(workspace.events).toEqual([]);
    remote.setSnapshotHandler(() => Response.json(makeRunsIndexSnapshot({
      generation: 'gen-2', eventSeq: 0, runs: [makeRunIndexEntry('proj', { id: 'r-foreign' })],
    })));
    vi.advanceTimersByTime(HOST_INDEX_BACKSTOP_MS);
    await flushUntil(() => manager.getSnapshot().runs[0]?.id === 'r-foreign');
    expect(manager.getSnapshot().runs).toMatchObject([{ id: 'r-foreign' }]);
    expect(workspace.events.some((e) => e.event === HOSTS_CHANGED_EVENT)).toBe(true);
  });

  it.each([
    { name: 'stream ready deadline', kind: 'ready' as const, opts: { streamReadyTimeoutMs: 500, streamIdleTimeoutMs: 0 }, advanceMs: 500 },
    { name: 'stream idle deadline', kind: 'idle' as const, opts: { streamReadyTimeoutMs: 500, streamIdleTimeoutMs: 800 }, advanceMs: 800 },
    { name: 'snapshot deadline', kind: 'snapshot' as const, opts: { snapshotTimeoutMs: 600 }, advanceMs: 600 },
  ])('enforces $name with fake timers', async ({ kind, opts, advanceMs }) => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, transport, manager } = setupIndex(opts);
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10025);
    if (kind === 'ready') remote.setStreamHandler(() => undefined);
    if (kind === 'snapshot') remote.setSnapshotHandler((sig) => hangingUntilAbort(sig));
    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10025 });
    await flushMicrotasks();
    expect(remote.latestStream()!.aborted).toBe(false);
    vi.advanceTimersByTime(advanceMs);
    await flushMicrotasks();
    expect(remote.latestStream()!.aborted).toBe(true);
    expect(manager.getSnapshot().hosts[0]?.stale).toBe(true);
  });

  it.each([
    { name: 'malformed JSON', body: '{bad-json', maxBytes: 1024 },
    { name: 'oversized body', body: JSON.stringify(makeRunsIndexSnapshot({ runs: [makeRunIndexEntry('p', { title: 'x'.repeat(200) })] })), maxBytes: 64 },
    { name: 'schema-invalid payload', body: JSON.stringify({ runs: 'nope', generation: 'g1', eventSeq: 0 }), maxBytes: 4096 },
  ])('rejects $name snapshot and never marks host loaded', async ({ body, maxBytes }) => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, transport, manager } = setupIndex({ maxSnapshotBytes: maxBytes });
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10026);
    remote.setSnapshotHandler(() => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } }));
    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10026 });
    await flushMicrotasks();
    expect(manager.getSnapshot().hosts[0]).toMatchObject({ loaded: false, stale: true });
    expect(manager.getSnapshot().runs).toEqual([]);
  });

  it('aborts in-flight snapshot on host removal and serves GET/DELETE for legacy saved host id runs-index', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, transport, manager } = setupIndex();
    addHost(home, { id: 'box-1', sshAlias: 'box1', label: 'Box 1' });
    const remote = transport.registerHost(10030);
    let capturedSignal: AbortSignal | undefined;
    remote.setSnapshotHandler((signal) => { capturedSignal = signal; return hangingUntilAbort(signal); });
    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 10030 });
    await flushMicrotasks();
    removeHost(home, 'box-1');
    manager.reconcile();
    await flushMicrotasks();
    expect(capturedSignal?.aborted).toBe(true);
    expect(manager.activeReaderCount()).toBe(0);

    // Legacy hosts.json entry with reserved id `runs-index` (fresh home): GET hits index route, DELETE removes the host.
    const legacyHome = Home.sandbox(storeRoot());
    writeFileSync(legacyHome.hosts, JSON.stringify({
      hosts: [{ id: 'runs-index', kind: 'ssh', sshAlias: 'legacy-ri', label: 'Legacy RI', addedAt: '2026-12-01T00:00:00.000Z' }],
    }), 'utf8');
    const { app } = createHostsTestApp(legacyHome, makeTempDir('hsq-legacy-ri-'), stores, { supervisorManager: supervisor });
    const idx = hostsRunsIndexResponseSchema.parse(await (await apiRequest(app, '/api/v1/hosts/runs-index')).json());
    expect(idx.hosts.map((h) => h.id)).toEqual(['runs-index']);
    const delRes = await apiRequest(app, '/api/v1/hosts/runs-index', { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ removed: true, id: 'runs-index' });
  });

  it('fans out search, forwards query, checks fingerprint & mid-search removal, and enforces body deadline on real transport', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const home = Home.sandbox(storeRoot());
    const transport = new MockHostTransport();
    const fast = addHost(home, { id: 'fast', sshAlias: 'fast', label: 'Fast' });
    const swapped = addHost(home, { id: 'swapped', sshAlias: 'old-box', label: 'Swapped' });
    const removedMid = addHost(home, { id: 'mid-del', sshAlias: 'mid', label: 'Mid' });
    const slow = addHost(home, { id: 'slow', sshAlias: 'slow', label: 'Slow' });
    const broken = addHost(home, { id: 'broken', sshAlias: 'broken', label: 'Broken' });
    const offline = addHost(home, { id: 'offline', sshAlias: 'offline', label: 'Offline' });
    const supervisor = asFingerprintSupervisor(new FakeReactiveSupervisor(), [fast, swapped, removedMid, slow, broken, offline]);
    // Replace `swapped` on disk with a different machine while supervisor still tracks the old fingerprint.
    removeHost(home, 'swapped');
    addHost(home, { id: 'swapped', sshAlias: 'new-machine', label: 'Swapped New' });

    supervisor.setState('fast', 'connected', { localPort: 20001, silent: true });
    supervisor.setState('swapped', 'connected', { localPort: 20002, silent: true });
    supervisor.setState('mid-del', 'connected', { localPort: 20003, silent: true });
    supervisor.setState('slow', 'connected', { localPort: 20004, silent: true });
    supervisor.setState('broken', 'connected', { localPort: 20005, silent: true });
    supervisor.setState('offline', 'paused', { reason: 'paused', silent: true });

    const fastHost = transport.registerHost(20001);
    fastHost.setSearchHandler(() => Response.json({ runs: [makeRunIndexEntry('p1', { id: 'r1', title: 'Hit' })], truncated: ['p1'] }));
    const swappedHost = transport.registerHost(20002);
    const midHost = transport.registerHost(20003);
    midHost.setSearchHandler(() => { removeHost(home, 'mid-del'); return Response.json({ runs: [makeRunIndexEntry('p1', { id: 'gone' })], truncated: [] }); });
    const slowHost = transport.registerHost(20004);
    slowHost.setSearchHandler((_p, sig) => hangingUntilAbort(sig));
    const brokenHost = transport.registerHost(20005);
    brokenHost.setSearchHandler(() => Response.json({ error: 'boom' }, { status: 500 }));

    process.env.HSQ_REMOTE = '1'; // non-settingsAdmin hosted session reading /hosts/runs-search
    const { app } = createHostsTestApp(home, makeTempDir('hsq-search-'), stores, {
      supervisorManager: supervisor,
      hostSearchTimeoutMs: HOST_RUNS_SEARCH_TIMEOUT_MS,
      hostSearchFetch: transport.fetchHost,
    });
    const pending = apiRequest(app, '/api/v1/hosts/runs-search?q=login+bug&limit=25');
    await flushMicrotasks();
    vi.advanceTimersByTime(HOST_RUNS_SEARCH_TIMEOUT_MS);
    const body = hostsRunsSearchResponseSchema.parse(await (await pending).json());

    expect(fastHost.searchRequests[0]?.path).toBe('/api/v1/workspace/runs-search?q=login+bug&limit=25');
    expect(swappedHost.searchRequests).toEqual([]);
    expect(supervisor.ensureCalls).toEqual([]);
    expect(body.runs.map((r) => [r.hostId, r.id])).toEqual([['fast', 'r1']]);
    expect(body.unanswered).toEqual([
      { hostId: 'slow', label: 'Slow', state: 'connected', reason: 'deadline' },
      { hostId: 'broken', label: 'Broken', state: 'connected', reason: 'error' },
      { hostId: 'offline', label: 'Offline', state: 'paused', reason: 'not-connected' },
      { hostId: 'swapped', label: 'Swapped New', state: 'unreachable', reason: 'not-connected' },
    ]);

    // Real transport body-read deadline (forwardToConnectedHost resolves 200 then stalls mid-body).
    vi.useRealTimers();
    const stallRemote = await startTrackedRemoteHttpServer(makeRunsIndexSnapshot(), { stallSearchBody: true });
    try {
      const realHome = Home.sandbox(storeRoot());
      const stallEntry = addHost(realHome, { id: 'stall', sshAlias: 'stall', label: 'Stall' });
      const realSup = asFingerprintSupervisor(new FakeReactiveSupervisor(), [stallEntry]);
      realSup.setState('stall', 'connected', { localPort: stallRemote.port, silent: true });
      let headersArrivedBeforeAbort = false;
      const res = await searchConnectedHosts({ q: 'needle' }, {
        home: realHome, supervisorManager: realSup, requestSignal: new AbortController().signal, timeoutMs: 250,
        fetchHost: async (port, path, opts) => {
          const response = await forwardToConnectedHost(port, path, opts);
          headersArrivedBeforeAbort = response.status === 200 && !opts.signal?.aborted;
          return response;
        },
      });
      expect(headersArrivedBeforeAbort).toBe(true);
      expect(res.unanswered).toEqual([{ hostId: 'stall', label: 'Stall', state: 'connected', reason: 'deadline' }]);
    } finally {
      await stallRemote.close();
    }
  });

  it('preserves zero-host behavior and tears down sockets/headers cleanly on server.close()', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const { home, supervisor, workspace, summaryFeed, manager } = setupIndex();
    manager.start();
    const { app } = createHostsTestApp(home, makeTempDir('hsq-empty-'), stores, { supervisorManager: supervisor, runsIndexManager: manager });
    expect(hostsRunsIndexResponseSchema.parse(await (await apiRequest(app, '/api/v1/hosts/runs-index')).json())).toMatchObject({ runs: [], hosts: [], eventSeq: 0 });
    expect(hostsRunsSearchResponseSchema.parse(await (await apiRequest(app, '/api/v1/hosts/runs-search?q=login')).json())).toEqual({ runs: [], truncated: [], unanswered: [] });
    expect(manager.activeReaderCount()).toBe(0);
    expect(workspace.events).toEqual([]);
    expect(summaryFeed.frames).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // External CLI host add (zero HTTP calls) creates supervisor, starts index reader, and emits hosts-changed within bound.
    const ext = createExternalReconcileFixture(Home.sandbox(storeRoot()));
    managers.push(ext.manager);
    ext.reconciler.captureSignature();
    ext.manager.start();
    ext.reconciler.start();
    vi.advanceTimersByTime(HOST_REGISTRY_SYNC_INTERVAL_MS);
    expect([ext.workspace.events, ext.manager.activeReaderCount()]).toEqual([[], 0]);
    ext.addExternalHost('cli-box', 'cli.lan');
    vi.advanceTimersByTime(HOST_REGISTRY_SYNC_INTERVAL_MS);
    await flushUntil(() => ext.manager.getSnapshot().runs[0]?.id === 'cli-run-1');
    expect(ext.manager.getSnapshot().runs).toMatchObject([{ hostId: 'cli-box', id: 'cli-run-1' }]);
    expect([ext.reconciledHostIds, ext.manager.activeReaderCount(), ext.workspace.events.some((e) => e.event === HOSTS_CHANGED_EVENT)]).toEqual([['cli-box'], 1, true]);
    ext.reconciler.stop();

    // Startup window: write landing between initial reads and reconciler.start() triggers immediate sync (zero timer advance).
    const bootExt = createExternalReconcileFixture(Home.sandbox(storeRoot()));
    managers.push(bootExt.manager);
    bootExt.reconciler.captureSignature();
    bootExt.manager.start();
    bootExt.addExternalHost('startup-box', 'startup.lan');
    bootExt.reconciler.start();
    await flushUntil(() => bootExt.manager.getSnapshot().runs[0]?.id === 'cli-run-1');
    expect(bootExt.manager.getSnapshot().runs).toMatchObject([{ hostId: 'startup-box', id: 'cli-run-1' }]);
    expect([bootExt.reconciledHostIds, bootExt.manager.activeReaderCount()]).toEqual([['startup-box'], 1]);
    bootExt.reconciler.stop();

    vi.useRealTimers();
    const closeHome = Home.sandbox(storeRoot());
    const closeRepo = makeTempDir('hsq-close-');
    addHost(closeHome, { id: 'real-box', sshAlias: 'real-box', label: 'Real Box' });
    const remote = await startTrackedRemoteHttpServer(makeRunsIndexSnapshot({ runs: [makeRunIndexEntry('p1', { id: 'r1' })] }));
    const closeSup = new FakeReactiveSupervisor(closeHome);
    const closeBus = createMemoryWorkspaceEvents();
    const closeMgr = new HostRunsIndexManager(closeHome, closeSup, closeBus.bus);
    managers.push(closeMgr);
    const { store: closeStore } = createHostsTestApp(closeHome, closeRepo, stores, {});
    const server = startServer({
      home: closeHome, repoRoot: closeRepo, store: closeStore, manager: {} as RunManager, version: '0.19.0-test',
      httpRoutes: [createHostsHttpRoute({ supervisorManager: closeSup, runsIndexManager: closeMgr })],
      serverHooks: [{ id: 'hosts-close', onServerStart: () => { closeMgr.start(); }, onServerStop: () => { closeMgr.stop(); } }],
      detectEnvironment: async () => [],
    }, 0);
    try {
      if (!server.listening) await new Promise<void>((r) => server.once('listening', r));
      const loadedFresh = new Promise<void>((resolve, reject) => {
        // bound: loopback HTTP snapshot completes well within 5 s.
        const limit = setTimeout(() => { off(); reject(new Error('Timed out waiting for fresh index')); }, 5_000);
        const off = closeBus.bus.on((ev) => {
          if (ev === HOSTS_CHANGED_EVENT && closeMgr.getSnapshot().hosts[0]?.stale === false) { clearTimeout(limit); off(); resolve(); }
        });
      });
      closeSup.setState('real-box', 'connected', { localPort: remote.port });
      await loadedFresh;
      for (const req of remote.receivedHeaders) {
        expect(req.headers.cookie).toBeUndefined();
        expect(req.headers.authorization).toBeUndefined();
        expect(req.headers.origin).toBeUndefined();
        expect(req.headers.host).toBe(`127.0.0.1:${remote.port}`);
      }
      await server.shutdownForRestart();
      expect(closeMgr.isRunning()).toBe(false);
      expect(closeMgr.activeReaderCount()).toBe(0);
      expect(closeSup.listenerCount()).toBe(0);
      await remote.waitAllSseClosed();
      expect(remote.openSseCount()).toBe(0);
    } finally {
      if (server.listening) await server.shutdownForRestart();
      await remote.close();
    }
  });

  it('carries the longest wait and the oldest unread failure of each project, and neither for an older host', () => {
    const store = new HostIndexStore('box-1');
    const row = (id: string, over: Parameters<typeof makeRunIndexEntry>[1]) => makeRunIndexEntry('p1', { id, ...over });
    const permission = { status: RUN_STATUS.waiting, hasPendingPermission: true } as const;
    store.replaceFromSnapshot(makeRunsIndexSnapshot({ runs: [
      row('w1', { ...permission, permissionSince: '2026-11-30T09:00:00.000Z' }),
      row('w2', { status: RUN_STATUS.review, finishedAt: '2026-11-30T10:00:00.000Z' }),
      row('f1', { status: RUN_STATUS.failed, finishedAt: '2026-11-30T08:00:00.000Z' }),
      makeRunIndexEntry('older', { id: 'o1', ...permission }),
    ] }));
    expect(store.getProjectSignals()).toEqual({
      p1: { needsYou: 2, needsYouSince: '2026-11-30T09:00:00.000Z', failedUnread: 1, failedUnreadSince: '2026-11-30T08:00:00.000Z', inMotion: 0, finishedUnread: 0 },
      older: { needsYou: 1, failedUnread: 0, inMotion: 0, finishedUnread: 0 },
    });
    store.applyChange({ type: 'run', project: 'p1', seq: 2, run: row('w1', { status: RUN_STATUS.running }) });
    store.applyChange({ type: 'deleted', project: 'p1', seq: 3, id: 'f1' });
    expect(store.getProjectSignals().p1).toEqual({ needsYou: 1, needsYouSince: '2026-11-30T10:00:00.000Z', failedUnread: 0, inMotion: 1, finishedUnread: 0 });
  });

  it('tracks incremental project signals in HostIndexStore and serves GET /api/v1/hosts/signals', async () => {
    vi.useFakeTimers({ now: FIXED_NOW });
    const store = new HostIndexStore('box-1');
    store.replaceFromSnapshot(makeRunsIndexSnapshot({
      runs: [
        makeRunIndexEntry('p1', { id: 'r1', status: RUN_STATUS.running }),
        makeRunIndexEntry('p1', { id: 'r2', status: RUN_STATUS.waiting }),
        makeRunIndexEntry('p2', { id: 'r3', status: RUN_STATUS.done, finishedAt: '2026-11-30T11:00:00.000Z' }),
      ],
    }));
    expect(store.getProjectSignals()).toEqual({
      p1: { needsYou: 1, failedUnread: 0, inMotion: 1, finishedUnread: 0 },
      p2: { needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 1 },
    });

    // Usage ticks do not alter signal counts.
    store.applyUsage('p1', { r1: { cpuPct: 50, rssBytes: 1024, procCount: 1 } });
    expect(store.getProjectSignals().p1).toEqual({ needsYou: 1, failedUnread: 0, inMotion: 1, finishedUnread: 0 });

    expect(store.inFlight).toBe(1);
    // Transitioning r1 running -> failed (unread) updates counts in place.
    store.applyChange({
      type: 'run',
      project: 'p1',
      seq: 2,
      run: makeRunIndexEntry('p1', { id: 'r1', status: RUN_STATUS.failed, finishedAt: '2026-11-30T12:05:00.000Z' }),
    });
    expect(store.getProjectSignals().p1).toEqual({ needsYou: 1, failedUnread: 1, failedUnreadSince: '2026-11-30T12:05:00.000Z', inMotion: 0, finishedUnread: 0 });

    expect(store.inFlight).toBe(0);
    // Deleting r2 and dropping p2 removes zero-count projects cleanly.
    store.applyChange({ type: 'deleted', project: 'p1', seq: 3, id: 'r2' });
    store.dropProject('p2');
    expect(store.getProjectSignals()).toEqual({
      p1: { needsYou: 0, failedUnread: 1, failedUnreadSince: '2026-11-30T12:05:00.000Z', inMotion: 0, finishedUnread: 0 },
    });

    // Manager + GET /api/v1/hosts/signals: connected/fresh host reports known=true + counts; stale/disconnected reports known=false + {}.
    const { home, supervisor, transport, manager } = setupIndex();
    addHost(home, { id: 'box-1', sshAlias: 'box-1', label: 'Box 1' });
    addHost(home, { id: 'box-2', sshAlias: 'box-2', label: 'Box 2' });
    transport.registerHost(40001, makeRunsIndexSnapshot({
      runs: [makeRunIndexEntry('api', { id: 'r1', status: RUN_STATUS.waiting }), makeRunIndexEntry('api', { id: 'r2', status: RUN_STATUS.running, openCards: [{
        id: WORKER_PARENT_ID, title: 'Check', kind: 'manual', blocking: false, phase: cardOpenPhaseSchema.enum.open, authority: 'supervisor', notify: 'while-open',
      }] })],
    }));
    manager.start();
    supervisor.setState('box-1', 'connected', { localPort: 40001 });
    await flushUntil(() => manager.getSnapshot().hosts[0]?.stale === false);

    const { app } = createHostsTestApp(home, makeTempDir('hsq-signals-'), stores, {
      supervisorManager: supervisor,
      runsIndexManager: manager,
    });
    const freshBody = hostsSignalsResponseSchema.parse(await (await apiRequest(app, '/api/v1/hosts/signals')).json());
    expect(freshBody.local.known).toBe(true);
    expect(freshBody.hosts).toEqual([
      { id: 'box-1', state: 'connected', known: true, inFlight: 1, signals: { api: { needsYou: 2, failedUnread: 0, inMotion: 0, finishedUnread: 0 } } },
      { id: 'box-2', state: 'unreachable', known: false, signals: {} },
    ]);

    // Disconnect box-1 -> known becomes false and stale counts are hidden.
    supervisor.setState('box-1', 'unreachable');
    const staleBody = hostsSignalsResponseSchema.parse(await (await apiRequest(app, '/api/v1/hosts/signals')).json());
    expect(staleBody.hosts[0]).toEqual({ id: 'box-1', state: 'unreachable', known: false, signals: {} });
  });
});
