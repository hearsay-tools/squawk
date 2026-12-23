import { cliCommand, cliCommandsSealed, commandNeedsRuntime, registeredCliCommands } from './core/cli-registry.ts';
import { bootColdCli, bootRuntime, hostPluginRoots } from './boot.ts';
import { builtInCliCommand } from './built-in-cli-commands.ts';
import { assertStartupEnv } from './core/product-env.ts';
import { createLegacyEnvWarning } from './home/deprecation.ts';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { hostStarterInstallIdSchema } from '@open-mercato/cezar-contract/hosts';
import { operatorHomeEntry, prepareOperatorHome } from './home/entry.ts';
import { bindManagedCliHome } from './managed-install/runtime-home.ts';
import type { Home } from './home/home.ts';
import { runSubcommand, prepareCommandRuntime } from './subcommands.ts';
import { getRepoInfo } from './core/git.ts';
import { projectPaths } from './project-paths.ts';
import { terminalWebhooksNotice } from './workspace/saved-webhooks-notice.ts';
import { assertProjectAdmitted, projectAdmissionRefusal } from './server/cockpit-ownership.ts';
import type { ServeCommandOptions } from './serve-command.ts';
import type { serverCommand } from './server-command.ts';
import type { TaskAccess } from './headless-run.ts';

export const defaultCliDeps = {
  parseArgs, operatorHomeEntry, prepareOperatorHome,
  runSubcommand, getRepoInfo,
  runProjectsCommand: async (...args: Parameters<typeof import('./workspace/projects-cli.ts').runProjectsCommand>) =>
    (await import('./workspace/projects-cli.ts')).runProjectsCommand(...args),
  process, console,
};

export type CliDeps = typeof defaultCliDeps & {
  resolveCliHome: () => Home;
  readOwnVersion: () => string;
  serveCommand: (
    home: Home,
    root: string | undefined,
    port: number,
    open: boolean,
    bindHost: string | undefined,
    options?: ServeCommandOptions,
  ) => Promise<void>;
  serverCommand: typeof serverCommand;
  runCommand: (home: Home, root: string, task: string, workflow: string | undefined, model: string | undefined, access: TaskAccess) => Promise<void>;
  initCommand: (root: string) => void | Promise<void>;
};

function cliHelp(): string {
  return `Squawk — local cockpit for AI agent tasks in your repo

Usage:
${registeredCliCommands().flatMap(command => command.usage).join('\n')}

Options:
  -p, --port <n>              cockpit port (default 4321; server-install: this
                              instance's loopback port — auto-picked per domain)
      --repo <dir>            repo to operate on (default: cwd)
      --workflow <name>       workflow for \`run\` (default: quick-task)
      --model <model>         model override for \`run\`
      --workers               \`run\`: allow the task to start or resume Squawk workers (overrides project default)
      --no-workers            \`run\`: the task cannot start or resume Squawk workers
      --messaging             \`run\`: allow new peer-task messages (overrides project default)
      --no-messaging          \`run\`: no new peer-task messages; worker messages and replies stay
      --no-open               don't open the browser
      --no-project            \`serve\`: start with no boot project and register no folder
      --start-claim <id>      \`serve\`: claim the remote host-server slot for this starter home
      --platform <id>         server-install target (ubuntu-vps | macosx-ngrok)
      --domain <host>         server-install (ubuntu-vps): host a SECOND, independent
                              cockpit for this domain (own nginx site + service + port).
                              A new domain never resumes/clobbers the first install.
      --external-proxy        server-install (ubuntu-vps): the box ALREADY has a
                              reverse proxy owning :80/:443 (Dokploy/Traefik, Coolify,
                              Caddy, your own nginx). Installs the service only — no
                              nginx, no certbot. That proxy must provide TLS + auth.
      --bind-host <host>      host the cockpit binds (default 127.0.0.1). Use with
                              --external-proxy when the proxy runs in a container and
                              cannot reach loopback (e.g. docker bridge 172.17.0.1).
                              Squawk has NO built-in auth — never expose this publicly.
      --yes                   server-install: accept safe defaults (never auto-sudo)
      --reconfigure <ids>     server-install: force re-run of step id(s), comma-separated
      --reinstall             server-install: force re-run of every step (full reinstall)
  -v, --version               show the package version
  -h, --help                  show this help

Zero config: uses your logged-in \`claude\` CLI (and \`gh\` for GitHub bits).
Skills live in .ai/skills/, .ai/squawk/skills/ and your team skills repos
workflows in .ai/squawk/workflows/.
Bundled features and plugins can add commands: run \`hsq plugins\` to list them.`;
}

