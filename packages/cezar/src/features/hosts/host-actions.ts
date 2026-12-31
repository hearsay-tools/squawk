/**
 * Main-side remote host lifecycle actions (`stop`, `start`, `update`) over SSH
 * (spec § 6, hearsay-tools/squawk#4539).
 *
 * Every action verifies the remote `installId` against the saved entry FIRST before installing
 * anything, changing a pause record, or signalling any remote process.
 */
import {
  hostServerActiveTasksResultSchema,
  hostServerResumeResultSchema,
  hostServerStopResultSchema,
  type HostEntry,
  type HostServerStatusResult,
  type HostServerStopResult,
  type HostState,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import { compareSemVer, parseSemVer } from '@hearsay-tools/squawk/plugin/feature';
import type { Home } from '../../home/home.ts';
import { productIdentity } from '../../home/identity.ts';
import {
  bootstrapHost,
  buildHostServerCliCommand,
  checkRemoteHostStatus,
  formatIdentityChangedReason,
  installRemoteRuntime,
  parseJsonStdout,
  probeRemoteHost,
  readMainInstallId,
  resolveMeta,
  type BootstrapHostResult,
  type HostBootstrapDeps,
  type RemoteHostProbe,
} from './bootstrap.ts';
import { getHostById } from './registry.ts';
import { SSH_CONTROL_TIMEOUT_MS, SSH_STATUS_TIMEOUT_MS, runSshCommand } from './ssh.ts';
import { openSshTunnel } from './tunnel.ts';

export interface StopHostActionResult {
  readonly ok: boolean;
  readonly code:
    | 'stopped'
    | 'paused'
    | 'not_found'
    | 'unreachable'
    | 'needs-node'
    | 'identity-changed'
    | 'signal-failed'
    | 'unverifiable-process'
    | 'error';
  readonly state?: HostState | undefined;
  readonly reason: string;
  readonly stopped: boolean;
  readonly remoteResult?: HostServerStopResult | undefined;
}

export interface StartHostActionResult {
  readonly ok: boolean;
  readonly code: 'connected' | 'not_found' | 'identity-changed' | 'unreachable' | 'needs-node' | HostState | 'error';
  readonly state: HostState;
  readonly reason?: string | undefined;
  readonly wasPaused?: boolean | undefined;
  readonly bootstrap?: BootstrapHostResult | undefined;
}

export interface UpdateHostActionResult {
  readonly ok: boolean;
  readonly code:
    | 'updated'
    | 'up_to_date'
    | 'paused'
    | 'not_found'
    | 'unreachable'
    | 'needs-node'
    | 'identity-changed'
    | 'unmanaged_server'
    | 'newer_version'
    | 'active_tasks'
    | 'active_tasks_check_failed'
    | 'signal-failed'
    | 'stopped_paused'
    | 'error';
  readonly state?: HostState | undefined;
  readonly reason: string;
  readonly previousVersion?: string | undefined;
  readonly version?: string | undefined;
  readonly activeCount?: number | undefined;
  readonly bootstrap?: BootstrapHostResult | undefined;
}

interface ProbedRemote {
  ok: true;
  entry: HostEntry;
  mainInstallId: string;
  probe: RemoteHostProbe;
}
type VerifiedRemote = ProbedRemote & { status: HostServerStatusResult };
interface RemoteControlFailure {
  ok: false;
  code: 'not_found' | 'unreachable' | 'needs-node' | 'identity-changed';
  state?: HostState | undefined;
  reason: string;
}

/**
 * First half of the shared pre-flight for `stop`, `start`, and `update`. It changes nothing on the host:
 * 1. Re-read entry fresh.
 * 2. Probe over SSH.
 * 3. Compare remote install id BEFORE installing anything or running any control command.
 */
async function probeRemoteForControl(
  home: Home,
  hostId: string,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<ProbedRemote | RemoteControlFailure> {
  const loaded = getHostById(home, hostId);
  if (!loaded.host) {
    return { ok: false, code: 'not_found', reason: loaded.warning ?? `Host "${hostId}" was not found.` };
  }
  const entry = loaded.host;
  const mainInstallId = readMainInstallId(home);

  const probed = await probeRemoteHost(entry.sshAlias, deps, signal);
  if (!probed.ok) {
    return { ok: false, code: probed.state, state: probed.state, reason: probed.reason };
  }
  const { probe } = probed;

  // When `entry.installId` is unset (host has never connected yet), there is no recorded id to
  // compare against: `stop` may write this home's pause record, and `host-server stop` signals
  // ONLY a live claim whose `starterInstallId` matches this home.
  if (entry.installId !== undefined && probe.installId !== entry.installId) {
    return {
      ok: false,
      code: 'identity-changed',
      state: 'identity-changed',
      reason: formatIdentityChangedReason(entry, entry.installId, probe.installId),
    };
  }

  return { ok: true, entry, mainInstallId, probe };
}

/** Second half: ensure the runtime is installed, then read `host-server status` and re-verify install id. */
async function installAndReadStatus(
  probed: ProbedRemote,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<VerifiedRemote | RemoteControlFailure> {
  const { entry, mainInstallId } = probed;
  let { probe } = probed;
  if (!probe.runtimeInstalled) {
    const installed = await installRemoteRuntime(entry.sshAlias, probe, deps, signal);
    if (!installed.ok) {
      return { ok: false, code: 'unreachable', state: 'unreachable', reason: installed.reason };
    }
    probe = { ...probe, runtimeInstalled: true };
  }

  const statusRes = await checkRemoteHostStatus(entry.sshAlias, probe, mainInstallId, entry.port, deps, signal);
  if (!statusRes.ok) {
    return { ok: false, code: 'unreachable', state: 'unreachable', reason: statusRes.reason };
  }
  if (entry.installId !== undefined && statusRes.status.installId !== entry.installId) {
    return {
      ok: false,
      code: 'identity-changed',
      state: 'identity-changed',
      reason: formatIdentityChangedReason(entry, entry.installId, statusRes.status.installId),
    };
  }

  return { ok: true, entry, mainInstallId, probe, status: statusRes.status };
}

async function verifyRemoteIdentityForControl(
  home: Home,
  hostId: string,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<VerifiedRemote | RemoteControlFailure> {
  const probed = await probeRemoteForControl(home, hostId, deps, signal);
  return probed.ok ? installAndReadStatus(probed, deps, signal) : probed;
}

/**
 * `hsq host stop <id>`: verify install id first, write the remote pause record and signal ONLY a
 * managed server owned by this home, leaving unmanaged servers and unreachable machines untouched.
 */
export async function stopRemoteHost(
  home: Home,
  hostId: string,
  deps: HostBootstrapDeps = {},
  signal?: AbortSignal,
): Promise<StopHostActionResult> {
  const checked = await verifyRemoteIdentityForControl(home, hostId, deps, signal);
  if (!checked.ok) {
    return { ok: false, code: checked.code, state: checked.state, reason: checked.reason, stopped: false };
  }

  const cmd = buildHostServerCliCommand(checked.probe.nodePath, checked.probe.runtimeEntry, [
    'stop', '--starter-id', checked.mainInstallId, '--json',
  ]);
  const res = await runSshCommand(checked.entry.sshAlias, cmd, {
    timeoutMs: deps.controlTimeoutMs ?? SSH_CONTROL_TIMEOUT_MS,
    signal,
    deps,
  });
  const parsed = parseJsonStdout(res.stdout, hostServerStopResultSchema, 'host-server stop');
  if (!parsed.ok) {
    return {
      ok: false,
      code: 'unreachable',
      state: 'unreachable',
      reason: res.reason ?? parsed.reason,
      stopped: false,
    };
  }
  const stopData = parsed.data;
  if (stopData.reason === 'signal-failed' || stopData.reason === 'unverifiable-process') {
    return {
      ok: false,
      code: stopData.reason,
      state: 'paused',
      reason: `Host "${hostId}" is paused, but stopping its managed process failed (${stopData.reason}).`,
      stopped: false,
      remoteResult: stopData,
    };
  }
  const detail = stopData.stopped
    ? `Stopped managed server on ${checked.entry.sshAlias} and paused host "${hostId}".`
    : `Paused host "${hostId}" (${stopData.reason ?? 'no managed server running'}).`;
  return {
    ok: true,
    code: stopData.stopped ? 'stopped' : 'paused',
    state: 'paused',
    reason: detail,
    stopped: stopData.stopped,
    remoteResult: stopData,
  };
}

/**
 * Explicit start (`hsq host start <id>`, spec § 6 + hearsay-tools/squawk#4539 open point 6b):
 * compare remote install id FIRST (mismatch -> `identity-changed`, pause record untouched), then
 * run `hsq host-server resume` and connect.
 */
export async function startRemoteHost(
  home: Home,
  hostId: string,
  deps: HostBootstrapDeps = {},
  signal?: AbortSignal,
): Promise<StartHostActionResult> {
  const checked = await verifyRemoteIdentityForControl(home, hostId, deps, signal);
  if (!checked.ok) {
    return {
      ok: false,
      code: checked.code,
      state: checked.state ?? 'unreachable',
      reason: checked.reason,
    };
  }

  const resumeCmd = buildHostServerCliCommand(checked.probe.nodePath, checked.probe.runtimeEntry, [
    'resume', '--starter-id', checked.mainInstallId, '--json',
  ]);
  const res = await runSshCommand(checked.entry.sshAlias, resumeCmd, {
    timeoutMs: deps.controlTimeoutMs ?? SSH_CONTROL_TIMEOUT_MS,
    signal,
    deps,
  });
  if (!res.ok) {
    return { ok: false, code: 'unreachable', state: 'unreachable', reason: res.reason ?? 'Remote host-server resume failed' };
  }
  const parsed = parseJsonStdout(res.stdout, hostServerResumeResultSchema, 'host-server resume');
  if (!parsed.ok) {
    return { ok: false, code: 'unreachable', state: 'unreachable', reason: parsed.reason };
  }

  const bootstrap = await bootstrapHost(home, hostId, deps, { signal, preProbed: checked.probe });
  return {
    ok: bootstrap.state === 'connected',
    code: bootstrap.state,
    state: bootstrap.state,
    reason: bootstrap.reason,
    wasPaused: parsed.data.wasPaused,
    bootstrap,
  };
}

async function queryRemoteActiveTasks(
  sshAlias: string,
  probe: RemoteHostProbe,
  port: number,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<{ ok: true; activeCount: number } | { ok: false; reason: string }> {
  const cmd = buildHostServerCliCommand(probe.nodePath, probe.runtimeEntry, [
    'active-tasks', '--port', String(port), '--json',
  ]);
  const res = await runSshCommand(sshAlias, cmd, {
    timeoutMs: deps.statusTimeoutMs ?? SSH_STATUS_TIMEOUT_MS,
    signal,
    deps,
  });
  if (!res.ok) {
    return { ok: false, reason: res.reason ?? 'Could not query active tasks on remote server.' };
  }
  const parsed = parseJsonStdout(res.stdout, hostServerActiveTasksResultSchema, 'host-server active-tasks');
  return parsed.ok ? { ok: true, activeCount: parsed.data.activeCount } : { ok: false, reason: parsed.reason };
}

async function probeUnmanagedRemoteVersion(
  sshAlias: string,
  remotePort: number | undefined,
  expectedInstallId: string | null | undefined,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (remotePort === undefined || !expectedInstallId) return undefined;
  const opened = await openSshTunnel({
    sshAlias,
    remotePort,
    expectedInstallId,
    timeoutMs: deps.tunnelTimeoutMs,
    signal,
    deps,
  });
  if (!opened.ok) return undefined;
  const version = opened.identity.version;
  await opened.tunnel.close();
  return version;
}

async function checkActiveTasksBeforeUpdate(input: {
  hostId: string;
  sshAlias: string;
  probe: RemoteHostProbe;
  port: number | null;
  now: boolean;
  deps: HostBootstrapDeps;
  signal?: AbortSignal | undefined;
}): Promise<UpdateHostActionResult | undefined> {
  if (input.now || input.port === null) return undefined;
  const active = await queryRemoteActiveTasks(input.sshAlias, input.probe, input.port, input.deps, input.signal);
  if (!active.ok) {
    return {
      ok: false,
      code: 'active_tasks_check_failed',
      reason: `Refusing to update host "${input.hostId}": could not check running tasks (${active.reason}). Re-run with --now to force.`,
    };
  }
  if (active.activeCount > 0) {
    return {
      ok: false,
      code: 'active_tasks',
      activeCount: active.activeCount,
      reason: `Refusing to update host "${input.hostId}": ${active.activeCount} task(s) are still running. Wait for them to finish or re-run with --now.`,
    };
  }
  return undefined;
}

/** The refusal when `claim` is of a newer version than this server. A version that is not semver never refuses. */
function refuseNewerVersion(
  { entry, mainInstallId }: ProbedRemote,
  claim: { version: string; starterInstallId: string } | null,
  mainVersion: string,
): UpdateHostActionResult | undefined {
  const remote = claim && parseSemVer(claim.version);
  const main = parseSemVer(mainVersion);
  if (!claim || !remote || !main || compareSemVer(remote, main) <= 0) return undefined;
  const cmd = productIdentity().command;
  // Stop and start replace only a server that this home started, and never start one on a pinned port.
  const onPurpose = claim.starterInstallId === mainInstallId && entry.port === undefined
    ? ` To run ${mainVersion} there on purpose, run \`${cmd} host stop ${entry.id}\` and then \`${cmd} host start ${entry.id}\`.`
    : '';
  return {
    ok: false,
    code: 'newer_version',
    state: 'version-mismatch',
    previousVersion: claim.version,
    version: mainVersion,
    reason: `Host "${entry.id}" has version ${claim.version}, which is newer than this server (${mainVersion}). The host was not updated; update this server instead.${onPurpose}`,
  };
}

/** Stop for an update. `pausedAt` names the pause record it wrote; without it, the host was paused before. */
async function stopForUpdate(
  hostId: string,
  sshAlias: string,
  probe: RemoteHostProbe,
  mainInstallId: string,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<{ ok: true; pausedAt: string | undefined } | { ok: false; result: UpdateHostActionResult }> {
  const stopCmd = buildHostServerCliCommand(probe.nodePath, probe.runtimeEntry, ['stop', '--starter-id', mainInstallId, '--for-update', '--json']);
  const stopRes = await runSshCommand(sshAlias, stopCmd, {
    timeoutMs: deps.controlTimeoutMs ?? SSH_CONTROL_TIMEOUT_MS,
    signal,
    deps,
  });
  const parsed = parseJsonStdout(stopRes.stdout, hostServerStopResultSchema, 'host-server stop');
  if (!parsed.ok) {
    return { ok: false, result: { ok: false, code: 'unreachable', state: 'unreachable', reason: stopRes.reason ?? parsed.reason } };
  }
  if (parsed.data.reason === 'signal-failed' || parsed.data.reason === 'unverifiable-process') {
    return {
      ok: false,
      result: {
        ok: false,
        code: 'signal-failed',
        reason: `Could not stop managed server on host "${hostId}" (${parsed.data.reason}).`,
      },
    };
  }
  return { ok: true, pausedAt: parsed.data.pausedAt };
}

/** The user paused the host before or during the update: the old server is stopped and none is started. */
function pausedUpdateResult(hostId: string, previousVersion: string, mainVersion: string): UpdateHostActionResult {
  return {
    ok: true,
    code: 'paused',
    state: 'paused',
    previousVersion,
    version: mainVersion,
    reason: `Stopped old server (${previousVersion}) and installed runtime ${mainVersion}; host "${hostId}" remains paused.`,
  };
}

/** Remove the pause of this update only. A pause that the user wrote since the stop ends the update. */
async function resumeAfterUpdateStop(input: {
  hostId: string;
  sshAlias: string;
  probe: RemoteHostProbe;
  mainInstallId: string;
  pausedAt: string;
  previousVersion: string;
  mainVersion: string;
  deps: HostBootstrapDeps;
  signal?: AbortSignal | undefined;
}): Promise<UpdateHostActionResult | undefined> {
  const { hostId, sshAlias, probe, mainInstallId, pausedAt, previousVersion, mainVersion, deps, signal } = input;
  const resumeCmd = buildHostServerCliCommand(probe.nodePath, probe.runtimeEntry, [
    'resume', '--starter-id', mainInstallId, '--paused-at', pausedAt, '--json',
  ]);
  const resumeRes = await runSshCommand(sshAlias, resumeCmd, {
    timeoutMs: deps.controlTimeoutMs ?? SSH_CONTROL_TIMEOUT_MS,
    signal,
    deps,
  });
  const parsed = parseJsonStdout(resumeRes.stdout, hostServerResumeResultSchema, 'host-server resume');
  if (!resumeRes.ok || !parsed.ok) {
    const cmd = productIdentity().command;
    const detail = resumeRes.reason ?? 'Failed to clear update pause on remote host.';
    return {
      ok: false,
      code: 'stopped_paused',
      state: 'paused',
      previousVersion,
      version: mainVersion,
      reason: `Stopped old server (${previousVersion}) on host "${hostId}", but could not clear the pause record (${detail}). The server remains stopped and paused; run \`${cmd} host start ${hostId}\` to resume it.`,
    };
  }
  return parsed.data.paused ? pausedUpdateResult(hostId, previousVersion, mainVersion) : undefined;
}

function updateResultFromBootstrap(
  bootstrap: BootstrapHostResult,
  codeOnConnected: 'updated' | 'up_to_date',
  successReason: string,
  version: string,
  previousVersion?: string,
): UpdateHostActionResult {
  if (bootstrap.state === 'paused') {
    return {
      ok: true,
      code: 'paused',
      state: 'paused',
      ...(previousVersion !== undefined ? { previousVersion } : {}),
      version,
      reason: `Installed runtime ${version}, but the host was paused during the update and remains paused.`,
      bootstrap,
    };
  }
  const ok = bootstrap.state === 'connected';
  return {
    ok,
    code: ok ? codeOnConnected : 'error',
    state: bootstrap.state,
    ...(previousVersion !== undefined ? { previousVersion } : {}),
    version,
    reason: ok ? successReason : (bootstrap.reason ?? 'Failed to start updated remote server.'),
    bootstrap,
  };
}

async function updateManagedServer(input: {
  home: Home;
  hostId: string;
  entry: HostEntry;
  mainInstallId: string;
  mainVersion: string;
  probe: RemoteHostProbe;
  status: HostServerStatusResult;
  claim: NonNullable<HostServerStatusResult['claim']>;
  now: boolean;
  deps: HostBootstrapDeps;
  signal?: AbortSignal | undefined;
}): Promise<UpdateHostActionResult> {
  const { home, hostId, entry, mainInstallId, mainVersion, probe, status, claim, now, deps, signal } = input;
  if (claim.version === mainVersion && !status.paused) {
    const bootstrap = await bootstrapHost(home, hostId, deps, { signal, preProbed: probe });
    return updateResultFromBootstrap(bootstrap, 'up_to_date', `Host "${hostId}" already runs version ${mainVersion}.`, mainVersion, claim.version);
  }

  const blocked = await checkActiveTasksBeforeUpdate({ hostId, sshAlias: entry.sshAlias, probe, port: claim.port, now, deps, signal });
  if (blocked) return blocked;

  const stopped = await stopForUpdate(hostId, entry.sshAlias, probe, mainInstallId, deps, signal);
  if (!stopped.ok) return stopped.result;
  if (stopped.pausedAt === undefined) return pausedUpdateResult(hostId, claim.version, mainVersion);

  const ended = await resumeAfterUpdateStop({
    hostId,
    sshAlias: entry.sshAlias,
    probe,
    mainInstallId,
    pausedAt: stopped.pausedAt,
    previousVersion: claim.version,
    mainVersion,
    deps,
    signal,
  });
  if (ended) return ended;

  const bootstrap = await bootstrapHost(home, hostId, deps, { signal, preProbed: probe });
  return updateResultFromBootstrap(bootstrap, 'updated', `Updated host "${hostId}" from ${claim.version} to ${mainVersion}.`, mainVersion, claim.version);
}

function ownedManagedClaimOf(entry: HostEntry, status: HostServerStatusResult) {
  if (!status.claim || status.claim.managedByStarter !== true) return undefined;
  if (entry.port !== undefined && status.claim.port !== entry.port) return undefined;
  return status.claim;
}

function hasUnmanagedRemoteServer(entry: HostEntry, status: HostServerStatusResult): boolean {
  return (status.claim !== null && !status.claim.managedByStarter)
    || status.leases.length > 0
    || (entry.port !== undefined && status.state === 'ready');
}

async function refuseUnmanagedUpdate(
  hostId: string,
  entry: HostEntry,
  status: HostServerStatusResult,
  mainVersion: string,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<UpdateHostActionResult> {
  const unmanagedPort = entry.port ?? status.claim?.port ?? status.leases[0]?.port;
  const remoteVersion = status.claim?.version
    ?? (await probeUnmanagedRemoteVersion(entry.sshAlias, unmanagedPort, status.installId, deps, signal))
    ?? 'unknown';
  return {
    ok: false,
    code: 'unmanaged_server',
    state: remoteVersion !== mainVersion ? 'version-mismatch' : undefined,
    previousVersion: remoteVersion,
    version: mainVersion,
    reason: `Host "${hostId}" runs an unmanaged server (remote version ${remoteVersion}, main version ${mainVersion}); unmanaged servers are never replaced automatically.`,
  };
}

/**
 * `hsq host update <id> [--now]`: verify install id first, refuse a host with a newer version,
 * install main's runtime, check running tasks via the remote CLI (unless `--now`), stop ONLY a
 * managed server owned by this home, and start main's version. Never stops or replaces an
 * unmanaged server, and never removes a pause that the user wrote.
 */
export async function updateRemoteHost(
  home: Home,
  hostId: string,
  options: { now?: boolean | undefined; signal?: AbortSignal | undefined } = {},
  deps: HostBootstrapDeps = {},
): Promise<UpdateHostActionResult> {
  const { mainVersion } = resolveMeta(deps);
  const probed = await probeRemoteForControl(home, hostId, deps, options.signal);
  if (!probed.ok) return probed;
  const refused = refuseNewerVersion(probed, probed.probe.serverClaim, mainVersion);
  if (refused) return refused;

  const checked = await installAndReadStatus(probed, deps, options.signal);
  if (!checked.ok) return checked;
  const { entry, mainInstallId, probe, status } = checked;
  // The install can take minutes: check again before anything is stopped.
  const refusedLate = refuseNewerVersion(checked, status.claim, mainVersion);
  if (refusedLate) return refusedLate;
  const ownedManagedClaim = ownedManagedClaimOf(entry, status);

  if (ownedManagedClaim) {
    return updateManagedServer({
      home, hostId, entry, mainInstallId, mainVersion, probe, status,
      claim: ownedManagedClaim, now: Boolean(options.now), deps, signal: options.signal,
    });
  }
  if (hasUnmanagedRemoteServer(entry, status)) {
    return refuseUnmanagedUpdate(hostId, entry, status, mainVersion, deps, options.signal);
  }
  if (status.paused) {
    return {
      ok: true,
      code: 'paused',
      state: 'paused',
      version: mainVersion,
      reason: `Installed runtime ${mainVersion} on "${hostId}"; host is paused (run \`${productIdentity().command} host start ${hostId}\` to start it).`,
    };
  }
  if (entry.port !== undefined) {
    return {
      ok: false,
      code: 'unreachable',
      state: 'unreachable',
      reason: `No server on pinned port ${entry.port}; a pinned host entry never starts a server.`,
    };
  }

  const bootstrap = await bootstrapHost(home, hostId, deps, { signal: options.signal, preProbed: probe });
  return updateResultFromBootstrap(bootstrap, 'updated', `Installed and started version ${mainVersion} on host "${hostId}".`, mainVersion);
}
