import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import {
  claimHostServerStart,
  hostServerDbPath,
  pauseAndReadHostServerClaim,
  readHostServerState,
  resumeHostServer,
} from '../../host-server-store.ts';
import { bootstrapHost, probeRemoteHost, satisfiesMinNodeVersion } from './bootstrap.ts';
import { runHostCommand } from './cli.ts';
import { createFakeSshHarness, readRawHostsJson, startFakeRemoteHttpServer, type FakeRemoteMachineConfig, type FakeSshHarness } from './fake-ssh.testkit.ts';
import { startRemoteHost, stopRemoteHost, updateRemoteHost } from './host-actions.ts';
import { countActiveHostServerTasks } from './host-server.ts';
import { addHost, getHostById, removeHost, updateHost } from './registry.ts';
import { buildSshCommandArgv, buildSshLocalEnv, buildSshTunnelArgv, resolveIsolatedSshConfigPath, runSshCommand } from './ssh.ts';

function captureCli() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { stdout: (l: string) => { out.push(l); }, stderr: (l: string) => { err.push(l); } } };
}

describe('SSH runner, 5-step bootstrap, and hsq host test|start|stop|update (hearsay-tools/squawk#4539)', () => {
  let mainHome: Home;
  let mainInstallId: string;
  let harness: FakeSshHarness;

  beforeEach(async () => {
    mainHome = Home.sandbox(storeRoot());
    mainInstallId = readInstallMarker(mainHome.root)!.installId;
    harness = await createFakeSshHarness({ mainVersion: '0.19.0-test' });
  });

  afterEach(async () => {
    await harness.cleanup();
    cleanStoreRoots();
  });

  it('builds isolated SSH argv and scrubbed local env, enforces deadlines, and keeps first stderr line', async () => {
    const cmdArgv = buildSshCommandArgv('gpu-box', 'echo hi', { connectTimeoutSeconds: 12, sshConfigPath: '/tmp/iso/.ssh/config' });
    expect(cmdArgv).toEqual([
      '-F', '/tmp/iso/.ssh/config',
      '-o', 'BatchMode=yes',
      '-o', 'ForwardAgent=no',
      '-o', 'ForwardX11=no',
      '-o', 'RequestTTY=no',
      '-o', 'SetEnv=_=',
      '-o', 'ControlMaster=no',
      '-o', 'ControlPath=none',
      '-o', 'ControlPersist=no',
      '-o', 'ForkAfterAuthentication=no',
      '-o', 'ConnectTimeout=12',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ClearAllForwardings=yes',
      '--', 'gpu-box', 'echo hi',
    ]);

    const tunnelArgv = buildSshTunnelArgv('gpu-box', 45123, 4321);
    expect(tunnelArgv).toContain('-N');
    expect(tunnelArgv).toContain('BatchMode=yes');
    expect(tunnelArgv).toContain('ForwardAgent=no');
    expect(tunnelArgv).not.toContain('SendEnv=-*');
    expect(tunnelArgv).toContain('SetEnv=_=');
    expect(tunnelArgv).toContain('ControlMaster=no');
    expect(tunnelArgv).toContain('ControlPath=none');
    expect(tunnelArgv).toContain('ControlPersist=no');
    expect(tunnelArgv).toContain('ForkAfterAuthentication=no');
    expect(tunnelArgv).toContain('ExitOnForwardFailure=yes');
    expect(tunnelArgv).toContain('127.0.0.1:45123:127.0.0.1:4321');

    const scrubbed = buildSshLocalEnv({
      PATH: '/usr/bin',
      HOME: '/home/alice',
      USER: 'alice',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      ANTHROPIC_API_KEY: 'sk-secret',
      GH_TOKEN: 'gho_secret',
      FOO: 'leak',
      LANG: 'en_US.UTF-8',
      HSQ_REMOTE: '1',
    });
    expect(scrubbed).toEqual({ PATH: '/usr/bin', HOME: '/home/alice', USER: 'alice', SSH_AUTH_SOCK: '/tmp/agent.sock' });

    // resolveIsolatedSshConfigPath: account home & symlink to account home -> no -F; overridden HOME without/with .ssh/config -> no -F / -F.
    const accountHome = userInfo().homedir; // test-home-read: compare HOME against account home without writing
    expect(resolveIsolatedSshConfigPath({ HOME: accountHome })).toBeUndefined();
    const symlinkHome = join(storeRoot(), 'home-link');
    symlinkSync(accountHome, symlinkHome);
    expect(resolveIsolatedSshConfigPath({ HOME: symlinkHome })).toBeUndefined();
    const isolatedHome = storeRoot();
    expect(resolveIsolatedSshConfigPath({ HOME: isolatedHome })).toBeUndefined();
    mkdirSync(join(isolatedHome, '.ssh'), { recursive: true });
    const isolatedConfig = join(isolatedHome, '.ssh', 'config');
    writeFileSync(isolatedConfig, 'Host demo\n  HostName 127.0.0.1\n', 'utf8');
    expect(resolveIsolatedSshConfigPath({ HOME: isolatedHome })).toBe(isolatedConfig);

    const remote = await harness.createMachine();
    remote.unreachable = { stderr: 'Permission denied (publickey).\ndebug detail line 2', code: 255 };
    harness.pointAlias('box', remote);
    const failed = await runSshCommand('box', 'probe', {
      timeoutMs: 5_000,
      deps: { sshBin: harness.sshBin, env: { PATH: process.env.PATH, HOME: '/tmp', SECRET_VAR: 'nope', FOO: 'bar' } },
    });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toBe('Permission denied (publickey).');
    expect(harness.calls[0]?.envKeys).not.toContain('SECRET_VAR');
    expect(harness.calls[0]?.envKeys).not.toContain('FOO');

    remote.unreachable = undefined;
    remote.hangMs = 2_000;
    const timedOut = await runSshCommand('box', 'probe', { timeoutMs: 120, deps: { sshBin: harness.sshBin } });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.reason).toContain('timed out');
  });

  it('covers all host states, interrupted install recovery, pinned port rules, and identity-changed remove+add confirmation', async () => {
    expect(satisfiesMinNodeVersion('24.21.0', '>=24.21.0')).toBe(true);
    expect(satisfiesMinNodeVersion('24.21.0-rc.1', '>=24.21.0')).toBe(false);
    expect(satisfiesMinNodeVersion('24.20.9', '>=24.21.0')).toBe(false);

    const machineA = await harness.createMachine({ runtimeInstalled: false });
    harness.pointAlias('box-a', machineA);
    addHost(mainHome, { sshAlias: 'box-a' });

    // 1. Missing and too-old Node.js -> needs-node naming required version.
    machineA.missingNode = true;
    const missing = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    expect(missing.state).toBe('needs-node');
    expect(missing.reason).toContain('>=24.21.0');
    machineA.missingNode = false;
    machineA.nodeVersion = '22.14.0';
    const tooOld = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    expect(tooOld.state).toBe('needs-node');
    expect(tooOld.reason).toContain('22.14.0');
    machineA.nodeVersion = '24.21.0';

    // 2. Interrupted archive copy leaves temp folder and fails unreachable; retry installs cleanly.
    machineA.interruptInstall = true;
    const interrupted = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    expect(interrupted.state).toBe('unreachable');
    expect(interrupted.reason).toContain('Unexpected EOF');
    expect(existsSync(join(machineA.home.data, `.runtime-tmp-${harness.mainVersion}-interrupted`))).toBe(true);
    machineA.interruptInstall = false;

    // 3. Successful bootstrap (tolerating a shell rc banner before JSON), records installId, and second unpinned connect adopts same pid/port with no second spawn.
    machineA.probeBanner = 'Welcome to Ubuntu 24.04 LTS';
    const rogueLocal = await startFakeRemoteHttpServer({ installId: 'rogue-local-server', version: harness.mainVersion });
    try {
      // Point D: another local listener on the picked port is rejected as a tunnel failure (never identity-changed, writes nothing).
      const hijacked = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps({ pickLocalPort: async () => rogueLocal.port }));
      expect(hijacked.state).toBe('unreachable');
      expect(getHostById(mainHome, 'box-a').host?.installId).toBeUndefined();
    } finally {
      await rogueLocal.close();
    }

    // Concurrent alias edit mid-bootstrap rejects stale connection and never pins old installId onto edited entry.
    machineA.beforeEnsureCommit = async () => {
      updateHost(mainHome, 'box-a', { sshAlias: 'box-edited' });
    };
    const stale = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    machineA.beforeEnsureCommit = undefined;
    expect(stale.state).toBe('unreachable');
    expect(stale.reason).toContain('modified during connect');
    expect(getHostById(mainHome, 'box-a').host?.sshAlias).toBe('box-edited');
    expect(getHostById(mainHome, 'box-a').host?.installId).toBeUndefined();
    updateHost(mainHome, 'box-a', { sshAlias: 'box-a' });

    const connected = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    try {
      expect(connected.state).toBe('connected');
      expect(connected.tunnel?.localPort).toBeGreaterThan(0);
      expect(getHostById(mainHome, 'box-a').host?.installId).toBe(machineA.installId);
      const raw = readRawHostsJson(mainHome).hosts[0]!;
      expect(raw.installId).toBe(machineA.installId);
      expect('localPort' in raw).toBe(false);
    } finally {
      await connected.tunnel?.close();
    }
    const adopted = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    try {
      expect(adopted.state).toBe('connected');
      expect(adopted.remotePort).toBe(connected.remotePort);
      expect(adopted.remotePid).toBe(connected.remotePid);
      expect(machineA.managedSpawnCount).toBe(1);
    } finally {
      await adopted.tunnel?.close();
    }
    machineA.probeBanner = undefined;

    // 4. not-hosted (localHandoff: true) and version-mismatch close tunnel and refuse.
    machineA.server!.localHandoff = true;
    expect((await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps())).state).toBe('not-hosted');
    machineA.server!.localHandoff = false;

    machineA.server!.version = '0.18.0';
    const mismatch = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    expect(mismatch.state).toBe('version-mismatch');
    expect(mismatch.reason).toContain('0.18.0');
    expect(mismatch.reason).toContain(harness.mainVersion);
    machineA.server!.version = harness.mainVersion;

    // 5. cannot-persist and several-servers states.
    const mPersist = await harness.createMachine({ startServer: false, cannotPersistCommand: 'loginctl enable-linger alice' });
    harness.pointAlias('no-linger', mPersist);
    addHost(mainHome, { sshAlias: 'no-linger' });
    const cp = await bootstrapHost(mainHome, 'no-linger', harness.bootstrapDeps());
    expect(cp.state).toBe('cannot-persist');
    expect(cp.reason).toContain('loginctl enable-linger alice');

    const mMulti = await harness.createMachine({ startServer: false, unmanagedPorts: [4321, 4325] });
    harness.pointAlias('multi', mMulti);
    addHost(mainHome, { sshAlias: 'multi' });
    const multi = await bootstrapHost(mainHome, 'multi', harness.bootstrapDeps());
    expect(multi.state).toBe('several-servers');
    expect(multi.reason).toContain('4321');

    // 6. Pinned port adopts only matching port and never starts a server on another port.
    addHost(mainHome, { sshAlias: 'box-a', id: 'box-pinned-bad', port: 49_999 });
    const pinnedBad = await bootstrapHost(mainHome, 'box-pinned-bad', harness.bootstrapDeps());
    expect(pinnedBad.state).toBe('unreachable');
    expect(pinnedBad.reason).toContain('no server on port 49999');

    addHost(mainHome, { sshAlias: 'box-a', id: 'box-pinned-ok', port: machineA.server!.port });
    const pinnedOk = await bootstrapHost(mainHome, 'box-pinned-ok', harness.bootstrapDeps());
    try {
      expect(pinnedOk.state).toBe('connected');
      expect(pinnedOk.remotePort).toBe(machineA.server!.port);
    } finally {
      await pinnedOk.tunnel?.close();
    }

    // 7. identity-changed names `hsq host remove <id>` + `hsq host add <alias>`, refuses wiped machines before install (both unpinned and pinned), and remove+add confirms.
    const machineWiped = await harness.createMachine({ runtimeInstalled: false, startServer: false });
    machineWiped.probeInstallId = null;
    harness.pointAlias('box-a', machineWiped);
    const idWiped = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    expect(idWiped.state).toBe('identity-changed');
    expect(machineWiped.runtimeInstalled).toBe(false);
    const idWipedPinned = await bootstrapHost(mainHome, 'box-pinned-ok', harness.bootstrapDeps());
    expect(idWipedPinned.state).toBe('identity-changed');
    expect(machineWiped.runtimeInstalled).toBe(false);

    const machineB = await harness.createMachine();
    harness.pointAlias('box-a', machineB);
    const idChanged = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    expect(idChanged.state).toBe('identity-changed');
    expect(idChanged.reason).toContain('hsq host remove box-a');
    expect(idChanged.reason).toContain('hsq host add box-a');

    removeHost(mainHome, 'box-a');
    addHost(mainHome, { sshAlias: 'box-a' });
    const confirmed = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    try {
      expect(confirmed.state).toBe('connected');
      expect(getHostById(mainHome, 'box-a').host?.installId).toBe(machineB.installId);
    } finally {
      await confirmed.tunnel?.close();
    }
  });

  it('enforces install-id-first stop/start/update, active-tasks gate, unmanaged protection, and CLI subcommands', async () => {
    const machineA = await harness.createMachine({
      version: '0.18.0',
      managedStarterInstallId: mainInstallId,
      activeRuns: [{ status: RUN_STATUS.running }, { status: RUN_STATUS.done }],
    });
    const machineB = await harness.createMachine({ managedStarterInstallId: mainInstallId });
    harness.pointAlias('box-a', machineA);
    addHost(mainHome, { sshAlias: 'box-a' });

    // Record machineA's installId first via a temporary same-version connect.
    machineA.server!.version = harness.mainVersion;
    const init = await bootstrapHost(mainHome, 'box-a', harness.bootstrapDeps());
    await init.tunnel?.close();
    machineA.server!.version = '0.18.0';
    machineA.managedVersion = '0.18.0';

    // Direct countActiveHostServerTasks counts live workers (even when root failed) and fails closed on HTTP 500.
    machineA.server!.activeRuns = [{ status: RUN_STATUS.failed }, { status: RUN_STATUS.running }];
    expect((await countActiveHostServerTasks(machineA.server!.port)).activeCount).toBe(1);
    machineA.server!.failRunsIndex = true;
    await expect(countActiveHostServerTasks(machineA.server!.port)).rejects.toThrow(/HTTP 500/);
    machineA.server!.failRunsIndex = false;
    machineA.server!.activeRuns = [{ status: RUN_STATUS.running }, { status: RUN_STATUS.done }];

    // Update refuses while tasks are running unless --now is passed.
    const updBlocked = captureCli();
    expect(await runHostCommand(['update', 'box-a', '--json'], {}, { ...updBlocked.io, home: () => mainHome, bootstrapDeps: harness.bootstrapDeps() })).toBe(1);
    expect(JSON.parse(updBlocked.out.join('\n'))).toMatchObject({ ok: false, code: 'active_tasks', activeCount: 1 });
    expect(machineA.managedRunning).toBe(true);

    // Update fails closed when active-tasks query fails (never assumes 0 tasks).
    machineA.server!.failRunsIndex = true;
    const updFailClosed = await updateRemoteHost(mainHome, 'box-a', {}, harness.bootstrapDeps());
    expect(updFailClosed.ok).toBe(false);
    expect(updFailClosed.code).toBe('active_tasks_check_failed');
    expect(machineA.managedRunning).toBe(true);
    machineA.server!.failRunsIndex = false;

    // Update with --now replaces the managed server and starts main's version.
    const updNow = captureCli();
    expect(await runHostCommand(['update', 'box-a', '--now', '--json'], {}, { ...updNow.io, home: () => mainHome, bootstrapDeps: harness.bootstrapDeps() })).toBe(0);
    expect(JSON.parse(updNow.out.join('\n'))).toMatchObject({ ok: true, code: 'updated', state: 'connected', version: harness.mainVersion });
    expect(machineA.server!.version).toBe(harness.mainVersion);

    // hsq host test prints all 5 steps and exits 0.
    const tested = captureCli();
    expect(await runHostCommand(['test', 'box-a'], {}, { ...tested.io, home: () => mainHome, bootstrapDeps: harness.bootstrapDeps() })).toBe(0);
    expect(tested.out.join('\n')).toContain('[ok] probe:');
    expect(tested.out.join('\n')).toContain('[ok] verify:');
    expect(tested.out.join('\n')).toContain('host box-a: connected');

    // hsq host list displays live states when supplied by a running cockpit.
    const listed = captureCli();
    expect(await runHostCommand(['list', '--json'], {}, {
      ...listed.io,
      home: () => mainHome,
      readLiveHostStates: async () => new Map([['box-a', { state: 'connected' }]]),
    })).toBe(0);
    expect(JSON.parse(listed.out.join('\n')).hosts[0]).toMatchObject({ id: 'box-a', state: 'connected' });

    // Unmanaged server is never replaced by update (names both versions).
    const mUnmanaged = await harness.createMachine({ version: '0.17.0' });
    mUnmanaged.unmanagedPorts = [mUnmanaged.server!.port];
    harness.pointAlias('unmanaged', mUnmanaged);
    addHost(mainHome, { sshAlias: 'unmanaged' });
    const updUnmanaged = await updateRemoteHost(mainHome, 'unmanaged', { now: true }, harness.bootstrapDeps());
    expect(updUnmanaged.ok).toBe(false);
    expect(updUnmanaged.code).toBe('unmanaged_server');
    expect(updUnmanaged.reason).toContain('0.17.0');
    expect(updUnmanaged.reason).toContain(harness.mainVersion);

    // Point alias to machineB (already paused on machineB): stop, start (6b), and update refuse with identity-changed and touch nothing on machineB.
    expect((await stopRemoteHost(mainHome, 'box-a', harness.bootstrapDeps())).ok).toBe(true); // pause box-a on machineA
    harness.pointAlias('box-b', machineB);
    addHost(mainHome, { sshAlias: 'box-b' });
    expect((await stopRemoteHost(mainHome, 'box-b', harness.bootstrapDeps())).ok).toBe(true); // pause machineB for mainInstallId
    machineB.managedRunning = true;
    harness.pointAlias('box-a', machineB);

    const stopMismatch = await stopRemoteHost(mainHome, 'box-a', harness.bootstrapDeps());
    expect(stopMismatch.code).toBe('identity-changed');
    expect(machineB.managedRunning).toBe(true);

    const startMismatch = await startRemoteHost(mainHome, 'box-a', harness.bootstrapDeps());
    expect(startMismatch.code).toBe('identity-changed');
    expect(readHostServerState(machineB.home, mainInstallId).paused).toBe(true); // 6b: pause record unchanged!

    const updateMismatch = await updateRemoteHost(mainHome, 'box-a', { now: true }, harness.bootstrapDeps());
    expect(updateMismatch.code).toBe('identity-changed');
    expect(machineB.managedRunning).toBe(true);

    // Point E: never-connected entry (no recorded installId) stopped by this home writes pause record and never signals another home's server.
    const mOtherHome = await harness.createMachine({ managedStarterInstallId: 'other-home-install-id' });
    harness.pointAlias('other-home', mOtherHome);
    addHost(mainHome, { sshAlias: 'other-home' });
    const stopNeverConnected = await stopRemoteHost(mainHome, 'other-home', harness.bootstrapDeps());
    expect(stopNeverConnected.ok).toBe(true);
    expect(stopNeverConnected.stopped).toBe(false);
    expect(mOtherHome.managedRunning).toBe(true);
    expect(readHostServerState(mOtherHome.home, mainInstallId).paused).toBe(true);

    // Point H: update when stop succeeds and resume fails returns named `stopped_paused` error naming `hsq host start <id>`.
    const mResumeFail = await harness.createMachine({ version: '0.18.0', managedStarterInstallId: mainInstallId });
    harness.pointAlias('upd-fail', mResumeFail);
    addHost(mainHome, { sshAlias: 'upd-fail' });
    mResumeFail.failResume = true;
    const updResumeFail = await updateRemoteHost(mainHome, 'upd-fail', { now: true }, harness.bootstrapDeps());
    expect(updResumeFail.ok).toBe(false);
    expect(updResumeFail.code).toBe('stopped_paused');
    expect(updResumeFail.state).toBe('paused');
    expect(updResumeFail.reason).toContain('hsq host start upd-fail');
    expect(mResumeFail.managedRunning).toBe(false);
    expect(readHostServerState(mResumeFail.home, mainInstallId).paused).toBe(true);
  });

  /** A saved host whose server this main server started. */
  async function managedBox(options: { version?: string; runtimeInstalled?: boolean; starter?: string; port?: 'pinned' } = {}) {
    const machine = await harness.createMachine({
      version: options.version ?? '0.18.0',
      managedStarterInstallId: options.starter ?? mainInstallId,
      runtimeInstalled: options.runtimeInstalled ?? true,
    });
    harness.pointAlias('build-box', machine);
    addHost(mainHome, { sshAlias: 'build-box', port: options.port === 'pinned' ? machine.server!.port : undefined });
    return machine;
  }
  const update = (now = false) => updateRemoteHost(mainHome, 'build-box', { now }, harness.bootstrapDeps());
  const pausedOnHost = (machine: FakeRemoteMachineConfig) => readHostServerState(machine.home, mainInstallId).paused;

  it.each<[string, (machine: FakeRemoteMachineConfig, userPause: () => void) => void]>([
    ['before the update', (_machine, userPause) => userPause()],
    ['between the checks and the stop', (machine, userPause) => { machine.beforeStopCommit = async () => userPause(); }],
    ['between the stop and the resume', (machine, userPause) => { machine.beforeResumeCommit = async () => userPause(); }],
    ['between the resume and the start', (machine, userPause) => { machine.onResumeCommitted = userPause; }],
  ])('update keeps a pause by the user %s and starts no server', async (_when, arrange) => {
    const machine = await managedBox();
    arrange(machine, () => { pauseAndReadHostServerClaim(machine.home, mainInstallId); });

    expect(await update()).toMatchObject({ ok: true, code: 'paused', state: 'paused' });
    expect(pausedOnHost(machine)).toBe(true);
    expect(machine.managedRunning).toBe(false);
    expect(machine.managedSpawnCount).toBeUndefined();
  });

  it('update connects when the user starts the host between its stop and its resume', async () => {
    const machine = await managedBox();
    machine.beforeResumeCommit = async () => { resumeHostServer(machine.home, mainInstallId); };

    const updated = await update();
    await updated.bootstrap?.tunnel?.close();
    expect(updated).toMatchObject({ ok: true, code: 'updated', state: 'connected' });
    expect(pausedOnHost(machine)).toBe(false);
  });

  it('an interrupted update leaves the host paused, a repeat keeps it paused, and host start starts it', async () => {
    const machine = await managedBox();
    machine.failResume = true;
    expect((await update()).code).toBe('stopped_paused');
    machine.failResume = false;

    expect((await update()).code).toBe('paused');
    expect(pausedOnHost(machine)).toBe(true);

    const started = await startRemoteHost(mainHome, 'build-box', harness.bootstrapDeps());
    await started.bootstrap?.tunnel?.close();
    expect(started).toMatchObject({ ok: true, state: 'connected', wasPaused: true });
  });

  it.each([
    ['a newer release', '0.20.0', '0.19.0'],
    ['the release of this prerelease', '0.19.0', '0.19.0-test.1'],
    ['a later prerelease', '0.19.0-test.10', '0.19.0-test.9'],
  ])('update refuses %s before it installs anything, also with --now', async (_what, hostVersion, mainVersion) => {
    await harness.cleanup();
    harness = await createFakeSshHarness({ mainVersion });
    const machine = await managedBox({ version: hostVersion, runtimeInstalled: false });

    for (const now of [false, true]) {
      harness.calls.length = 0;
      const refused = await update(now);
      expect(refused).toMatchObject({ ok: false, code: 'newer_version', previousVersion: hostVersion, version: mainVersion });
      expect(refused.reason).toContain(`version ${hostVersion}, which is newer than this server (${mainVersion})`);
      expect(harness.calls).toHaveLength(1); // the read-only probe
    }
    expect(machine).toMatchObject({ runtimeInstalled: false, managedRunning: true });
    expect(pausedOnHost(machine)).toBe(false);
  });

  it.each([
    ['an earlier prerelease', '0.19.0-test.9', '0.19.0-test.10', 'updated'],
    ['a version that is not semver', 'dev-build', '0.19.0', 'updated'],
    ['the same version', '0.19.0', '0.19.0', 'up_to_date'],
  ])('update accepts %s', async (_what, hostVersion, mainVersion, code) => {
    await harness.cleanup();
    harness = await createFakeSshHarness({ mainVersion });
    const machine = await managedBox({ version: hostVersion });

    const updated = await update();
    await updated.bootstrap?.tunnel?.close();
    expect(updated).toMatchObject({ ok: true, code, state: 'connected' });
    expect(machine.server!.version).toBe(mainVersion);
  });

  it('update stops nothing when only the status after the install shows a newer server', async () => {
    const machine = await managedBox({ version: '0.20.0' });
    machine.hideServerClaim = true;
    expect((await update(true)).code).toBe('newer_version');
    expect(machine.managedRunning).toBe(true);
    expect(pausedOnHost(machine)).toBe(false);
  });

  it('stop and start install an older version on purpose, and the refusal names them only where they work', async () => {
    const machine = await managedBox({ version: '0.20.0' });
    expect((await update()).reason).toContain('`hsq host stop build-box` and then `hsq host start build-box`');
    expect((await stopRemoteHost(mainHome, 'build-box', harness.bootstrapDeps())).code).toBe('stopped');
    expect((await update()).code).toBe('newer_version'); // a stopped host keeps its version
    const started = await startRemoteHost(mainHome, 'build-box', harness.bootstrapDeps());
    await started.bootstrap?.tunnel?.close();
    expect(started.state).toBe('connected');
    expect(machine.server!.version).toBe(harness.mainVersion);

    for (const options of [{ starter: 'other-home' }, { port: 'pinned' as const }]) {
      removeHost(mainHome, 'build-box');
      await managedBox({ version: '0.20.0', ...options });
      const refused = await update();
      expect(refused.code).toBe('newer_version');
      expect(refused.reason).not.toContain('hsq host stop');
    }
  });

  it('the probe reads the recorded server version from the host and writes nothing', async () => {
    const remoteRoot = storeRoot();
    const remote = Home.sandbox(remoteRoot);
    // A stand-in for ssh that runs the remote command, its last argument, on this machine.
    const localSsh = join(storeRoot(), 'ssh');
    writeFileSync(localSsh, `#!/bin/sh\nfor last; do :; done\nHSQ_HOME='${remoteRoot}' exec sh -c "$last"\n`, 'utf8');
    chmodSync(localSsh, 0o755);
    const probeClaim = async () => {
      const probed = await probeRemoteHost('build-box', { sshBin: localSsh, mainVersion: '0.19.0', requiredNode: '>=1.0.0' });
      return probed.ok ? probed.probe.serverClaim : probed.reason;
    };
    const dbPath = hostServerDbPath(remote);

    expect(await probeClaim()).toBeNull();
    expect(existsSync(dbPath)).toBe(false);

    claimHostServerStart(remote, { pid: 999_999, startToken: 'ended', version: '0.20.0', starterInstallId: mainInstallId });
    expect(await probeClaim()).toEqual({ version: '0.20.0', starterInstallId: mainInstallId });

    writeFileSync(dbPath, 'not a database');
    expect(await probeClaim()).toBeNull();
  });
});
