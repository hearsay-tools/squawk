/**
 * Persistence-checked start methods for remote `hsq serve` (spec § Architecture 2 step 3,
 * hearsay-tools/squawk#4539).
 *
 * A remote server must outlive every SSH session (including the tunnel's). `detectStartMethod`
 * checks the machine before spawning anything:
 * 1. User systemd with linger on (`systemd-run --user`); tries `loginctl enable-linger` for the
 *    current user first when linger is off.
 * 2. A new session with no terminal via `detached-process.ts` (`spawnDetached`), only where there
 *    is no logind or logind reports `KillUserProcesses=no`.
 * 3. Neither holds: start nothing and report `cannot-persist` with the one command the operator
 *    runs (`loginctl enable-linger <user>`).
 */
import { execFile as execFileCallback, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { HostServerStartMethod } from '@open-mercato/cezar-contract/hosts';
import { legacyHomeEnv, preferredHomeEnv, productEnv } from '../../core/product-env.ts';
import { shellQuote } from '../../core/shell-env.ts';
import { spawnDetached } from '../../detached-process.ts';
import type { Home } from '../../home/home.ts';
import { privateDirectory } from '../../home/private-files.ts';

const execFile = promisify(execFileCallback);

const PROBE_TIMEOUT_MS = 10_000;
const SYSTEMD_RUN_TIMEOUT_MS = 15_000;
const SIMPLE_USERNAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

export interface StartMethodCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string | undefined;
}

export type StartMethodDetection =
  | { ok: true; method: HostServerStartMethod }
  | { ok: false; method: 'cannot-persist'; operatorCommand: string; reason: string };

export interface StartMethodsDeps {
  platform?: NodeJS.Platform | undefined;
  username?: string | undefined;
  runCommand?: (
    file: string,
    args: readonly string[],
    timeoutMs?: number,
    env?: NodeJS.ProcessEnv,
  ) => Promise<StartMethodCommandResult>;
  pathExists?: ((path: string) => boolean) | undefined;
  spawnDetachedProcess?: typeof spawnDetached | undefined;
}

export async function defaultRunCommand(
  file: string,
  args: readonly string[],
  timeoutMs = PROBE_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv,
): Promise<StartMethodCommandResult> {
  try {
    const result = await execFile(file, [...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      ...(env !== undefined ? { env } : {}),
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const err = error as { code?: unknown; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof err.code === 'number' ? err.code : null,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
      error: err.message ?? String(error),
    };
  }
}

/** This Squawk runtime's own CLI entry argv (mirrors `features/jobs/command.ts`). */
export function ownServeEntryArgv(): string[] {
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? '../../index.ts' : '../../hsq.js', import.meta.url));
  return [process.execPath, ...(source ? ['--import', import.meta.resolve('tsx')] : []), entry];
}

function formatLingerOperatorCommand(username: string): string {
  const renderedUser = SIMPLE_USERNAME_PATTERN.test(username) ? username : shellQuote(username);
  return `loginctl enable-linger ${renderedUser}`;
}

function hasLingerYes(stdout: string): boolean {
  return /(?:^|\n)Linger=yes(?:\s|$)/.test(stdout) || stdout.trim() === 'yes';
}

async function checkUserSystemdWithLinger(
  username: string,
  runCommand: NonNullable<StartMethodsDeps['runCommand']>,
): Promise<boolean> {
  const userBus = await runCommand('systemctl', ['--user', 'show-environment']);
  if (userBus.code !== 0) return false;

  const initial = await runCommand('loginctl', ['show-user', username, '-p', 'Linger']);
  if (initial.code === 0 && hasLingerYes(initial.stdout)) return true;

  // Try enabling linger for our own user (succeeds without sudo where policy allows it).
  await runCommand('loginctl', ['enable-linger', username]);
  const rechecked = await runCommand('loginctl', ['show-user', username, '-p', 'Linger']);
  return rechecked.code === 0 && hasLingerYes(rechecked.stdout);
}

