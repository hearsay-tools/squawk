/**
 * Main-side SSH bootstrap (steps 1–5) and remote lifecycle actions (`stop`, `start`, `update`,
 * `status`) for saved hosts (spec § Architecture 2 & § 6, hearsay-tools/squawk#4539).
 *
 * Every remote shell argument goes through `shellQuote`. Every SSH call runs through `ssh.ts`
 * with `BatchMode=yes`, `ForwardAgent=no`, cleared `SendEnv`/`SetEnv`, scrubbed local env, and a
 * hard deadline.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Writable } from 'node:stream';
import { z } from 'zod';
import {
  hostServerActiveTasksResultSchema,
  hostServerEnsureResultSchema,
  hostServerInstallRuntimeResultSchema,
  hostServerResumeResultSchema,
  hostServerStatusResultSchema,
  hostServerStopResultSchema,
  type HostEntry,
  type HostServerEnsureResult,
  type HostServerStatusResult,
  type HostServerStopResult,
  type HostState,
} from '@open-mercato/cezar-contract/hosts';
import { shellQuote } from '../../core/shell-env.ts';
import type { Home } from '../../home/home.ts';
import { productIdentity } from '../../home/identity.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import { getHostById, recordHostInstallId } from './registry.ts';
import {
  defaultRunningPackageRoot,
  streamRuntimeArchive,
  validateRuntimeVersion,
} from './runtime-archive.ts';
import {
  SSH_CONTROL_TIMEOUT_MS,
  SSH_ENSURE_TIMEOUT_MS,
  SSH_INSTALL_TIMEOUT_MS,
  SSH_PROBE_TIMEOUT_MS,
  SSH_STATUS_TIMEOUT_MS,
  firstStderrLine,
  runSshCommand,
  type SshTransportDeps,
} from './ssh.ts';
import { openSshTunnel, type HostTunnel, type TunnelDeps } from './tunnel.ts';

const DEFAULT_REQUIRED_NODE = '>=24.21.0';

const remoteProbeOutputSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(false),
    code: z.literal('missing-node'),
  }),
  z.object({
    ok: z.literal(true),
    nodePath: z.string().min(1),
    nodeVersion: z.string().min(1),
    platform: z.string().min(1),
    dataDir: z.string().min(1),
    configDir: z.string().min(1),
    runtimeDir: z.string().min(1),
    runtimeEntry: z.string().min(1),
    runtimeInstalled: z.boolean(),
    installId: z.string().min(1).max(128).nullable(),
  }),
]);

export type RemoteHostProbe = Extract<z.infer<typeof remoteProbeOutputSchema>, { ok: true }>;

export interface BootstrapStepRecord {
  readonly step: 'probe' | 'install' | 'ensure' | 'tunnel' | 'verify';
  readonly status: 'ok' | 'skipped' | 'failed';
  readonly detail: string;
}

export interface HostBootstrapDeps extends TunnelDeps {
  packageRoot?: string | undefined;
  mainVersion?: string | undefined;
  requiredNode?: string | undefined;
  streamArchive?: ((destination: Writable, packageRoot: string) => Promise<void>) | undefined;
  probeTimeoutMs?: number | undefined;
  installTimeoutMs?: number | undefined;
  ensureTimeoutMs?: number | undefined;
  statusTimeoutMs?: number | undefined;
  controlTimeoutMs?: number | undefined;
  tunnelTimeoutMs?: number | undefined;
}

export interface BootstrapHostResult {
  readonly state: HostState;
  readonly reason?: string | undefined;
  readonly steps: BootstrapStepRecord[];
  readonly tunnel?: HostTunnel | undefined;
  readonly remotePort?: number | undefined;
  readonly ownership?: 'managed' | 'unmanaged' | undefined;
  readonly managedByStarter?: boolean | undefined;
  readonly remoteVersion?: string | undefined;
  readonly remoteInstallId?: string | undefined;
  readonly probe?: RemoteHostProbe | undefined;
}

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
    | 'active_tasks'
    | 'active_tasks_check_failed'
    | 'signal-failed'
    | 'error';
  readonly state?: HostState | undefined;
  readonly reason: string;
  readonly previousVersion?: string | undefined;
  readonly version?: string | undefined;
  readonly activeCount?: number | undefined;
  readonly bootstrap?: BootstrapHostResult | undefined;
}

/** Package version and `engines.node` requirement of the running main Squawk server. */
export function readOwnPackageMeta(packageRoot = defaultRunningPackageRoot()): {
  version: string;
  requiredNode: string;
} {
  try {
    const raw = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
      version?: string;
      engines?: { node?: string };
    };
    return {
      version: raw.version && raw.version.trim().length > 0 ? raw.version.trim() : '0.0.0',
      requiredNode: raw.engines?.node && raw.engines.node.trim().length > 0 ? raw.engines.node.trim() : DEFAULT_REQUIRED_NODE,
    };
  } catch {
    return { version: '0.0.0', requiredNode: DEFAULT_REQUIRED_NODE };
  }
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}

