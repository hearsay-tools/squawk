import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostServerEnsureResultSchema,
  hostServerResumeResultSchema,
  hostServerStatusResultSchema,
  hostServerStopResultSchema,
} from '@open-mercato/cezar-contract/hosts';
import { processStartToken } from '../../core/process-stat.ts';
import { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import {
  claimHostServerStart,
  hostServerDbPath,
  markHostServerRunning,
  readHostServerState,
} from '../../host-server-store.ts';
import {
  ensureHostServer,
  getHostServerStatus,
  resumeHostServerAction,
  stopHostServer,
} from './host-server.ts';
import { runHostServerCommand } from './host-server-cli.ts';

const STORE_MODULE_URL = new URL('../../host-server-store.ts', import.meta.url).href;
const PROCESS_STAT_URL = new URL('../../core/process-stat.ts', import.meta.url).href;
const TSX_IMPORT = import.meta.resolve('tsx');

/**
 * Tiny real child process that executes the exact `hsq serve --start-claim` SQLite claim
 * lifecycle (`claimHostServerStart` -> optional delay -> TCP listen -> `markHostServerRunning`)
 * so concurrent `ensure` and mid-start `stop` tests race across real OS processes.
 */
function writeContenderScript(dir: string): string {
  const scriptPath = join(dir, 'fake-serve.mjs');
  writeFileSync(
    scriptPath,
    `import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { claimHostServerStart, markHostServerRunning } from ${JSON.stringify(STORE_MODULE_URL)};
import { processStartToken } from ${JSON.stringify(PROCESS_STAT_URL)};

const args = process.argv.slice(2);
const starterIdx = args.indexOf('--start-claim');
const starterInstallId = starterIdx === -1 ? '' : args[starterIdx + 1];
const stateDir = process.env.TEST_STATE_DIR;
const startDelayMs = Number(process.env.TEST_START_DELAY_MS ?? '40');
const holdStarting = process.env.TEST_HOLD_STARTING === '1';
const gateFile = process.env.TEST_LISTEN_GATE_FILE;

const home = { state: stateDir };
const startToken = processStartToken(process.pid);
const claimed = claimHostServerStart(home, {
  pid: process.pid,
  startToken,
  version: '0.19.0',
  starterInstallId,
});
if (claimed.outcome !== 'claimed') {
  process.exit(0);
}
const listenAndPromote = () => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    const promoted = markHostServerRunning(home, {
      pid: process.pid,
      startToken,
      port: addr.port,
      starterInstallId,
    });
    if (promoted.outcome !== 'running') {
      server.close(() => process.exit(0));
      return;
    }
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
  });
};
if (holdStarting) {
  process.on('SIGTERM', () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (gateFile) {
  process.on('SIGTERM', () => process.exit(0));
  const timer = setInterval(() => {
    if (existsSync(gateFile)) {
      clearInterval(timer);
      listenAndPromote();
    }
  }, 20);
} else {
  setTimeout(listenAndPromote, startDelayMs);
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
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function spawnContender(scriptPath: string, extraEnv: Record<string, string> = {}) {
    return async (input: { starterInstallId: string; method: 'systemd-user' | 'detached' }) => {
      const child = spawn(
        process.execPath,
        ['--import', TSX_IMPORT, scriptPath, 'serve', '--no-project', '--no-open', '--port', '0', '--bind-host', '127.0.0.1', '--start-claim', input.starterInstallId],
        {
          stdio: 'ignore',
          env: { ...process.env, HSQ_REMOTE: '1', TEST_STATE_DIR: home.state, ...extraEnv },
        },
      );
      spawnedChildren.push(child);
      await new Promise<void>((res, rej) => {
        child.once('spawn', res);
        child.once('error', rej);
      });
      return { method: input.method, child };
    };
  }

  it('two automatic ensure calls at once end with exactly one serving server', async () => {
    const scriptPath = writeContenderScript(root);
    const deps = {
      detectStartMethod: async () => ({ ok: true as const, method: 'detached' as const }),
      spawnServer: spawnContender(scriptPath, { TEST_START_DELAY_MS: '60' }),
    };

    const [first, second] = await Promise.all([
      ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 10_000, pollIntervalMs: 20 }, deps),
      ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 10_000, pollIntervalMs: 20 }, deps),
    ]);

    expect(first.status).toBe('ready');
    expect(second.status).toBe('ready');
    if (first.status === 'ready' && second.status === 'ready') {
      expect(first.ownership).toBe('managed');
      expect(second.ownership).toBe('managed');
      expect(first.pid).toBeDefined();
      expect(first.pid).toBe(second.pid);
      expect(first.port).toBe(second.port);
    }

    // Stop cleans up the single winner process.
    const stopped = await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 });
    expect(stopped.stopped).toBe(true);
  });

  it('an automatic ensure killed after spawn and before listening, followed by a retry, ends with one serving server', async () => {
    const scriptPath = writeContenderScript(root);
    const gateFile = join(root, 'allow-listen');
    let spawnCount = 0;
    const baseSpawn = spawnContender(scriptPath, { TEST_LISTEN_GATE_FILE: gateFile });
    const countingSpawn = async (input: { starterInstallId: string; method: 'systemd-user' | 'detached' }) => {
      spawnCount++;
      return baseSpawn(input);
    };

    // First automatic ensure spawns, sees the starting claim, then is killed before the server listens.
    await expect(
      ensureHostServer(
        home,
        { starterInstallId: 'main-a', timeoutMs: 15_000, pollIntervalMs: 20 },
        {
          detectStartMethod: async () => ({ ok: true, method: 'detached' }),
          spawnServer: countingSpawn,
          waitMs: async (ms) => {
            if (readHostServerState(home, 'main-a').claimLive) {
              throw new Error('simulated-ensure-killed');
            }
            // bound: ensure poll interval while child commits its starting claim
            await new Promise((r) => setTimeout(r, ms));
          },
        },
      ),
    ).rejects.toThrow('simulated-ensure-killed');
    expect(spawnCount).toBe(1);
    expect(readHostServerState(home, 'main-a').claim?.phase).toBe('starting');

    // Retry reads the live starting claim, spawns nothing new, and returns once the server listens.
    let released = false;
    const retry = await ensureHostServer(
      home,
      { starterInstallId: 'main-a', timeoutMs: 15_000, pollIntervalMs: 20 },
      {
        detectStartMethod: async () => ({ ok: true, method: 'detached' }),
        spawnServer: countingSpawn,
        waitMs: async (ms) => {
          if (!released) {
            released = true;
            writeFileSync(gateFile, 'go');
          }
          // bound: ensure poll interval while child listens and promotes to running
          await new Promise((r) => setTimeout(r, ms));
        },
      },
    );
    expect(retry.status).toBe('ready');
    if (retry.status === 'ready') {
      expect(retry.ownership).toBe('managed');
      expect(retry.pid).toBeDefined();
      expect(retry.port).toBeGreaterThan(0);
    }
    expect(spawnCount).toBe(1);

    const stopped = await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 });
    expect(stopped.stopped).toBe(true);
  });

  it('stops a managed server while it is still in phase starting', async () => {
    const scriptPath = writeContenderScript(root);
    const spawned = await spawnContender(scriptPath, { TEST_HOLD_STARTING: '1' })({
      starterInstallId: 'main-a',
      method: 'detached',
    });

    await waitForStartingClaim(home, 'main-a');

    const beforeStop = readHostServerState(home, 'main-a');
    expect(beforeStop.claimLive).toBe(true);
    expect(beforeStop.claim?.phase).toBe('starting');
    expect(beforeStop.claim?.pid).toBe(spawned.child.pid);

    const stopped = await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 });
    expect(stopped).toMatchObject({
      ok: true,
      action: 'stop',
      paused: true,
      stopped: true,
      pid: spawned.child.pid,
      phase: 'starting',
      port: null,
      reason: 'stopped',
    });
    expect(readHostServerState(home, 'main-a').claimLive).toBe(false);
  });

  it('stop racing an automatic ensure from a second cockpit leaves no server in either order', async () => {
    const scriptPath = writeContenderScript(root);

    // Order A: server commits starting claim first, then stop commits pause and signals it.
    await spawnContender(scriptPath, { TEST_HOLD_STARTING: '1' })({
      starterInstallId: 'main-a',
      method: 'detached',
    });
    await waitForStartingClaim(home, 'main-a');
    const stoppedA = await stopHostServer(home, { starterInstallId: 'main-a', graceMs: 3_000 });
    expect(stoppedA.stopped).toBe(true);
    const nextEnsureA = await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 });
    expect(nextEnsureA).toMatchObject({ status: 'paused', starterInstallId: 'main-a' });
    expect(readHostServerState(home, 'main-a').claimLive).toBe(false);

    // Order B: pause is already committed before a spawned server tries to claim.
    const spawnedB = await spawnContender(scriptPath, { TEST_START_DELAY_MS: '10' })({
      starterInstallId: 'main-a',
      method: 'detached',
    });
    await new Promise<void>((res) => spawnedB.child.once('exit', () => res()));
    expect(readHostServerState(home, 'main-a').claimLive).toBe(false);
    const nextEnsureB = await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 });
    expect(nextEnsureB).toMatchObject({ status: 'paused', starterInstallId: 'main-a' });
  });

  it('stop and explicit start (resume + connect) end in the state of the later commit', async () => {
    // 1. Stop first, then explicit start (resume) -> pause cleared, ready to start.
    const stopFirst = await stopHostServer(home, { starterInstallId: 'main-a' });
    expect(stopFirst.paused).toBe(true);
    const explicitResume = resumeHostServerAction(home, 'main-a');
    expect(explicitResume).toEqual({
      ok: true,
      action: 'resume',
      starterInstallId: 'main-a',
      paused: false,
      wasPaused: true,
    });
    expect(readHostServerState(home, 'main-a').paused).toBe(false);

    // 2. Explicit start (resume) first, then stop -> pause record persists across restarts.
    resumeHostServerAction(home, 'main-a');
    await stopHostServer(home, { starterInstallId: 'main-a' });
    const afterRestartStatus = await getHostServerStatus(home, { starterInstallId: 'main-a' });
    expect(afterRestartStatus.paused).toBe(true);
    expect(afterRestartStatus.state).toBe('paused');
    const autoEnsureAfterStop = await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 });
    expect(autoEnsureAfterStop).toMatchObject({ status: 'paused', starterInstallId: 'main-a' });
  });

  it('pinned port never starts a server and never selects a managed server on another port', async () => {
    const isProcessLive = () => true;
    claimHostServerStart(home, { pid: 9001, startToken: 'tok-9001', version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive });
    markHostServerRunning(home, { pid: 9001, startToken: 'tok-9001', port: 45_000, starterInstallId: 'main-a' }, { isProcessLive });

    const spawnServer = vi.fn();
    const miss = await ensureHostServer(
      home,
      { starterInstallId: 'main-a', port: 4321, timeoutMs: 200 },
      { isProcessLive, readLeases: () => [], probeLoopbackPort: async () => false, spawnServer },
    );
    expect(miss).toMatchObject({ status: 'unreachable', port: 4321, reason: 'no server on port 4321' });
    expect(spawnServer).not.toHaveBeenCalled();

    // Pinned port matching the managed server adopts it.
    const hitManaged = await ensureHostServer(
      home,
      { starterInstallId: 'main-a', port: 45_000, timeoutMs: 200 },
      { isProcessLive, readLeases: () => [], spawnServer },
    );
    expect(hitManaged).toMatchObject({ status: 'ready', ownership: 'managed', port: 45_000, pid: 9001 });

    // Pinned port with a real listening unmanaged TCP server adopts it.
    const tcp = createServer();
    await new Promise<void>((res) => tcp.listen(0, '127.0.0.1', () => res()));
    try {
      const addr = tcp.address() as { port: number };
      const hitTcp = await ensureHostServer(
        home,
        { starterInstallId: 'main-a', port: addr.port, timeoutMs: 500 },
        { isProcessLive, readLeases: () => [], spawnServer },
      );
      expect(hitTcp).toMatchObject({ status: 'ready', ownership: 'unmanaged', port: addr.port });
      expect(spawnServer).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((res) => tcp.close(() => res()));
    }
  });

  it('adopts a single unmanaged lease without stopping it and reports several-servers for multiple leases', async () => {
    const marker = readInstallMarker(home.root)!;
    const singleLease = [{ pid: 8101, port: 4321, instance: 'default', installId: marker.installId }];
    const adopted = await ensureHostServer(
      home,
      { starterInstallId: 'main-a', timeoutMs: 200 },
      { readLeases: () => singleLease },
    );
    expect(adopted).toMatchObject({ status: 'ready', ownership: 'unmanaged', port: 4321, pid: 8101 });

    // Stop writes pause record but does not signal the unmanaged server.
    const sendSignal = vi.fn();
    const stopUnmanaged = await stopHostServer(home, { starterInstallId: 'main-a' }, { sendSignal });
    expect(stopUnmanaged).toMatchObject({ ok: true, paused: true, stopped: false, reason: 'no-managed-server' });
    expect(sendSignal).not.toHaveBeenCalled();

    // Resume, then simulate multiple unmanaged leases -> several-servers naming the ports.
    resumeHostServerAction(home, 'main-a');
    const multipleLeases = [
      { pid: 8101, port: 4325, instance: 'a', installId: marker.installId },
      { pid: 8102, port: 4321, instance: 'b', installId: marker.installId },
    ];
    const several = await ensureHostServer(
      home,
      { starterInstallId: 'main-a', timeoutMs: 200 },
      { readLeases: () => multipleLeases },
    );
    expect(several).toMatchObject({ status: 'several-servers', ports: [4321, 4325] });
  });

  it('handles deleted and forged start claims without signalling unverified processes', async () => {
    const marker = readInstallMarker(home.root)!;
    const isProcessLive = () => true;

    // 1. Deleted claim: server counts as unmanaged and stop signals nothing.
    claimHostServerStart(home, { pid: 9201, startToken: 'tok-9201', version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive });
    markHostServerRunning(home, { pid: 9201, startToken: 'tok-9201', port: 4329, starterInstallId: 'main-a' }, { isProcessLive });
    const db = new DatabaseSync(hostServerDbPath(home));
    db.exec('DELETE FROM start_claim');
    db.close();

    const adoptedAsUnmanaged = await ensureHostServer(
      home,
      { starterInstallId: 'main-a', timeoutMs: 200 },
      { readLeases: () => [{ pid: 9201, port: 4329, instance: 'default', installId: marker.installId }] },
    );
    expect(adoptedAsUnmanaged).toMatchObject({ status: 'ready', ownership: 'unmanaged', port: 4329 });

    const sendSignal = vi.fn();
    const stopDeleted = await stopHostServer(home, { starterInstallId: 'main-a' }, { sendSignal });
    expect(stopDeleted).toMatchObject({ paused: true, stopped: false, reason: 'no-managed-server' });
    expect(sendSignal).not.toHaveBeenCalled();

    // 2. Forged claim pointing to our own live PID with a wrong startToken: not live, not signalled.
    resumeHostServerAction(home, 'main-a');
    claimHostServerStart(home, { pid: process.pid, startToken: 'forged-wrong-token', version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive: () => false });
    const stopForgedWrong = await stopHostServer(home, { starterInstallId: 'main-a' }, { sendSignal });
    expect(stopForgedWrong).toMatchObject({ paused: true, stopped: false, reason: 'no-managed-server' });
    expect(sendSignal).not.toHaveBeenCalled();

    // 3. Forged claim pointing to a live PID with NO startToken: refused as unverifiable, never signalled.
    resumeHostServerAction(home, 'main-a');
    claimHostServerStart(home, { pid: process.pid, version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive: () => false });
    const stopForgedMissingToken = await stopHostServer(
      home,
      { starterInstallId: 'main-a' },
      { isProcessLive: () => true, sendSignal },
    );
    expect(stopForgedMissingToken).toMatchObject({ paused: true, stopped: false, reason: 'unverifiable-process' });
    expect(sendSignal).not.toHaveBeenCalled();
  });

  it('refuses unreadable host-server.db with its path and reports cannot-persist without spawning', async () => {
    // 1. cannot-persist starts nothing.
    const spawnServer = vi.fn();
    const cannotPersist = await ensureHostServer(
      home,
      { starterInstallId: 'main-a', timeoutMs: 200 },
      {
        readLeases: () => [],
        detectStartMethod: async () => ({
          ok: false,
          method: 'cannot-persist',
          operatorCommand: 'loginctl enable-linger alice',
          reason: 'KillUserProcesses=yes and linger off',
        }),
        spawnServer,
      },
    );
    expect(cannotPersist).toMatchObject({
      status: 'cannot-persist',
      operatorCommand: 'loginctl enable-linger alice',
    });
    expect(spawnServer).not.toHaveBeenCalled();

    // 2. Corrupt host-server.db is refused with its path and left untouched.
    const dbPath = hostServerDbPath(home);
    mkdirSync(home.state, { recursive: true });
    writeFileSync(dbPath, 'corrupt-bytes');
    const unreadable = await ensureHostServer(home, { starterInstallId: 'main-a', timeoutMs: 200 });
    expect(unreadable).toMatchObject({ status: 'error', code: 'unreadable-store', dbPath });
    expect(existsSync(dbPath)).toBe(true);
    expect(readFileSync(dbPath, 'utf8')).toBe('corrupt-bytes');
  });

  it('exposes ensure, status, stop, resume, and install-runtime via hsq host-server --json CLI', async () => {
    const runCli = async (argv: string[], ops = {}) => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runHostServerCommand(argv, {}, {
        home: () => home,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
        readOwnVersion: () => '0.19.0',
        ops,
      });
      return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
    };

    // status on fresh home
    const st = await runCli(['status', '--starter-id', 'main-a', '--json']);
    expect(st.code).toBe(0);
    expect(hostServerStatusResultSchema.parse(JSON.parse(st.stdout))).toMatchObject({
      ok: true,
      version: '0.19.0',
      paused: false,
      state: 'stopped',
    });

    // stop -> pause recorded
    const stopped = await runCli(['stop', '--starter-id', 'main-a', '--json']);
    expect(stopped.code).toBe(0);
    expect(hostServerStopResultSchema.parse(JSON.parse(stopped.stdout))).toMatchObject({
      ok: true,
      paused: true,
      stopped: false,
    });

    // automatic ensure while paused -> paused
    const ensPaused = await runCli(['ensure', '--starter-id', 'main-a', '--json']);
    expect(ensPaused.code).toBe(0);
    expect(hostServerEnsureResultSchema.parse(JSON.parse(ensPaused.stdout))).toMatchObject({
      status: 'paused',
      starterInstallId: 'main-a',
    });

    // explicit start: resume removes pause
    const resumed = await runCli(['resume', '--starter-id', 'main-a', '--json']);
    expect(resumed.code).toBe(0);
    expect(hostServerResumeResultSchema.parse(JSON.parse(resumed.stdout))).toMatchObject({
      ok: true,
      paused: false,
      wasPaused: true,
    });

    // usage error -> exit 64
    const bad = await runCli(['ensure', '--json']);
    expect(bad.code).toBe(64);
    expect(JSON.parse(bad.stdout)).toMatchObject({ status: 'error', code: 'invalid-input' });

    // ensure with real unreadable db -> exit 1 naming dbPath
    const dbPath = hostServerDbPath(home);
    writeFileSync(dbPath, 'not-sqlite');
    const corrupt = await runCli(['ensure', '--starter-id', 'main-a', '--json']);
    expect(corrupt.code).toBe(1);
    expect(hostServerEnsureResultSchema.parse(JSON.parse(corrupt.stdout))).toMatchObject({
      status: 'error',
      code: 'unreadable-store',
      dbPath,
    });
  });

  it('prevents home B from stopping a server managed by home A while allowing home B to adopt it', async () => {
    const isProcessLive = () => true;
    claimHostServerStart(home, { pid: 9301, startToken: 'tok-9301', version: '0.19.0', starterInstallId: 'main-a' }, { isProcessLive });
    markHostServerRunning(home, { pid: 9301, startToken: 'tok-9301', port: 45_100, starterInstallId: 'main-a' }, { isProcessLive });

    const adoptedByB = await ensureHostServer(home, { starterInstallId: 'main-b', timeoutMs: 200 }, { isProcessLive });
    expect(adoptedByB).toMatchObject({
      status: 'ready',
      ownership: 'managed',
      port: 45_100,
      starterInstallId: 'main-a',
      managedByStarter: false,
    });

    const sendSignal = vi.fn();
    const stopByB = await stopHostServer(home, { starterInstallId: 'main-b' }, { isProcessLive, sendSignal });
    expect(stopByB).toMatchObject({
      ok: true,
      paused: true,
      stopped: false,
      reason: 'owned-by-other-home',
    });
    expect(sendSignal).not.toHaveBeenCalled();
  });

  it('real processStartToken matches our own process incarnation', () => {
    // Sanity check that fileURLToPath + processStartToken work on this host.
    expect(fileURLToPath(STORE_MODULE_URL)).toContain('host-server-store.ts');
    const token = processStartToken(process.pid);
    if (process.platform === 'linux' || process.platform === 'darwin') {
      expect(typeof token).toBe('string');
      expect(token!.length).toBeGreaterThan(0);
    }
  });
});
