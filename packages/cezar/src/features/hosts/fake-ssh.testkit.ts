/**
 * Executable fake-`ssh` testkit for S3b unit and integration tests (hearsay-tools/squawk#4539).
 *
 * Spawns a real Node executable as `sshBin` that:
 * - Logs every invocation's exact `argv` and `env` keys to an NDJSON file for isolation assertions.
 * - Proxies `-N -L 127.0.0.1:<local>:127.0.0.1:<remote>` over real loopback TCP sockets.
 * - Executes remote commands against real temp remote `Home` directories (real `host-server.db`
 *   SQLite transactions, real `install.json`, real local HTTP servers answering
 *   `/api/v1/workspace/identity`, `/api/v1/health`, `/api/v1/projects`, and `/api/v1/p/:id/run-summaries`).
 */
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import {
  claimHostServerStart,
  markHostServerRunning,
  pauseAndReadHostServerClaim,
  readHostServerState,
  resumeHostServer,
} from '../../host-server-store.ts';
import type { HostBootstrapDeps } from './bootstrap.ts';

export interface FakeRemoteServerHandle {
  port: number;
  version: string;
  localHandoff: boolean;
  activeRuns: Array<{ status: string }>;
  failRunsIndex: boolean;
  close(): Promise<void>;
}

export interface FakeRemoteMachineConfig {
  id: string;
  home: Home;
  installId: string;
  nodeVersion?: string | undefined;
  missingNode?: boolean | undefined;
  runtimeInstalled?: boolean | undefined;
  unreachable?: { stderr: string; code?: number } | undefined;
  hangMs?: number | undefined;
  interruptInstall?: boolean | undefined;
  tunnelFailStderr?: string | undefined;
  /** Live HTTP server port + behavior backing this remote machine. */
  server?: FakeRemoteServerHandle | undefined;
  /** Additional unmanaged lease ports (for `several-servers` or single unmanaged adoption). */
  unmanagedPorts?: number[] | undefined;
  /** Force `ensure` to return `cannot-persist` with this operator command. */
  cannotPersistCommand?: string | undefined;
  /** Claim ownership config when a managed server is running or spawned. */
  managedStarterInstallId?: string | undefined;
  managedVersion?: string | undefined;
  managedRunning?: boolean | undefined;
  /** Hold server in `starting` phase for race tests. */
  holdStarting?: boolean | undefined;
  /** Deterministic hooks for synchronizing concurrent race tests without wall-clock delays. */
  beforeEnsureCommit?: (() => Promise<void>) | undefined;
  beforeStopCommit?: (() => Promise<void>) | undefined;
  onStopCommitted?: (() => void) | undefined;
  beforeResumeCommit?: (() => Promise<void>) | undefined;
  onResumeCommitted?: (() => void) | undefined;
  /** Override installId reported by probe (e.g., `null` for a fresh wiped machine). */
  probeInstallId?: string | null | undefined;
  /** Report no server claim in the probe (claim unreadable, or written after the probe). */
  hideServerClaim?: boolean | undefined;
  /** Optional stdout banner emitted before probe JSON (simulates remote shell rc output). */
  probeBanner?: string | undefined;
  /** Force `host-server resume` to fail (for update stop->resume failure test). */
  failResume?: boolean | undefined;
  /** Count of managed server spawns performed by `ensure`. */
  managedSpawnCount?: number | undefined;
  /** Fail `stop` signal step with this reason. */
  stopSignalFailure?: 'signal-failed' | 'unverifiable-process' | undefined;
}

export interface RecordedSshCall {
  argv: string[];
  envKeys: string[];
  env: Record<string, string>;
  alias: string;
  mode: 'tunnel' | 'command';
  command?: string;
}