const ROOT_OPTIONS = {
  port: { type: 'string', short: 'p', default: '4321' },
  repo: { type: 'string' },
  workflow: { type: 'string' },
  model: { type: 'string' },
  workers: { type: 'boolean', default: false },
  'no-workers': { type: 'boolean', default: false },
  messaging: { type: 'boolean', default: false },
  'no-messaging': { type: 'boolean', default: false },
  'no-open': { type: 'boolean', default: false },
  'no-project': { type: 'boolean', default: false },
  'start-claim': { type: 'string' },
  platform: { type: 'string' },
  domain: { type: 'string' },
  'bind-host': { type: 'string' },
  'external-proxy': { type: 'boolean', default: false },
  yes: { type: 'boolean', default: false },
  reconfigure: { type: 'string' },
  reinstall: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
} as const;

function cliBootKind(argv: readonly string[]): 'cold' | 'help' | 'runtime' {
  const head = argv[0];
  const builtIn = head === undefined ? undefined : builtInCliCommand(head);
  if (builtIn?.parseMode === 'subcommand') return commandNeedsRuntime(builtIn, argv.slice(1)) ? 'runtime' : 'cold';
  if (head !== undefined && !head.startsWith('-') && !builtIn) return 'runtime';
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: ROOT_OPTIONS, allowPositionals: true });
  } catch {
    // Dispatch reports the parse error; that needs no runtime.
    return 'cold';
  }
  if (parsed.values.version) return 'cold';
  if (parsed.values.help) return 'help';
  const command = parsed.positionals[0] ?? 'serve';
  const definition = builtInCliCommand(command);
  return !definition || commandNeedsRuntime(definition, parsed.positionals.slice(1)) ? 'runtime' : 'cold';
}

/**
 * Whether this command line needs the full boot (spec 2026-11-24-plugin-loader-and-runner-kit § 1).
 * Version and a built-in whose `runtimeMode` is false stay cold. A built-in runtime command
 * and an unknown command name boot fully, so plugins register their commands before the seal.
 */
export function cliNeedsRuntime(argv: readonly string[]): boolean {
  return cliBootKind(argv) !== 'cold';
}

/** Seal the command table the way this command line needs, before dispatch reads it. */
async function bootCli(deps: CliDeps, argv: readonly string[]): Promise<void> {
  // An embedding caller (or a test) may seal its own table first.
  if (cliCommandsSealed()) return;
  const kind = cliBootKind(argv);
  if (kind === 'cold') {
    bootColdCli();
    return;
  }
  const warn = kind === 'help' ? () => {} : (line: string) => deps.console.error(line);
  await bootRuntime(hostPluginRoots(deps.resolveCliHome, warn));
}

/** Project commands finish an unfinished migration journal, then refuse a project under a
 *  migration fence before they touch it; each re-checks right before its first project write.
 *  `serve` recovers and checks in its ownership claim. The recovery module loads only when a
 *  journal exists. */
async function admitProjectCommand(command: string, repoRoot: string): Promise<void> {
  if (command !== 'run' && command !== 'init') return;
  const dataDir = projectPaths(repoRoot).write;
  if (projectAdmissionRefusal(dataDir)?.reason === 'journal') await (await import('./project-migration/recovery.ts')).recoverProjectMigration(repoRoot);
  assertProjectAdmitted(dataDir);
}

/**
 * `hsq webhook …` without a plugin that gives the command: say that saved webhooks need the plugin.
 * It runs before any flag is parsed, so `hsq webhook send x --message y` gets the notice and not an
 * option error.
 */
async function refuseWebhookCommand(deps: CliDeps, command: string | undefined): Promise<boolean> {
  if (command !== 'webhook' || cliCommand(command)) return false;
  const { managedHome } = hostPluginRoots(deps.resolveCliHome, () => {});
  const notice = managedHome && await terminalWebhooksNotice(managedHome);
  if (notice === undefined) return false;
  deps.console.error(notice);
  deps.process.exitCode = 1;
  return true;
}

