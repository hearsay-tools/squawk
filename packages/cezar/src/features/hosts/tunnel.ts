/**
 * Managed SSH loopback tunnel (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`) and remote
 * server verification (`GET /api/v1/workspace/identity` + `GET /api/v1/health`,
 * spec § Architecture 2 steps 4–5, hearsay-tools/squawk#4539).
 *
 * The local port is picked by the operating system and never persisted to disk. The tunnel runs
 * as a direct child of the main server and terminates when the supervisor or server stops.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { workspaceIdentityResponseSchema, type WorkspaceIdentityResponse } from '@hearsay-tools/squawk/plugin/contract/workspace';
import {
  SSH_TUNNEL_READY_TIMEOUT_MS,
  buildSshLocalEnv,
  buildSshTunnelArgv,
  firstStderrLine,
  resolveIsolatedSshConfigPath,
  terminateSshChild,
  type SshTransportDeps,
} from './ssh.ts';

const TUNNEL_POLL_INTERVAL_MS = 50;
const TUNNEL_VERIFY_FETCH_TIMEOUT_MS = 4_000;
const MAX_TUNNEL_STDERR_BYTES = 32 * 1024;
const MAX_BIND_ATTEMPTS = 2;

export interface TunnelExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly reason: string;
}

export interface HostTunnel {
  readonly localPort: number;
  readonly remotePort: number;
  readonly pid: number | undefined;
  readonly exited: Promise<TunnelExitInfo>;
  close(): Promise<void>;
}

export interface TunnelDeps extends SshTransportDeps {
  pickLocalPort?: (() => Promise<number>) | undefined;
  fetch?: typeof fetch | undefined;
  nowMs?: (() => number) | undefined;
  waitMs?: ((ms: number) => Promise<void>) | undefined;
}

export type OpenTunnelResult =
  | {
      ok: true;
      tunnel: HostTunnel;
      identity: WorkspaceIdentityResponse;
      localHandoff: boolean;
    }
  | {
      ok: false;
      state: 'unreachable' | 'not-hosted';
      reason: string;
    };

/** Ask the operating system for an ephemeral loopback TCP port. Never stored on disk. */
export function pickFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    // oxlint-disable-next-line cez/probe-release-port -- ssh -L takes a numeric port; openSshTunnel reports a bind race and retries
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Could not allocate an ephemeral loopback port.')));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

type EndpointProbeResult =
  | { status: 'retry' }
  | { status: 'ready'; identity: WorkspaceIdentityResponse; localHandoff: boolean }
  | { status: 'failed'; state: 'unreachable' | 'not-hosted'; reason: string };

async function readHealthHostedFlag(
  localPort: number,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; localHandoff: boolean } | { ok: false; state: 'unreachable' | 'not-hosted'; reason: string }> {
  const fetchSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(TUNNEL_VERIFY_FETCH_TIMEOUT_MS)])
    : AbortSignal.timeout(TUNNEL_VERIFY_FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchFn(`http://127.0.0.1:${localPort}/api/v1/health`, { signal: fetchSignal });
  } catch (error) {
    return {
      ok: false,
      state: 'unreachable',
      reason: `Could not verify remote server health through tunnel: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!res.ok) {
    return { ok: false, state: 'unreachable', reason: `Remote /api/v1/health answered HTTP ${res.status}` };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, state: 'not-hosted', reason: 'Remote /api/v1/health did not return valid JSON; cannot verify hosted mode.' };
  }
  const caps = (body as { capabilities?: { localHandoff?: unknown } } | null)?.capabilities;
  if (typeof caps?.localHandoff !== 'boolean') {
    return { ok: false, state: 'not-hosted', reason: 'Remote /api/v1/health omitted capabilities.localHandoff; refusing non-hosted server.' };
  }
  return { ok: true, localHandoff: caps.localHandoff };
}

async function probeTunnelIdentity(
  localPort: number,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<EndpointProbeResult> {
  const fetchSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(TUNNEL_VERIFY_FETCH_TIMEOUT_MS)])
    : AbortSignal.timeout(TUNNEL_VERIFY_FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchFn(`http://127.0.0.1:${localPort}/api/v1/workspace/identity`, { signal: fetchSignal });
  } catch {
    return { status: 'retry' };
  }
  if (!res.ok) {
    return {
      status: 'failed',
      state: 'unreachable',
      reason: `Remote /api/v1/workspace/identity answered HTTP ${res.status}`,
    };
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    return {
      status: 'failed',
      state: 'unreachable',
      reason: 'Remote /api/v1/workspace/identity returned invalid JSON.',
    };
  }
  const parsed = workspaceIdentityResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: 'failed',
      state: 'unreachable',
      reason: 'Remote /api/v1/workspace/identity returned an unexpected shape.',
    };
  }
  const health = await readHealthHostedFlag(localPort, fetchFn, signal);
  if (!health.ok) {
    return { status: 'failed', state: health.state, reason: health.reason };
  }
  return { status: 'ready', identity: parsed.data, localHandoff: health.localHandoff };
}

interface SpawnedTunnelHandle {
  tunnel: HostTunnel;
  exitedNow: () => TunnelExitInfo | undefined;
  isAlive: () => boolean;
}

