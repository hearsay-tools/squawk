/**
 * Main-side 5-step SSH bootstrap (Probe -> Install -> Ensure -> Tunnel -> Verify) and remote
 * status helper for saved hosts (spec § Architecture 2, hearsay-tools/squawk#4539).
 *
 * Every remote shell argument goes through `shellQuote`. Every SSH call runs through `ssh.ts`
 * with `BatchMode=yes`, `ForwardAgent=no`, `SetEnv=_=`, scrubbed local env, and a
 * hard deadline.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Writable } from 'node:stream';
import { z } from '@hearsay-tools/squawk/plugin';
import {
  hostServerEnsureResultSchema,
  hostServerInstallRuntimeResultSchema,
  hostServerStatusResultSchema,
  type HostEntry,
  type HostServerEnsureResult,
  type HostServerStatusResult,
  type HostState,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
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
    /** The start claim as recorded, live or not; null when there is none or it cannot be read. */
    serverClaim: z.object({ version: z.string().min(1), starterInstallId: z.string().min(1) }).nullable(),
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
  readonly remotePid?: number | undefined;
  readonly ownership?: 'managed' | 'unmanaged' | undefined;
  readonly managedByStarter?: boolean | undefined;
  readonly remoteVersion?: string | undefined;
  readonly remoteInstallId?: string | undefined;
  readonly probe?: RemoteHostProbe | undefined;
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

export function readMainInstallId(home: Home): string {
  const marker = readInstallMarker(home.root);
  if (!marker) {
    throw new Error(`Main home ${home.root} has no install marker; start Squawk through a CLI entry point first.`);
  }
  return marker.installId;
}

export function resolveMeta(deps: HostBootstrapDeps): { packageRoot: string; mainVersion: string; requiredNode: string } {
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
  "const ov=(e.HSQ_HOME||'').trim();",
  "if(!ov&&e.CEZ_HOME)throw Error('Set HSQ_HOME before connecting');",
  'let cfg,dat,st;',
  "if(ov){cfg=path.join(ov,'config');dat=path.join(ov,'data');st=path.join(ov,'state');}",
  "else if(p==='darwin'){const s=path.join(h,'Library','Application Support','Hearsay Squawk');cfg=path.join(s,'config');dat=path.join(s,'data');st=path.join(s,'state');}",
  "else{const x=(k,f)=>path.join(e[k]&&path.isAbsolute(e[k])?e[k]:path.join(h,f),'hearsay-squawk');cfg=x('XDG_CONFIG_HOME','.config');dat=x('XDG_DATA_HOME','.local/share');st=x('XDG_STATE_HOME','.local/state');}",
  "const rd=path.join(dat,'runtime',v),re=path.join(rd,'dist','hsq.js');",
  "let ri=false;try{ri=JSON.parse(fs.readFileSync(path.join(rd,'package.json'),'utf8')).version===v&&fs.existsSync(re);}catch{}",
  "const rid=(d)=>{try{const m=JSON.parse(fs.readFileSync(path.join(d,'install.json'),'utf8'));return typeof m.installId==='string'&&m.installId?m.installId:null;}catch{return null;}};",
  'const id=rid(cfg);',
  // The claim tells the server version before anything is installed. Read-only: it creates no file.
  "let sc=null;try{const db=new(require('node:sqlite').DatabaseSync)(path.join(st,'host-server.db'),{readOnly:true});",
  "try{db.exec('PRAGMA busy_timeout = 2000');const r=db.prepare('SELECT version, starter_install_id AS s FROM start_claim WHERE id = 1').get();",
  "if(r&&typeof r.version==='string'&&r.version&&typeof r.s==='string'&&r.s)sc={version:r.version,starterInstallId:r.s};}finally{db.close();}}catch{}",
  'console.log(JSON.stringify({ok:true,nodePath:process.execPath,nodeVersion:process.versions.node,platform:p,dataDir:dat,configDir:cfg,runtimeDir:rd,runtimeEntry:re,runtimeInstalled:ri,installId:id,serverClaim:sc}));',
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

export function buildHostServerCliCommand(nodePath: string, runtimeEntry: string, args: readonly string[]): string {
  return [nodePath, runtimeEntry, 'host-server', ...args].map(shellQuote).join(' ');
}

function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not a JSON object.
  }
  return undefined;
}