/** Start a real loopback HTTP server standing in for a remote Squawk server. */
export async function startFakeRemoteHttpServer(options: {
  installId: string;
  version?: string;
  localHandoff?: boolean;
  activeRuns?: Array<{ status: string }>;
  failRunsIndex?: boolean;
}): Promise<FakeRemoteServerHandle> {
  const handle: FakeRemoteServerHandle = {
    port: 0,
    version: options.version ?? '0.19.0-test',
    localHandoff: options.localHandoff ?? false,
    activeRuns: options.activeRuns ?? [],
    failRunsIndex: options.failRunsIndex ?? false,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };

  const server: HttpServer = createHttpServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/api/v1/workspace/identity') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ installId: options.installId, version: handle.version }));
      return;
    }
    if (url === '/api/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        version: handle.version,
        capabilities: { localHandoff: handle.localHandoff, settingsAdmin: handle.localHandoff },
      }));
      return;
    }
    if (url === '/api/v1/projects') {
      if (handle.failRunsIndex) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'projects unavailable' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        projects: [{ id: 'proj-1', status: 'ok' }, { id: 'proj-missing', status: 'missing' }],
        bootProject: 'proj-1',
        projectsDir: '/tmp',
      }));
      return;
    }
    if (url === '/api/v1/p/proj-1/run-summaries') {
      if (handle.failRunsIndex) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'runs unavailable' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(handle.activeRuns));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  handle.port = typeof address === 'object' && address ? address.port : 0;
  return handle;
}

/** Build a fake `ssh` script backed by an HTTP RPC controller in the test process. */
const FAKE_SSH_SCRIPT = `#!/usr/bin/env node
import { createConnection, createServer } from 'node:net';

const controlUrl = process.env.FAKE_SSH_CONTROL_URL;
const argv = process.argv.slice(2);
const dashIdx = argv.indexOf('--');
const alias = dashIdx >= 0 ? argv[dashIdx + 1] : '';
const isTunnel = argv.includes('-N');
const remoteCommand = !isTunnel && dashIdx >= 0 ? argv[dashIdx + 2] ?? '' : '';

const env = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v !== undefined && k !== 'FAKE_SSH_CONTROL_URL') env[k] = v;
}

async function rpc(path, body) {
  const res = await fetch(controlUrl + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

if (isTunnel) {
  const lIdx = argv.indexOf('-L');
  const spec = lIdx >= 0 ? argv[lIdx + 1] : '';
  const parts = spec.split(':');
  const localPort = Number(parts[1]);
  const remotePort = Number(parts[3]);
  const reply = await rpc('/tunnel', { argv, env, alias, localPort, remotePort });
  if (!reply.ok) {
    if (reply.stderr) process.stderr.write(reply.stderr);
    process.exit(reply.code ?? 255);
  }
  const sockets = new Set();
  const proxy = createServer((client) => {
    const upstream = createConnection({ host: '127.0.0.1', port: reply.remotePort ?? remotePort });
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    const drop = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', drop);
    upstream.on('error', drop);
    client.on('close', drop);
    upstream.on('close', drop);
  });
  proxy.on('error', (err) => {
    process.stderr.write(err.message + '\\n');
    process.exit(255);
  });
  proxy.listen(localPort, '127.0.0.1', () => {
    void rpc('/tunnel-registered', { alias, pid: process.pid, localPort });
  });
  const shutdown = () => {
    for (const s of sockets) s.destroy();
    proxy.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
} else {
  const chunks = [];
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) chunks.push(chunk);
  }
  const stdinBytes = Buffer.concat(chunks).length;
  const reply = await rpc('/command', { argv, env, alias, command: remoteCommand, stdinBytes });
  if (reply.stdout) process.stdout.write(reply.stdout);
  if (reply.stderr) process.stderr.write(reply.stderr);
  process.exit(reply.code ?? 0);
}
`;

export interface FakeSshHarness {
  readonly rootDir: string;
  readonly sshBin: string;
  readonly mainVersion: string;
  readonly calls: RecordedSshCall[];
  readonly activeTunnelPids: Map<string, Set<number>>;
  createMachine(options?: {
    id?: string;
    version?: string;
    localHandoff?: boolean;
    nodeVersion?: string;
    missingNode?: boolean;
    runtimeInstalled?: boolean;
    activeRuns?: Array<{ status: string }>;
    failRunsIndex?: boolean;
    startServer?: boolean;
    cannotPersistCommand?: string;
    unmanagedPorts?: number[];
    managedStarterInstallId?: string;
  }): Promise<FakeRemoteMachineConfig>;
  pointAlias(alias: string, machine: FakeRemoteMachineConfig): void;
  getMachine(alias: string): FakeRemoteMachineConfig | undefined;
  killTunnels(alias: string): void;
  bootstrapDeps(overrides?: HostBootstrapDeps): HostBootstrapDeps;
  cleanup(): Promise<void>;
}

