/**
 * Remote host-server controller (`ensure`, `status`, `stop`, `resume`, spec § Architecture 2
 * step 3 & § 6, hearsay-tools/squawk#4539).
 *
 * - `ensure` never claims with its own process: it reads `host-server.db` and live cockpit leases,
 *   spawns `hsq serve --no-project` in hosted mode on loopback with `--start-claim` only when
 *   needed and a persistence-checked start method exists, and polls until the server reaches
 *   `running` or a terminal outcome is observed.
 * - `stop` writes the pause record and reads the claim in one `BEGIN IMMEDIATE` transaction, then
 *   signals only the process recorded in a live claim owned by this starter home (verified by pid
 *   and startToken, in phase `starting` or `running`). Unmanaged servers are never stopped.
 * - `resume` removes the pause record for this starter home in one `BEGIN IMMEDIATE` transaction.
 * - An update stops with `forUpdate`, which never changes an earlier pause record, and resumes with
 *   the `pausedAt` of the record it wrote, which never removes another one.
 */
import { createConnection } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  HostServerActiveTasksResult,
  HostServerEnsureResult,
  HostServerStartMethod,
  HostServerStatusResult,
  HostServerStopResult,
  HostServerResumeResult,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import { pidExists, processStartToken, sameIncarnation, type RecordedProcess } from '../../core/process-stat.ts';
