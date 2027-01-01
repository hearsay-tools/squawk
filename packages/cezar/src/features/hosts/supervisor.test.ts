import './http-routes.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostsListResponseSchema, hostsProjectsResponseSchema, type HostState } from '@open-mercato/cezar-contract/hosts';
import { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import { claimHostServerStart, readHostServerState } from '../../host-server-store.ts';
import { RunStore } from '../../runs/store.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { createApp } from '../../server/server.ts';
import type { RunManager } from '../../workflows/run.ts';
import { createFakeSshHarness, type FakeSshHarness } from './fake-ssh.testkit.ts';
import { startRemoteHost, stopRemoteHost } from './host-actions.ts';
import { addHost, readHostsRegistry, removeHost, updateHost } from './registry.ts';
import { createHostsRoutes } from './routes.ts';
import {
  HostSupervisorManager,
  computeJitteredBackoffMs,
  hostEntryFingerprint,
  type HostRuntimeSnapshot,
  type HostStateChangeEvent,
} from './supervisor.ts';

/** Wait on `HostSupervisorManager.onStateChange` (the product's own state-change signal). */
function waitForHostState(
  manager: HostSupervisorManager,
  hostId: string,
  predicate: (snapshot: HostRuntimeSnapshot) => boolean,
  timeoutMs = 15_000,
): Promise<HostRuntimeSnapshot> {
  const current = manager.getState(hostId);
  if (current && predicate(current)) return Promise.resolve(current);
  return new Promise((resolve, reject) => {
    // bound: hang guard waiting for the host supervisor state-change signal
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Host "${hostId}" did not reach expected state within ${timeoutMs}ms (last=${manager.getState(hostId)?.state ?? 'none'})`));
    }, timeoutMs);
    const unsub = manager.onStateChange((event) => {
      if (event.hostId !== hostId) return;
      const snap = manager.getState(hostId);
      if (snap && predicate(snap)) {
        clearTimeout(timer);
        unsub();
        resolve(snap);
      }
    });
  });
}

describe('HostSupervisorManager, case tables, and open points 6a/6b/6c (hearsay-tools/squawk#4539)', () => {
  let mainHome: Home;
  let mainInstallId: string;
  let harness: FakeSshHarness;
  const managers: HostSupervisorManager[] = [];

  beforeEach(async () => {
    mainHome = Home.sandbox(storeRoot());
    mainInstallId = readInstallMarker(mainHome.root)!.installId;
    harness = await createFakeSshHarness({ mainVersion: '0.19.0-test' });
  });

  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.stop()));
    await harness.cleanup();
    cleanStoreRoots();
  });

  function makeManager(overrides: ConstructorParameters<typeof HostSupervisorManager>[1] = {}): HostSupervisorManager {
    const manager = new HostSupervisorManager(mainHome, {
      bootstrapDeps: harness.bootstrapDeps(),
      initialBackoffMs: 60,
      maxBackoffMs: 240,
      minBackoffMs: 30,
      stableResetMs: 120,
      pausedCheckIntervalMs: 150,
      operatorActionRetryMs: 150,
      connectedPauseCheckIntervalMs: 80,
      ...overrides,
    });
    managers.push(manager);
    return manager;
  }

  it('starts zero supervisors or SSH calls with no saved hosts, computes jittered backoff, and preserves remote server on stop', async () => {
    const empty = makeManager();
    empty.start();
    expect(empty.supervisorCount()).toBe(0);
    expect(harness.calls).toHaveLength(0);

    // Jittered capped backoff bounds.
    expect(computeJitteredBackoffMs(0, { initialMs: 2_000, maxMs: 60_000, random: () => 0 })).toBe(1_500);
    expect(computeJitteredBackoffMs(0, { initialMs: 2_000, maxMs: 60_000, random: () => 1 })).toBe(2_500);
    expect(computeJitteredBackoffMs(10, { initialMs: 2_000, maxMs: 60_000, random: () => 1 })).toBe(60_000);

    const machine = await harness.createMachine();
    harness.pointAlias('box', machine);
    addHost(mainHome, { sshAlias: 'box' });

    const events: HostStateChangeEvent[] = [];
    const connectingSnapshots: Array<HostRuntimeSnapshot> = [];
    const manager = makeManager({ initialBackoffMs: 220, minBackoffMs: 220, maxBackoffMs: 440, jitterRatio: 0 });
    const unsub = manager.onStateChange((ev) => {
      events.push(ev);
      if (ev.hostId === 'box' && ev.state === 'connecting') {
        const snapshot = manager.getState('box');
        if (snapshot) connectingSnapshots.push(snapshot);
      }
    });
    manager.start();

    const connectedSnap = await waitForHostState(manager, 'box', (s) => s.state === 'connected');
    expect(connectedSnap.connectionId).toBeTypeOf('string');
    const firstPort = connectedSnap.localPort!;
    expect(events).toMatchObject([
      { hostId: 'box', previousState: 'unreachable', state: 'connecting' },
      { hostId: 'box', previousState: 'connecting', state: 'connected' },
    ]);
    expect(connectingSnapshots).toMatchObject([{ hostId: 'box', state: 'connecting' }]);
    expect(connectingSnapshots[0]!.previousState).toBeUndefined();
    expect(connectedSnap.previousState).toBeUndefined();
    unsub();

    // A second status poll proves the first completed without changing the connection identity.
    const calls = harness.calls.length;
    await expect.poll(() => harness.calls.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(calls + 2);
    const routes = createHostsRoutes({ home: mainHome, capabilities: () => ({ settingsAdmin: true }), supervisorManager: manager });
    const list = hostsListResponseSchema.parse(await (await routes.request('/hosts')).json());
    expect(list.hosts[0]).toMatchObject({ connectionId: connectedSnap.connectionId, connectedAt: connectedSnap.updatedAt, remoteVersion: '0.19.0-test' });

    // Gap 2: tunnel child exit sets unreachable, next attempt waits for the backoff delay, and reconnects on a fresh port.
    let unreachableAt = 0;
    let retryingAt = 0;
    let retryPreviousState: HostState | undefined;
    const unsubTiming = manager.onStateChange((ev) => {
      if (ev.hostId !== 'box') return;
      if (ev.state === 'unreachable' && unreachableAt === 0) unreachableAt = Date.now();
      else if (ev.state === 'connecting' && unreachableAt > 0 && retryingAt === 0) {
        retryingAt = Date.now();
        retryPreviousState = manager.getState('box')?.previousState;
      }
    });
    harness.killTunnels('box');
    const reconnected = await waitForHostState(
      manager,
      'box',
      (snap) => snap.state === 'connected' && snap.localPort !== undefined && snap.localPort !== firstPort,
    );
    unsubTiming();
    expect(unreachableAt).toBeGreaterThan(0);
    expect(retryingAt - unreachableAt).toBeGreaterThanOrEqual(180);
    expect(retryPreviousState).toBe('unreachable');
    expect(reconnected.connectionId).not.toBe(connectedSnap.connectionId);
    expect(reconnected.localPort).not.toBe(firstPort);
    expect(reconnected.updatedAt).not.toBe(connectedSnap.updatedAt);

    // Remote server stops while SSH tunnel stays open -> connected status poll detects stopped and reconnects.
    const secondPort = reconnected.localPort!;
    machine.managedRunning = false;
    const afterRemoteStop = await waitForHostState(
      manager,
      'box',
      (snap) => snap.state === 'connected' && snap.localPort !== undefined && snap.localPort !== secondPort,
    );
    expect(afterRemoteStop.localPort).not.toBe(secondPort);
    expect(machine.managedRunning).toBe(true);

    // Main server stop ends the tunnel child without stopping the remote server (Decision 10).
    const liveTunnelPids = [...(harness.activeTunnelPids.get('box') ?? [])];
    expect(liveTunnelPids.length).toBeGreaterThan(0);
    await manager.stop();
    for (const pid of liveTunnelPids) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
    expect(machine.managedRunning).toBe(true);
    expect(readHostServerState(machine.home, mainInstallId).paused).toBe(false);

    // Point G: alias edit on a connected host closes old tunnel and reconnects even when old alias fails; external remove stops supervisor.
    const deadAlias = await harness.createMachine({ startServer: false });
    deadAlias.unreachable = { stderr: 'old alias dead', code: 255 };
    harness.pointAlias('box-new', machine);
    const liveManager = makeManager({ connectedPauseCheckIntervalMs: 50 });
    liveManager.start();
    const beforeEdit = await waitForHostState(liveManager, 'box', (s) => s.state === 'connected');
    harness.pointAlias('box', deadAlias);
    updateHost(mainHome, 'box', { sshAlias: 'box-new' });
    const afterEdit = await waitForHostState(
      liveManager,
      'box',
      (s) => s.state === 'connected' && s.localPort !== undefined && s.localPort !== beforeEdit.localPort,
    );
    expect(afterEdit.localPort).not.toBe(beforeEdit.localPort);
    expect(harness.calls.some((c) => c.alias === 'box-new')).toBe(true);
    removeHost(mainHome, 'box');
    await waitForHostState(liveManager, 'box', (s) => (s.reason ?? '').includes('was removed'));
    await Promise.resolve();
    expect(liveManager.supervisorCount()).toBe(0);
    harness.pointAlias('box', machine);

    // Corrupt hosts.json during first-time install-id recording settles cleanly as unreachable without throwing.
    const corruptMachine = await harness.createMachine();
    corruptMachine.beforeEnsureCommit = async () => {
      writeFileSync(mainHome.hosts, '{corrupt', 'utf8');
    };
    harness.pointAlias('corrupt-box', corruptMachine);
    addHost(mainHome, { sshAlias: 'corrupt-box' });
    const corruptManager = makeManager();
    const corruptSnap = await corruptManager.ensureConnected('corrupt-box');
    expect(corruptSnap?.state).toBe('unreachable');
    expect(corruptSnap?.reason).toContain('Could not record host install id');
  });

  it('keeps the previous degraded state through a retry and clears it after recovery', async () => {
    const machine = await harness.createMachine({ startServer: false, unmanagedPorts: [4321, 4325] });
    harness.pointAlias('degraded-box', machine);
    addHost(mainHome, { sshAlias: 'degraded-box' });

    const manager = makeManager({ operatorActionRetryMs: 40 });
    const connectingPreviousStates: Array<HostState | undefined> = [];
    let degraded = false;
    let resolveRetry!: () => void;
    const retryStarted = new Promise<void>((resolve) => { resolveRetry = resolve; });
    manager.onStateChange((event) => {
      if (event.hostId !== 'degraded-box' || event.state !== 'connecting') return;
      connectingPreviousStates.push(manager.getState('degraded-box')?.previousState);
      if (degraded && connectingPreviousStates.length > 1) resolveRetry();
    });
    manager.start();
    await waitForHostState(manager, 'degraded-box', (snapshot) => snapshot.state === 'several-servers');
    degraded = true;
    machine.unmanagedPorts = [];
    await retryStarted;
    const connected = await waitForHostState(manager, 'degraded-box', (snapshot) => snapshot.state === 'connected');

    expect(connectingPreviousStates[0]).toBeUndefined();
    expect(connectingPreviousStates.some((state) => state === 'several-servers')).toBe(true);
    expect(connected.previousState).toBeUndefined();
  });

  it('preserves unreachable across two failed tries in a row', async () => {
    const machine = await harness.createMachine({ startServer: false });
    machine.unreachable = { stderr: 'ssh: connect failed', code: 255 };
    harness.pointAlias('retry-box', machine);
    addHost(mainHome, { sshAlias: 'retry-box' });

    const manager = makeManager({ initialBackoffMs: 35, minBackoffMs: 35, maxBackoffMs: 35, jitterRatio: 0 });
    const connectingPreviousStates: Array<HostState | undefined> = [];
    let resolveRetries!: () => void;
    const retries = new Promise<void>((resolve) => { resolveRetries = resolve; });
    manager.onStateChange((event) => {
      if (event.hostId !== 'retry-box' || event.state !== 'connecting') return;
      connectingPreviousStates.push(manager.getState('retry-box')?.previousState);
      if (connectingPreviousStates.length >= 3) resolveRetries();
    });
    manager.start();
    await retries;

    expect(connectingPreviousStates.slice(0, 3)).toEqual([undefined, 'unreachable', 'unreachable']);
  });

  it('exposes live states on GET /api/v1/hosts and keeps reason settingsAdmin-only', async () => {
    const machine = await harness.createMachine();
    machine.unreachable = { stderr: 'ssh: connect to host secret-internal-ip: Connection refused', code: 255 };
    harness.pointAlias('box', machine);
    addHost(mainHome, { sshAlias: 'box' });

    const manager = makeManager();
    manager.start();
    await waitForHostState(manager, 'box', (s) => (s.reason ?? '').includes('secret-internal-ip'));

    let isAdmin = false;
    const routes = createHostsRoutes({ home: mainHome, capabilities: () => ({ settingsAdmin: isAdmin }), supervisorManager: manager });

    const nonAdmin = hostsListResponseSchema.parse(await (await routes.request('/hosts')).json());
    expect(nonAdmin.hosts).toEqual([{ id: 'box', label: 'box', state: 'unreachable' }]);
    expect('reason' in nonAdmin.hosts[0]!).toBe(false);

    isAdmin = true;
    const admin = hostsListResponseSchema.parse(await (await routes.request('/hosts')).json());
    expect(admin.hosts[0]).toMatchObject({ id: 'box', state: 'unreachable', reason: 'ssh: connect to host secret-internal-ip: Connection refused' });

    const entry = readHostsRegistry(mainHome).hosts[0]!;
    const retryingRoutes = createHostsRoutes({
      home: mainHome,
      capabilities: () => ({}),
      supervisorManager: {
        getState: () => ({ hostId: entry.id, state: 'connecting', previousState: 'unreachable', updatedAt: new Date().toISOString() }),
        getTunnelPort: () => undefined,
        getTrackedFingerprint: () => hostEntryFingerprint(entry),
      },
    });
    const retryingProjects = hostsProjectsResponseSchema.parse(await (await retryingRoutes.request('/hosts/projects')).json());
    expect(retryingProjects.hosts[0]).toMatchObject({ state: 'connecting', previousState: 'unreachable' });

    // Also prove createApp wires zero-host clean boot without throwing.
    const repo = mkdtempSync(join(tmpdir(), 'hsq-sup-repo-'));
    mkdirSync(join(repo, '.ai/squawk'), { recursive: true });
    const store = RunStore.open(join(repo, '.ai/squawk'));
    try {
      const app = createApp({ home: mainHome, repoRoot: repo, store, manager: {} as RunManager, version: '0.19.0-test' });
      expect((await apiRequest(app, '/api/v1/hosts')).status).toBe(200);
    } finally {
      store.persistence.flush();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('open point 6a: two cockpits adopt one unmanaged server; stop in one pauses the already-connected second cockpit within bound', async () => {
    const machine = await harness.createMachine();
    machine.unmanagedPorts = [machine.server!.port];
    harness.pointAlias('shared', machine);
    addHost(mainHome, { sshAlias: 'shared' });

    const cockpitA = makeManager({ connectedPauseCheckIntervalMs: 60 });
    const cockpitB = makeManager({ connectedPauseCheckIntervalMs: 60 });
    cockpitA.start();
    cockpitB.start();

    const [snapA, snapB] = await Promise.all([
      waitForHostState(cockpitA, 'shared', (s) => s.state === 'connected'),
      waitForHostState(cockpitB, 'shared', (s) => s.state === 'connected'),
    ]);
    expect(snapA.ownership).toBe('unmanaged');
    expect(snapB.ownership).toBe('unmanaged');

    // CLI `hsq host stop` writes pause record, does NOT kill unmanaged server.
    const stopped = await stopRemoteHost(mainHome, 'shared', harness.bootstrapDeps());
    expect(stopped.ok).toBe(true);
    expect(stopped.stopped).toBe(false);

    // Both connected supervisors detect the pause record via status polling, close their tunnels, and gateway-side ensureConnected answers paused.
    await Promise.all([
      waitForHostState(cockpitA, 'shared', (s) => s.state === 'paused'),
      waitForHostState(cockpitB, 'shared', (s) => s.state === 'paused'),
    ]);
    const gatewaySnap = await cockpitB.ensureConnected('shared');
    expect(gatewaySnap?.state).toBe('paused');
    expect(gatewaySnap?.localPort).toBeUndefined();
  });

  it('stop racing an automatic ensure from a second cockpit leaves no server in either order (open point 6c)', async () => {
    // Order A: automatic ensure claims first (starting claim), stop commits and ends the process.
    const mA = await harness.createMachine();
    harness.pointAlias('race-a', mA);
    addHost(mainHome, { sshAlias: 'race-a' });
    claimHostServerStart(mA.home, { pid: 8800, startToken: 'tok-8800', version: harness.mainVersion, starterInstallId: mainInstallId }, { isProcessLive: () => false });
    mA.holdStarting = true;

    const cockpit2A = makeManager();
    const stopResA = await stopRemoteHost(mainHome, 'race-a', harness.bootstrapDeps());
    expect(stopResA.ok).toBe(true);
    expect(stopResA.stopped).toBe(true);
    expect(mA.managedRunning).toBe(false);
    expect(mA.holdStarting).toBe(false);
    const ensureResA = await cockpit2A.ensureConnected('race-a');
    expect(ensureResA?.state).toBe('paused');

    // Order B: pause commits while automatic ensure from cockpit 2 is in flight -> ensure returns paused and starts nothing.
    const mB = await harness.createMachine();
    let releaseEnsure!: () => void;
    const stopCommittedB = new Promise<void>((resolve) => {
      releaseEnsure = resolve;
    });
    mB.beforeEnsureCommit = () => stopCommittedB;
    mB.onStopCommitted = () => releaseEnsure();
    harness.pointAlias('race-b', mB);
    addHost(mainHome, { sshAlias: 'race-b' });

    const cockpit2B = makeManager();
    const [autoEnsure, stopResB] = await Promise.all([
      cockpit2B.ensureConnected('race-b'),
      stopRemoteHost(mainHome, 'race-b', harness.bootstrapDeps()),
    ]);
    expect(stopResB.ok).toBe(true);
    expect(autoEnsure?.state).toBe('paused');
    expect(mB.managedRunning).toBeFalsy();
  });

  it('hsq host stop and explicit start from two cockpits end in the state of the later commit on both (open point 6c)', async () => {
    const machine = await harness.createMachine();
    harness.pointAlias('dual', machine);
    addHost(mainHome, { sshAlias: 'dual' });

    const cockpitA = makeManager({ onDemandCooldownMs: 0 });
    const cockpitB = makeManager({ onDemandCooldownMs: 0 });

    // Case 1: explicit start commits AFTER stop -> both cockpits end connected.
    let releaseResume!: () => void;
    const stopCommitted1 = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    machine.beforeResumeCommit = () => stopCommitted1;
    machine.onStopCommitted = () => releaseResume();
    const [, startRes1] = await Promise.all([
      stopRemoteHost(mainHome, 'dual', harness.bootstrapDeps()),
      startRemoteHost(mainHome, 'dual', harness.bootstrapDeps()),
    ]);
    await startRes1.bootstrap?.tunnel?.close();
    machine.beforeResumeCommit = undefined;
    machine.onStopCommitted = undefined;
    expect(readHostServerState(machine.home, mainInstallId).paused).toBe(false);
    expect((await cockpitA.ensureConnected('dual'))?.state).toBe('connected');
    expect((await cockpitB.ensureConnected('dual'))?.state).toBe('connected');

    // Case 2: stop commits AFTER explicit start's resume -> both cockpits end paused.
    let releaseStop!: () => void;
    const resumeCommitted2 = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    machine.beforeStopCommit = () => resumeCommitted2;
    machine.onResumeCommitted = () => releaseStop();
    const [startRes2] = await Promise.all([
      startRemoteHost(mainHome, 'dual', harness.bootstrapDeps()),
      stopRemoteHost(mainHome, 'dual', harness.bootstrapDeps()),
    ]);
    await startRes2.bootstrap?.tunnel?.close();
    machine.beforeStopCommit = undefined;
    machine.onResumeCommitted = undefined;
    expect(readHostServerState(machine.home, mainInstallId).paused).toBe(true);
    await waitForHostState(cockpitA, 'dual', (s) => s.state !== 'connected');
    await waitForHostState(cockpitB, 'dual', (s) => s.state !== 'connected');
    expect((await cockpitA.ensureConnected('dual'))?.state).toBe('paused');
    expect((await cockpitB.ensureConnected('dual'))?.state).toBe('paused');
  });

  it('keeps a stopped host paused past periodic checks and restart, rate-limits on-demand checks in paused and operator-action states, and leaves unreachable stop untouched', async () => {
    const machine = await harness.createMachine();
    harness.pointAlias('sticky', machine);
    addHost(mainHome, { sshAlias: 'sticky' });

    // Point A: operator-action state (`needs-node`) rate-limits rapid ensureConnected calls to 1 SSH check per 30 s window.
    const mNoNode = await harness.createMachine({ missingNode: true, startServer: false });
    harness.pointAlias('no-node', mNoNode);
    addHost(mainHome, { sshAlias: 'no-node' });
    const rateMgr = makeManager({ onDemandCooldownMs: 30_000 });
    expect((await rateMgr.ensureConnected('no-node'))?.state).toBe('needs-node');
    const noNodeCallsBefore = harness.calls.length;
    for (let i = 0; i < 5; i++) {
      expect((await rateMgr.ensureConnected('no-node'))?.state).toBe('needs-node');
    }
    expect(harness.calls.length).toBe(noNodeCallsBefore);

    // Stop while unreachable fails with named error and changes nothing.
    machine.unreachable = { stderr: 'ssh: connect failed', code: 255 };
    const unreachStop = await stopRemoteHost(mainHome, 'sticky', harness.bootstrapDeps());
    expect(unreachStop.ok).toBe(false);
    expect(unreachStop.code).toBe('unreachable');
    expect(readHostServerState(machine.home, mainInstallId).paused).toBe(false);
    machine.unreachable = undefined;

    // Connect before manager.start(), stop via CLI, then verify manager.start() actually starts the pre-created supervisor (Point B) and periodic checks run without restarting.
    const m0 = makeManager({ pausedCheckIntervalMs: 60, onDemandCooldownMs: 30_000 });
    expect(m0.getTunnelPort('sticky')).toBeUndefined();
    const connected = await m0.ensureConnected('sticky');
    expect(connected?.state).toBe('connected');
    expect(m0.getTunnelPort('sticky')).toBe(connected?.localPort);
    expect(m0.getTunnelPort('unknown-host')).toBeUndefined();
    expect((await stopRemoteHost(mainHome, 'sticky', harness.bootstrapDeps())).ok).toBe(true);
    await waitForHostState(m0, 'sticky', (s) => s.state !== 'connected');
    expect((await m0.ensureConnected('sticky'))?.state).toBe('paused');
    expect(m0.getTunnelPort('sticky')).toBeUndefined();

    // Rate-limit on-demand checks while paused: repeated gateway calls inside 30 s issue zero extra SSH calls.
    const pausedCallsBefore = harness.calls.length;
    const rapid: Array<HostRuntimeSnapshot | undefined> = await Promise.all([
      m0.ensureConnected('sticky'),
      m0.ensureConnected('sticky'),
      m0.ensureConnected('sticky'),
    ]);
    expect(rapid.every((s) => s?.state === 'paused')).toBe(true);
    expect(harness.calls.length).toBe(pausedCallsBefore);

    // Point B: start() must start the already-tracked supervisor so periodic paused checks actually run (>=2 checks) and never start the server.
    let pausedChecks = 0;
    let sawTwoChecks!: () => void;
    const twoChecksDone = new Promise<void>((resolve) => {
      sawTwoChecks = resolve;
    });
    machine.beforeEnsureCommit = async () => {
      if (++pausedChecks >= 2) sawTwoChecks();
    };
    m0.start();
    await twoChecksDone;
    machine.beforeEnsureCommit = undefined;
    expect(pausedChecks).toBeGreaterThanOrEqual(2);
    expect(m0.getState('sticky')?.state).toBe('paused');
    expect(machine.managedRunning).toBe(false);

    // Survives across main server restart until explicit start.
    await m0.stop();
    const restarted = makeManager();
    restarted.start();
    await waitForHostState(restarted, 'sticky', (s) => s.state === 'paused');
    expect(machine.managedRunning).toBe(false);

    const resumeEvents: HostStateChangeEvent[] = [];
    const unsubResume = restarted.onStateChange((event) => {
      if (event.hostId === 'sticky' && event.state !== event.previousState) resumeEvents.push(event);
    });
    const started = await startRemoteHost(mainHome, 'sticky', harness.bootstrapDeps());
    await started.bootstrap?.tunnel?.close();
    expect(started.ok).toBe(true);
    await waitForHostState(restarted, 'sticky', (s) => s.state === 'connected');
    unsubResume();
    expect(resumeEvents).toMatchObject([{ previousState: 'paused', state: 'connected' }]);
  });
});
