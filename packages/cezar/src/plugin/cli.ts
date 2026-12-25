import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { inTaskContext } from '../core/product-env.ts';
import type { Home } from '../home/home.ts';
import type { PluginContributions } from './api.ts';
import { isPluginAuthorCommand, PLUGIN_AUTHOR_USAGE, runPluginAuthorCommand } from './author-cli.ts';
import { pluginLoadReport, type FailedPlugin, type LoadedPlugin, type PluginLoadReport } from './loader.ts';
import { hasTrustRecord, installedReleasePath, readPluginsManifest, type InstalledPluginEntry, type InstalledPluginSource } from './trust-store.ts';
import type { PluginCommandContext, PluginCommandIo, UpdateResult } from './installer.ts';

const USAGE = `usage: hsq plugins [--json]
       hsq plugins install <source> [--yes] [--name <id>] [--json]
       hsq plugins update [<id>] [--yes] [--json]
       hsq plugins remove <id> [--json]
${PLUGIN_AUTHOR_USAGE.synopsis}

Lists the plugins this process loaded, what each one registered, and the plugins it skipped with
the reason: first the runners and features bundled with Squawk (source "bundled"), then the
installed plugins (source "installed", with their source, version and trust state), then the
plugins in <config>/plugins/ (source "host"). --json prints the same report as JSON.

install  fetches a plugin from a remote git URL (git+https://host/org/repo.git#ref), a local
         folder (./dir), a local .tgz file or a registry npm package (@scope/name@range), checks
         it, shows its digest and asks you to trust it (--yes trusts it without a question; without
         a terminal --yes is required). Runtime dependencies must ship in its node_modules/. No
         plugin code runs before you trust it. Restart \`hsq serve\` to load it.
update   fetches one installed plugin, or all, again from its recorded source and asks again
         when its files changed.
remove   removes an installed plugin. A running Squawk keeps its files until it exits.

install, update and remove are host-only and refuse to run inside a Squawk task (when HSQ_TASK_ID is set).

${PLUGIN_AUTHOR_USAGE.text}`;

/** The management verbs. They run cold: no plugin loads before them. */
export const PLUGIN_MANAGEMENT_COMMANDS = ['install', 'update', 'remove'] as const;

/** Whether `hsq plugins <argv>` is a management command (cold, writes the home). */
export function isPluginManagementCommand(argv: readonly string[]): boolean {
  return (PLUGIN_MANAGEMENT_COMMANDS as readonly string[]).includes(argv[0] ?? '');
}

/** Whether `hsq plugins <argv>` asks for help only. */
export function isPluginsHelp(argv: readonly string[]): boolean {
  return argv.some(arg => arg === '--help' || arg === '-h') || argv[0] === 'help';
}

const CONTRIBUTION_LABELS = {
  cliCommands: 'commands',
  httpRoutes: 'HTTP routes',
  cockpitSettingsSections: 'cockpit settings sections',
  cockpitSettingsFields: 'cockpit settings fields',
  cockpitNewTaskOptions: 'cockpit new-task options',
  cockpitTaskBadges: 'cockpit task badges',
  cockpitTranscriptEvents: 'cockpit transcript events',
  cockpitTaskActions: 'cockpit task actions',
  cockpitComponents: 'cockpit components',
  cockpitScreens: 'cockpit screens',
  cockpitNavigation: 'cockpit navigation',
  cockpitTaskLines: 'cockpit task lines',
  cockpitTaskTabs: 'cockpit task tabs',
  cockpitTaskFilters: 'cockpit task filters',
  cockpitTaskRowLabels: 'cockpit task row labels',
  cockpitPageActions: 'cockpit page actions',
  liveTopics: 'live topics',
  serverHooks: 'server hooks',
  capabilities: 'capabilities',
  forges: 'forges',
  runners: 'runners',
  agentTools: 'agent tools',
  waitKinds: 'wait kinds',
  stepKinds: 'step kinds',
  cardKinds: 'card kinds',
  removalSlots: 'removal slots',
  runLifecycleListeners: 'run lifecycle listeners',
  launchParts: 'launch parts',
  executionProviders: 'execution providers',
  completionObligations: 'completion obligations',
  taskSpawnGates: 'task spawn gates',
  activityRequestReaders: 'activity request readers',
  sessionRoutes: 'session routes',
  familyReconcileParticipants: 'family reconcile participants',
} as const satisfies Record<keyof PluginContributions, string>;

const CONTRIBUTION_KEYS = Object.keys(CONTRIBUTION_LABELS) as ReadonlyArray<keyof PluginContributions>;

function contributionLines(contributions: PluginContributions): string[] {
  return CONTRIBUTION_KEYS.flatMap(key => {
    const label = CONTRIBUTION_LABELS[key];
    const value = contributions[key];
    if (Array.isArray(value)) return value.length > 0 ? [`    ${label}: ${value.join(', ')}`] : [];
    return value ? [`    ${label}: ${value}`] : [];
  });
}

/**
 * What `hsq plugins` shows for an installed plugin: its source kind, version, the ref and commit
 * or package name, and its trust state.
 */