function parseSemver(input: string): ParsedSemver | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-.*)?$/.exec(input.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: Boolean(match[4]),
  };
}

/** True when `actualVersion` satisfies a minimum Node requirement such as `>=24.21.0`. */
export function satisfiesMinNodeVersion(actualVersion: string, requiredRange: string): boolean {
  const actual = parseSemver(actualVersion);
  const reqMatch = /(\d+\.\d+\.\d+)/.exec(requiredRange);
  const required = reqMatch ? parseSemver(reqMatch[1]!) : undefined;
  if (!actual || !required) return false;
  if (actual.major !== required.major) return actual.major > required.major;
  if (actual.minor !== required.minor) return actual.minor > required.minor;
  if (actual.patch !== required.patch) return actual.patch > required.patch;
  return !actual.prerelease;
}

/**
 * Operator-facing reason for `identity-changed`: names the exact confirmation sequence
 * (`hsq host remove <id>` followed by `hsq host add <sshAlias>`).
 */
export function formatIdentityChangedReason(
  entry: Pick<HostEntry, 'id' | 'sshAlias'>,
  expectedInstallId: string,
  actualInstallId: string | null | undefined,
): string {
  const cmd = productIdentity().command;
  const got = actualInstallId ?? 'none';
  return `Remote install id changed (expected ${expectedInstallId}, got ${got}). Confirm the new machine with \`${cmd} host remove ${entry.id}\` and \`${cmd} host add ${entry.sshAlias}\`.`;
}

function readMainInstallId(home: Home): string {
  const marker = readInstallMarker(home.root);
  if (!marker) {
    throw new Error(`Main home ${home.root} has no install marker; start Squawk through a CLI entry point first.`);
  }
  return marker.installId;
}

function resolveMeta(deps: HostBootstrapDeps): { packageRoot: string; mainVersion: string; requiredNode: string } {
  const packageRoot = deps.packageRoot ?? defaultRunningPackageRoot();
  const meta = readOwnPackageMeta(packageRoot);
  return {
    packageRoot,
    mainVersion: deps.mainVersion ?? meta.version,
    requiredNode: deps.requiredNode ?? meta.requiredNode,
  };
}

/** Inline Node script executed on the remote machine during Step 1 (Probe). */
const REMOTE_PROBE_JS = [
  "const fs=require('node:fs'),os=require('node:os'),path=require('node:path');",
  'const v=process.argv[1],e=process.env,h=os.homedir(),p=process.platform;',
  "const hsq=(e.HSQ_HOME||'').trim(),cez=(e.CEZ_HOME||'').trim(),ld=path.join(h,'.cezar');",
  "const ov=hsq||(cez&&path.resolve(cez)!==path.resolve(ld)?cez:'');",
  'let cfg,dat;',
  "if(ov){cfg=path.join(ov,'config');dat=path.join(ov,'data');}",
  "else if(p==='darwin'){const s=path.join(h,'Library','Application Support','Hearsay Squawk');cfg=path.join(s,'config');dat=path.join(s,'data');}",
  "else{const x=(k,f)=>path.join(e[k]&&path.isAbsolute(e[k])?e[k]:path.join(h,f),'hearsay-squawk');cfg=x('XDG_CONFIG_HOME','.config');dat=x('XDG_DATA_HOME','.local/share');}",
  "const rd=path.join(dat,'runtime',v),re=path.join(rd,'dist','hsq.js');",
  "let ri=false;try{ri=JSON.parse(fs.readFileSync(path.join(rd,'package.json'),'utf8')).version===v&&fs.existsSync(re);}catch{}",
  "const rid=(d)=>{try{const m=JSON.parse(fs.readFileSync(path.join(d,'install.json'),'utf8'));return typeof m.installId==='string'&&m.installId?m.installId:null;}catch{return null;}};",
  'const id=rid(cfg)||(!ov?rid(ld):null);',
  'console.log(JSON.stringify({ok:true,nodePath:process.execPath,nodeVersion:process.versions.node,platform:p,dataDir:dat,configDir:cfg,runtimeDir:rd,runtimeEntry:re,runtimeInstalled:ri,installId:id}));',
].join('');

