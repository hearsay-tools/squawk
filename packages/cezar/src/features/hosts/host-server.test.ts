import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostServerEnsureResultSchema,
  hostServerResumeResultSchema,
  hostServerStatusResultSchema,
  hostServerStopResultSchema,
} from '@open-mercato/cezar-contract/hosts';
import { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import { claimHostServerStart, hostServerDbPath, markHostServerRunning, readHostServerState } from '../../host-server-store.ts';
import { ensureHostServer, getHostServerStatus, resumeHostServerAction, stopHostServer } from './host-server.ts';
import { runHostServerCommand } from './host-server-cli.ts';

const STORE_MODULE_URL = new URL('../../host-server-store.ts', import.meta.url).href;
const PROCESS_STAT_URL = new URL('../../core/process-stat.ts', import.meta.url).href;
const TSX_IMPORT = import.meta.resolve('tsx');

/** Real child process running the exact `hsq serve --start-claim` claim/listen/promote lifecycle. */
function writeContenderScript(dir: string): string {
  const scriptPath = join(dir, 'fake-serve.mjs');
  writeFileSync(
    scriptPath,
    `import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { claimHostServerStart, markHostServerRunning } from ${JSON.stringify(STORE_MODULE_URL)};
import { processStartToken } from ${JSON.stringify(PROCESS_STAT_URL)};
const args = process.argv.slice(2);
const starterInstallId = args[args.indexOf('--start-claim') + 1] ?? '';
const home = { state: process.env.TEST_STATE_DIR };
const startToken = processStartToken(process.pid);
if (claimHostServerStart(home, { pid: process.pid, startToken, version: '0.19.0', starterInstallId }).outcome !== 'claimed') process.exit(0);
const listenAndPromote = () => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => {
    const r = markHostServerRunning(home, { pid: process.pid, startToken, port: s.address().port, starterInstallId });
    if (r.outcome !== 'running') { s.close(() => process.exit(0)); return; }
    process.on('SIGTERM', () => s.close(() => process.exit(0)));
  });
};
if (process.env.TEST_HOLD_STARTING === '1') {
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (process.env.TEST_LISTEN_GATE_FILE) {
  process.on('SIGTERM', () => process.exit(0));
  const t = setInterval(() => { if (existsSync(process.env.TEST_LISTEN_GATE_FILE)) { clearInterval(t); listenAndPromote(); } }, 20);
} else {
  setTimeout(listenAndPromote, Number(process.env.TEST_START_DELAY_MS ?? '40'));
}
`,
    'utf8',
  );
  return scriptPath;
}

async function waitForStartingClaim(home: Home, starterInstallId: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  // bound: child process must commit its starting claim before the test proceeds
  while (Date.now() < deadline) {
    const snap = readHostServerState(home, starterInstallId);
    if (snap.claimLive && snap.claim?.phase === 'starting') return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out waiting for child process to write starting claim');
}

describe('hsq host-server ensure|status|stop|resume (hearsay-tools/squawk#4539)', () => {
  let root: string;
  let home: Home;
  const spawnedChildren: ChildProcess[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-host-server-'));
    home = Home.sandbox(join(root, 'home'));
  });

  afterEach(() => {
    for (const child of spawnedChildren.splice(0)) {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function spawnContender(scriptPath: string, extraEnv: Record<string, string> = {}) {
    return async (input: { starterInstallId: string; method: 'systemd-user' | 'detached' }) => {
      const child = spawn(
        process.execPath,
        ['--import', TSX_IMPORT, scriptPath, 'serve', '--no-project', '--no-open', '--port', '0', '--bind-host', '127.0.0.1', '--start-claim', input.starterInstallId],
        { stdio: 'ignore', env: { ...process.env, HSQ_REMOTE: '1', TEST_STATE_DIR: home.state, ...extraEnv } },
      );
      spawnedChildren.push(child);
      await new Promise<void>((res, rej) => { child.once('spawn', res); child.once('error', rej); });
      return { method: input.method, child };
    };
  }

  const detachedMethod = async () => ({ ok: true as const, method: 'detached' as const });

  it('two automatic ensure calls at once end with exactly one serving server and the losing server exits', async () => {
    const deps = { detectStartMethod: detachedMethod, spawnServer: spawnContender(writeContenderScript(root), { TEST_START_DELAY_MS: '60' }) };
    const [first, second] = await Promise.all([
      ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 10_000, pollIntervalMs: 20 }, deps),
      ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 10_000, pollIntervalMs: 20 }, deps),
    ]);
    expect(first).toMatchObject({ status: 'ready', ownership: 'managed' });
    const winnerPid = first.status === 'ready' ? first.pid : -1;
    expect(second).toMatchObject({ status: 'ready', ownership: 'managed', pid: winnerPid, port: first.status === 'ready' ? first.port : -1 });
    for (const child of spawnedChildren) {
      if (child.pid === winnerPid) continue;
      if (child.exitCode === null) await new Promise<void>((res) => child.once('exit', () => res()));
      expect(child.exitCode).toBe(0);
    }
    expect((await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 })).stopped).toBe(true);
  });

  it('replaces a dead claim row by spawning and enforces ensure priority order when conditions overlap', async () => {
    // Dead claim row leads to a spawn that replaces it and reaches ready.
    claimHostServerStart(home, { pid: 999_999, startToken: 'dead-tok', version: '0.18.0', starterInstallId: 'main-a' }, { isProcessLive: () => false });
    const spawned = await ensureHostServer(
      home,
      { starterInstallId: 'main-a', timeoutMs: 10_000, pollIntervalMs: 20 },
      { detectStartMethod: detachedMethod, spawnServer: spawnContender(writeContenderScript(root), { TEST_START_DELAY_MS: '10' }), readLeases: () => [] },
    );
    expect(spawned).toMatchObject({ status: 'ready', ownership: 'managed', version: '0.19.0' });
    const livePort = spawned.status === 'ready' ? spawned.port : 0;

    // Running claim takes precedence over unmanaged leases when both exist at once.
    const marker = readInstallMarker(home.root)!;
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 }, {
      readLeases: () => [{ pid: 8101, port: 4321, instance: 'a', installId: marker.installId }, { pid: 8102, port: 4325, instance: 'b', installId: marker.installId }],
    })).toMatchObject({ status: 'ready', ownership: 'managed', port: livePort });

    // Pause takes precedence over a pinned port even when a live server answers on that port.
    expect((await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 })).stopped).toBe(true);
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', port: 45_000, timeoutMs: 200 }, {
      readLeases: () => [{ pid: 8101, port: 45_000, instance: 'a', installId: marker.installId }],
    })).toMatchObject({ status: 'paused', starterInstallId: 'main-a' });
  });

  it('an automatic ensure killed after spawn and before listening, followed by a retry, ends with one serving server', async () => {
    const gateFile = join(root, 'allow-listen');
    let spawnCount = 0;
    const baseSpawn = spawnContender(writeContenderScript(root), { TEST_LISTEN_GATE_FILE: gateFile });
    const countingSpawn = async (input: { starterInstallId: string; method: 'systemd-user' | 'detached' }) => { spawnCount++; return baseSpawn(input); };

    await expect(
      ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 15_000, pollIntervalMs: 20 }, {
        detectStartMethod: detachedMethod,
        spawnServer: countingSpawn,
        waitMs: async (ms) => {
          if (readHostServerState(home, 'main-a').claimLive) throw new Error('simulated-ensure-killed');
          // bound: ensure poll interval while child commits its starting claim
          await new Promise((r) => setTimeout(r, ms));
        },
      }),
    ).rejects.toThrow('simulated-ensure-killed');
    expect(spawnCount).toBe(1);
    expect(readHostServerState(home, 'main-a').claim?.phase).toBe('starting');

    let released = false;
    const retry = await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 15_000, pollIntervalMs: 20 }, {
      detectStartMethod: detachedMethod,
      spawnServer: countingSpawn,
      waitMs: async (ms) => {
        if (!released) { released = true; writeFileSync(gateFile, 'go'); }
        // bound: ensure poll interval while child listens and promotes to running
        await new Promise((r) => setTimeout(r, ms));
      },
    });
    expect(retry).toMatchObject({ status: 'ready', ownership: 'managed' });
    expect(spawnCount).toBe(1);
    expect((await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 })).stopped).toBe(true);
  });

  it('stops a managed server while it is still in phase starting', async () => {
    const spawned = await spawnContender(writeContenderScript(root), { TEST_HOLD_STARTING: '1' })({ starterInstallId: 'main-a', method: 'detached' });
    await waitForStartingClaim(home, 'main-a');

    expect(await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 })).toMatchObject({
      ok: true, action: 'stop', paused: true, stopped: true, pid: spawned.child.pid, phase: 'starting', port: null, reason: 'stopped',
    });
    expect(readHostServerState(home, 'main-a').claimLive).toBe(false);
  });

  it('a stop for an update ends the server and names its pause record', async () => {
    const spawned = await spawnContender(writeContenderScript(root), { TEST_HOLD_STARTING: '1' })({ starterInstallId: 'main-a', method: 'detached' });
    await waitForStartingClaim(home, 'main-a');

    const stopped = await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000, forUpdate: true });
    expect(stopped).toMatchObject({ stopped: true, pid: spawned.child.pid });
    expect(resumeHostServerAction(home, 'main-a', stopped.pausedAt)).toMatchObject({ paused: false, wasPaused: true });
  });

  it('stop racing an automatic ensure from a second cockpit leaves no server in either order', async () => {
    const scriptPath = writeContenderScript(root);
    // Order A: claim commits first, then stop writes pause and signals it.
    await spawnContender(scriptPath, { TEST_HOLD_STARTING: '1' })({ starterInstallId: 'main-a', method: 'detached' });
    await waitForStartingClaim(home, 'main-a');
    expect((await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 })).stopped).toBe(true);
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 })).toMatchObject({ status: 'paused', starterInstallId: 'main-a' });

    // Order B: pause is committed before a spawned server tries to claim.
    const spawnedB = await spawnContender(scriptPath, { TEST_START_DELAY_MS: '10' })({ starterInstallId: 'main-a', method: 'detached' });
    await new Promise<void>((res) => spawnedB.child.once('exit', () => res()));
    expect(readHostServerState(home, 'main-a').claimLive).toBe(false);
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 })).toMatchObject({ status: 'paused', starterInstallId: 'main-a' });
  });

  it('stop and explicit start (resume + connect) end in the state of the later commit', async () => {
    expect((await stopHostServer(home, { starterInstallId: 'main-a' })).paused).toBe(true);
    expect(resumeHostServerAction(home, 'main-a')).toEqual({ ok: true, action: 'resume', starterInstallId: 'main-a', paused: false, wasPaused: true });
    expect(readHostServerState(home, 'main-a').paused).toBe(false);

    await stopHostServer(home, { starterInstallId: 'main-a' });
    expect(await getHostServerStatus(home, { starterInstallId: 'main-a' })).toMatchObject({ paused: true, state: 'paused' });
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 })).toMatchObject({ status: 'paused', starterInstallId: 'main-a' });
  });

  it('pinned port never starts a server and never selects a managed server on another port', async () => {
    const isProcessLive = () => true;
    claimHostServerStart(home, { pid: 9001, startToken: 'tok-9001', version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive });
    markHostServerRunning(home, { pid: 9001, startToken: 'tok-9001', port: 45_000, starterInstallId: 'main-a' }, { isProcessLive });
    const spawnServer = vi.fn();

    expect(await ensureHostServer(home, { starterInstallId: 'main-a', port: 4321, timeoutMs: 200 }, { isProcessLive, readLeases: () => [], probeLoopbackPort: async () => false, spawnServer }))
      .toMatchObject({ status: 'unreachable', port: 4321 });
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', port: 45_000, timeoutMs: 200 }, { isProcessLive, readLeases: () => [], spawnServer }))
      .toMatchObject({ status: 'ready', ownership: 'managed', port: 45_000, pid: 9001 });

    const tcp = createServer();
    await new Promise<void>((res) => tcp.listen(0, '127.0.0.1', () => res()));
    try {
      const { port } = tcp.address() as { port: number };
      expect(await ensureHostServer(home, { starterInstallId: 'main-a', port, timeoutMs: 500 }, { isProcessLive, readLeases: () => [], spawnServer }))
        .toMatchObject({ status: 'ready', ownership: 'unmanaged', port });
    } finally {
      await new Promise<void>((res) => tcp.close(() => res()));
    }
    expect(spawnServer).not.toHaveBeenCalled();
  });

  it('adopts single unmanaged lease without stopping it, reports several-servers, and enforces per-home ownership', async () => {
    const marker = readInstallMarker(home.root)!;
    const sendSignal = vi.fn();
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 }, { readLeases: () => [{ pid: 8101, port: 4321, instance: 'default', installId: marker.installId }] }))
      .toMatchObject({ status: 'ready', ownership: 'unmanaged', port: 4321, pid: 8101 });
    expect(await stopHostServer(home, { starterInstallId: 'main-a' }, { sendSignal })).toMatchObject({ ok: true, paused: true, stopped: false, reason: 'no-managed-server' });

    resumeHostServerAction(home, 'main-a');
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 }, {
      readLeases: () => [{ pid: 8101, port: 4325, instance: 'a', installId: marker.installId }, { pid: 8102, port: 4321, instance: 'b', installId: marker.installId }],
    })).toMatchObject({ status: 'several-servers', ports: [4321, 4325] });

    // Home B adopts home A's managed server but cannot stop it.
    const isProcessLive = () => true;
    claimHostServerStart(home, { pid: 9301, startToken: 'tok-9301', version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive });
    markHostServerRunning(home, { pid: 9301, startToken: 'tok-9301', port: 45_100, starterInstallId: 'main-a' }, { isProcessLive });
    expect(await ensureHostServer(home, { starterInstallId: 'main-b', timeoutMs: 200 }, { isProcessLive }))
      .toMatchObject({ status: 'ready', ownership: 'managed', port: 45_100, starterInstallId: 'main-a', managedByStarter: false });
    expect(await stopHostServer(home, { starterInstallId: 'main-b' }, { isProcessLive, sendSignal }))
      .toMatchObject({ ok: true, paused: true, stopped: false, reason: 'owned-by-other-home' });
    expect(sendSignal).not.toHaveBeenCalled();
  });

  it('handles deleted and forged start claims without signalling unverified processes', async () => {
    const marker = readInstallMarker(home.root)!;
    const isProcessLive = () => true;
    const sendSignal = vi.fn();

    // Deleted claim -> server counts as unmanaged, stop signals nothing.
    claimHostServerStart(home, { pid: 9201, startToken: 'tok-9201', version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive });
    markHostServerRunning(home, { pid: 9201, startToken: 'tok-9201', port: 4329, starterInstallId: 'main-a' }, { isProcessLive });
    const db = new DatabaseSync(hostServerDbPath(home));
    db.exec('DELETE FROM start_claim');
    db.close();
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 }, { readLeases: () => [{ pid: 9201, port: 4329, instance: 'default', installId: marker.installId }] }))
      .toMatchObject({ status: 'ready', ownership: 'unmanaged', port: 4329 });
    expect(await stopHostServer(home, { starterInstallId: 'main-a' }, { sendSignal })).toMatchObject({ paused: true, stopped: false, reason: 'no-managed-server' });

    // Forged claim with wrong startToken or missing startToken -> never signalled.
    resumeHostServerAction(home, 'main-a');
    claimHostServerStart(home, { pid: process.pid, startToken: 'forged-wrong', version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive: () => false });
    expect(await stopHostServer(home, { starterInstallId: 'main-a' }, { sendSignal })).toMatchObject({ paused: true, stopped: false, reason: 'no-managed-server' });
    resumeHostServerAction(home, 'main-a');
    claimHostServerStart(home, { pid: process.pid, version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive: () => false });
    expect(await stopHostServer(home, { starterInstallId: 'main-a' }, { isProcessLive: () => true, sendSignal })).toMatchObject({ paused: true, stopped: false, reason: 'unverifiable-process' });
    expect(sendSignal).not.toHaveBeenCalled();
  });

  it('refuses unreadable host-server.db or lease errors, reports cannot-persist without spawning, and exposes --json CLI', async () => {
    const spawnServer = vi.fn();
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 }, {
      readLeases: () => { throw new Error('home lock busy'); },
      spawnServer,
    })).toMatchObject({ status: 'error', code: 'unreadable-leases' });
    expect(await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 }, {
      readLeases: () => [],
      detectStartMethod: async () => ({ ok: false, method: 'cannot-persist', operatorCommand: 'loginctl enable-linger alice', reason: 'KillUserProcesses=yes' }),
      spawnServer,
    })).toMatchObject({ status: 'cannot-persist', operatorCommand: 'loginctl enable-linger alice' });
    expect(spawnServer).not.toHaveBeenCalled();

    const runCli = async (argv: string[]) => {
      const stdout: string[] = [];
      const code = await runHostServerCommand(argv, {}, { home: () => home, stdout: (l) => stdout.push(l), stderr: () => {}, readOwnVersion: () => '0.19.0' });
      return { code, body: JSON.parse(stdout.join('\n')) as unknown };
    };

    const st = await runCli(['status', '--starter-id', 'main-a', '--json']);
    expect(st.code).toBe(0);
    expect(hostServerStatusResultSchema.parse(st.body)).toMatchObject({ ok: true, version: '0.19.0', paused: false, state: 'stopped' });

    const stopped = await runCli(['stop', '--starter-id', 'main-a', '--json']);
    expect(hostServerStopResultSchema.parse(stopped.body)).toMatchObject({ ok: true, paused: true, stopped: false });

    const ensPaused = await runCli(['ensure', '--starter-id', 'main-a', '--json']);
    expect(hostServerEnsureResultSchema.parse(ensPaused.body)).toMatchObject({ status: 'paused', starterInstallId: 'main-a' });

    const resumed = await runCli(['resume', '--starter-id', 'main-a', '--json']);
    expect(hostServerResumeResultSchema.parse(resumed.body)).toMatchObject({ ok: true, paused: false, wasPaused: true });

    // An update names its own pause with --paused-at; a stop by the user in between keeps the host paused.
    const updateStop = hostServerStopResultSchema.parse((await runCli(['stop', '--starter-id', 'main-a', '--for-update', '--json'])).body);
    const userStop = hostServerStopResultSchema.parse((await runCli(['stop', '--starter-id', 'main-a', '--json'])).body);
    const repeated = hostServerStopResultSchema.parse((await runCli(['stop', '--starter-id', 'main-a', '--for-update', '--json'])).body);
    expect(repeated.pausedAt).toBeUndefined();
    const kept = await runCli(['resume', '--starter-id', 'main-a', '--paused-at', updateStop.pausedAt!, '--json']);
    expect(hostServerResumeResultSchema.parse(kept.body)).toMatchObject({ paused: true, wasPaused: true });
    const emptyIdentity = await runCli(['resume', '--starter-id', 'main-a', '--paused-at', '', '--json']);
    expect(hostServerResumeResultSchema.parse(emptyIdentity.body)).toMatchObject({ paused: true });
    const cleared = await runCli(['resume', '--starter-id', 'main-a', '--paused-at', userStop.pausedAt!, '--json']);
    expect(hostServerResumeResultSchema.parse(cleared.body)).toMatchObject({ paused: false, wasPaused: true });

    expect((await runCli(['ensure', '--json'])).code).toBe(64);

    // Corrupt host-server.db is refused with its path and left untouched.
    const dbPath = hostServerDbPath(home);
    mkdirSync(home.state, { recursive: true });
    writeFileSync(dbPath, 'corrupt-bytes');
    const corrupt = await runCli(['ensure', '--starter-id', 'main-a', '--json']);
    expect(corrupt.code).toBe(1);
    expect(hostServerEnsureResultSchema.parse(corrupt.body)).toMatchObject({ status: 'error', code: 'unreadable-store', dbPath });
    expect(existsSync(dbPath) && readFileSync(dbPath, 'utf8') === 'corrupt-bytes').toBe(true);
  });
});