export interface InstalledPluginDetails {
  readonly packageName: string;
  readonly version: string;
  readonly source: InstalledPluginSource;
  readonly digest?: string;
  readonly releaseDir: string;
  /** `trusted`: a trust record that boot verified or can verify; `changed`: the files differ from it. */
  readonly trust: 'trusted' | 'not-trusted' | 'changed';
}

type ListedPlugin<T> = T & { readonly installed?: InstalledPluginDetails };
export type PluginListReport = Omit<PluginLoadReport, 'loaded' | 'failed'> & {
  readonly loaded: ReadonlyArray<ListedPlugin<LoadedPlugin>>;
  readonly failed: ReadonlyArray<ListedPlugin<FailedPlugin>>;
};

function trustState(entry: InstalledPluginEntry, failure: FailedPlugin | undefined): InstalledPluginDetails['trust'] {
  if (failure?.reason === 'trust-mismatch') return 'changed';
  return hasTrustRecord(entry) ? 'trusted' : 'not-trusted';
}

function detailsFor(entry: InstalledPluginEntry, failure?: FailedPlugin): InstalledPluginDetails {
  return {
    packageName: entry.packageName, version: entry.version, source: entry.source,
    ...(entry.digest === undefined ? {} : { digest: entry.digest }), releaseDir: entry.releaseDir, trust: trustState(entry, failure),
  };
}

/**
 * Add each installed plugin's plugins.json details, only when the entry still names the release
 * that loaded. Reads plugins.json only: no lock, no write.
 */
export function listPlugins(report: PluginLoadReport, home: Pick<Home, 'pluginsManifest' | 'installedPlugins'> | undefined): PluginListReport {
  const read = home === undefined ? undefined : readPluginsManifest(home);
  const entries = read?.kind === 'ok' ? read.manifest.plugins : {};
  const entryOf = (plugin: LoadedPlugin | FailedPlugin) => {
    if (home === undefined || plugin.source !== 'installed' || !Object.hasOwn(entries, plugin.name)) return undefined;
    const entry = entries[plugin.name]!;
    return installedReleasePath(home, entry) === plugin.path ? entry : undefined;
  };
  return {
    ...report,
    loaded: report.loaded.map(plugin => { const entry = entryOf(plugin); return entry ? { ...plugin, installed: detailsFor(entry) } : plugin; }),
    failed: report.failed.map(plugin => { const entry = entryOf(plugin); return entry ? { ...plugin, installed: detailsFor(entry, plugin) } : plugin; }),
  };
}

function sourceLine(source: InstalledPluginSource): string {
  switch (source.kind) {
    case 'git': return `git ${source.url}${source.ref === undefined ? '' : ` ref ${source.ref}`} commit ${source.commit}`;
    case 'folder': return `folder ${source.spec}`;
    case 'tarball': return `tarball ${source.spec}`;
    case 'npm': return `npm ${source.resolvedName} (${source.spec})`;
  }
}

function installedLines(plugin: { readonly installed?: InstalledPluginDetails }): string[] {
  const details = plugin.installed;
  if (!details) return [];
  return [`    installed: ${sourceLine(details.source)}`, `    version: ${details.version}  trust: ${details.trust}`];
}

/** The human-readable report. */
export function formatPluginReport(report: PluginLoadReport | PluginListReport): string {
  const lines = report.folders.length > 0
    ? report.folders.map(folder => `Plugin folder: ${folder}`)
    : ['No plugin folder was read.'];
  lines.push('', `Loaded (${report.loaded.length}):`);
  if (report.loaded.length === 0) lines.push('  none');
  for (const plugin of report.loaded as PluginListReport['loaded']) {
    lines.push(`  ${plugin.name}  ${plugin.source}  ${plugin.path}`, ...installedLines(plugin), ...contributionLines(plugin.contributions));
  }
  lines.push('', `Skipped (${report.failed.length}):`);
  if (report.failed.length === 0) lines.push('  none');
  for (const plugin of report.failed as PluginListReport['failed']) {
    lines.push(`  ${plugin.name}  ${plugin.source}  ${plugin.path}`, ...installedLines(plugin), `    error: ${plugin.error}`);
  }
  return lines.join('\n');
}

/** Test and embedding hooks for `runPluginsCommand`. */
export interface PluginsCommandOptions {
  /** The home of this command. The listing reads its plugins.json; management commands change it. */
  readonly home?: () => Home;
  /** Overrides for management commands (tests): the terminal, versions, runners, lock timeout. */
  readonly context?: Partial<Omit<PluginCommandContext, 'home'>>;
}

async function askOnTerminal(question: string): Promise<boolean> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>(resolveAnswer => {
      terminal.on('SIGINT', () => resolveAnswer(''));
      terminal.on('close', () => resolveAnswer(''));
      void terminal.question(question).then(resolveAnswer, () => resolveAnswer(''));
    });
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

function terminalIo(out: Console): PluginCommandIo {
  return { out: line => out.log(line), err: line => out.error(line), isTTY: process.stdin.isTTY === true, confirm: askOnTerminal };
}