function buildProbeRemoteCommand(expectedVersion: string): string {
  return [
    'NODE_BIN=$(command -v node 2>/dev/null || true)',
    'if [ -z "$NODE_BIN" ]; then for p in /usr/local/bin/node /opt/homebrew/bin/node; do if [ -x "$p" ]; then NODE_BIN="$p"; break; fi; done; fi',
    'if [ -z "$NODE_BIN" ]; then printf \'%s\\n\' \'{"ok":false,"code":"missing-node"}\'; exit 0; fi',
    `"$NODE_BIN" -e ${shellQuote(REMOTE_PROBE_JS)} -- ${shellQuote(expectedVersion)}`,
  ].join('; ');
}

function buildInstallRemoteCommand(
  nodePath: string,
  stagedDir: string,
  pkgDir: string,
  ownerFile: string,
  version: string,
): string {
  const stagedHsq = posix.join(pkgDir, 'dist', 'hsq.js');
  return [
    'set -eu',
    `mkdir -p ${shellQuote(pkgDir)}`,
    `printf '{"pid":%s}\\n' "$$" > ${shellQuote(ownerFile)}`,
    `tar -xzf - -C ${shellQuote(pkgDir)}`,
    `${shellQuote(nodePath)} ${shellQuote(stagedHsq)} host-server install-runtime --staged ${shellQuote(stagedDir)} --version ${shellQuote(version)} --json`,
  ].join('; ');
}

function buildHostServerCliCommand(nodePath: string, runtimeEntry: string, args: readonly string[]): string {
  return [nodePath, runtimeEntry, 'host-server', ...args].map(shellQuote).join(' ');
}

function parseJsonStdout<T>(
  stdout: string,
  schema: z.ZodType<T>,
  label: string,
): { ok: true; data: T } | { ok: false; reason: string } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout.trim());
  } catch {
    return { ok: false, reason: `Remote ${label} returned non-JSON output.` };
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    return { ok: false, reason: `Remote ${label} returned unexpected JSON: ${parsed.error.issues[0]?.message ?? 'invalid payload'}` };
  }
  return { ok: true, data: parsed.data };
}

/** Step 1: probe Node.js version, remote Squawk home paths, runtime presence, and install id. */
export async function probeRemoteHost(
  sshAlias: string,
  deps: HostBootstrapDeps = {},
  signal?: AbortSignal,
): Promise<
  | { ok: true; probe: RemoteHostProbe }
  | { ok: false; state: 'unreachable' | 'needs-node'; reason: string }
> {
  const { mainVersion, requiredNode } = resolveMeta(deps);
  const res = await runSshCommand(sshAlias, buildProbeRemoteCommand(mainVersion), {
    timeoutMs: deps.probeTimeoutMs ?? SSH_PROBE_TIMEOUT_MS,
    signal,
    deps,
  });
  if (!res.ok) {
    return { ok: false, state: 'unreachable', reason: res.reason ?? 'SSH probe failed' };
  }
  const parsed = parseJsonStdout(res.stdout, remoteProbeOutputSchema, 'probe');
  if (!parsed.ok) {
    return { ok: false, state: 'unreachable', reason: parsed.reason };
  }
  if (!parsed.data.ok) {
    return {
      ok: false,
      state: 'needs-node',
      reason: `Node.js ${requiredNode} is required on ${sshAlias} (node not found).`,
    };
  }
  if (!satisfiesMinNodeVersion(parsed.data.nodeVersion, requiredNode)) {
    return {
      ok: false,
      state: 'needs-node',
      reason: `Node.js ${requiredNode} is required on ${sshAlias} (found v${parsed.data.nodeVersion}).`,
    };
  }
  return { ok: true, probe: parsed.data };
}