async function readKillUserProcesses(
  runCommand: NonNullable<StartMethodsDeps['runCommand']>,
): Promise<'yes' | 'no' | 'unknown'> {
  const busctl = await runCommand('busctl', [
    'get-property',
    'org.freedesktop.login1',
    '/org/freedesktop/login1',
    'org.freedesktop.login1.Manager',
    'KillUserProcesses',
  ]);
  if (busctl.code === 0) {
    const trimmed = busctl.stdout.trim();
    if (trimmed === 'b false') return 'no';
    if (trimmed === 'b true') return 'yes';
  }

  const loginctl = await runCommand('loginctl', ['show-session', '-p', 'KillUserProcesses']);
  if (loginctl.code === 0) {
    if (/(?:^|\n)KillUserProcesses=no(?:\s|$)/.test(loginctl.stdout)) return 'no';
    if (/(?:^|\n)KillUserProcesses=yes(?:\s|$)/.test(loginctl.stdout)) return 'yes';
  }
  return 'unknown';
}

/**
 * Determine which persistence-checked start method is safe on this machine.
 * Never starts any process; only probes systemd/logind state (and attempts `loginctl enable-linger`
 * for the own user when user systemd is reachable and linger is off).
 */
export async function detectStartMethod(deps: StartMethodsDeps = {}): Promise<StartMethodDetection> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') {
    return { ok: true, method: 'detached' };
  }

  const runCommand = deps.runCommand ?? defaultRunCommand;
  const pathExists = deps.pathExists ?? existsSync;
  const username = deps.username ?? userInfo().username;
  const operatorCommand = formatLingerOperatorCommand(username);

  if (await checkUserSystemdWithLinger(username, runCommand)) {
    return { ok: true, method: 'systemd-user' };
  }

  const killUserProcesses = await readKillUserProcesses(runCommand);
  if (killUserProcesses === 'no') {
    return { ok: true, method: 'detached' };
  }
  if (killUserProcesses === 'yes') {
    return {
      ok: false,
      method: 'cannot-persist',
      operatorCommand,
      reason: 'logind ends user processes when SSH sessions close (KillUserProcesses=yes) and linger is not enabled.',
    };
  }

  const hasSystemdLogind = pathExists('/run/systemd/system') || pathExists('/run/systemd/seats');
  if (!hasSystemdLogind) {
    return { ok: true, method: 'detached' };
  }

  return {
    ok: false,
    method: 'cannot-persist',
    operatorCommand,
    reason: 'systemd/logind is active without linger and KillUserProcesses=no could not be confirmed.',
  };
}

export interface SpawnHostServerInput {
  method: HostServerStartMethod;
  home: Home;
  starterInstallId: string;
  entryArgv?: readonly string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

export interface SpawnedHostServer {
  method: HostServerStartMethod;
  unitName?: string | undefined;
  child?: ChildProcess | undefined;
}

function buildHostedServeArgs(entryArgv: readonly string[], starterInstallId: string): string[] {
  return [
    ...entryArgv,
    'serve',
    '--no-project',
    '--no-open',
    '--port',
    '0',
    '--bind-host',
    '127.0.0.1',
    '--start-claim',
    starterInstallId,
  ];
}

function buildHostedServerEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...baseEnv, HSQ_REMOTE: '1' };
}