import type { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import { readCockpitLeases, type CockpitLease } from '../../home/leases.ts';
import {
  HostServerStoreError,
  pauseAndReadHostServerClaim,
  readHostServerState,
  resumeHostServer,
  type HostServerClaim,
} from '../../host-server-store.ts';
import {
  detectStartMethod,
  spawnHostServerProcess,
  type SpawnHostServerInput,
  type SpawnedHostServer,
  type StartMethodDetection,
  type StartMethodsDeps,
} from './start-methods.ts';

const DEFAULT_ENSURE_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_STOP_GRACE_MS = 10_000;
const DEFAULT_STOP_KILL_WAIT_MS = 1_000;
const LOOPBACK_PROBE_TIMEOUT_MS = 1_500;
const ACTIVE_TASKS_FETCH_TIMEOUT_MS = 5_000;
const ACTIVE_RUN_STATUSES = new Set(['queued', 'running', 'waiting']);

export interface HostServerOpsDeps {
  isProcessLive?: ((entry: RecordedProcess) => boolean) | undefined;
  readLeases?: ((home: Home) => CockpitLease[]) | undefined;
  probeLoopbackPort?: ((port: number) => Promise<boolean>) | undefined;
  detectStartMethod?: (() => Promise<StartMethodDetection>) | undefined;
  spawnServer?: ((input: SpawnHostServerInput) => Promise<SpawnedHostServer>) | undefined;
  startMethodsDeps?: StartMethodsDeps | undefined;
  entryArgv?: readonly string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  nowMs?: (() => number) | undefined;
  waitMs?: ((ms: number) => Promise<void>) | undefined;
  readStartToken?: ((pid: number) => string | undefined) | undefined;
  pidAlive?: ((pid: number) => boolean) | undefined;
  sendSignal?: ((pid: number, signal: NodeJS.Signals) => void) | undefined;
  readOwnVersion?: (() => string) | undefined;
  fetch?: typeof fetch | undefined;
}

export function defaultProbeLoopbackPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(LOOPBACK_PROBE_TIMEOUT_MS, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function safeReadInstallId(home: Home): string | undefined {
  try {
    return readInstallMarker(home.root)?.installId;
  } catch {
    return undefined;
  }
}

function readLiveLeases(home: Home, deps: HostServerOpsDeps): CockpitLease[] {
  if (deps.readLeases) return deps.readLeases(home);
  if (!readInstallMarker(home.root)) return [];
  return readCockpitLeases(home);
}

function readLeasesForEnsure(
  home: Home,
  deps: HostServerOpsDeps,
): { ok: true; leases: CockpitLease[] } | { ok: false; result: HostServerEnsureResult } {
  try {
    return { ok: true, leases: readLiveLeases(home, deps) };
  } catch (error) {
    return {
      ok: false,
      result: {
        status: 'error',
        code: 'unreadable-leases',
        error: `Cannot read cockpit leases: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
}

function buildManagedReady(
  claim: HostServerClaim,
  starterInstallId: string,
  installId: string | undefined,
  startMethod: HostServerStartMethod | undefined,
): Extract<HostServerEnsureResult, { status: 'ready' }> {
  return {
    status: 'ready',
    ownership: 'managed',
    port: claim.port!,
    pid: claim.pid,
    version: claim.version,
    starterInstallId: claim.starterInstallId,
    managedByStarter: claim.starterInstallId === starterInstallId,
    ...(startMethod !== undefined ? { startMethod } : {}),
    ...(installId !== undefined ? { installId } : {}),
  };
}

async function resolvePinnedPort(
  port: number,
  claim: HostServerClaim | undefined,
  claimLive: boolean,
  leases: readonly CockpitLease[],
  starterInstallId: string,
  installId: string | undefined,
  deps: HostServerOpsDeps,
): Promise<HostServerEnsureResult> {
  if (claimLive && claim?.phase === 'running' && claim.port === port) {
    return buildManagedReady(claim, starterInstallId, installId, undefined);
  }
  const matchingLease = leases.find((lease) => lease.port === port);
  if (matchingLease) {
    return {
      status: 'ready',
      ownership: 'unmanaged',
      port: matchingLease.port,
      pid: matchingLease.pid,
      ...(installId !== undefined ? { installId } : {}),
    };
  }
  const probe = deps.probeLoopbackPort ?? defaultProbeLoopbackPort;
  if (await probe(port)) {
    return {
      status: 'ready',
      ownership: 'unmanaged',
      port,
      ...(installId !== undefined ? { installId } : {}),
    };
  }
  return {
    status: 'unreachable',
    port,
    reason: `no server on port ${port}`,
    ...(installId !== undefined ? { installId } : {}),
  };
}

function evaluateLeases(
  leases: readonly CockpitLease[],
  installId: string | undefined,
): HostServerEnsureResult | undefined {
  if (leases.length === 1) {
    const only = leases[0]!;
    return {
      status: 'ready',
      ownership: 'unmanaged',
      port: only.port,
      pid: only.pid,
      ...(installId !== undefined ? { installId } : {}),
    };
  }
  if (leases.length > 1) {
    const ports = [...new Set(leases.map((lease) => lease.port))].sort((a, b) => a - b);
    const list = ports.length >= 2 ? ports : leases.map((lease) => lease.port).sort((a, b) => a - b);
    return {
      status: 'several-servers',
      ports: list,
      reason: `${leases.length} unmanaged servers are running on ports ${list.join(', ')}; pin one with --port`,
      ...(installId !== undefined ? { installId } : {}),
    };
  }
  return undefined;
}

export interface EnsureHostServerOptions {
  starterInstallId: string;
  port?: number | undefined;
  timeoutMs?: number | undefined;
  pollIntervalMs?: number | undefined;
}

type ReadSnapshotOutcome =
  | { ok: true; state: ReturnType<typeof readHostServerState> }
  | { ok: false; result: HostServerEnsureResult };

function readSnapshotForEnsure(home: Home, starterInstallId: string, deps: HostServerOpsDeps): ReadSnapshotOutcome {
  try {
    return { ok: true, state: readHostServerState(home, starterInstallId, { isProcessLive: deps.isProcessLive }) };
  } catch (error) {
    if (error instanceof HostServerStoreError) {
      return {
        ok: false,
        result: {
          status: 'error',
          code: error.code === 'unreadable' ? 'unreadable-store' : 'invalid-input',
          error: error.message,
          dbPath: error.dbPath,
        },
      };
    }
    throw error;
  }
}

async function attemptSpawnForEnsure(
  home: Home,
  starterInstallId: string,
  installId: string | undefined,
  deps: HostServerOpsDeps,
): Promise<
  | { ok: true; method: HostServerStartMethod; spawned: SpawnedHostServer }
  | { ok: false; result: HostServerEnsureResult }
> {
  const detect = deps.detectStartMethod ?? (() => detectStartMethod(deps.startMethodsDeps));
  const checked = await detect();
  if (!checked.ok) {
    return {
      ok: false,
      result: {
        status: 'cannot-persist',
        operatorCommand: checked.operatorCommand,
        reason: checked.reason,
        ...(installId !== undefined ? { installId } : {}),
      },
    };
  }
  const spawnFn = deps.spawnServer ?? ((input) => spawnHostServerProcess(input, deps.startMethodsDeps));
  try {
    const spawned = await spawnFn({
      method: checked.method,
      home,
      starterInstallId,
      entryArgv: deps.entryArgv,
      env: deps.env,
    });
    return { ok: true, method: checked.method, spawned };
  } catch (error) {
    return {
      ok: false,
      result: {
        status: 'error',
        code: 'start-failed',
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function evaluateLeasesForEnsure(
  home: Home,
  installId: string | undefined,
  deps: HostServerOpsDeps,
): HostServerEnsureResult | undefined {
  const loaded = readLeasesForEnsure(home, deps);
  if (!loaded.ok) return loaded.result;
  return evaluateLeases(loaded.leases, installId);
}

async function resolvePinnedPortForEnsure(
  home: Home,
  port: number,
  state: ReturnType<typeof readHostServerState>,
  starterInstallId: string,
  installId: string | undefined,
  deps: HostServerOpsDeps,
): Promise<HostServerEnsureResult> {
  const loaded = readLeasesForEnsure(home, deps);
  if (!loaded.ok) return loaded.result;
  return resolvePinnedPort(port, state.claim, state.claimLive, loaded.leases, starterInstallId, installId, deps);
}

/**
 * `hsq host-server ensure`: inspect `host-server.db` and cockpit leases, spawn a hosted server
 * with `--start-claim` only when needed and persistence is verified, and wait until ready or a
 * terminal outcome is reached.
 */
export async function ensureHostServer(
  home: Home,
  options: EnsureHostServerOptions,
  deps: HostServerOpsDeps = {},
): Promise<HostServerEnsureResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ENSURE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const nowMs = deps.nowMs ?? Date.now;
  const waitMs = deps.waitMs ?? ((ms: number) => sleep(ms));
  const deadline = nowMs() + timeoutMs;

  let spawned: SpawnedHostServer | undefined;
  let startMethod: HostServerStartMethod | undefined;

  while (true) {
    const snapshot = readSnapshotForEnsure(home, options.starterInstallId, deps);
    if (!snapshot.ok) return snapshot.result;
    const { state } = snapshot;

    const installId = safeReadInstallId(home);
    if (state.paused) {
      return { status: 'paused', starterInstallId: options.starterInstallId, ...(installId !== undefined ? { installId } : {}) };
    }
    if (options.port !== undefined) {
      return resolvePinnedPortForEnsure(home, options.port, state, options.starterInstallId, installId, deps);
    }

    if (state.claimLive && state.claim) {
      if (state.claim.phase === 'running' && state.claim.port !== null) {
        return buildManagedReady(state.claim, options.starterInstallId, installId, startMethod);
      }
    } else {
      const leaseOutcome = evaluateLeasesForEnsure(home, installId, deps);
      if (leaseOutcome) return leaseOutcome;

      if (!spawned) {
        const started = await attemptSpawnForEnsure(home, options.starterInstallId, installId, deps);
        if (!started.ok) return started.result;
        startMethod = started.method;
        spawned = started.spawned;
      }
    }

    if (nowMs() >= deadline) {
      return { status: 'error', code: 'timeout', error: `Timed out after ${timeoutMs}ms waiting for host server to start.` };
    }
    await waitMs(pollIntervalMs);
  }
}

export interface HostServerStatusOptions {
  starterInstallId?: string | undefined;
  port?: number | undefined;
}

/** Pure read-only status of the remote host server store and live cockpit leases. */
export async function getHostServerStatus(
  home: Home,
  options: HostServerStatusOptions = {},
  deps: HostServerOpsDeps = {},
): Promise<HostServerStatusResult> {
  const snapshot = readHostServerState(home, options.starterInstallId, { isProcessLive: deps.isProcessLive });
  const leases = readLiveLeases(home, deps);
  const installId = safeReadInstallId(home) ?? null;
  const liveClaim = snapshot.claimLive && snapshot.claim ? snapshot.claim : undefined;

  let derivedState: HostServerStatusResult['state'];
  if (snapshot.paused) {
    derivedState = 'paused';
  } else if (options.port !== undefined) {
    const pinned = await resolvePinnedPort(
      options.port,
      snapshot.claim,
      snapshot.claimLive,
      leases,
      options.starterInstallId ?? '',
      installId ?? undefined,
      deps,
    );
    derivedState = pinned.status === 'ready' ? 'ready' : 'unreachable';
  } else if (liveClaim) {
    derivedState = liveClaim.phase === 'running' ? 'ready' : 'starting';
  } else if (leases.length === 1) {
    derivedState = 'ready';
  } else if (leases.length > 1) {
    derivedState = 'several-servers';
  } else {
    derivedState = 'stopped';
  }

  return {
    ok: true,
    version: deps.readOwnVersion ? deps.readOwnVersion() : '0.0.0',
    installId,
    dbPath: snapshot.dbPath,
    paused: snapshot.paused,
    claim: liveClaim
      ? {
          pid: liveClaim.pid,
          phase: liveClaim.phase,
          port: liveClaim.port,
          version: liveClaim.version,
          starterInstallId: liveClaim.starterInstallId,
          ...(options.starterInstallId !== undefined
            ? { managedByStarter: liveClaim.starterInstallId === options.starterInstallId }
            : {}),
        }
      : null,
    leases: leases.map((lease) => ({
      pid: lease.pid,
      port: lease.port,
      instance: lease.instance,
      installId: lease.installId,
    })),
    state: derivedState,
  };
}

type SignalOutcome = 'stopped' | 'already-exited' | 'signal-failed' | 'unverifiable-process';

function isVerifiedIncarnation(
  pid: number,
  expectedToken: string,
  pidAlive: (pid: number) => boolean,
  readToken: (pid: number) => string | undefined,
): 'match' | 'gone' | 'unverifiable' {
  if (!pidAlive(pid)) return 'gone';
  const current = readToken(pid);
  if (current === undefined) return 'unverifiable';
  return sameIncarnation(expectedToken, current) ? 'match' : 'gone';
}

async function waitForIncarnationExit(
  pid: number,
  expectedToken: string,
  waitDurationMs: number,
  pidAlive: (pid: number) => boolean,
  readToken: (pid: number) => string | undefined,
  nowMs: () => number,
  waitMs: (ms: number) => Promise<void>,
): Promise<'gone' | 'match' | 'unverifiable'> {
  const deadline = nowMs() + waitDurationMs;
  while (true) {
    const state = isVerifiedIncarnation(pid, expectedToken, pidAlive, readToken);
    if (state !== 'match') return state;
    if (nowMs() >= deadline) return 'match';
    await waitMs(DEFAULT_POLL_INTERVAL_MS);
  }
}

async function signalVerifiedClaimProcess(
  claim: HostServerClaim,
  graceMs: number,
  deps: HostServerOpsDeps,
): Promise<SignalOutcome> {
  // Never signal a process without a verified startToken: protects against forged or reused PIDs.
  if (!claim.startToken) return 'unverifiable-process';

  const pidAlive = deps.pidAlive ?? pidExists;
  const readToken = deps.readStartToken ?? processStartToken;
  const sendSignal = deps.sendSignal ?? ((pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal); });
  const nowMs = deps.nowMs ?? Date.now;
  const waitMs = deps.waitMs ?? ((ms: number) => sleep(ms));

  const initial = isVerifiedIncarnation(claim.pid, claim.startToken, pidAlive, readToken);
  if (initial === 'gone') return 'already-exited';
  if (initial === 'unverifiable') return 'unverifiable-process';

  for (const [signal, waitDurationMs] of [
    ['SIGTERM', graceMs],
    ['SIGKILL', DEFAULT_STOP_KILL_WAIT_MS],
  ] as const) {
    const before = isVerifiedIncarnation(claim.pid, claim.startToken, pidAlive, readToken);
    if (before === 'gone') return 'stopped';
    if (before === 'unverifiable') return 'unverifiable-process';
    try {
      sendSignal(claim.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'stopped';
      return 'signal-failed';
    }
    const after = await waitForIncarnationExit(claim.pid, claim.startToken, waitDurationMs, pidAlive, readToken, nowMs, waitMs);
    if (after === 'gone') return 'stopped';
    if (after === 'unverifiable') return 'unverifiable-process';
  }
  return 'signal-failed';
}

export interface StopHostServerOptions {
  starterInstallId: string;
  graceMs?: number | undefined;
  /** Stop for an update: keep a pause record that is already there. */
  forUpdate?: boolean | undefined;
}

/**
 * `hsq host-server stop`: atomically record the pause for `starterInstallId` and read the start
 * claim, then signal ONLY a live claim owned by `starterInstallId` (verified by pid + startToken).
 */
export async function stopHostServer(
  home: Home,
  options: StopHostServerOptions,
  deps: HostServerOpsDeps = {},
): Promise<HostServerStopResult> {
  const paused = pauseAndReadHostServerClaim(home, options.starterInstallId, {
    isProcessLive: deps.isProcessLive,
  }, { keepExisting: options.forUpdate });
  const pausedAt = paused.pausedAt !== undefined ? { pausedAt: paused.pausedAt } : {};

  if (!paused.ownedLiveClaim) {
    return {
      ok: true,
      action: 'stop',
      starterInstallId: options.starterInstallId,
      paused: true,
      stopped: false,
      reason: paused.claimLive && paused.claim ? 'owned-by-other-home' : 'no-managed-server',
      ...pausedAt,
    };
  }

  const claim = paused.ownedLiveClaim;
  const outcome = await signalVerifiedClaimProcess(claim, options.graceMs ?? DEFAULT_STOP_GRACE_MS, deps);
  return {
    ok: true,
    action: 'stop',
    starterInstallId: options.starterInstallId,
    paused: true,
    stopped: outcome === 'stopped' || outcome === 'already-exited',
    pid: claim.pid,
    phase: claim.phase,
    port: claim.port,
    reason: outcome,
    ...pausedAt,
  };
}

/** `hsq host-server resume`: atomically remove the pause record for `starterInstallId`, or only the one written at `pausedAt`. */
export function resumeHostServerAction(
  home: Home,
  starterInstallId: string,
  pausedAt?: string,
): HostServerResumeResult {
  const result = resumeHostServer(home, starterInstallId, pausedAt);
  return {
    ok: true,
    action: 'resume',
    starterInstallId,
    paused: result.paused,
    wasPaused: result.wasPaused,
  };
}

async function fetchLocalJson(
  fetchFn: typeof fetch,
  url: string,
  port: number,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchFn(url, { signal: AbortSignal.timeout(ACTIVE_TASKS_FETCH_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`Could not query running tasks on 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    throw new Error(`Could not query running tasks on 127.0.0.1:${port}: HTTP ${response.status}`);
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`Invalid JSON from ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function collectProjectIds(payload: unknown, url: string): string[] {
  if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as { projects?: unknown }).projects)) {
    throw new Error(`Unexpected response shape from ${url}: missing projects array.`);
  }
  const { projects, bootProject } = payload as { projects: unknown[]; bootProject?: unknown };
  const ids = new Set<string>();
  const missing = new Set<string>();
  for (const item of projects) {
    if (typeof item !== 'object' || item === null || typeof (item as { id?: unknown }).id !== 'string' || (item as { id: string }).id.length === 0) {
      throw new Error(`Unexpected project row from ${url}: missing id.`);
    }
    const row = item as { id: string; status?: unknown };
    if (row.status === 'missing') missing.add(row.id);
    else ids.add(row.id);
  }
  if (typeof bootProject === 'string' && bootProject.length > 0 && !missing.has(bootProject)) {
    ids.add(bootProject);
  }
  return [...ids];
}

function countActiveRows(payload: unknown, url: string): number {
  if (!Array.isArray(payload)) {
    throw new Error(`Unexpected response shape from ${url}: expected run summary array.`);
  }
  let count = 0;
  for (const row of payload) {
    if (typeof row !== 'object' || row === null || typeof (row as { status?: unknown }).status !== 'string') {
      throw new Error(`Unexpected run row from ${url}: missing status.`);
    }
    if (ACTIVE_RUN_STATUSES.has((row as { status: string }).status)) count++;
  }
  return count;
}

/**
 * `hsq host-server active-tasks --port <n>`: count active (`queued` / `running` / `waiting`) root
 * tasks and live workers across every non-missing project on `127.0.0.1:<port>` via
 * `GET /api/v1/projects` and `GET /api/v1/p/:projectId/run-summaries`. Fails closed on any
 * network, HTTP, or payload-shape error so `hsq host update` never treats a failed read as zero
 * running tasks.
 */
export async function countActiveHostServerTasks(
  port: number,
  deps: Pick<HostServerOpsDeps, 'fetch'> = {},
): Promise<HostServerActiveTasksResult> {
  const fetchFn = deps.fetch ?? fetch;
  const projectsUrl = `http://127.0.0.1:${port}/api/v1/projects`;
  const projectIds = collectProjectIds(await fetchLocalJson(fetchFn, projectsUrl, port), projectsUrl);
  let activeCount = 0;
  for (const projectId of projectIds) {
    const runsUrl = `http://127.0.0.1:${port}/api/v1/p/${encodeURIComponent(projectId)}/run-summaries`;
    activeCount += countActiveRows(await fetchLocalJson(fetchFn, runsUrl, port), runsUrl);
  }
  return { ok: true, action: 'active-tasks', port, activeCount };
}