/** Step 2: stream the runtime `.tar.gz` archive to a staged temp folder and activate it atomically. */
export async function installRemoteRuntime(
  sshAlias: string,
  probe: RemoteHostProbe,
  deps: HostBootstrapDeps = {},
  signal?: AbortSignal,
): Promise<{ ok: true; runtimeDir: string; alreadyInstalled: boolean } | { ok: false; reason: string }> {
  const { packageRoot, mainVersion } = resolveMeta(deps);
  const version = validateRuntimeVersion(mainVersion);
  const suffix = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const stagedDir = posix.join(probe.dataDir, `.runtime-tmp-${version}-${suffix}`);
  const pkgDir = posix.join(stagedDir, 'pkg');
  const ownerFile = posix.join(stagedDir, 'owner.json');
  const remoteCmd = buildInstallRemoteCommand(probe.nodePath, stagedDir, pkgDir, ownerFile, version);

  const streamFn = deps.streamArchive
    ?? (async (dest: Writable, root: string) => { await streamRuntimeArchive(dest, { packageRoot: root }); });

  const res = await runSshCommand(sshAlias, remoteCmd, {
    timeoutMs: deps.installTimeoutMs ?? SSH_INSTALL_TIMEOUT_MS,
    signal,
    deps,
    streamStdin: (stdin) => streamFn(stdin, packageRoot),
  });
  if (!res.ok) {
    return { ok: false, reason: res.reason ?? 'Runtime archive install failed over SSH' };
  }
  const parsed = parseJsonStdout(res.stdout, hostServerInstallRuntimeResultSchema, 'install-runtime');
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  return { ok: true, runtimeDir: parsed.data.runtimeDir, alreadyInstalled: parsed.data.alreadyInstalled };
}

/** Run `hsq host-server status --starter-id <id> --json` on the remote machine over SSH. */
export async function checkRemoteHostStatus(
  sshAlias: string,
  runtime: Pick<RemoteHostProbe, 'nodePath' | 'runtimeEntry'>,
  mainInstallId: string,
  port: number | undefined,
  deps: Pick<HostBootstrapDeps, keyof SshTransportDeps | 'statusTimeoutMs'> = {},
  signal?: AbortSignal,
): Promise<{ ok: true; status: HostServerStatusResult } | { ok: false; reason: string }> {
  const args = ['status', '--starter-id', mainInstallId, ...(port !== undefined ? ['--port', String(port)] : []), '--json'];
  const res = await runSshCommand(sshAlias, buildHostServerCliCommand(runtime.nodePath, runtime.runtimeEntry, args), {
    timeoutMs: deps.statusTimeoutMs ?? SSH_STATUS_TIMEOUT_MS,
    signal,
    deps,
  });
  if (!res.ok) {
    return { ok: false, reason: res.reason ?? 'Remote host-server status failed' };
  }
  const parsed = parseJsonStdout(res.stdout, hostServerStatusResultSchema, 'host-server status');
  return parsed.ok ? { ok: true, status: parsed.data } : { ok: false, reason: parsed.reason };
}

