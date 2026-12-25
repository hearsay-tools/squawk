import { registerCliCommand, sealCliCommands, type CliCommandDefinition } from './core/cli-registry.ts';
import { resolveHome } from './home/resolve.ts';
import { isValidRestore } from './home/backup-args.ts';

/** Help must skip both runtime registration and the migrating operator Home factory. */
function operatorHelp(command: string, argv: readonly string[]): boolean {
  return ['--help', '-h', ...(command === 'remote-settings' ? ['help'] : [])].includes(argv[0] ?? '');
}

/** `hsq plugins inspect` checks a package and reads the home only. */
const PLUGIN_READ_VERBS: readonly string[] = ['inspect'];
/** `hsq plugins` verbs that write the home. Kept here so dispatch reads them without loading the plugin CLI. */
const PLUGIN_WRITE_VERBS: readonly string[] = ['install', 'update', 'remove'];
const pluginsHelp = (argv: readonly string[]) => argv.some(arg => arg === '--help' || arg === '-h') || argv[0] === 'help';
/** The verbs for plugin authors: they work on a plugin's folder and use no home. */
const PLUGIN_AUTHOR_VERBS: readonly string[] = ['build', 'check', 'compat'];
/** Help and every verb load no plugin, so a broken plugin never blocks them. */
const pluginsColdCommand = (argv: readonly string[]) => pluginsHelp(argv) || [...PLUGIN_READ_VERBS, ...PLUGIN_WRITE_VERBS, ...PLUGIN_AUTHOR_VERBS].includes(argv[0] ?? '');

