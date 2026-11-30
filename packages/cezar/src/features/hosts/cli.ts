/**
 * `hsq host add | list | remove` (spec § Architecture 1, hearsay-tools/squawk#4537).
 *
 * Host-operator CLI for managing `<config>/hosts.json` directly through `HomeStore`.
 * Works with no cockpit running; running cockpits of the same home see updates on the next read.
 */
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { HOST_NOT_CONNECTED_REASON, type HostEntry } from '@open-mercato/cezar-contract/hosts';
import { commandText } from '../../home/command.ts';
import type { Home } from '../../home/home.ts';
import { HostsRegistryError, addHost, readHostsRegistry, removeHost } from './registry.ts';

export const HOST_CLI_USAGE = commandText(`usage:
  cez host add <ssh-alias> [--id <id>] [--label <text>] [--port <n>] [--json]
                            add a remote Squawk host to <config>/hosts.json
  cez host list [--json]    list saved remote hosts
  cez host remove <id> [--json]
                            remove a saved remote host`);

export interface HostCliDeps {
  home?: () => Home;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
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
  });
}

function formatHostRow(entry: HostEntry, idWidth: number, labelWidth: number): string {
  const portSuffix = entry.port !== undefined ? `  port=${entry.port}` : '';
  return `  · ${entry.id.padEnd(idWidth)}  ${entry.label.padEnd(labelWidth)}  unreachable (${HOST_NOT_CONNECTED_REASON})  ssh=${entry.sshAlias}${portSuffix}`;
}

function runList(rest: string[], values: ReturnType<typeof parseHostArgv>['values'], home: Home, io: HostCliIo): number {
  if (rest.length > 0) throw new HostCliUsageError(`unexpected argument "${rest[0]}"`);
  if (values.id !== undefined || values.label !== undefined || values.port !== undefined) {
    throw new HostCliUsageError('list accepts only --json');
  }
  const loaded = readHostsRegistry(home);
  if (values.json) {
    io.stdout(JSON.stringify({
      hosts: loaded.hosts.map((entry) => ({
        ...entry,
        state: 'unreachable' as const,
        reason: HOST_NOT_CONNECTED_REASON,
      })),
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
    io.stdout(formatHostRow(entry, idWidth, labelWidth));
  }
  io.stdout(`${loaded.hosts.length} host(s) — registry: ${loaded.path}`);
  return 0;
}

function runAdd(rest: string[], values: ReturnType<typeof parseHostArgv>['values'], home: Home, io: HostCliIo): number {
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

function runRemove(rest: string[], values: ReturnType<typeof parseHostArgv>['values'], home: Home, io: HostCliIo): number {
  if (values.id !== undefined || values.label !== undefined || values.port !== undefined) {
    throw new HostCliUsageError('remove accepts only <id> and --json');
  }
  if (rest.length === 0) throw new HostCliUsageError('remove requires <id>');
  if (rest.length > 1) throw new HostCliUsageError(`unexpected argument "${rest[1]}"`);
  const removed = removeHost(home, rest[0]!);
  if (values.json) {
    io.stdout(JSON.stringify({ ok: true, removed: true, id: removed.id, path: home.hosts }, null, 2));
    return 0;
  }
  io.stdout(`removed host ${removed.id}`);
  return 0;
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
    if (!['add', 'list', 'remove'].includes(action)) {
      throw new HostCliUsageError(`unknown host subcommand: ${action}`);
    }
    if (!deps.home) throw new Error('host command requires an operator Home');
    const home = deps.home();
    if (action === 'list') return runList(rest, values, home, io);
    if (action === 'add') return runAdd(rest, values, home, io);
    return runRemove(rest, values, home, io);
  } catch (error) {
    return reportCliError(error, wantsJson, io);
  }
}
