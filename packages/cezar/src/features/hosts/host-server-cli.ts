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
import { parseArgs } from 'node:util';
import {
  hostServerEnsureResultSchema,
  hostServerInstallRuntimeResultSchema,
  hostServerResumeResultSchema,
  hostServerStatusResultSchema,
  hostServerStopResultSchema,
  hostStarterInstallIdSchema,
} from '@open-mercato/cezar-contract/hosts';
import { commandText } from '../../home/command.ts';
import type { Home } from '../../home/home.ts';
import { HostServerStoreError } from '../../host-server-store.ts';
import {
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

export const HOST_SERVER_CLI_USAGE = commandText(`usage:
  cez host-server ensure --starter-id <id> [--port <n>] [--timeout-ms <n>] [--json]
                            adopt or start the remote hosted Squawk server
  cez host-server status [--starter-id <id>] [--port <n>] [--json]
                            inspect the start claim, pause state, and live cockpit leases
  cez host-server stop --starter-id <id> [--grace-ms <n>] [--json]
                            record a pause for <id> and stop its managed server if live
  cez host-server resume --starter-id <id> [--json]
                            remove the pause record for <id>
  cez host-server install-runtime --version <ver> --staged <dir> [--json]
                            verify and activate a staged remote runtime folder`);

export interface HostServerCliDeps {
  home?: () => Home;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  ops?: HostServerOpsDeps;
  runtimeInstall?: RuntimeInstallDeps;
  readOwnVersion?: () => string;
}

interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

class HostServerCliUsageError extends Error {}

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
    throw new HostServerCliUsageError(`${flag} must be a positive integer, not "${value}"`);
  }
  const num = Number(value);
  if (!Number.isSafeInteger(num) || (max !== undefined && num > max)) {
    throw new HostServerCliUsageError(`${flag} is out of range: "${value}"`);
  }
  return num;
}

function requireStarterId(value: string | undefined, action: string): string {
  if (value === undefined) {
    throw new HostServerCliUsageError(`${action} requires --starter-id <id>`);
  }
  const parsed = hostStarterInstallIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new HostServerCliUsageError(`--starter-id: ${parsed.error.issues[0]?.message ?? 'invalid starter id'}`);
  }
  return parsed.data;
}

function parseOptionalStarterId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = hostStarterInstallIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new HostServerCliUsageError(`--starter-id: ${parsed.error.issues[0]?.message ?? 'invalid starter id'}`);
  }
  return parsed.data;
}

function parseHostServerArgv(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options: {
        'starter-id': { type: 'string' },
        port: { type: 'string' },
        'timeout-ms': { type: 'string' },
        'grace-ms': { type: 'string' },
        version: { type: 'string' },
        staged: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new HostServerCliUsageError(error instanceof Error ? error.message : 'invalid arguments');
  }
}

type ParsedValues = ReturnType<typeof parseHostServerArgv>['values'];

function ensureNoUnexpectedArgs(rest: readonly string[], action: string): void {
  if (rest.length > 0) {
    throw new HostServerCliUsageError(`${action}: unexpected argument "${rest[0]}"`);
  }
}

async function handleEnsure(
  values: ParsedValues,
  home: Home,
  io: CliIo,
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
  io: CliIo,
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
  io: CliIo,
  deps: HostServerCliDeps,
): Promise<number> {
  const starterInstallId = requireStarterId(values['starter-id'], 'stop');
  const graceMs = parsePositiveInt(values['grace-ms'], '--grace-ms');
  const result = hostServerStopResultSchema.parse(
    await stopHostServer(home, { starterInstallId, graceMs }, deps.ops),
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
  io: CliIo,
): number {
  const starterInstallId = requireStarterId(values['starter-id'], 'resume');
  const result = hostServerResumeResultSchema.parse(resumeHostServerAction(home, starterInstallId));
  if (values.json) {
    io.stdout(JSON.stringify(result));
  } else {
    io.stdout(`resumed ${result.starterInstallId} (wasPaused=${String(result.wasPaused)})`);
  }
  return 0;
}

async function handleInstallRuntime(
  values: ParsedValues,
  home: Home,
  io: CliIo,
  deps: HostServerCliDeps,
): Promise<number> {
  if (!values.version) {
    throw new HostServerCliUsageError('install-runtime requires --version <ver>');
  }
  if (!values.staged) {
    throw new HostServerCliUsageError('install-runtime requires --staged <dir>');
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

function reportCliError(error: unknown, action: string | undefined, json: boolean, io: CliIo): number {
  const message = error instanceof Error ? error.message : String(error);
  const exitCode = error instanceof HostServerCliUsageError ? 64 : 1;
  if (json) {
    if (action === 'ensure') {
      const code = error instanceof HostServerStoreError && error.code === 'unreadable'
        ? 'unreadable-store'
        : error instanceof HostServerCliUsageError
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
          : error instanceof HostServerCliUsageError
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
    if (error instanceof HostServerCliUsageError) io.stderr(`\n${HOST_SERVER_CLI_USAGE}`);
  }
  return exitCode;
}

export async function runHostServerCommand(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: HostServerCliDeps = {},
): Promise<number> {
  const io: CliIo = {
    stdout: deps.stdout ?? ((line) => console.log(line)),
    stderr: deps.stderr ?? ((line) => console.error(line)),
  };
  if (argv.length === 0 || argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) {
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
    throw new HostServerCliUsageError(`unknown host-server subcommand: ${action}`);
  } catch (error) {
    return reportCliError(error, action, wantsJson, io);
  }
}
