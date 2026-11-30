/**
 * Safe OpenSSH command runner and argv/environment builders for remote hosts
 * (spec § Architecture 2, hearsay-tools/squawk#4539).
 *
 * Security boundary (owner rule 2026-11-30: nothing is sent from one host to another):
 * - Every SSH call passes `BatchMode=yes`, `ForwardAgent=no`, `ForwardX11=no`, `RequestTTY=no`,
 *   `SetEnv=_=` (OpenSSH first-match-wins clears any config `SetEnv`), `ControlMaster=no`,
 *   `ControlPath=none`, `ControlPersist=no`, `ForkAfterAuthentication=no`, and `--`.
 * - Every SSH child runs with a minimal allowlisted local environment (`PATH`, `HOME`, `USER`,
 *   `LOGNAME`, `SSH_AUTH_SOCK`, `TMPDIR`). That scrubbed local environment is what blocks config
 *   `SendEnv` directives from transmitting main-host variables or credentials; a config `SendEnv`
 *   naming one of the six kept variables would still send it, which is acceptable because none is
 *   a credential (`SSH_AUTH_SOCK` is a local socket path and `ForwardAgent=no` blocks forwarding).
 * - Every call has both an OpenSSH `ConnectTimeout` and a hard process deadline that kills the
 *   child on expiry or abort.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import type { Writable } from 'node:stream';

export const SSH_CONNECT_TIMEOUT_SECONDS = 15;
export const SSH_KEEPALIVE_INTERVAL_SECONDS = 15;
export const SSH_KEEPALIVE_COUNT_MAX = 3;

export const SSH_PROBE_TIMEOUT_MS = 20_000;
export const SSH_INSTALL_TIMEOUT_MS = 180_000;
export const SSH_ENSURE_TIMEOUT_MS = 45_000;
export const SSH_STATUS_TIMEOUT_MS = 10_000;
export const SSH_CONTROL_TIMEOUT_MS = 30_000;
export const SSH_TUNNEL_READY_TIMEOUT_MS = 20_000;

const KILL_GRACE_MS = 1_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_REASON_CHARS = 300;

/**
 * Only local variables required for `ssh` itself to resolve binaries, `~/.ssh/config`, and local
 * agent keys (`ForwardAgent=no` ensures the agent socket is never forwarded).
 */
export const SSH_ALLOWED_LOCAL_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SSH_AUTH_SOCK',
  'TMPDIR',
] as const;

export type SshSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface SshTransportDeps {
  /** Override the `ssh` binary path (used by fake-`ssh` unit tests). */
  sshBin?: string | undefined;
  /** Override `child_process.spawn` (for unit tests). */
  spawn?: SshSpawnFn | undefined;
  /** Override source environment for `buildSshLocalEnv`. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Override OpenSSH `ConnectTimeout` in seconds. */
  connectTimeoutSeconds?: number | undefined;
}

export interface RunSshCommandOptions {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** Optional producer writing to the SSH child's stdin (e.g. runtime archive stream). */
  streamStdin?: ((stdin: Writable, child: ChildProcess) => Promise<void>) | undefined;
  deps?: SshTransportDeps | undefined;
}

export interface SshCommandResult {
  ok: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  reason?: string | undefined;
}

/** Build the scrubbed local environment passed to every `ssh` child process. */
export function buildSshLocalEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const entries: Array<[string, string | undefined]> = [
    ['PATH', baseEnv.PATH],
    ['HOME', baseEnv.HOME],
    ['USER', baseEnv.USER],
    ['LOGNAME', baseEnv.LOGNAME],
    ['SSH_AUTH_SOCK', baseEnv.SSH_AUTH_SOCK],
    ['TMPDIR', baseEnv.TMPDIR],
  ];
  const env: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * OpenSSH reads `/etc/passwd`'s `pw_dir/.ssh/config` rather than `$HOME/.ssh/config`. When the
 * caller explicitly overrides `HOME` to a different directory (compared by real path so a
 * symlinked home is not treated as overridden) that holds `.ssh/config`, pass
 * `-F <HOME>/.ssh/config` so `ssh` reads the same config file that `ssh-config.ts` reads.
 */
export function resolveIsolatedSshConfigPath(baseEnv: NodeJS.ProcessEnv = process.env): string | undefined {
  const overrideHome = baseEnv.HOME?.trim();
  if (!overrideHome) return undefined;
  let passwdHome: string | undefined;
  try {
    passwdHome = userInfo().homedir;
  } catch {
    passwdHome = undefined;
  }
  if (passwdHome !== undefined && canonicalPath(overrideHome) === canonicalPath(passwdHome)) {
    return undefined;
  }
  const candidate = join(overrideHome, '.ssh', 'config');
  return existsSync(candidate) ? candidate : undefined;
}

function commonSshOptions(options: { connectTimeoutSeconds?: number | undefined; sshConfigPath?: string | undefined } = {}): string[] {
  const connectTimeoutSeconds = options.connectTimeoutSeconds ?? SSH_CONNECT_TIMEOUT_SECONDS;
  return [
    ...(options.sshConfigPath ? ['-F', options.sshConfigPath] : []),
    '-o', 'BatchMode=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'RequestTTY=no',
    '-o', 'SetEnv=_=',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-o', 'ControlPersist=no',
    '-o', 'ForkAfterAuthentication=no',
    '-o', `ConnectTimeout=${connectTimeoutSeconds}`,
    '-o', `ServerAliveInterval=${SSH_KEEPALIVE_INTERVAL_SECONDS}`,
    '-o', `ServerAliveCountMax=${SSH_KEEPALIVE_COUNT_MAX}`,
  ];
}