/**
 * Parse a remote command's JSON object stdout robustly: tolerate shell rc banners or extra lines
 * before the JSON by checking the whole trimmed stdout first, then scanning from the last
 * non-empty line upward for the last JSON object line, and validating it with `schema`.
 */
export function parseJsonStdout<T>(
  stdout: string,
  schema: z.ZodType<T>,
  label: string,
): { ok: true; data: T } | { ok: false; reason: string } {
  const trimmed = stdout.trim();
  let decoded: unknown = trimmed.length > 0 ? tryParseJsonObject(trimmed) : undefined;
  if (decoded === undefined) {
    const lines = stdout.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = lines[i]!.trim();
      if (candidate.length === 0) continue;
      const parsedObj = tryParseJsonObject(candidate);
      if (parsedObj !== undefined) {
        decoded = parsedObj;
        break;
      }
    }
  }
  if (decoded === undefined) {
    return { ok: false, reason: `Remote ${label} returned non-JSON output.` };
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    return { ok: false, reason: `Remote ${label} returned unexpected JSON: ${parsed.error.issues[0]?.message ?? 'invalid payload'}` };
  }
  return { ok: true, data: parsed.data };
}

/** Step 1: probe Node.js version, remote Squawk home paths, runtime presence, install id, and recorded server version. */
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

async function failVerifiedTunnel(
  tunnel: HostTunnel,
  steps: BootstrapStepRecord[],
  state: HostState,
  reason: string,
  extra: Omit<BootstrapHostResult, 'state' | 'reason' | 'steps'>,
): Promise<BootstrapHostResult> {
  await tunnel.close();
  steps.push({ step: 'verify', status: 'failed', detail: reason });
  return { state, reason, steps, ...extra };
}