function validateServeFlags(
  command: string,
  values: { 'no-project'?: boolean; repo?: string; 'start-claim'?: string; workers?: boolean; 'no-workers'?: boolean; messaging?: boolean; 'no-messaging'?: boolean },
): string | undefined {
  if (values.workers && values['no-workers']) return '--workers and --no-workers cannot be combined';
  if (values.messaging && values['no-messaging']) return '--messaging and --no-messaging cannot be combined';
  if (values['no-project'] && command !== 'serve') return '--no-project can only be used with `serve`';
  if (values['no-project'] && values.repo !== undefined) return '--no-project cannot be combined with --repo';
  if (values['start-claim'] !== undefined) {
    if (command !== 'serve') return '--start-claim can only be used with `serve`';
    const validClaim = hostStarterInstallIdSchema.safeParse(values['start-claim']);
    if (!validClaim.success) return `--start-claim: ${validClaim.error.issues[0]?.message ?? 'invalid starter id'}`;
  }
  return undefined;
}

/** Metadata exits before project admission or home preparation. */
function printCliMetadata(deps: CliDeps, values: { version?: boolean; help?: boolean }, help: () => string): boolean {
  if (values.version) {
    deps.console.log(deps.readOwnVersion());
    deps.process.exitCode = 0;
    return true;
  }
  if (values.help) {
    deps.console.log(help());
    return true;
  }
  return false;
}

export async function main(deps: CliDeps): Promise<void> {
  assertStartupEnv(deps.process.env);
  await bootCli(deps, deps.process.argv.slice(2));
  if (await refuseWebhookCommand(deps, deps.process.argv[2])) return;
  // Help reads resolved paths only. Task commands and version output never need a Home.
  const help = cliHelp;
  let resolvedHome: Home | undefined;
  let homeEntry = deps.operatorHomeEntry(deps.process.argv.slice(2));
  // Dispatch task commands without invoking this factory or giving them a Home.
  const home = () => resolvedHome ??= bindManagedCliHome(deps.prepareOperatorHome(deps.resolveCliHome(), homeEntry));
  // Subcommands with flags of their own run before the global parseArgs (#504, #774, #1576).
  const subcommandExit = await deps.runSubcommand(deps.process.argv.slice(2), deps.process.env, home);
  if (subcommandExit !== undefined) {
    deps.process.exitCode = subcommandExit;
    return;
  }
  const { values, positionals } = deps.parseArgs({
    args: deps.process.argv.slice(2),
    options: ROOT_OPTIONS,
    allowPositionals: true,
  });

  // `port` carries a default, so its presence can't tell an explicit `--port`
  // from the fallback. server-install needs that distinction (explicit port
  // wins; otherwise a new named instance auto-picks a free one), so detect the
  // flag straight from argv.
  const portExplicit = deps.process.argv
    .slice(2)
    .some((a) => a === '-p' || a === '--port' || a.startsWith('--port=') || a.startsWith('-p='));

  if (printCliMetadata(deps, values, help)) return;

  const command = positionals[0] ?? 'serve';
  if (command === 'serve') createLegacyEnvWarning()(deps.process.env, { warn: line => deps.console.error(line) });
  const flagError = validateServeFlags(command, values);
  if (flagError !== undefined) {
    deps.console.error(flagError);
    deps.process.exitCode = 1;
    return;
  }
  const definition = cliCommand(command);
  if (definition?.parseMode === 'root') await prepareCommandRuntime(command, positionals.slice(1));
  const task = positionals.slice(1).join(' ').trim();
  homeEntry = cliCommand(command)?.homeEntry?.(positionals) ?? command;
  let repoRoot = '';
  if (!values['no-project']) {
    const cwd = resolve(values.repo ?? deps.process.cwd());
    const repoInfo = await deps.getRepoInfo(cwd);
    repoRoot = repoInfo?.root ?? cwd;
    await admitProjectCommand(command, repoRoot);
  }

  if (definition?.parseMode === 'root') {
    const run = await definition.load();
    await run({ deps, home, repoRoot, task, positionals, values, portExplicit });
    return;
  }
  deps.console.error(`unknown command: ${command}\n`);
  deps.console.log(help());
  deps.process.exitCode = 1;
}