/** Build the OpenSSH argv for a single non-interactive remote command call. */
export function buildSshCommandArgv(
  sshAlias: string,
  remoteCommand: string,
  options: { connectTimeoutSeconds?: number | undefined; sshConfigPath?: string | undefined } = {},
): string[] {
  return [
    ...commonSshOptions(options),
    '-o', 'ClearAllForwardings=yes',
    '--',
    sshAlias,
    remoteCommand,
  ];
}

/** Build the OpenSSH argv for a loopback port-forwarding tunnel (`-N -L`). */
export function buildSshTunnelArgv(
  sshAlias: string,
  localPort: number,
  remotePort: number,
  options: { connectTimeoutSeconds?: number | undefined; sshConfigPath?: string | undefined } = {},
): string[] {
  return [
    '-N',
    ...commonSshOptions(options),
    '-o', 'ExitOnForwardFailure=yes',
    '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    '--',
    sshAlias,
  ];
}

/** Return the first non-empty line of `stderr` (bounded), or `fallback` when stderr is empty. */
export function firstStderrLine(stderr: string, fallback: string): string {
  for (const raw of stderr.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      return trimmed.length > MAX_REASON_CHARS ? `${trimmed.slice(0, MAX_REASON_CHARS - 1)}…` : trimmed;
    }
  }
  return fallback;
}

/** Terminate an SSH child cleanly (SIGTERM, then SIGKILL after a short grace). */
export function terminateSshChild(child: ChildProcess, graceMs = KILL_GRACE_MS): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      done();
    }, graceMs);
    killTimer.unref();
    child.once('close', done);
    child.once('error', done);
    try { child.kill('SIGTERM'); } catch { done(); }
  });
}

function appendBounded(chunks: Buffer[], totalBytes: { value: number }, chunk: Buffer): void {
  if (totalBytes.value >= MAX_OUTPUT_BYTES) return;
  const remaining = MAX_OUTPUT_BYTES - totalBytes.value;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  totalBytes.value += slice.length;
}

function failureReason(
  timedOut: boolean,
  aborted: boolean,
  timeoutMs: number,
  code: number | null,
  signal: NodeJS.Signals | null,
  stderr: string,
  stdinError: Error | undefined,
): string {
  if (aborted) return 'SSH command aborted';
  if (timedOut) return `SSH command timed out after ${timeoutMs}ms`;
  if (stdinError) return firstStderrLine(stderr, stdinError.message);
  const fallback = signal ? `SSH exited with signal ${signal}` : `SSH exited with code ${String(code ?? 'unknown')}`;
  return firstStderrLine(stderr, fallback);
}

function collectChildOutput(child: ChildProcess): { stdout: () => string; stderr: () => string } {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  const stdoutBytes = { value: 0 };
  const stderrBytes = { value: 0 };
  child.stdout?.on('data', (chunk: Buffer) => appendBounded(stdoutChunks, stdoutBytes, chunk));
  child.stderr?.on('data', (chunk: Buffer) => appendBounded(stderrChunks, stderrBytes, chunk));
  child.stdin?.on('error', () => undefined);
  return {
    stdout: () => Buffer.concat(stdoutChunks).toString('utf8'),
    stderr: () => Buffer.concat(stderrChunks).toString('utf8'),
  };
}

function waitForChildExit(child: ChildProcess): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error | undefined;
}> {
  return new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: null, signal: null, spawnError: error }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function runStdinStream(
  child: ChildProcess,
  streamStdin: RunSshCommandOptions['streamStdin'],
  onError: () => void,
): Promise<Error | undefined> {
  if (!streamStdin || !child.stdin) return undefined;
  try {
    await streamStdin(child.stdin, child);
    return undefined;
  } catch (error) {
    try { child.stdin.destroy(); } catch { /* ignore */ }
    onError();
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** Execute one remote command over SSH with strict env isolation, deadline, and abort support. */
export async function runSshCommand(
  sshAlias: string,
  remoteCommand: string,
  options: RunSshCommandOptions,
): Promise<SshCommandResult> {
  const deps = options.deps ?? {};
  if (options.signal?.aborted) {
    return { ok: false, code: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true, reason: 'SSH command aborted' };
  }

  const spawnFn = deps.spawn ?? spawn;
  const argv = buildSshCommandArgv(sshAlias, remoteCommand, {
    connectTimeoutSeconds: deps.connectTimeoutSeconds,
    sshConfigPath: resolveIsolatedSshConfigPath(deps.env),
  });
  const child = spawnFn(deps.sshBin ?? 'ssh', argv, {
    env: buildSshLocalEnv(deps.env),
    stdio: [options.streamStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const output = collectChildOutput(child);

  let timedOut = false;
  let aborted = false;
  const stopChild = () => { void terminateSshChild(child); };
  const timer = setTimeout(() => { timedOut = true; stopChild(); }, options.timeoutMs);
  timer.unref();
  const onAbort = () => { aborted = true; stopChild(); };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const exitPromise = waitForChildExit(child);
  const stdinError = await runStdinStream(child, options.streamStdin, stopChild);
  const { code, signal, spawnError } = await exitPromise;
  clearTimeout(timer);
  options.signal?.removeEventListener('abort', onAbort);

  const stdout = output.stdout();
  const stderr = output.stderr();
  if (spawnError) {
    return { ok: false, code: null, signal: null, stdout, stderr, timedOut, aborted, reason: firstStderrLine(stderr, spawnError.message) };
  }
  const ok = !timedOut && !aborted && !stdinError && code === 0;
  return {
    ok,
    code,
    signal,
    stdout,
    stderr,
    timedOut,
    aborted,
    ...(ok ? {} : { reason: failureReason(timedOut, aborted, options.timeoutMs, code, signal, stderr, stdinError) }),
  };
}