function listCommand(argv: string[], out: Console, options: PluginsCommandOptions): number {
  const unknown = argv.filter(arg => arg !== '--json');
  if (unknown.length > 0) {
    out.error(`unknown argument: ${unknown[0]}\n\n${USAGE}`);
    return 1;
  }
  let home: Home | undefined;
  try {
    home = options.home?.();
  } catch {
    home = undefined;
  }
  const report = listPlugins(pluginLoadReport(), home);
  out.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatPluginReport(report));
  return 0;
}

/** `hsq plugins`: full boot has run, so the report holds this process's plugins. Management and author verbs run cold. */
export async function runPluginsCommand(argv: string[], env: NodeJS.ProcessEnv, out: Console = console, options: PluginsCommandOptions = {}): Promise<number> {
  if (isPluginsHelp(argv)) {
    out.log(USAGE);
    return 0;
  }
  if (isPluginAuthorCommand(argv)) return runPluginAuthorCommand(argv, out, USAGE);
  if (!isPluginManagementCommand(argv)) return listCommand(argv, out, options);
  if (inTaskContext(env)) {
    out.error(`hsq plugins ${argv[0]} is host-only and refuses to run inside a Squawk task (HSQ_TASK_ID is set).`);
    return 1;
  }
  if (!options.home) {
    out.error('hsq plugins: no Squawk home is available for this command');
    return 1;
  }
  const context: PluginCommandContext = { io: terminalIo(out), cwd: process.cwd(), env, ...options.context, home: options.home() };
  return runManagement(argv, context, out);
}

type ManagementArgs = { verb: string; target: string | undefined; yes: boolean; json: boolean; name: string | undefined };

function parseManagement(argv: string[]): ManagementArgs {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: { yes: { type: 'boolean', short: 'y' }, name: { type: 'string' }, json: { type: 'boolean' } },
  });
  const [verb = '', target, extra] = positionals;
  if (extra !== undefined) throw new Error(`unexpected argument: ${extra}`);
  if (values.name !== undefined && verb !== 'install') throw new Error('--name is an install option');
  if (values.yes && verb === 'remove') throw new Error('--yes is an install and update option');
  if (target === undefined && verb !== 'update') throw new Error(`hsq plugins ${verb} needs ${verb === 'install' ? 'a <source>' : 'an <id>'}`);
  return { verb, target, yes: values.yes === true, json: values.json === true, name: values.name };
}

function printUpdate(io: PluginCommandIo, result: UpdateResult): void {
  if (result.outcome === 'unchanged') io.out(`Plugin "${result.id}" is up to date (${result.version}).`);
  else if (result.outcome === 'updated') {
    if (result.repaired && result.from.digest === result.to.digest) {
      io.out(`Restored plugin "${result.id}" (${result.to.version}, ${result.to.digest}). Restart \`hsq serve\` to load it.`);
    } else {
      io.out(`Updated plugin "${result.id}" from ${result.from.version} to ${result.to.version} (${result.to.digest}). Restart \`hsq serve\` to load it.`);
    }
  } else io.err(`Plugin "${result.id}" was not updated: ${result.error}`);
}

async function manage(args: ManagementArgs, context: PluginCommandContext): Promise<{ value: unknown; exitCode: number; print: () => void }> {
  const installer = await import('./installer.ts');
  const { io } = context;
  if (args.verb === 'install') {
    const value = await installer.installPlugin(args.target!, { yes: args.yes, ...(args.name === undefined ? {} : { name: args.name }) }, context);
    return { value, exitCode: 0, print: () => io.out(`Installed plugin "${value.id}" (${value.packageName}@${value.version}, ${value.digest}). Restart \`hsq serve\` to load it.`) };
  }
  if (args.verb === 'update') {
    const value = await installer.updatePlugins(args.target, { yes: args.yes }, context);
    const failed = value.find(result => result.outcome === 'failed');
    return { value, exitCode: failed?.outcome === 'failed' ? failed.exitCode : 0, print: () => {
      if (value.length === 0) io.out('No installed plugin to update.');
      for (const result of value) printUpdate(io, result);
    } };
  }
  const value = await installer.removePlugin(args.target!, context);
  return { value, exitCode: 0, print: () => {
    io.out(`Removed plugin "${value.id}". Restart \`hsq serve\` to unload it.`);
    for (const key of value.kept) io.out(`Kept ${key}: a running Squawk process uses it. The next \`hsq plugins\` install, update or remove after it exits removes it.`);
  } };
}

async function runManagement(argv: string[], context: PluginCommandContext, out: Console): Promise<number> {
  let args: ManagementArgs;
  try {
    args = parseManagement(argv);
  } catch (error) {
    out.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 1;
  }
  try {
    const result = await manage(args, context);
    if (args.json) context.io.out(JSON.stringify(result.value, null, 2));
    else result.print();
    return result.exitCode;
  } catch (error) {
    context.io.err(error instanceof Error ? error.message : String(error));
    const exitCode = (error as { exitCode?: unknown }).exitCode;
    return exitCode === 2 ? 2 : 1;
  }
}