const builtIns: readonly CliCommandDefinition[] = [
  { name: 'serve', usage: ["  hsq                       start the cockpit (server + GUI) for the current repo"],
    parseMode: 'root', homeMode: 'unconditional', runtimeMode: 'always',
    load: async () => async ({ deps, home, repoRoot, values }) => {
      const startClaim = values['start-claim']?.trim();
      const args = [home(), values['no-project'] ? undefined : repoRoot, Number(values.port), !values['no-open'], values['bind-host']] as const;
      if (startClaim !== undefined) await deps.serveCommand(...args, { startClaim });
      else await deps.serveCommand(...args);
    },
  },
  { name: 'run', usage: ["  hsq run \"<task>\"          run a task headless in the terminal"],
    parseMode: 'root', homeMode: 'unconditional', runtimeMode: 'always',
    homeEntry: argv => argv.slice(1).join(' ').trim() ? 'run' : 'run-usage',
    load: async () => async ({ deps, home, repoRoot, task, values }) => {
      await deps.runCommand(home(), repoRoot, task, values.workflow, values.model, {
        ...(values['no-workers'] ? { allowWorkers: false } : values.workers ? { allowWorkers: true } : {}),
        ...(values['no-messaging'] ? { allowMessaging: false } : values.messaging ? { allowMessaging: true } : {}),
      });
    },
  },
  { name: 'init', usage: ["  hsq init                  scaffold .ai/squawk/ (example workflow + skill)"],
    parseMode: 'root', homeMode: 'unconditional', runtimeMode: 'always',
    load: async () => async ({ deps, home, repoRoot }) => {
      home();
      await deps.initCommand(repoRoot);
    },
  },
  { name: 'projects', usage: ["  hsq projects              list the projects this cockpit serves", "                            (also: projects add [<dir>] · projects remove|rm <id> ·", "                             projects tag <id> [<tag>…])"],
    parseMode: 'root', homeMode: 'conditional', runtimeMode: 'always',
    load: async () => async ({ deps, home, repoRoot, positionals }) => {
      // Registry-only (no server, no HTTP) — see workspace/projects-cli.ts.
      deps.process.exitCode = await deps.runProjectsCommand(positionals.slice(1), { defaultRoot: repoRoot, home: home() });
    },
  },
  { name: 'backup', usage: ["  hsq backup list [<file>]   list rotating registry and account backups", "  hsq backup restore <file> [--at <time>] restore JSON from a backup"],
    parseMode: 'subcommand', homeMode: 'unconditional', runtimeMode: argv => !operatorHelp('backup', argv),
    homeEntry: argv => isValidRestore(argv.slice(1)) ? 'backup' : 'backup-read',
    load: async (home) => async (argv, env) => {
      const selected = operatorHelp('backup', argv) ? resolveHome({ purpose: 'cli', env }) : home(env);
      return (await import('./workspace/backup-cli.ts')).runBackupCommand(argv, env, selected);
    },
  },
  { name: 'discover', usage: ["  hsq discover              list host runners, models, and advertised effort levels"],
    parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'always',
    load: async () => (await import('./discovery/cli.ts')).runDiscoverCommand,
  },
  { name: 'task', usage: ["  hsq task                  start/watch/steer cockpit tasks from the terminal (see: task --help)"],
    parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'always',
    load: async () => (await import('./task-cli/cli.ts')).runTaskCommand,
  },
  { name: 'artifact', usage: ["  hsq artifact publish <path> publish a local task artifact (see: artifact --help)"],
    parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none',
    load: async () => (await import('./task-files/artifact-cli.ts')).runArtifactCommand,
  },
  { name: 'plugins', usage: ["  hsq plugins               list loaded and skipped plugins and what each adds",
    "  hsq plugins inspect <source> | install <source> | update [<id>] | remove <id>",
    "                            check, install, update or remove a plugin package (see: plugins --help)",
    "  hsq plugins build | check | compat",
    "                            build, check or test a plugin that you write (see: plugins --help)"],
    // The listing boots plugins and reads the home only. The verbs and help run cold;
    // only the write verbs prepare the home for writing.
    parseMode: 'subcommand', homeMode: 'unconditional', runtimeMode: argv => !pluginsColdCommand(argv),
    homeEntry: argv => PLUGIN_WRITE_VERBS.includes(argv[1] ?? '') && !pluginsHelp(argv.slice(1)) ? 'plugins' : 'plugins-read',
    load: async (home) => async (argv, env) =>
      (await import('./plugin/cli.ts')).runPluginsCommand(argv, env, console, { home: () => home(env) }),
  },
  { name: 'server-install', usage: ["  hsq server-install        interactive wizard to host Squawk on a server"],
    parseMode: 'root', homeMode: 'conditional', runtimeMode: 'always',
    load: async () => async ({ deps, home, repoRoot, values, portExplicit }) => {
      await deps.serverCommand('install', home(), repoRoot, values.platform, {
        yes: Boolean(values.yes),
        reconfigure: values.reconfigure,
        reinstall: Boolean(values.reinstall),
        domain: values.domain,
        port: portExplicit ? Number(values.port) : undefined,
        externalProxy: Boolean(values['external-proxy']),
        bindHost: values['bind-host'],
      });
    },
  },
  { name: 'server-deploy', usage: ["  hsq server-deploy         redeploy a new version (reload the service) + verify"],
    parseMode: 'root', homeMode: 'conditional', runtimeMode: 'always',
    load: async () => async ({ deps, home, repoRoot, values }) => {
      await deps.serverCommand('deploy', home(), repoRoot, values.platform, {
        yes: Boolean(values.yes),
        domain: values.domain,
      });
    },
  },
  { name: 'server-uninstall', usage: ["  hsq server-uninstall      reverse a server-install"],
    parseMode: 'root', homeMode: 'conditional', runtimeMode: 'always',
    load: async () => async ({ deps, home, repoRoot, values }) => {
      await deps.serverCommand('uninstall', home(), repoRoot, values.platform, {
        yes: Boolean(values.yes),
        domain: values.domain,
      });
    },
  },
  { name: 'remote-settings', usage: ["  hsq remote-settings       enable|status|disable remote edits of agent config and worktree setup"],
    parseMode: 'subcommand', homeMode: 'conditional', runtimeMode: argv => !operatorHelp('remote-settings', argv),
    load: async (home) => async (argv, env) => {
      return (await import('./remote-settings-cli.ts')).runRemoteSettingsCommand(argv, env, undefined, operatorHelp('remote-settings', argv)
        ? resolveHome({ purpose: 'cli', env }) : home(env));
    },
  },
];

/** A built-in command by name, read without the registry, so dispatch can choose its boot first. */
export function builtInCliCommand(name: string): CliCommandDefinition | undefined {
  return builtIns.find(command => command.name === name);
}

/** Register only. The CLI boot boundary seals after extensions register. */
export function registerBuiltInCliCommands(): void {
  for (const command of builtIns) registerCliCommand(command);
}
export const sealBuiltInCliCommands = sealCliCommands;