function buildSystemdEnvArgs(baseEnv: NodeJS.ProcessEnv): string[] {
  const explicitPairs: Array<[string, string | undefined]> = [
    ['HSQ_REMOTE', '1'],
    ['PATH', baseEnv.PATH],
    ['HOME', baseEnv.HOME],
    ['XDG_CONFIG_HOME', baseEnv.XDG_CONFIG_HOME],
    ['XDG_STATE_HOME', baseEnv.XDG_STATE_HOME],
    ['XDG_DATA_HOME', baseEnv.XDG_DATA_HOME],
    ['XDG_CACHE_HOME', baseEnv.XDG_CACHE_HOME],
    ['XDG_RUNTIME_DIR', baseEnv.XDG_RUNTIME_DIR],
    ['HSQ_HOME', preferredHomeEnv(baseEnv)],
    ['CEZ_HOME', legacyHomeEnv(baseEnv)],
    ['HSQ_DRY_RUN', productEnv('DRY_RUN', baseEnv)],
  ];
  // Forward supported auth/credential env vars by NAME ONLY (`--setenv=NAME`) so systemd-run copies
  // values from its own environment and never exposes secret values in argv or `/proc/<pid>/cmdline`.
  const inheritedPairs: Array<[string, string | undefined]> = [
    ['GITHUB_TOKEN', baseEnv.GITHUB_TOKEN],
    ['GH_TOKEN', baseEnv.GH_TOKEN],
    ['GH_ENTERPRISE_TOKEN', baseEnv.GH_ENTERPRISE_TOKEN],
    ['GITHUB_ENTERPRISE_TOKEN', baseEnv.GITHUB_ENTERPRISE_TOKEN],
    ['GH_HOST', baseEnv.GH_HOST],
    ['GH_CONFIG_DIR', baseEnv.GH_CONFIG_DIR],
    ['ANTHROPIC_API_KEY', baseEnv.ANTHROPIC_API_KEY],
    ['ANTHROPIC_AUTH_TOKEN', baseEnv.ANTHROPIC_AUTH_TOKEN],
    ['OPENAI_API_KEY', baseEnv.OPENAI_API_KEY],
    ['GEMINI_API_KEY', baseEnv.GEMINI_API_KEY],
    ['GOOGLE_API_KEY', baseEnv.GOOGLE_API_KEY],
    ['OPENROUTER_API_KEY', baseEnv.OPENROUTER_API_KEY],
    ['CLAUDE_CODE_USE_BEDROCK', baseEnv.CLAUDE_CODE_USE_BEDROCK],
    ['CLAUDE_CODE_USE_VERTEX', baseEnv.CLAUDE_CODE_USE_VERTEX],
    ['CLAUDE_CODE_USE_FOUNDRY', baseEnv.CLAUDE_CODE_USE_FOUNDRY],
    ['SSH_AUTH_SOCK', baseEnv.SSH_AUTH_SOCK],
  ];
  const explicit = explicitPairs
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `--setenv=${name}=${value}`);
  const inherited = inheritedPairs
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name]) => `--setenv=${name}`);
  return [...explicit, ...inherited];
}

/** Escape literal `$` as `$$` so systemd's `ExecStart` environment expansion keeps paths intact. */
function escapeSystemdArg(arg: string): string {
  return arg.replaceAll('$', () => '$$');
}

/**
 * Spawn `hsq serve --no-project --no-open --port 0 --bind-host 127.0.0.1 --start-claim <id>` in
 * hosted mode using the previously checked persistence method.
 */
export async function spawnHostServerProcess(
  input: SpawnHostServerInput,
  deps: StartMethodsDeps = {},
): Promise<SpawnedHostServer> {
  privateDirectory(input.home.state);
  const entryArgv = input.entryArgv ?? ownServeEntryArgv();
  const baseEnv = input.env ?? process.env;
  const serveArgv = buildHostedServeArgs(entryArgv, input.starterInstallId);

  if (input.method === 'systemd-user') {
    const runCommand = deps.runCommand ?? defaultRunCommand;
    const unitName = `hsq-host-server-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    const args = [
      '--user',
      `--unit=${unitName}`,
      '--collect',
      '--no-block',
      `--working-directory=${input.home.state}`,
      ...buildSystemdEnvArgs(baseEnv),
      '--',
      ...serveArgv.map(escapeSystemdArg),
    ];
    const result = await runCommand('systemd-run', args, SYSTEMD_RUN_TIMEOUT_MS, baseEnv);
    if (result.code !== 0) {
      const detail = result.stderr.trim() || result.error || `exit code ${String(result.code)}`;
      throw new Error(`systemd-run --user failed to start host server: ${detail}`);
    }
    return { method: 'systemd-user', unitName };
  }

  const spawnDetachedFn = deps.spawnDetachedProcess ?? spawnDetached;
  const child = spawnDetachedFn(serveArgv[0]!, serveArgv.slice(1), {
    cwd: input.home.state,
    env: buildHostedServerEnv(baseEnv),
    stdio: 'ignore',
  });
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    child.once('spawn', resolveSpawn);
    child.once('error', rejectSpawn);
  });
  child.unref();
  return { method: 'detached', child };
}