function spawnTunnelChild(
  sshAlias: string,
  localPort: number,
  remotePort: number,
  deps: TunnelDeps,
): SpawnedTunnelHandle {
  const spawnFn = deps.spawn ?? spawn;
  const argv = buildSshTunnelArgv(sshAlias, localPort, remotePort, {
    connectTimeoutSeconds: deps.connectTimeoutSeconds,
    sshConfigPath: resolveIsolatedSshConfigPath(deps.env),
  });
  const child = spawnFn(deps.sshBin ?? 'ssh', argv, {
    env: buildSshLocalEnv(deps.env),
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < MAX_TUNNEL_STDERR_BYTES) {
      stderr += chunk.toString('utf8');
    }
  });

  let exitInfo: TunnelExitInfo | undefined;
  const exited = new Promise<TunnelExitInfo>((resolve) => {
    const finish = (info: TunnelExitInfo) => {
      if (exitInfo) return;
      exitInfo = info;
      resolve(info);
    };
    child.once('error', (error) => {
      finish({ code: null, signal: null, reason: firstStderrLine(stderr, error.message) });
    });
    child.once('close', (code, signal) => {
      const fallback = signal
        ? `SSH tunnel exited with signal ${signal}`
        : `SSH tunnel exited with code ${String(code ?? 'unknown')}`;
      finish({ code, signal, reason: firstStderrLine(stderr, fallback) });
    });
  });

  const tunnel: HostTunnel = {
    localPort,
    remotePort,
    pid: child.pid,
    exited,
    close: async () => {
      await terminateSshChild(child);
      await exited;
    },
  };
  return {
    tunnel,
    exitedNow: () => exitInfo,
    isAlive: () => exitInfo === undefined && child.exitCode === null && child.signalCode === null,
  };
}

function isBindRaceReason(reason: string): boolean {
  return /address already in use|could not request local forwarding/i.test(reason);
}

async function openTunnelOnce(input: {
  sshAlias: string;
  remotePort: number;
  expectedInstallId: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  deps: TunnelDeps;
}): Promise<OpenTunnelResult & { bindRace?: boolean }> {
  const { sshAlias, remotePort, expectedInstallId, timeoutMs, signal, deps } = input;
  const pickPort = deps.pickLocalPort ?? pickFreeLoopbackPort;
  const fetchFn = deps.fetch ?? fetch;
  const nowMs = deps.nowMs ?? Date.now;
  const waitMs = deps.waitMs ?? ((ms: number) => delay(ms));

  const localPort = await pickPort();
  const { tunnel, exitedNow, isAlive } = spawnTunnelChild(sshAlias, localPort, remotePort, deps);
  const deadline = nowMs() + timeoutMs;

  while (true) {
    if (signal?.aborted) {
      await tunnel.close();
      return { ok: false, state: 'unreachable', reason: 'Tunnel setup aborted' };
    }
    const earlyExit = exitedNow();
    if (earlyExit) {
      return { ok: false, state: 'unreachable', reason: earlyExit.reason, bindRace: isBindRaceReason(earlyExit.reason) };
    }
    const probe = await probeTunnelIdentity(localPort, fetchFn, signal);
    if (probe.status === 'ready') {
      const exitAfterProbe = exitedNow();
      if (exitAfterProbe || !isAlive()) {
        const reason = exitAfterProbe?.reason ?? 'SSH tunnel exited during identity verification.';
        await tunnel.close();
        return { ok: false, state: 'unreachable', reason, bindRace: isBindRaceReason(reason) };
      }
      if (probe.identity.installId !== expectedInstallId) {
        await tunnel.close();
        return {
          ok: false,
          state: 'unreachable',
          reason: 'Local tunnel port answered with an unexpected install id (port collision).',
          bindRace: true,
        };
      }
      return { ok: true, tunnel, identity: probe.identity, localHandoff: probe.localHandoff };
    }
    if (probe.status === 'failed') {
      const exitAfterFail = exitedNow();
      await tunnel.close();
      if (exitAfterFail) {
        return { ok: false, state: 'unreachable', reason: exitAfterFail.reason, bindRace: isBindRaceReason(exitAfterFail.reason) };
      }
      return { ok: false, state: probe.state, reason: probe.reason };
    }
    if (nowMs() >= deadline) {
      await tunnel.close();
      return { ok: false, state: 'unreachable', reason: `SSH tunnel timed out after ${timeoutMs}ms` };
    }
    await waitMs(TUNNEL_POLL_INTERVAL_MS);
  }
}

/**
 * Open an SSH loopback tunnel to `127.0.0.1:<remotePort>` on `sshAlias` and verify it via
 * `GET /api/v1/workspace/identity` (requiring an exact match with `expectedInstallId` from
 * `ensure` over SSH while the SSH child stays alive) and `GET /api/v1/health`. Retries on a
 * fresh ephemeral port if another local process claimed the port first.
 */
export async function openSshTunnel(input: {
  sshAlias: string;
  remotePort: number;
  expectedInstallId: string;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  deps?: TunnelDeps | undefined;
}): Promise<OpenTunnelResult> {
  const timeoutMs = input.timeoutMs ?? SSH_TUNNEL_READY_TIMEOUT_MS;
  const deps = input.deps ?? {};
  for (let attempt = 0; attempt < MAX_BIND_ATTEMPTS; attempt++) {
    const result = await openTunnelOnce({
      sshAlias: input.sshAlias,
      remotePort: input.remotePort,
      expectedInstallId: input.expectedInstallId,
      timeoutMs,
      signal: input.signal,
      deps,
    });
    if (result.ok || !result.bindRace || attempt + 1 >= MAX_BIND_ATTEMPTS) {
      return result.ok
        ? { ok: true, tunnel: result.tunnel, identity: result.identity, localHandoff: result.localHandoff }
        : { ok: false, state: result.state, reason: result.reason };
    }
  }
  return { ok: false, state: 'unreachable', reason: 'SSH tunnel failed to bind a local loopback port.' };
}