function unquoteShellWords(command: string): string[] {
  const words: string[] = [];
  const regex = /'((?:[^'\\]|'\\''|\\.)*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(command)) !== null) {
    if (match[1] !== undefined) {
      words.push(match[1].replaceAll("'\\''", "'"));
    } else if (match[2] !== undefined) {
      words.push(match[2]);
    }
  }
  return words;
}

function argValue(words: string[], flag: string): string | undefined {
  const idx = words.indexOf(flag);
  return idx >= 0 ? words[idx + 1] : undefined;
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  // bound: simulated SSH hang for timeout testing in fake-ssh harness
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function handleProbeCommand(machine: FakeRemoteMachineConfig, mainVersion: string) {
  if (machine.missingNode) {
    return { code: 0, stdout: `${JSON.stringify({ ok: false, code: 'missing-node' })}\n`, stderr: '' };
  }
  const runtimeDir = join(machine.home.data, 'runtime', mainVersion);
  const runtimeEntry = join(runtimeDir, 'dist', 'hsq.js');
  const { claim } = readHostServerState(machine.home, undefined, { isProcessLive: () => false });
  const prefix = machine.probeBanner ? `${machine.probeBanner}\n` : '';
  return {
    code: 0,
    stdout: `${prefix}${JSON.stringify({
      ok: true,
      nodePath: process.execPath,
      nodeVersion: machine.nodeVersion ?? '24.21.0',
      platform: 'linux',
      dataDir: machine.home.data,
      configDir: machine.home.config,
      runtimeDir,
      runtimeEntry,
      runtimeInstalled: machine.runtimeInstalled ?? true,
      installId: machine.probeInstallId === undefined ? machine.installId : machine.probeInstallId,
      serverClaim: claim && !machine.hideServerClaim ? { version: claim.version, starterInstallId: claim.starterInstallId } : null,
    })}\n`,
    stderr: '',
  };
}

function handleInstallCommand(machine: FakeRemoteMachineConfig, mainVersion: string, stdinBytes: number) {
  if (machine.interruptInstall) {
    const tempDir = join(machine.home.data, `.runtime-tmp-${mainVersion}-interrupted`);
    mkdirSync(join(tempDir, 'pkg'), { recursive: true });
    writeFileSync(join(tempDir, 'owner.json'), JSON.stringify({ pid: 999_999 }), 'utf8');
    return { code: 2, stdout: '', stderr: 'tar: Unexpected EOF in archive\n' };
  }
  if (stdinBytes === 0) {
    return { code: 2, stdout: '', stderr: 'tar: empty archive\n' };
  }
  machine.runtimeInstalled = true;
  const runtimeDir = join(machine.home.data, 'runtime', mainVersion);
  mkdirSync(join(runtimeDir, 'dist'), { recursive: true });
  return {
    code: 0,
    stdout: `${JSON.stringify({
      ok: true,
      action: 'install-runtime',
      version: mainVersion,
      runtimeDir,
      alreadyInstalled: false,
      prunedVersions: [],
    })}\n`,
    stderr: '',
  };
}

function jsonReply(payload: unknown, code = 0) {
  return { code, stdout: `${JSON.stringify(payload)}\n`, stderr: '' };
}

function handleFakeStatus(
  machine: FakeRemoteMachineConfig,
  starterId: string,
  pinnedPort: number | undefined,
  mainVersion: string,
  isProcessLive: () => boolean,
) {
  const snap = readHostServerState(machine.home, starterId || undefined, { isProcessLive });
  const liveClaim = snap.claimLive && snap.claim ? snap.claim : null;
  const leases = (machine.unmanagedPorts ?? []).map((port, i) => ({
    pid: 7000 + i,
    port,
    instance: `u-${i}`,
    installId: machine.installId,
  }));
  const pinnedAlive = pinnedPort !== undefined
    && (liveClaim?.port === pinnedPort || leases.some((l) => l.port === pinnedPort) || machine.server?.port === pinnedPort);
  let state: string = 'stopped';
  if (snap.paused) state = 'paused';
  else if (pinnedPort !== undefined) state = pinnedAlive ? 'ready' : 'unreachable';
  else if (liveClaim) state = liveClaim.phase === 'running' ? 'ready' : 'starting';
  else if (leases.length === 1) state = 'ready';
  else if (leases.length > 1) state = 'several-servers';
  return jsonReply({
    ok: true,
    version: mainVersion,
    installId: machine.installId,
    dbPath: snap.dbPath,
    paused: snap.paused,
    claim: liveClaim
      ? {
          pid: liveClaim.pid,
          phase: liveClaim.phase,
          port: liveClaim.port,
          version: liveClaim.version,
          starterInstallId: liveClaim.starterInstallId,
          ...(starterId ? { managedByStarter: liveClaim.starterInstallId === starterId } : {}),
        }
      : null,
    leases,
    state,
  });
}

async function handleFakeStop(
  machine: FakeRemoteMachineConfig,
  starterId: string,
  forUpdate: boolean,
  isProcessLive: () => boolean,
  killTunnelsForMachine: () => void,
) {
  if (machine.beforeStopCommit) await machine.beforeStopCommit();
  const paused = pauseAndReadHostServerClaim(machine.home, starterId, { isProcessLive }, { keepExisting: forUpdate });
  const pausedAt = paused.pausedAt !== undefined ? { pausedAt: paused.pausedAt } : {};
  machine.onStopCommitted?.();
  if (!paused.ownedLiveClaim) {
    return jsonReply({
      ok: true,
      action: 'stop',
      starterInstallId: starterId,
      paused: true,
      stopped: false,
      reason: paused.claimLive && paused.claim ? 'owned-by-other-home' : 'no-managed-server',
      ...pausedAt,
    });
  }
  const owned = paused.ownedLiveClaim;
  if (machine.stopSignalFailure) {
    return jsonReply({
      ok: true, action: 'stop', starterInstallId: starterId, paused: true, stopped: false,
      pid: owned.pid, phase: owned.phase, port: owned.port, reason: machine.stopSignalFailure, ...pausedAt,
    }, 1);
  }
  machine.managedRunning = false;
  machine.holdStarting = false;
  killTunnelsForMachine();
  return jsonReply({
    ok: true, action: 'stop', starterInstallId: starterId, paused: true, stopped: true,
    pid: owned.pid, phase: owned.phase, port: owned.port, reason: 'stopped', ...pausedAt,
  });
}

async function handleFakeResume(machine: FakeRemoteMachineConfig, starterId: string, pausedAt: string | undefined) {
  if (machine.beforeResumeCommit) await machine.beforeResumeCommit();
  if (machine.failResume) {
    return { code: 255, stdout: '', stderr: 'ssh: resume connection lost\n' };
  }
  const resumed = resumeHostServer(machine.home, starterId, pausedAt);
  machine.onResumeCommitted?.();
  return jsonReply({ ok: true, action: 'resume', starterInstallId: starterId, paused: resumed.paused, wasPaused: resumed.wasPaused });
}

function handleFakeActiveTasks(machine: FakeRemoteMachineConfig, pinnedPort: number | undefined) {
  if (!machine.server || machine.server.failRunsIndex) {
    return { code: 1, stdout: '', stderr: 'Could not query running tasks on remote server\n' };
  }
  const activeCount = machine.server.activeRuns.filter((r) => ['queued', 'running', 'waiting'].includes(r.status)).length;
  return jsonReply({ ok: true, action: 'active-tasks', port: pinnedPort ?? machine.server.port, activeCount });
}

function managedReadyReply(
  claim: { pid: number; port: number | null; version: string; starterInstallId: string },
  starterId: string,
  installId: string,
) {
  return jsonReply({
    status: 'ready',
    ownership: 'managed',
    port: claim.port!,
    pid: claim.pid,
    version: claim.version,
    starterInstallId: claim.starterInstallId,
    managedByStarter: claim.starterInstallId === starterId,
    installId,
  });
}

function resolveFakePinnedEnsure(
  machine: FakeRemoteMachineConfig,
  snap: ReturnType<typeof readHostServerState>,
  starterId: string,
  pinnedPort: number,
) {
  if (snap.claimLive && snap.claim?.phase === 'running' && snap.claim.port === pinnedPort) {
    return managedReadyReply(snap.claim, starterId, machine.installId);
  }
  if ((machine.unmanagedPorts ?? []).includes(pinnedPort) || machine.server?.port === pinnedPort) {
    return jsonReply({ status: 'ready', ownership: 'unmanaged', port: pinnedPort, installId: machine.installId });
  }
  return jsonReply({ status: 'unreachable', port: pinnedPort, reason: `no server on port ${pinnedPort}`, installId: machine.installId });
}

function resolveFakeUnmanagedEnsure(machine: FakeRemoteMachineConfig) {
  const unmanaged = machine.unmanagedPorts ?? [];
  if (unmanaged.length === 1) {
    return jsonReply({ status: 'ready', ownership: 'unmanaged', port: unmanaged[0]!, pid: 7000, installId: machine.installId });
  }
  if (unmanaged.length > 1) {
    const sorted = [...unmanaged].sort((a, b) => a - b);
    return jsonReply({
      status: 'several-servers',
      ports: sorted,
      reason: `${sorted.length} unmanaged servers are running on ports ${sorted.join(', ')}; pin one with --port`,
      installId: machine.installId,
    });
  }
  return undefined;
}

async function handleFakeEnsure(
  machine: FakeRemoteMachineConfig,
  starterId: string,
  pinnedPort: number | undefined,
  mainVersion: string,
  isProcessLive: () => boolean,
) {
  if (machine.beforeEnsureCommit) await machine.beforeEnsureCommit();
  const snap = readHostServerState(machine.home, starterId, { isProcessLive });
  if (snap.paused) return jsonReply({ status: 'paused', starterInstallId: starterId, installId: machine.installId });
  if (pinnedPort !== undefined) return resolveFakePinnedEnsure(machine, snap, starterId, pinnedPort);
  if (snap.claimLive && snap.claim?.phase === 'running' && snap.claim.port !== null) {
    return managedReadyReply(snap.claim, starterId, machine.installId);
  }
  const unmanagedReply = resolveFakeUnmanagedEnsure(machine);
  if (unmanagedReply) return unmanagedReply;
  if (machine.cannotPersistCommand) {
    return jsonReply({
      status: 'cannot-persist',
      operatorCommand: machine.cannotPersistCommand,
      reason: 'logind ends user processes (KillUserProcesses=yes)',
      installId: machine.installId,
    });
  }

  if (!machine.server) {
    machine.server = await startFakeRemoteHttpServer({ installId: machine.installId, version: mainVersion });
  } else if (!machine.managedRunning) {
    machine.server.version = mainVersion;
  }

  const claimRes = claimHostServerStart(
    machine.home,
    { pid: 8800, startToken: 'tok-8800', version: mainVersion, starterInstallId: starterId },
    { isProcessLive },
  );
  if (claimRes.outcome === 'paused') return jsonReply({ status: 'paused', starterInstallId: starterId, installId: machine.installId });
  if (machine.holdStarting) return jsonReply({ status: 'error', code: 'timeout', error: 'Timed out waiting for starting server' }, 1);
  const markRes = markHostServerRunning(
    machine.home,
    { pid: 8800, startToken: 'tok-8800', port: machine.server.port, starterInstallId: starterId },
    { isProcessLive: () => true },
  );
  if (markRes.outcome === 'paused') return jsonReply({ status: 'paused', starterInstallId: starterId, installId: machine.installId });
  machine.managedRunning = true;
  machine.managedSpawnCount = (machine.managedSpawnCount ?? 0) + 1;
  machine.managedVersion = mainVersion;
  machine.managedStarterInstallId = starterId;
  return jsonReply({
    status: 'ready', ownership: 'managed', port: machine.server.port, pid: 8800,
    version: mainVersion, starterInstallId: starterId, managedByStarter: true,
    startMethod: 'systemd-user', installId: machine.installId,
  });
}

async function handleHostServerSubcommand(
  machine: FakeRemoteMachineConfig,
  words: string[],
  mainVersion: string,
  killTunnelsForMachine: () => void,
) {
  const hsIdx = words.indexOf('host-server');
  const action = words[hsIdx + 1] ?? '';
  const starterId = argValue(words, '--starter-id') ?? '';
  const portRaw = argValue(words, '--port');
  const pinnedPort = portRaw ? Number(portRaw) : undefined;
  const isProcessLive = () => Boolean(machine.managedRunning || machine.holdStarting);

  if (action === 'status') return handleFakeStatus(machine, starterId, pinnedPort, mainVersion, isProcessLive);
  if (action === 'stop') return handleFakeStop(machine, starterId, words.includes('--for-update'), isProcessLive, killTunnelsForMachine);
  if (action === 'resume') return handleFakeResume(machine, starterId, argValue(words, '--paused-at'));
  if (action === 'active-tasks') return handleFakeActiveTasks(machine, pinnedPort);
  if (action === 'ensure') return handleFakeEnsure(machine, starterId, pinnedPort, mainVersion, isProcessLive);
  return { code: 1, stdout: '', stderr: `unknown fake host-server action: ${action}\n` };
}

/** Create a disposable fake-`ssh` harness for S3b tests. */
export async function createFakeSshHarness(options: { mainVersion?: string } = {}): Promise<FakeSshHarness> {
  const rootDir = mkdtempSync(join(tmpdir(), 'hsq-fake-ssh-'));
  const mainVersion = options.mainVersion ?? '0.19.0-test';
  const sshBin = join(rootDir, 'fake-ssh.mjs');
  writeFileSync(sshBin, FAKE_SSH_SCRIPT, 'utf8');
  chmodSync(sshBin, 0o755);

  const calls: RecordedSshCall[] = [];
  const machinesByAlias = new Map<string, FakeRemoteMachineConfig>();
  const allMachines: FakeRemoteMachineConfig[] = [];
  const activeTunnelPids = new Map<string, Set<number>>();

  const killTunnelsForAlias = (alias: string) => {
    const pids = activeTunnelPids.get(alias);
    if (!pids) return;
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    }
    pids.clear();
  };

  interface RpcBody {
    argv?: string[];
    env?: Record<string, string>;
    alias?: string;
    command?: string;
    stdinBytes?: number;
    remotePort?: number;
    pid?: number;
  }

  const dispatchTunnelRpc = (alias: string, body: RpcBody, machine: FakeRemoteMachineConfig | undefined) => {
    calls.push({ argv: body.argv ?? [], envKeys: Object.keys(body.env ?? {}).sort(), env: body.env ?? {}, alias, mode: 'tunnel' });
    if (!machine) return { ok: false, code: 255, stderr: `ssh: Could not resolve hostname ${alias}\n` };
    if (machine.unreachable) return { ok: false, code: machine.unreachable.code ?? 255, stderr: `${machine.unreachable.stderr}\n` };
    if (machine.tunnelFailStderr) return { ok: false, code: 255, stderr: `${machine.tunnelFailStderr}\n` };
    return { ok: true, remotePort: body.remotePort };
  };

  const dispatchCommandRpc = async (alias: string, body: RpcBody, machine: FakeRemoteMachineConfig | undefined) => {
    const command = body.command ?? '';
    calls.push({ argv: body.argv ?? [], envKeys: Object.keys(body.env ?? {}).sort(), env: body.env ?? {}, alias, mode: 'command', command });
    if (!machine) return { code: 255, stdout: '', stderr: `ssh: Could not resolve hostname ${alias}: Name or service not known\nsecond line\n` };
    if (machine.hangMs) await sleepMs(machine.hangMs);
    if (machine.unreachable) return { code: machine.unreachable.code ?? 255, stdout: '', stderr: `${machine.unreachable.stderr}\n` };
    if (command.includes('NODE_BIN=$(command -v node')) return handleProbeCommand(machine, mainVersion);
    if (command.includes('tar -xzf -')) return handleInstallCommand(machine, mainVersion, body.stdinBytes ?? 0);
    if (command.includes('host-server')) {
      return handleHostServerSubcommand(machine, unquoteShellWords(command), mainVersion, () => {
        for (const [mappedAlias, mappedMachine] of machinesByAlias) {
          if (mappedMachine === machine) killTunnelsForAlias(mappedAlias);
        }
      });
    }
    return { code: 1, stdout: '', stderr: `unexpected fake ssh command: ${command}\n` };
  };

  const controlServer = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcBody;
    const reply = (payload: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    const alias = body.alias ?? '';
    if (req.url === '/tunnel-registered') {
      const set = activeTunnelPids.get(alias) ?? new Set<number>();
      if (body.pid) set.add(body.pid);
      activeTunnelPids.set(alias, set);
      reply({ ok: true });
      return;
    }
    const machine = machinesByAlias.get(alias);
    if (req.url === '/tunnel') {
      reply(dispatchTunnelRpc(alias, body, machine));
      return;
    }
    reply(await dispatchCommandRpc(alias, body, machine));
  });

  await new Promise<void>((resolve) => controlServer.listen(0, '127.0.0.1', resolve));
  const addr = controlServer.address();
  const controlPort = typeof addr === 'object' && addr ? addr.port : 0;
  const controlUrl = `http://127.0.0.1:${controlPort}`;

  // Build a wrapper script that injects FAKE_SSH_CONTROL_URL without needing it in `ssh` env.
  const wrappedBin = join(rootDir, 'ssh');
  writeFileSync(
    wrappedBin,
    `#!/bin/sh\nFAKE_SSH_CONTROL_URL=${JSON.stringify(controlUrl)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(sshBin)} "$@"\n`,
    'utf8',
  );
  chmodSync(wrappedBin, 0o755);

  let machineSeq = 0;

  return {
    rootDir,
    sshBin: wrappedBin,
    mainVersion,
    calls,
    activeTunnelPids,
    async createMachine(opts = {}) {
      const id = opts.id ?? `remote-${++machineSeq}`;
      const homeDir = join(rootDir, `machine-${id}`);
      const home = Home.sandbox(homeDir);
      const installId = readInstallMarker(home.root)!.installId;
      let server: FakeRemoteServerHandle | undefined;
      if (opts.startServer !== false) {
        server = await startFakeRemoteHttpServer({
          installId,
          version: opts.version ?? mainVersion,
          localHandoff: opts.localHandoff ?? false,
          activeRuns: opts.activeRuns ?? [],
          failRunsIndex: opts.failRunsIndex ?? false,
        });
      }
      const machine: FakeRemoteMachineConfig = {
        id,
        home,
        installId,
        nodeVersion: opts.nodeVersion ?? '24.21.0',
        missingNode: opts.missingNode,
        runtimeInstalled: opts.runtimeInstalled ?? true,
        server,
        unmanagedPorts: opts.unmanagedPorts,
        cannotPersistCommand: opts.cannotPersistCommand,
      };
      if (opts.managedStarterInstallId && server) {
        const version = opts.version ?? mainVersion;
        claimHostServerStart(home, { pid: 8800, startToken: 'tok-8800', version, starterInstallId: opts.managedStarterInstallId }, { isProcessLive: () => false });
        markHostServerRunning(home, { pid: 8800, startToken: 'tok-8800', port: server.port, starterInstallId: opts.managedStarterInstallId }, { isProcessLive: () => true });
        machine.managedRunning = true;
        machine.managedStarterInstallId = opts.managedStarterInstallId;
        machine.managedVersion = version;
      }
      allMachines.push(machine);
      return machine;
    },
    pointAlias(alias, machine) {
      machinesByAlias.set(alias, machine);
    },
    getMachine(alias) {
      return machinesByAlias.get(alias);
    },
    killTunnels: killTunnelsForAlias,
    bootstrapDeps(overrides = {}) {
      return {
        sshBin: wrappedBin,
        mainVersion,
        requiredNode: '>=24.21.0',
        streamArchive: async (dest) => {
          dest.end(Buffer.from('fake-tar-gz-bytes'));
          await new Promise<void>((resolve, reject) => {
            dest.once('finish', resolve);
            dest.once('error', reject);
          });
        },
        ...overrides,
      };
    },
    async cleanup() {
      for (const alias of activeTunnelPids.keys()) killTunnelsForAlias(alias);
      for (const machine of allMachines) {
        await machine.server?.close();
      }
      await new Promise<void>((resolve) => controlServer.close(() => resolve()));
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

/** Convenience reader for verifying `hosts.json` on disk. */
export function readRawHostsJson(home: Home): { hosts: Array<Record<string, unknown>> } {
  return JSON.parse(readFileSync(home.hosts, 'utf8')) as { hosts: Array<Record<string, unknown>> };
}