async function reconcileVerifiedInstallId(input: {
  home: Home;
  entry: HostEntry;
  expectedInstallId: string;
  tunnel: HostTunnel;
  steps: BootstrapStepRecord[];
  probe: RemoteHostProbe;
  baseMeta: Omit<BootstrapHostResult, 'state' | 'reason' | 'steps'>;
}): Promise<BootstrapHostResult | null> {
  const { home, entry, expectedInstallId, tunnel, steps, probe, baseMeta } = input;
  const expectedEntry = { sshAlias: entry.sshAlias, port: entry.port, addedAt: entry.addedAt };
  if (entry.installId === expectedInstallId) {
    const current = getHostById(home, entry.id);
    if (!current.host) {
      return failVerifiedTunnel(tunnel, steps, 'unreachable', current.warning ?? `Host "${entry.id}" was removed during connect.`, { probe });
    }
    if (
      current.host.sshAlias !== expectedEntry.sshAlias
      || current.host.port !== expectedEntry.port
      || current.host.addedAt !== expectedEntry.addedAt
    ) {
      return failVerifiedTunnel(tunnel, steps, 'unreachable', `Host "${entry.id}" was modified during connect.`, { probe });
    }
    if (current.host.installId !== undefined && current.host.installId !== expectedInstallId) {
      return failVerifiedTunnel(tunnel, steps, 'identity-changed', formatIdentityChangedReason(entry, current.host.installId, expectedInstallId), baseMeta);
    }
    return null;
  }

  let recorded: ReturnType<typeof recordHostInstallId>;
  try {
    recorded = recordHostInstallId(home, entry.id, expectedInstallId, expectedEntry);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failVerifiedTunnel(tunnel, steps, 'unreachable', `Could not record host install id for "${entry.id}": ${detail}`, baseMeta);
  }
  if (recorded.status === 'mismatch') {
    return failVerifiedTunnel(tunnel, steps, 'identity-changed', formatIdentityChangedReason(entry, recorded.existingInstallId, expectedInstallId), baseMeta);
  }
  if (recorded.status === 'stale') {
    return failVerifiedTunnel(tunnel, steps, 'unreachable', `Host "${entry.id}" was modified during connect.`, { probe });
  }
  if (recorded.status === 'not_found') {
    return failVerifiedTunnel(tunnel, steps, 'unreachable', `Host "${entry.id}" was removed during connect.`, { probe });
  }
  return null;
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
  const expectedInstallId = ensureReady.installId;
  if (!expectedInstallId) {
    const reason = `Remote ensure on ${entry.sshAlias} did not report an install id.`;
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return { state: 'unreachable', reason, steps, remotePort: ensureReady.port, probe };
  }
  const opened = await openSshTunnel({
    sshAlias: entry.sshAlias,
    remotePort: ensureReady.port,
    expectedInstallId,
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
  const baseMeta = { remotePort: ensureReady.port, remotePid: ensureReady.pid, remoteInstallId: expectedInstallId, probe };
  steps.push({ step: 'tunnel', status: 'ok', detail: `127.0.0.1:${tunnel.localPort} -> 127.0.0.1:${ensureReady.port}` });

  if (entry.installId !== undefined && expectedInstallId !== entry.installId) {
    return failVerifiedTunnel(tunnel, steps, 'identity-changed', formatIdentityChangedReason(entry, entry.installId, expectedInstallId), baseMeta);
  }
  if (localHandoff) {
    return failVerifiedTunnel(tunnel, steps, 'not-hosted', `Remote server on ${entry.sshAlias} reports localHandoff: true; remote hosts must run in hosted mode.`, baseMeta);
  }
  if (identity.version !== mainVersion) {
    return failVerifiedTunnel(tunnel, steps, 'version-mismatch', `Remote server runs version ${identity.version}, main server runs ${mainVersion}.`, {
      ...baseMeta,
      ownership: ensureReady.ownership,
      managedByStarter: ensureReady.managedByStarter,
      remoteVersion: identity.version,
    });
  }

  const reconciledFailure = await reconcileVerifiedInstallId({
    home,
    entry,
    expectedInstallId,
    tunnel,
    steps,
    probe,
    baseMeta,
  });
  if (reconciledFailure) return reconciledFailure;

  steps.push({
    step: 'verify',
    status: 'ok',
    detail: `installId=${expectedInstallId} version=${identity.version} hosted=true (${ensureReady.ownership})`,
  });
  return {
    state: 'connected',
    steps,
    tunnel,
    remotePort: ensureReady.port,
    remotePid: ensureReady.pid,
    ownership: ensureReady.ownership,
    managedByStarter: ensureReady.managedByStarter,
    remoteVersion: identity.version,
    remoteInstallId: expectedInstallId,
    probe,
  };
}

function loadFreshHostEntryForBootstrap(
  home: Home,
  hostId: string,
  prefetchedEntry?: HostEntry,
): { ok: true; entry: HostEntry } | { ok: false; reason: string } {
  const loaded = getHostById(home, hostId);
  if (!loaded.host) {
    return { ok: false, reason: loaded.warning ?? `Host "${hostId}" was not found.` };
  }
  if (
    prefetchedEntry
    && (
      loaded.host.sshAlias !== prefetchedEntry.sshAlias
      || loaded.host.port !== prefetchedEntry.port
      || loaded.host.installId !== prefetchedEntry.installId
    )
  ) {
    return { ok: false, reason: `Host "${hostId}" changed before connect started.` };
  }
  return { ok: true, entry: loaded.host };
}

/**
 * Execute the full 5-step bootstrap (Probe -> Install -> Adopt/Start -> Tunnel -> Verify) for
 * host `hostId`. On `connected`, returns an open `tunnel` whose lifecycle the caller owns.
 */
export async function bootstrapHost(
  home: Home,
  hostId: string,
  deps: HostBootstrapDeps = {},
  options: {
    signal?: AbortSignal | undefined;
    preProbed?: RemoteHostProbe | undefined;
    prefetchedEntry?: HostEntry | undefined;
  } = {},
): Promise<BootstrapHostResult> {
  const steps: BootstrapStepRecord[] = [];
  const fresh = loadFreshHostEntryForBootstrap(home, hostId, options.prefetchedEntry);
  if (!fresh.ok) {
    steps.push({ step: 'probe', status: 'failed', detail: fresh.reason });
    return { state: 'unreachable', reason: fresh.reason, steps };
  }
  const entry = fresh.entry;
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

  if (entry.installId !== undefined && probe.installId !== entry.installId) {
    const reason = formatIdentityChangedReason(entry, entry.installId, probe.installId);
    steps.push({ step: 'verify', status: 'failed', detail: reason });
    return { state: 'identity-changed', reason, steps, remoteInstallId: probe.installId ?? undefined, probe };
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
