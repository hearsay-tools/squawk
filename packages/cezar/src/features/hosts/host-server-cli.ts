/**
 * `hsq host-server ensure | status | stop | resume | install-runtime`
 * (spec § Architecture 2 steps 2–3 & § 6, hearsay-tools/squawk#4539).
 *
 * Commands executed on the remote machine to manage the hosted Squawk server, its SQLite start
 * claim and pause records (`<state>/host-server.db`), and unpacked runtime versions under
 * `<data>/runtime/<version>/`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hostServerActiveTasksResultSchema,
  hostServerEnsureResultSchema,
  hostServerInstallRuntimeResultSchema,
  hostServerResumeResultSchema,
  hostServerStatusResultSchema,
  hostServerStopResultSchema,
  hostStarterInstallIdSchema,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import type { Home } from '../../home/home.ts';
import { HostServerStoreError } from '../../host-server-store.ts';
import {
  HostCliUsageError,
  isHostCliHelp,
  parseStrictHostArgs,
  resolveHostCliIo,
  type HostCliIo,
} from './cli.ts';
import {
  countActiveHostServerTasks,
  ensureHostServer,
  getHostServerStatus,
  resumeHostServerAction,
  stopHostServer,
  type HostServerOpsDeps,
} from './host-server.ts';
import {
  defaultRunningPackageRoot,
  finalizeStagedRuntime,
  RuntimeArchiveError,
  type RuntimeInstallDeps,
} from './runtime-archive.ts';

export const HOST_SERVER_CLI_USAGE = `usage:
  hsq host-server ensure --starter-id <id> [--port <n>] [--timeout-ms <n>] [--json]
                            adopt or start the remote hosted Squawk server
  hsq host-server status [--starter-id <id>] [--port <n>] [--json]
                            inspect the start claim, pause state, and live cockpit leases
  hsq host-server stop --starter-id <id> [--grace-ms <n>] [--for-update] [--json]
                            record a pause for <id> and stop its managed server if live
                            (--for-update keeps a pause that is already recorded)
  hsq host-server resume --starter-id <id> [--paused-at <value>] [--json]
                            remove the pause record for <id> (with --paused-at, only that record)
  hsq host-server install-runtime --version <ver> --staged <dir> [--json]
                            verify and activate a staged remote runtime folder
  hsq host-server active-tasks --port <n> [--json]
                            count active tasks on the local hosted server at <n>`;

export interface HostServerCliDeps {
  home?: () => Home;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  ops?: HostServerOpsDeps;
  runtimeInstall?: RuntimeInstallDeps;
  readOwnVersion?: () => string;
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(defaultRunningPackageRoot(), 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parsePositiveInt(value: string | undefined, flag: string, max?: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new HostCliUsageError(`${flag} must be a positive integer, not "${value}"`);
  }
  const num = Number(value);
  if (!Number.isSafeInteger(num) || (max !== undefined && num > max)) {
    throw new HostCliUsageError(`${flag} is out of range: "${value}"`);
  }
  return num;
}

function requireStarterId(value: string | undefined, action: string): string {
  if (value === undefined) {
    throw new HostCliUsageError(`${action} requires --starter-id <id>`);
  }
  const parsed = hostStarterInstallIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new HostCliUsageError(`--starter-id: ${parsed.error.issues[0]?.message ?? 'invalid starter id'}`);
  }
  return parsed.data;
}

function parseOptionalStarterId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = hostStarterInstallIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new HostCliUsageError(`--starter-id: ${parsed.error.issues[0]?.message ?? 'invalid starter id'}`);
  }
  return parsed.data;
}

function parseHostServerArgv(argv: string[]) {
  return parseStrictHostArgs(argv, {
    'starter-id': { type: 'string' },
    port: { type: 'string' },
    'timeout-ms': { type: 'string' },
    'grace-ms': { type: 'string' },
    'for-update': { type: 'boolean', default: false },
    'paused-at': { type: 'string' },
    version: { type: 'string' },
    staged: { type: 'string' },
  });
}

type ParsedValues = ReturnType<typeof parseHostServerArgv>['values'];

function ensureNoUnexpectedArgs(rest: readonly string[], action: string): void {
  if (rest.length > 0) {
    throw new HostCliUsageError(`${action}: unexpected argument "${rest[0]}"`);
  }
}

async function handleEnsure(
  values: ParsedValues,
  home: Home,
  io: HostCliIo,
  env: NodeJS.ProcessEnv,
  deps: HostServerCliDeps,
): Promise<number> {
  const starterInstallId = requireStarterId(values['starter-id'], 'ensure');
  const port = parsePositiveInt(values.port, '--port', 65_535);
  const timeoutMs = parsePositiveInt(values['timeout-ms'], '--timeout-ms');
  const result = hostServerEnsureResultSchema.parse(
    await ensureHostServer(home, { starterInstallId, port, timeoutMs }, { env, ...deps.ops }),
  );

  if (values.json) {
    io.stdout(JSON.stringify(result));
  } else if (result.status === 'ready') {
    io.stdout(`ready (${result.ownership}) on port ${result.port}`);
  } else if (result.status === 'paused') {
    io.stdout(`paused for ${result.starterInstallId}`);
  } else if (result.status === 'cannot-persist') {
    io.stderr(`cannot-persist: ${result.reason} Run: ${result.operatorCommand}`);
  } else if (result.status === 'error') {
    io.stderr(result.error);
  } else {
    io.stdout(`${result.status}: ${result.reason}`);
  }

  return result.status === 'error' ? 1 : 0;
}

async function handleStatus(
  values: ParsedValues,
  home: Home,
  io: HostCliIo,
  deps: HostServerCliDeps,
): Promise<number> {
  const starterInstallId = parseOptionalStarterId(values['starter-id']);
  const port = parsePositiveInt(values.port, '--port', 65_535);
  const readOwnVersion = deps.readOwnVersion ?? readPackageVersion;
  const result = hostServerStatusResultSchema.parse(
    await getHostServerStatus(home, { starterInstallId, port }, { ...deps.ops, readOwnVersion }),
  );
  if (values.json) {
    io.stdout(JSON.stringify(result));
  } else {
    io.stdout(`state=${result.state} paused=${String(result.paused)} leases=${result.leases.length}`);
  }
  return 0;
}

async function handleStop(
  values: ParsedValues,
  home: Home,
  io: HostCliIo,
  deps: HostServerCliDeps,
): Promise<number> {
  const starterInstallId = requireStarterId(values['starter-id'], 'stop');
  const graceMs = parsePositiveInt(values['grace-ms'], '--grace-ms');
  const result = hostServerStopResultSchema.parse(
    await stopHostServer(home, { starterInstallId, graceMs, forUpdate: values['for-update'] }, deps.ops),
  );
  if (values.json) {
    io.stdout(JSON.stringify(result));
  } else {
    io.stdout(`paused=${String(result.paused)} stopped=${String(result.stopped)} (${result.reason ?? 'ok'})`);
  }
  return result.reason === 'signal-failed' ? 1 : 0;
}

function handleResume(
  values: ParsedValues,
  home: Home,
  io: HostCliIo,
): number {
  const starterInstallId = requireStarterId(values['starter-id'], 'resume');
  const result = hostServerResumeResultSchema.parse(resumeHostServerAction(home, starterInstallId, values['paused-at']));
  if (values.json) {
    io.stdout(JSON.stringify(result));
  } else if (result.paused) {
    io.stdout(`still paused ${result.starterInstallId}: another pause was recorded`);
  } else {
    io.stdout(`resumed ${result.starterInstallId} (wasPaused=${String(result.wasPaused)})`);
  }
  return 0;
}

async function handleInstallRuntime(
  values: ParsedValues,
  home: Home,
  io: HostCliIo,
  deps: HostServerCliDeps,
): Promise<number> {
  if (!values.version) {
    throw new HostCliUsageError('install-runtime requires --version <ver>');
  }
  if (!values.staged) {
    throw new HostCliUsageError('install-runtime requires --staged <dir>');
  }
  const installed = await finalizeStagedRuntime({
    home,
    stagedDir: values.staged,
    version: values.version,
    deps: deps.runtimeInstall,
  });

  const payload = hostServerInstallRuntimeResultSchema.parse({
    ok: true,
    action: 'install-runtime',
    ...installed,
  });
  if (values.json) {
    io.stdout(JSON.stringify(payload));
  } else {
    io.stdout(`runtime ${payload.version} ready at ${payload.runtimeDir}`);
  }
  return 0;
}

async function handleActiveTasks(
  values: ParsedValues,
  io: HostCliIo,
  deps: HostServerCliDeps,
): Promise<number> {
  const port = parsePositiveInt(values.port, '--port', 65_535);
  if (port === undefined) {
    throw new HostCliUsageError('active-tasks requires --port <n>');
  }
  const payload = hostServerActiveTasksResultSchema.parse(
    await countActiveHostServerTasks(port, deps.ops),
  );
  if (values.json) {
    io.stdout(JSON.stringify(payload));
  } else {
    io.stdout(`activeTasks=${payload.activeCount} port=${payload.port}`);
  }
  return 0;
}

function reportCliError(error: unknown, action: string | undefined, json: boolean, io: HostCliIo): number {
  const message = error instanceof Error ? error.message : String(error);
  const exitCode = error instanceof HostCliUsageError ? 64 : 1;
  if (json) {
    if (action === 'ensure') {
      const code = error instanceof HostServerStoreError && error.code === 'unreadable'
        ? 'unreadable-store'
        : error instanceof HostCliUsageError
          ? 'invalid-input'
          : 'start-failed';
      io.stdout(JSON.stringify({
        status: 'error',
        code,
        error: message,
        ...(error instanceof HostServerStoreError ? { dbPath: error.dbPath } : {}),
      }));
    } else {
      const code = error instanceof HostServerStoreError
        ? (error.code === 'unreadable' ? 'unreadable-store' : 'invalid-input')
        : error instanceof RuntimeArchiveError
          ? error.code
          : error instanceof HostCliUsageError
            ? 'invalid-input'
            : 'error';
      io.stdout(JSON.stringify({
        ok: false,
        code,
        error: message,
        ...(error instanceof HostServerStoreError ? { dbPath: error.dbPath } : {}),
      }));
    }
  } else {
    io.stderr(message);
    if (error instanceof HostCliUsageError) io.stderr(`\n${HOST_SERVER_CLI_USAGE}`);
  }
  return exitCode;
}

export async function runHostServerCommand(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: HostServerCliDeps = {},
): Promise<number> {
  const io = resolveHostCliIo(deps);
  if (isHostCliHelp(argv)) {
    io.stdout(HOST_SERVER_CLI_USAGE);
    return 0;
  }
  const wantsJson = argv.includes('--json');
  let action: string | undefined;
  try {
    const { positionals, values } = parseHostServerArgv(argv);
    const [head, ...rest] = positionals;
    action = head;
    if (!action) {
      io.stdout(HOST_SERVER_CLI_USAGE);
      return 0;
    }
    ensureNoUnexpectedArgs(rest, action);
    if (!deps.home) throw new Error('host-server command requires an operator Home');
    const home = deps.home();
    if (action === 'ensure') return await handleEnsure(values, home, io, env, deps);
    if (action === 'status') return await handleStatus(values, home, io, deps);
    if (action === 'stop') return await handleStop(values, home, io, deps);
    if (action === 'resume') return handleResume(values, home, io);
    if (action === 'install-runtime') return await handleInstallRuntime(values, home, io, deps);
    if (action === 'active-tasks') return await handleActiveTasks(values, io, deps);
    throw new HostCliUsageError(`unknown host-server subcommand: ${action}`);
  } catch (error) {
    return reportCliError(error, action, wantsJson, io);
  }
}