async function runRemoteEnsure(
  sshAlias: string,
  probe: RemoteHostProbe,
  mainInstallId: string,
  port: number | undefined,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<{ ok: true; result: HostServerEnsureResult } | { ok: false; reason: string }> {
  const args = ['ensure', '--starter-id', mainInstallId, ...(port !== undefined ? ['--port', String(port)] : []), '--json'];
  const res = await runSshCommand(sshAlias, buildHostServerCliCommand(probe.nodePath, probe.runtimeEntry, args), {
    timeoutMs: deps.ensureTimeoutMs ?? SSH_ENSURE_TIMEOUT_MS,
    signal,
    deps,
  });
  // `ensure` exits 1 with a structured `{ status: 'error', ... }` JSON body when `host-server.db` is unreadable.
  const parsed = parseJsonStdout(res.stdout, hostServerEnsureResultSchema, 'host-server ensure');
  if (parsed.ok) return { ok: true, result: parsed.data };
  return { ok: false, reason: res.reason ?? firstStderrLine(res.stderr, parsed.reason) };
}

function mapNonReadyEnsure(
  result: Exclude<HostServerEnsureResult, { status: 'ready' }>,
): { state: HostState; reason: string } {
  if (result.status === 'paused') {
    return { state: 'paused', reason: 'Host is paused by hsq host stop.' };
  }
  if (result.status === 'several-servers') {
    return { state: 'several-servers', reason: result.reason };
  }
  if (result.status === 'cannot-persist') {
    return { state: 'cannot-persist', reason: `${result.reason} Run: ${result.operatorCommand}` };
  }
  if (result.status === 'unreachable') {
    return { state: 'unreachable', reason: result.reason };
  }
  return {
    state: 'unreachable',
    reason: result.dbPath ? `${result.error} (${result.dbPath})` : result.error,
  };
}

async function verifyAndRecordTunnel(input: {
  home: Home;
  entry: HostEntry;
  mainVersion: string;
  ensureReady: Extract<HostServerEnsureResult, { status: 'ready' }>;
  probe: RemoteHostProbe;
  steps: BootstrapStepRecord[];
  deps: HostBootstrapDeps;
  signal?: AbortSignal | undefined;
}): Promise<BootstrapHostResult> {
  const { home, entry, mainVersion, ensureReady, probe, steps, deps, signal } = input;
  const opened = await openSshTunnel({
    sshAlias: entry.sshAlias,
    remotePort: ensureReady.port,
    timeoutMs: deps.tunnelTimeoutMs,
    signal,
    deps,
  });
  if (!opened.ok) {
    const failedStep = opened.state === 'not-hosted' ? 'verify' : 'tunnel';
    if (failedStep === 'verify') {
      steps.push({ step: 'tunnel', status: 'ok', detail: `forwarded remote port ${ensureReady.port}` });
    }
    steps.push({ step: failedStep, status: 'failed', detail: opened.reason });
    return { state: opened.state, reason: opened.reason, steps, remotePort: ensureReady.port, probe };
  }

  const { tunnel, identity, localHandoff } = opened;
  steps.push({ step: 'tunnel', status: 'ok', detail: `127.0.0.1:${tunnel.localPort} -> 127.0.0.1:${ensureReady.port}` });

  if (entry.installId !== undefined && identity.installId !== entry.installId) {
    const reason = formatIdentityChangedReason(entry, entry.installId, identity.installId);
    await tunnel.close();
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return { state: 'identity-changed', reason, steps, remotePort: ensureReady.port, remoteInstallId: identity.installId, probe };
  }
  if (localHandoff) {
    const reason = `Remote server on ${entry.sshAlias} reports localHandoff: true; remote hosts must run in hosted mode.`;
    await tunnel.close();
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return { state: 'not-hosted', reason, steps, remotePort: ensureReady.port, remoteInstallId: identity.installId, probe };
  }
  if (identity.version !== mainVersion) {
    const reason = `Remote server runs version ${identity.version}, main server runs ${mainVersion}.`;
    await tunnel.close();
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return {
      state: 'version-mismatch',
      reason,
      steps,
      remotePort: ensureReady.port,
      ownership: ensureReady.ownership,
      managedByStarter: ensureReady.managedByStarter,
      remoteVersion: identity.version,
      remoteInstallId: identity.installId,
      probe,
    };
  }

  const recorded = recordHostInstallId(home, entry.id, identity.installId);
  if (recorded.status === 'mismatch') {
    const reason = formatIdentityChangedReason(entry, recorded.existingInstallId, identity.installId);
    await tunnel.close();
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return { state: 'identity-changed', reason, steps, remotePort: ensureReady.port, remoteInstallId: identity.installId, probe };
  }
  if (recorded.status === 'not_found') {
    const reason = `Host "${entry.id}" was removed during connect.`;
    await tunnel.close();
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return { state: 'unreachable', reason, steps, probe };
  }

  steps.push({
    step: 'verify',
    status: 'ok',
    detail: `installId=${identity.installId} version=${identity.version} hosted=true (${ensureReady.ownership})`,
  });
  return {
    state: 'connected',
    steps,
    tunnel,
    remotePort: ensureReady.port,
    ownership: ensureReady.ownership,
    managedByStarter: ensureReady.managedByStarter,
    remoteVersion: identity.version,
    remoteInstallId: identity.installId,
    probe,
  };
}

/**
 * Execute the full 5-step bootstrap (Probe -> Install -> Adopt/Start -> Tunnel -> Verify) for
 * host `hostId`. On `connected`, returns an open `tunnel` whose lifecycle the caller owns.
 */
export async function bootstrapHost(
  home: Home,
  hostId: string,
  deps: HostBootstrapDeps = {},
  options: { signal?: AbortSignal | undefined; preProbed?: RemoteHostProbe | undefined } = {},
): Promise<BootstrapHostResult> {
  const steps: BootstrapStepRecord[] = [];
  const loaded = getHostById(home, hostId);
  if (!loaded.host) {
    const reason = loaded.warning ?? `Host "${hostId}" was not found.`;
    steps.push({ step: 'probe', status: 'failed', detail: reason });
    return { state: 'unreachable', reason, steps };
  }
  const entry = loaded.host;
  const mainInstallId = readMainInstallId(home);
  const { mainVersion } = resolveMeta(deps);

  let probe = options.preProbed;
  if (!probe) {
    const probed = await probeRemoteHost(entry.sshAlias, deps, options.signal);
    if (!probed.ok) {
      steps.push({ step: 'probe', status: 'failed', detail: probed.reason });
      return { state: probed.state, reason: probed.reason, steps };
    }
    probe = probed.probe;
  }
  steps.push({ step: 'probe', status: 'ok', detail: `node v${probe.nodeVersion} (${probe.platform})` });

  if (entry.installId !== undefined && probe.installId !== null && probe.installId !== entry.installId) {
    const reason = formatIdentityChangedReason(entry, entry.installId, probe.installId);
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return { state: 'identity-changed', reason, steps, remoteInstallId: probe.installId, probe };
  }

  if (probe.runtimeInstalled) {
    steps.push({ step: 'install', status: 'skipped', detail: `runtime ${mainVersion} already installed` });
  } else {
    const installed = await installRemoteRuntime(entry.sshAlias, probe, deps, options.signal);
    if (!installed.ok) {
      steps.push({ step: 'install', status: 'failed', detail: installed.reason });
      return { state: 'unreachable', reason: installed.reason, steps, probe };
    }
    probe = { ...probe, runtimeInstalled: true };
    steps.push({ step: 'install', status: 'ok', detail: `installed runtime ${mainVersion} at ${installed.runtimeDir}` });
  }

  const ensured = await runRemoteEnsure(entry.sshAlias, probe, mainInstallId, entry.port, deps, options.signal);
  if (!ensured.ok) {
    steps.push({ step: 'ensure', status: 'failed', detail: ensured.reason });
    return { state: 'unreachable', reason: ensured.reason, steps, probe };
  }
  if (ensured.result.status !== 'ready') {
    const mapped = mapNonReadyEnsure(ensured.result);
    steps.push({ step: 'ensure', status: 'failed', detail: mapped.reason });
    return { state: mapped.state, reason: mapped.reason, steps, probe };
  }
  if (entry.installId !== undefined && ensured.result.installId !== undefined && ensured.result.installId !== entry.installId) {
    const reason = formatIdentityChangedReason(entry, entry.installId, ensured.result.installId);
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return { state: 'identity-changed', reason, steps, remoteInstallId: ensured.result.installId, probe };
  }
  steps.push({
    step: 'ensure',
    status: 'ok',
    detail: `${ensured.result.ownership} server on 127.0.0.1:${ensured.result.port}`,
  });

  return verifyAndRecordTunnel({
    home,
    entry,
    mainVersion,
    ensureReady: ensured.result,
    probe,
    steps,
    deps,
    signal: options.signal,
  });
}

type VerifiedRemoteForControl =
  | { ok: true; entry: HostEntry; mainInstallId: string; probe: RemoteHostProbe; status: HostServerStatusResult }
  | { ok: false; code: 'not_found' | 'unreachable' | 'needs-node' | 'identity-changed'; state?: HostState | undefined; reason: string };

/**
 * Shared pre-flight for `stop`, `start`, and `update`:
 * 1. Re-read entry fresh.
 * 2. Probe over SSH (if unreachable, change nothing).
 * 3. Compare remote install id BEFORE installing anything or running any control command.
 * 4. Ensure runtime is installed, then read `host-server status` and re-verify install id.
 */
async function verifyRemoteIdentityForControl(
  home: Home,
  hostId: string,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<VerifiedRemoteForControl> {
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
  let probe = probed.probe;

  if (entry.installId !== undefined && probe.installId !== entry.installId) {
    return {
      ok: false,
      code: 'identity-changed',
      state: 'identity-changed',
      reason: formatIdentityChangedReason(entry, entry.installId, probe.installId),
    };
  }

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
 * Explicit start (`hsq host start <id>`, spec § 6 + issue #4539 open point 6b):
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
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (remotePort === undefined) return undefined;
  const opened = await openSshTunnel({ sshAlias, remotePort, timeoutMs: deps.tunnelTimeoutMs, signal, deps });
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

async function stopForUpdate(
  hostId: string,
  sshAlias: string,
  probe: RemoteHostProbe,
  mainInstallId: string,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<UpdateHostActionResult | undefined> {
  const stopCmd = buildHostServerCliCommand(probe.nodePath, probe.runtimeEntry, ['stop', '--starter-id', mainInstallId, '--json']);
  const stopRes = await runSshCommand(sshAlias, stopCmd, {
    timeoutMs: deps.controlTimeoutMs ?? SSH_CONTROL_TIMEOUT_MS,
    signal,
    deps,
  });
  const parsed = parseJsonStdout(stopRes.stdout, hostServerStopResultSchema, 'host-server stop');
  if (!parsed.ok) {
    return { ok: false, code: 'unreachable', state: 'unreachable', reason: stopRes.reason ?? parsed.reason };
  }
  if (parsed.data.reason === 'signal-failed' || parsed.data.reason === 'unverifiable-process') {
    return {
      ok: false,
      code: 'signal-failed',
      reason: `Could not stop managed server on host "${hostId}" (${parsed.data.reason}).`,
    };
  }
  return undefined;
}

async function resumeAfterUpdateStop(
  sshAlias: string,
  probe: RemoteHostProbe,
  mainInstallId: string,
  deps: HostBootstrapDeps,
  signal?: AbortSignal,
): Promise<UpdateHostActionResult | undefined> {
  const resumeCmd = buildHostServerCliCommand(probe.nodePath, probe.runtimeEntry, ['resume', '--starter-id', mainInstallId, '--json']);
  const resumeRes = await runSshCommand(sshAlias, resumeCmd, {
    timeoutMs: deps.controlTimeoutMs ?? SSH_CONTROL_TIMEOUT_MS,
    signal,
    deps,
  });
  if (!resumeRes.ok || !parseJsonStdout(resumeRes.stdout, hostServerResumeResultSchema, 'host-server resume').ok) {
    return { ok: false, code: 'unreachable', state: 'unreachable', reason: resumeRes.reason ?? 'Failed to clear update pause on remote host.' };
  }
  return undefined;
}

function updateResultFromBootstrap(
  bootstrap: BootstrapHostResult,
  codeOnConnected: 'updated' | 'up_to_date',
  successReason: string,
  version: string,
  previousVersion?: string,
): UpdateHostActionResult {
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

  const stopErr = await stopForUpdate(hostId, entry.sshAlias, probe, mainInstallId, deps, signal);
  if (stopErr) return stopErr;

  if (status.paused) {
    return {
      ok: true,
      code: 'paused',
      state: 'paused',
      previousVersion: claim.version,
      version: mainVersion,
      reason: `Stopped old server (${claim.version}) and installed runtime ${mainVersion}; host "${hostId}" remains paused.`,
    };
  }

  const resumeErr = await resumeAfterUpdateStop(entry.sshAlias, probe, mainInstallId, deps, signal);
  if (resumeErr) return resumeErr;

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
    ?? (await probeUnmanagedRemoteVersion(entry.sshAlias, unmanagedPort, deps, signal))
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
 * `hsq host update <id> [--now]`: verify install id first, install main's runtime, check running
 * tasks via the remote CLI (unless `--now`), stop ONLY a managed server owned by this home, and
 * start main's version. Never stops or replaces an unmanaged server.
 */
export async function updateRemoteHost(
  home: Home,
  hostId: string,
  options: { now?: boolean | undefined; signal?: AbortSignal | undefined } = {},
  deps: HostBootstrapDeps = {},
): Promise<UpdateHostActionResult> {
  const checked = await verifyRemoteIdentityForControl(home, hostId, deps, options.signal);
  if (!checked.ok) {
    return { ok: false, code: checked.code, state: checked.state, reason: checked.reason };
  }
  const { entry, mainInstallId, probe, status } = checked;
  const { mainVersion } = resolveMeta(deps);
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
