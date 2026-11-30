/**
 * `hsq host add | list | remove | test | start | stop | update`
 * (spec § Architecture 1, 2 & § 6, hearsay-tools/squawk#4537, hearsay-tools/squawk#4539).
 *
 * Host-operator CLI for managing `<config>/hosts.json` and controlling remote hosted Squawk
 * servers over SSH. Works with no cockpit running; running cockpits of the same home see registry
 * and remote pause/server updates automatically.
 */
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import {
  HOST_NOT_CONNECTED_REASON,
  hostsListResponseSchema,
  type HostEntry,
  type HostState,
} from '@open-mercato/cezar-contract/hosts';
import { commandText } from '../../home/command.ts';
import type { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import { readCockpitLeases } from '../../home/leases.ts';
import {
  bootstrapHost,
  startRemoteHost,
  stopRemoteHost,
  updateRemoteHost,
  type HostBootstrapDeps,
} from './bootstrap.ts';
import { HostsRegistryError, addHost, readHostsRegistry, removeHost } from './registry.ts';

const LIVE_LIST_TIMEOUT_MS = 1_000;

export const HOST_CLI_USAGE = commandText(`usage:
  cez host add <ssh-alias> [--id <id>] [--label <text>] [--port <n>] [--json]
                            add a remote Squawk host to <config>/hosts.json
  cez host list [--json]    list saved remote hosts and their states
  cez host remove <id> [--json]
                            remove a saved remote host
  cez host test <id> [--json]
                            run the SSH bootstrap once and print each step
  cez host start <id> [--json]
                            verify identity, clear any pause record, and connect
  cez host stop <id> [--json]
                            verify identity, pause the host, and stop a managed server
  cez host update <id> [--now] [--json]
                            replace a managed server with the main version (refuses while tasks run unless --now)`);

export interface LiveHostState {
  state: HostState;
  reason?: string | undefined;
}

export interface HostCliDeps {
  home?: () => Home;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  bootstrapDeps?: HostBootstrapDeps | undefined;
  readLiveHostStates?: ((home: Home) => Promise<ReadonlyMap<string, LiveHostState>>) | undefined;
}

export interface HostCliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

export class HostCliUsageError extends Error {}

export function resolveHostCliIo(deps: Pick<HostCliDeps, 'stdout' | 'stderr'>): HostCliIo {
  return {
    stdout: deps.stdout ?? ((line) => console.log(line)),
    stderr: deps.stderr ?? ((line) => console.error(line)),
  };
}

export function isHostCliHelp(argv: readonly string[]): boolean {
  return argv.length === 0 || argv[0] === 'help' || argv.includes('--help') || argv.includes('-h');
}

export function parseStrictHostArgs<T extends ParseArgsOptionsConfig>(argv: string[], options: T) {
  try {
    return parseArgs({
      args: argv,
      options: {
        ...options,
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new HostCliUsageError(error instanceof Error ? error.message : 'invalid arguments');
  }
}

function parsePortFlag(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65_535) {
    throw new HostCliUsageError(`--port must be an integer between 1 and 65535, not "${value}"`);
  }
  return Number(value);
}

function parseHostArgv(argv: string[]) {
  return parseStrictHostArgs(argv, {
    id: { type: 'string' },
    label: { type: 'string' },
    port: { type: 'string' },
    now: { type: 'boolean', default: false },
  });
}

type ParsedHostValues = ReturnType<typeof parseHostArgv>['values'];

function assertNoAddFlags(values: ParsedHostValues, action: string, allowNow = false): void {
  const disallowed = values.id !== undefined
    || values.label !== undefined
    || values.port !== undefined
    || (!allowNow && values.now === true);
  if (disallowed) {
    const allowed = allowNow ? '<id>, --now, and --json' : '<id> and --json';
    throw new HostCliUsageError(`${action} accepts only ${allowed}`);
  }
}

function requireHostIdArg(rest: string[], action: string): string {
  if (rest.length === 0) throw new HostCliUsageError(`${action} requires <id>`);
  if (rest.length > 1) throw new HostCliUsageError(`unexpected argument "${rest[1]}"`);
  return rest[0]!;
}

/** Query the first responsive local cockpit for this home to display live host states in `list`. */
async function defaultReadLiveHostStates(home: Home): Promise<ReadonlyMap<string, LiveHostState>> {
  const map = new Map<string, LiveHostState>();
  let leases;
  try {
    if (!readInstallMarker(home.root)) return map;
    leases = readCockpitLeases(home);
  } catch {
    return map;
  }
  for (const lease of leases) {
    try {
      const res = await fetch(`http://127.0.0.1:${lease.port}/api/v1/hosts`, {
        signal: AbortSignal.timeout(LIVE_LIST_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const parsed = hostsListResponseSchema.safeParse(await res.json());
      if (!parsed.success) continue;
      for (const host of parsed.data.hosts) {
        map.set(host.id, { state: host.state, ...(host.reason !== undefined ? { reason: host.reason } : {}) });
      }
      return map;
    } catch {
      // try next lease
    }
  }
  return map;
}

function formatHostRow(entry: HostEntry, live: LiveHostState | undefined, idWidth: number, labelWidth: number): string {
  const state = live?.state ?? 'unreachable';
  const reason = live ? live.reason : HOST_NOT_CONNECTED_REASON;
  const stateText = reason ? `${state} (${reason})` : state;
  const portSuffix = entry.port !== undefined ? `  port=${entry.port}` : '';
  return `  · ${entry.id.padEnd(idWidth)}  ${entry.label.padEnd(labelWidth)}  ${stateText}  ssh=${entry.sshAlias}${portSuffix}`;
}

async function runList(
  rest: string[],
  values: ParsedHostValues,
  home: Home,
  io: HostCliIo,
  deps: HostCliDeps,
): Promise<number> {
  if (rest.length > 0) throw new HostCliUsageError(`unexpected argument "${rest[0]}"`);
  if (values.id !== undefined || values.label !== undefined || values.port !== undefined || values.now === true) {
    throw new HostCliUsageError('list accepts only --json');
  }
  const loaded = readHostsRegistry(home);
  const liveStates = loaded.hosts.length > 0
    ? await (deps.readLiveHostStates ?? defaultReadLiveHostStates)(home)
    : new Map<string, LiveHostState>();

  if (values.json) {
    io.stdout(JSON.stringify({
      hosts: loaded.hosts.map((entry) => {
        const live = liveStates.get(entry.id);
        const state: HostState = live?.state ?? 'unreachable';
        const reason = live ? live.reason : HOST_NOT_CONNECTED_REASON;
        return {
          ...entry,
          state,
          ...(reason !== undefined ? { reason } : {}),
        };
      }),
      path: loaded.path,
      ...(loaded.warning !== undefined ? { warning: loaded.warning } : {}),
    }, null, 2));
    return 0;
  }
  if (loaded.warning !== undefined) {
    io.stderr(`Warning: ${loaded.warning}`);
  }
  if (loaded.hosts.length === 0) {
    io.stdout('no hosts saved');
    io.stdout(commandText('add one with: cez host add <ssh-alias>'));
    return 0;
  }
  const idWidth = Math.max(...loaded.hosts.map((entry) => entry.id.length));
  const labelWidth = Math.max(...loaded.hosts.map((entry) => entry.label.length));
  for (const entry of loaded.hosts) {
    io.stdout(formatHostRow(entry, liveStates.get(entry.id), idWidth, labelWidth));
  }
  io.stdout(`${loaded.hosts.length} host(s) — registry: ${loaded.path}`);
  return 0;
}

function runAdd(rest: string[], values: ParsedHostValues, home: Home, io: HostCliIo): number {
  if (values.now === true) throw new HostCliUsageError('add does not accept --now');
  if (rest.length === 0) throw new HostCliUsageError('add requires <ssh-alias>');
  if (rest.length > 1) throw new HostCliUsageError(`unexpected argument "${rest[1]}"`);
  const port = parsePortFlag(values.port);
  const created = addHost(home, {
    sshAlias: rest[0]!,
    id: values.id,
    label: values.label,
    port,
  });
  if (values.json) {
    io.stdout(JSON.stringify({
      ok: true,
      host: { ...created, state: 'unreachable' as const, reason: HOST_NOT_CONNECTED_REASON },
      path: home.hosts,
    }, null, 2));
    return 0;
  }
  const portText = created.port !== undefined ? ` (port ${created.port})` : '';
  io.stdout(`added host ${created.id} (${created.label}) → ssh ${created.sshAlias}${portText}`);
  return 0;
}

function runRemove(rest: string[], values: ParsedHostValues, home: Home, io: HostCliIo): number {
  assertNoAddFlags(values, 'remove');
  const id = requireHostIdArg(rest, 'remove');
  const removed = removeHost(home, id);
  if (values.json) {
    io.stdout(JSON.stringify({ ok: true, removed: true, id: removed.id, path: home.hosts }, null, 2));
    return 0;
  }
  io.stdout(`removed host ${removed.id}`);
  return 0;
}

async function runTest(
  rest: string[],
  values: ParsedHostValues,
  home: Home,
  io: HostCliIo,
  deps: HostCliDeps,
): Promise<number> {
  assertNoAddFlags(values, 'test');
  const id = requireHostIdArg(rest, 'test');
  const result = await bootstrapHost(home, id, deps.bootstrapDeps);
  try {
    const ok = result.state === 'connected';
    if (values.json) {
      io.stdout(JSON.stringify({
        ok,
        hostId: id,
        state: result.state,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        steps: result.steps,
        ...(result.remotePort !== undefined ? { remotePort: result.remotePort } : {}),
        ...(result.ownership !== undefined ? { ownership: result.ownership } : {}),
        ...(result.remoteVersion !== undefined ? { remoteVersion: result.remoteVersion } : {}),
        ...(result.remoteInstallId !== undefined ? { remoteInstallId: result.remoteInstallId } : {}),
      }, null, 2));
    } else {
      for (const step of result.steps) {
        io.stdout(`  [${step.status}] ${step.step}: ${step.detail}`);
      }
      const suffix = result.reason ? ` (${result.reason})` : '';
      io.stdout(`host ${id}: ${result.state}${suffix}`);
    }
    return ok ? 0 : 1;
  } finally {
    await result.tunnel?.close();
  }
}

async function runStop(
  rest: string[],
  values: ParsedHostValues,
  home: Home,
  io: HostCliIo,
  deps: HostCliDeps,
): Promise<number> {
  assertNoAddFlags(values, 'stop');
  const id = requireHostIdArg(rest, 'stop');
  const result = await stopRemoteHost(home, id, deps.bootstrapDeps);
  if (values.json) {
    io.stdout(JSON.stringify({
      ok: result.ok,
      code: result.code,
      hostId: id,
      ...(result.state !== undefined ? { state: result.state } : {}),
      stopped: result.stopped,
      reason: result.reason,
      ...(result.remoteResult !== undefined ? { remoteResult: result.remoteResult } : {}),
    }, null, 2));
  } else if (result.ok) {
    io.stdout(result.reason);
  } else {
    io.stderr(`${result.code}: ${result.reason}`);
  }
  return result.ok ? 0 : 1;
}

async function runStart(
  rest: string[],
  values: ParsedHostValues,
  home: Home,
  io: HostCliIo,
  deps: HostCliDeps,
): Promise<number> {
  assertNoAddFlags(values, 'start');
  const id = requireHostIdArg(rest, 'start');
  const result = await startRemoteHost(home, id, deps.bootstrapDeps);
  try {
    if (values.json) {
      io.stdout(JSON.stringify({
        ok: result.ok,
        code: result.code,
        hostId: id,
        state: result.state,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.wasPaused !== undefined ? { wasPaused: result.wasPaused } : {}),
        ...(result.bootstrap !== undefined ? { steps: result.bootstrap.steps } : {}),
      }, null, 2));
    } else if (result.ok) {
      io.stdout(`started host ${id}: connected (${result.bootstrap?.ownership ?? 'managed'} on port ${String(result.bootstrap?.remotePort ?? '?')})`);
    } else {
      io.stderr(`${result.code}: ${result.reason ?? result.state}`);
    }
    return result.ok ? 0 : 1;
  } finally {
    await result.bootstrap?.tunnel?.close();
  }
}

async function runUpdate(
  rest: string[],
  values: ParsedHostValues,
  home: Home,
  io: HostCliIo,
  deps: HostCliDeps,
): Promise<number> {
  assertNoAddFlags(values, 'update', true);
  const id = requireHostIdArg(rest, 'update');
  const result = await updateRemoteHost(home, id, { now: values.now }, deps.bootstrapDeps);
  try {
    if (values.json) {
      io.stdout(JSON.stringify({
        ok: result.ok,
        code: result.code,
        hostId: id,
        ...(result.state !== undefined ? { state: result.state } : {}),
        reason: result.reason,
        ...(result.previousVersion !== undefined ? { previousVersion: result.previousVersion } : {}),
        ...(result.version !== undefined ? { version: result.version } : {}),
        ...(result.activeCount !== undefined ? { activeCount: result.activeCount } : {}),
      }, null, 2));
    } else if (result.ok) {
      io.stdout(result.reason);
    } else {
      io.stderr(`${result.code}: ${result.reason}`);
    }
    return result.ok ? 0 : 1;
  } finally {
    await result.bootstrap?.tunnel?.close();
  }
}

function reportCliError(error: unknown, json: boolean, io: HostCliIo): number {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof HostsRegistryError ? error.code : error instanceof HostCliUsageError ? 'invalid_input' : 'error';
  const exitCode = error instanceof HostCliUsageError ? 64 : 1;
  if (json) {
    io.stdout(JSON.stringify({ ok: false, code, error: message }, null, 2));
  } else {
    io.stderr(message);
    if (error instanceof HostCliUsageError) io.stderr(`\n${HOST_CLI_USAGE}`);
  }
  return exitCode;
}

const KNOWN_HOST_ACTIONS = new Set(['add', 'list', 'remove', 'test', 'start', 'stop', 'update']);

export async function runHostCommand(
  argv: string[],
  _env: NodeJS.ProcessEnv,
  deps: HostCliDeps = {},
): Promise<number> {
  const io = resolveHostCliIo(deps);
  if (isHostCliHelp(argv)) {
    io.stdout(HOST_CLI_USAGE);
    return 0;
  }
  const wantsJson = argv.includes('--json');
  try {
    const { positionals, values } = parseHostArgv(argv);
    const [action, ...rest] = positionals;
    if (!action) {
      io.stdout(HOST_CLI_USAGE);
      return 0;
    }
    if (!KNOWN_HOST_ACTIONS.has(action)) {
      throw new HostCliUsageError(`unknown host subcommand: ${action}`);
    }
    if (!deps.home) throw new Error('host command requires an operator Home');
    const home = deps.home();
    if (action === 'list') return await runList(rest, values, home, io, deps);
    if (action === 'add') return runAdd(rest, values, home, io);
    if (action === 'remove') return runRemove(rest, values, home, io);
    if (action === 'test') return await runTest(rest, values, home, io, deps);
    if (action === 'stop') return await runStop(rest, values, home, io, deps);
    if (action === 'start') return await runStart(rest, values, home, io, deps);
    return await runUpdate(rest, values, home, io, deps);
  } catch (error) {
    return reportCliError(error, wantsJson, io);
  }
}
