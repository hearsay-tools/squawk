// real-clock: installed-plugin trust records hold fixed ISO times as data; no check compares them with the clock.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Home } from '../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../home/store.testkit.ts';
import { PLUGIN_AUTHOR_COMMANDS } from './author-cli.ts';
import { homeSnapshot } from './installer.testkit.ts';
import type { PluginLoadReport } from './loader.ts';

const none = { runners: [], agentTools: [], waitKinds: [], stepKinds: [], cliCommands: [], httpRoutes: [], cockpitScreens: [], cockpitComponents: [], cockpitSettingsSections: [], cockpitSettingsFields: [], cockpitNavigation: [], cockpitTaskLines: [], cockpitTaskTabs: [], cockpitTaskFilters: [], cockpitTaskRowLabels: [], cockpitPageActions: [], liveTopics: [], serverHooks: [], capabilities: [], forges: [], removalSlots: 0, runLifecycleListeners: 0, launchParts: [], executionProviders: [], completionObligations: [], taskSpawnGates: [], activityRequestReaders: [], sessionRoutes: [], familyReconcileParticipants: [], cardKinds: [] };
const report: PluginLoadReport = {
  folders: ['/squawk/dist/runners/', '/cfg/plugins'],
  loaded: [
    { name: 'claude', source: 'bundled', path: '/squawk/dist/runners/claude', contributions: { ...none, runners: ['claude'] } },
    { name: 'github', source: 'bundled', path: '/squawk/dist/features/github', contributions: { ...none, forges: ['github'] } },
    { name: 'reports', source: 'bundled', path: '/squawk/dist/features/reports', contributions: { ...none, httpRoutes: ['reports'], liveTopics: ['reports'], serverHooks: ['reports'], capabilities: ['reports'] } },
    { name: 'greeter', source: 'host', path: '/cfg/plugins/greeter', contributions: { ...none, cliCommands: ['greet'], cockpitNavigation: ['hello'], cockpitTaskLines: ['greeting'], cockpitTaskTabs: ['notes'], cockpitTaskFilters: ['nightly'], cockpitTaskRowLabels: ['badge'], cockpitPageActions: ['greet-action'], runners: ['echo'], cardKinds: ['manual'], removalSlots: 1, launchParts: ['greeting', 'motd'] } },
  ],
  failed: [{ name: 'broken', source: 'host', path: '/cfg/plugins/broken', reason: 'missing-entry', error: 'missing index.mjs or index.js' }],
};

let currentReport: PluginLoadReport = report;
vi.mock('./loader.ts', async importOriginal => ({ ...await importOriginal<typeof import('./loader.ts')>(), pluginLoadReport: () => currentReport }));
afterEach(() => {
  currentReport = report;
  cleanStoreRoots();
});

function out() {
  return { log: vi.fn(), error: vi.fn() } as unknown as Console & { log: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
}

describe('hsq plugins', () => {
  it('lists loaded plugins with what they add and skipped plugins with the reason', async () => {
    const { runPluginsCommand } = await import('./cli.ts');
    const console = out();
    expect(await runPluginsCommand([], {}, console)).toBe(0);
    expect(console.log.mock.calls[0]![0]).toBe([
      'Plugin folder: /squawk/dist/runners/',
      'Plugin folder: /cfg/plugins',
      '',
      'Loaded (4):',
      '  claude  bundled  /squawk/dist/runners/claude',
      '    runners: claude',
      '  github  bundled  /squawk/dist/features/github',
      '    forges: github',
      '  reports  bundled  /squawk/dist/features/reports',
      '    HTTP routes: reports',
      '    live topics: reports',
      '    server hooks: reports',
      '    capabilities: reports',
      '  greeter  host  /cfg/plugins/greeter',
      '    commands: greet',
      '    cockpit navigation: hello',
      '    cockpit task lines: greeting',
      '    cockpit task tabs: notes',
      '    cockpit task filters: nightly',
      '    cockpit task row labels: badge',
      '    cockpit page actions: greet-action',
      '    runners: echo',
      '    card kinds: manual',
      '    removal slots: 1',
      '    launch parts: greeting, motd',
      '',
      'Skipped (1):',
      '  broken  host  /cfg/plugins/broken',
      '    error: missing index.mjs or index.js',
    ].join('\n'));
  });

  it('prints the report as JSON', async () => {
    const { runPluginsCommand } = await import('./cli.ts');
    const console = out();
    expect(await runPluginsCommand(['--json'], {}, console)).toBe(0);
    const printed = JSON.parse(console.log.mock.calls[0]![0] as string) as PluginLoadReport;
    expect(printed).toEqual(report);
    expect(printed.loaded[1]?.contributions.forges).toEqual(['github']);
  });

  it('says when no folder was read and nothing loaded', async () => {
    const { formatPluginReport } = await import('./cli.ts');
    expect(formatPluginReport({ folders: [], loaded: [], failed: [] })).toBe('No plugin folder was read.\n\nLoaded (0):\n  none\n\nSkipped (0):\n  none');
  });

  it('prints usage for --help and refuses an unknown argument', async () => {
    const { runPluginsCommand } = await import('./cli.ts');
    const help = out();
    expect(await runPluginsCommand(['--help'], {}, help)).toBe(0);
    expect(help.log.mock.calls[0]![0]).toMatch(/^usage: \S+ plugins \[--json\]/);
    const wrong = out();
    expect(await runPluginsCommand(['--yaml'], {}, wrong)).toBe(1);
    expect(wrong.error.mock.calls[0]![0]).toMatch(/^unknown argument: --yaml/);
  });
});

const NOW = '2026-12-21T20:00:00.000Z';
const DIGEST = `sha256:${'ab'.repeat(32)}`;
const COMMIT = 'c'.repeat(40);

function installedEntry(id: string, source: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id, packageName: `@fixture/${id}`, version: '1.2.3', entry: 'index.mjs', squawkEngine: '^0.19.0', source,
    releaseDir: 'releases/abababababababab', digest: DIGEST, installedAt: NOW, trustedAt: NOW, ...extra,
  };
}

function installedHome(): Home {
  const home = Home.sandbox(storeRoot());
  Home.seed(home, home.pluginsManifest, {
    schemaVersion: 1,
    plugins: {
      gitty: installedEntry('gitty', { kind: 'git', url: 'https://example.invalid/org/gitty', ref: 'v1.2.3', commit: COMMIT }),
      npmmy: installedEntry('npmmy', { kind: 'npm', spec: '@fixture/npmmy@^1.2.0', resolvedName: '@fixture/npmmy', integrity: 'sha512-x' }),
      tampered: installedEntry('tampered', { kind: 'folder', spec: '/src/tampered' }),
      untrusted: installedEntry('untrusted', { kind: 'tarball', spec: '/src/untrusted.tgz', integrity: 'sha512-y' }, { digest: undefined, trustedAt: undefined }),
    },
  });
  return home;
}

const installedReport = (home: Home): PluginLoadReport => ({
  folders: [...report.folders, home.installedPlugins],
  loaded: [
    report.loaded[0]!, report.loaded[3]!,
    { name: 'gitty', source: 'installed', path: join(home.installedPlugins, 'gitty', 'releases', 'abababababababab'), version: '1.2.3', contributions: none },
    { name: 'npmmy', source: 'installed', path: join(home.installedPlugins, 'npmmy', 'releases', 'abababababababab'), version: '1.2.3', contributions: { ...none, cockpitScreens: ['notes'] } },
  ],
  failed: [
    report.failed[0]!,
    { name: 'tampered', source: 'installed', path: join(home.installedPlugins, 'tampered', 'releases', 'abababababababab'), version: '1.2.3', reason: 'trust-mismatch', error: 'its installed files changed after trust' },
    { name: 'untrusted', source: 'installed', path: join(home.installedPlugins, 'untrusted', 'releases', 'abababababababab'), version: '1.2.3', reason: 'not-trusted', error: 'plugins.json holds no trust record for it' },
  ],
});

describe('hsq plugins: installed plugins', () => {
  it('removes stored credentials from text and JSON for loaded and failed plugins', async () => {
    const home = Home.sandbox(storeRoot());
    const entry = (id: string, password: string) => installedEntry(id, { kind: 'git', url: `https://alice:${password}@example.invalid/${id}`, commit: COMMIT });
    Home.seed(home, home.pluginsManifest, { schemaVersion: 1, plugins: { gitty: entry('gitty', 'pa?ss'), tampered: entry('tampered', 'pa\\ss') } });
    const before = readFileSync(home.pluginsManifest);
    currentReport = installedReport(home);
    const { runPluginsCommand } = await import('./cli.ts');
    for (const args of [[], ['--json']]) {
      const io = out();
      expect(await runPluginsCommand(args, {}, io, { home: () => home })).toBe(0);
      const output = io.log.mock.calls.flat().join('\n');
      expect(output).not.toContain('alice');
      expect(output).toContain('https://example.invalid/gitty');
      expect(output).toContain('https://example.invalid/tampered');
    }
    expect(readFileSync(home.pluginsManifest)).toEqual(before);
  });

  it('attaches plugins.json details only to the release that loaded, not to a newer release an update committed later', async () => {
    const home = installedHome();
    const { listPlugins } = await import('./cli.ts');
    const base = installedReport(home);
    const older = { ...base.loaded[2]!, path: join(home.installedPlugins, 'gitty', 'releases', '0101010101010101'), version: '1.0.0' };
    const listed = listPlugins({ ...base, loaded: [older, base.loaded[3]!], failed: [] }, home);
    expect(listed.loaded[0]).toEqual(older);
    expect(listed.loaded[1]!.installed?.packageName).toBe('@fixture/npmmy');
  });

  it('shows the source kind, version, ref and commit or package name, and trust state of each installed plugin', async () => {
    const home = installedHome();
    const { formatPluginReport, listPlugins } = await import('./cli.ts');
    const text = formatPluginReport(listPlugins(installedReport(home), home));
    const release = (id: string) => join(home.installedPlugins, id, 'releases', 'abababababababab');
    expect(text).toContain([
      `  gitty  installed  ${release('gitty')}`,
      `    installed: git https://example.invalid/org/gitty ref v1.2.3 commit ${COMMIT}`,
      '    version: 1.2.3  trust: trusted',
      `  npmmy  installed  ${release('npmmy')}`,
      '    installed: npm @fixture/npmmy (@fixture/npmmy@^1.2.0)',
      '    version: 1.2.3  trust: trusted',
      '    cockpit screens: notes',
    ].join('\n'));
    expect(text).toContain([
      `  tampered  installed  ${release('tampered')}`,
      '    installed: folder /src/tampered',
      '    version: 1.2.3  trust: changed',
      '    error: its installed files changed after trust',
      `  untrusted  installed  ${release('untrusted')}`,
      '    installed: tarball /src/untrusted.tgz',
      '    version: 1.2.3  trust: not-trusted',
    ].join('\n'));
    expect(text).toContain('  greeter  host  /cfg/plugins/greeter\n    commands: greet');
  });

  it('--json keeps the bundled and host entries as they were and adds `installed` details to installed plugins only', async () => {
    const home = installedHome();
    currentReport = installedReport(home);
    const { runPluginsCommand } = await import('./cli.ts');
    const console = out();
    expect(await runPluginsCommand(['--json'], {}, console, { home: () => home })).toBe(0);
    const printed = JSON.parse(console.log.mock.calls[0]![0] as string) as PluginLoadReport & { loaded: Array<Record<string, unknown>>; failed: Array<Record<string, unknown>> };
    expect(printed.loaded[0]).toEqual(report.loaded[0]);
    expect(printed.loaded[1]).toEqual(report.loaded[3]);
    expect(printed.failed[0]).toEqual(report.failed[0]);
    expect(printed.loaded[2]).toEqual({
      ...currentReport.loaded[2],
      installed: { packageName: '@fixture/gitty', version: '1.2.3', source: { kind: 'git', url: 'https://example.invalid/org/gitty', ref: 'v1.2.3', commit: COMMIT }, digest: DIGEST, releaseDir: 'releases/abababababababab', trust: 'trusted' },
    });
    expect(printed.failed[2]).toMatchObject({ name: 'untrusted', installed: { trust: 'not-trusted', source: { kind: 'tarball' } } });
    expect(printed.failed[2]!.installed).not.toHaveProperty('digest');
  });

  it('plain `hsq plugins` reads plugins.json only: no lock, no write, and a missing or corrupt file only drops the details', async () => {
    const home = installedHome();
    currentReport = installedReport(home);
    const { runPluginsCommand } = await import('./cli.ts');
    // Inode and change times too: a rewrite, or a lock taken and released, changes the file or its folder.
    const files = () => ['.', ...(readdirSync(home.root, { recursive: true }) as string[]).sort()].map(path => {
      const { ino, mtimeNs, ctimeNs } = lstatSync(join(home.root, path), { bigint: true });
      return { path, ino, mtimeNs, ctimeNs };
    });
    const before = files();
    expect(await runPluginsCommand([], {}, out(), { home: () => home })).toBe(0);
    expect(files()).toEqual(before);
    expect(existsSync(join(home.installedPlugins, '.lock'))).toBe(false);
    Home.seedBytes(home, home.pluginsManifest, Buffer.from('{'));
    const console = out();
    expect(await runPluginsCommand(['--json'], {}, console, { home: () => { throw new Error('no home'); } })).toBe(0);
    expect(await runPluginsCommand(['--json'], {}, console, { home: () => home })).toBe(0);
    expect(JSON.parse(console.log.mock.calls[1]![0] as string).loaded[2]).not.toHaveProperty('installed');
  });

  it('inspect, install, update and remove run cold, and only the last three prepare the home for writing', async () => {
    const { cliNeedsRuntime } = await import('../cli-dispatch.ts');
    const { builtInCliCommand } = await import('../built-in-cli-commands.ts');
    for (const argv of [['plugins', 'inspect', './x'], ['plugins', 'install', './x'], ['plugins', 'update'], ['plugins', 'remove', 'x'], ...PLUGIN_AUTHOR_COMMANDS.map(verb => ['plugins', verb]), ['plugins', '--help'], ['plugins', 'install', '--help']]) {
      expect(cliNeedsRuntime(argv), argv.join(' ')).toBe(false);
    }
    for (const argv of [['plugins'], ['plugins', '--json']]) expect(cliNeedsRuntime(argv), argv.join(' ')).toBe(true);
    const plugins = builtInCliCommand('plugins')!;
    expect(plugins.homeEntry?.(['plugins', 'install', './x'])).toBe('plugins');
    expect(plugins.homeEntry?.(['plugins', 'remove', 'x'])).toBe('plugins');
    for (const argv of [['plugins'], ['plugins', '--json'], ['plugins', 'inspect', './x'], ...PLUGIN_AUTHOR_COMMANDS.map(verb => ['plugins', verb]), ['plugins', 'install', '--help'], ['plugins', 'help']]) expect(plugins.homeEntry?.(argv)).toBe('plugins-read');
  });
});

describe('hsq plugins install, update and remove on the command line', () => {
  function pluginFolder(squawkRange = '^0.19.0'): string {
    const folder = join(realpathSync(mkdtempSync(join(tmpdir(), 'hsq-plugins-cli-'))), 'greeter');
    mkdirSync(folder);
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: '@fixture/greeter', version: '1.0.0', type: 'module', engines: { squawk: squawkRange } }));
    writeFileSync(join(folder, 'index.mjs'), 'export default function setup() {}\n');
    return folder;
  }

  function terminal() {
    const lines = { out: [] as string[], err: [] as string[] };
    return { lines, io: { out: (line: string) => lines.out.push(line), err: (line: string) => lines.err.push(line), isTTY: false, confirm: async () => false } };
  }

  it('prints results as text or --json, and exits 1 with usage on a bad command line', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = pluginFolder();
    try {
      const { runPluginsCommand } = await import('./cli.ts');
      const run = async (argv: string[]) => {
        const { lines, io } = terminal();
        const console = out();
        const exit = await runPluginsCommand(argv, {}, console, { home: () => home, context: { io, squawkVersion: '0.19.0', bundledIds: () => [] } });
        return { exit, lines, console };
      };
      const installed = await run(['install', folder, '--yes']);
      expect(installed.exit).toBe(0);
      expect(installed.lines.out).toEqual([expect.stringMatching(/^Installed plugin "greeter" \(@fixture\/greeter@1\.0\.0, sha256:[a-f0-9]{64}\)\. Restart `hsq serve` to load it\.$/)]);
      const updated = await run(['update', '--json']);
      expect(updated.exit).toBe(0);
      expect(JSON.parse(updated.lines.out[0]!)).toEqual([expect.objectContaining({ id: 'greeter', outcome: 'unchanged' })]);
      expect((await run(['update', 'greeter'])).lines.out).toEqual(['Plugin "greeter" is up to date (1.0.0).']);
      rmSync(join(home.installedPlugins, 'greeter'), { recursive: true, force: true });
      const restored = await run(['update', 'greeter', '--yes']);
      expect(restored.exit).toBe(0);
      expect(restored.lines.out).toEqual([expect.stringMatching(/^Restored plugin "greeter" \(1\.0\.0, sha256:[a-f0-9]{64}\)\. Restart `hsq serve` to load it\.$/)]);
      for (const argv of [['remove'], ['install'], ['remove', 'a', 'b'], ['install', folder, '--bogus'], ['remove', 'greeter', '--yes'], ['update', '--name', 'x'],
        ['inspect', folder, '--expect-entry', DIGEST], ['install', folder, '--expect-entry', DIGEST], ['update', '--expect-entry', DIGEST], ['remove', 'greeter', '--expect-entry', 'bad'],
        ['inspect'], ['inspect', folder, '--yes'], ['inspect', folder, '--update', 'greeter'], ['inspect', '--update', 'greeter', '--name', 'x'], ['inspect', folder, '--expect-digest', DIGEST],
        ['install', folder, '--update', 'greeter'], ['remove', 'greeter', '--expect-digest', DIGEST], ['update', '--yes', '--expect-digest', DIGEST],
        ...['', 'abc', 'ab'.repeat(32), `sha256:${'ab'.repeat(31)}`, `sha256:${'AB'.repeat(32)}`, `sha512:${'ab'.repeat(32)}`, `${DIGEST}0`].flatMap(bad => [
          ['install', folder, '--yes', `--expect-digest=${bad}`], ['update', 'greeter', '--yes', `--expect-digest=${bad}`],
        ])]) {
        const bad = await run(argv);
        expect(bad.exit, argv.join(' ')).toBe(1);
        expect(bad.console.error.mock.calls[0]![0], argv.join(' ')).toMatch(/\n\nusage: hsq plugins/);
      }
      const missing = await run(['remove', 'nothing']);
      expect(missing).toMatchObject({ exit: 1, lines: { err: ['No installed plugin is named "nothing". Run `hsq plugins` to list the plugins.'] } });
      const removed = await run(['remove', 'greeter', '--json']);
      expect(removed.exit).toBe(0);
      expect(JSON.parse(removed.lines.out[0]!)).toEqual({ id: 'greeter', kept: [], pruneSkipped: false });
      const refused = await run(['install', folder]);
      expect(refused.exit).toBe(2);
    } finally {
      rmSync(join(folder, '..'), { recursive: true, force: true });
    }
  });

  it('inspects a package through the real command line, also inside a Squawk task, and writes nothing to the home', async () => {
    vi.resetModules();
    const home = Home.sandbox(storeRoot());
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    const folder = pluginFolder(`^${version}`);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const { defaultCliDeps, main } = await import('../cli-dispatch.ts');
      const dispatch = async (argv: string[]) => {
        log.mockClear();
        const processStub = { argv: ['/bin/node', '/bin/hsq', 'plugins', ...argv], env: { HSQ_TASK_ID: 'task-123' }, cwd: () => '/work', exitCode: undefined as number | undefined };
        // The real preparation of the home runs here: for a command that writes, it writes.
        await main({ ...defaultCliDeps, process: processStub, console: { log: vi.fn(), error: vi.fn() }, resolveCliHome: () => home } as unknown as Parameters<typeof main>[0]);
        return { exit: processStub.exitCode, out: log.mock.calls.flat().join('\n') };
      };
      const before = homeSnapshot(home);
      const json = await dispatch(['inspect', folder, '--json']);
      expect(json.exit).toBe(0);
      const inspection = JSON.parse(json.out) as { digest: string };
      expect(inspection).toEqual({
        id: 'greeter', packageName: '@fixture/greeter', version: '1.0.0', squawkEngine: `^${version}`, entry: 'index.mjs',
        source: { kind: 'folder', spec: folder }, digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      });
      const text = await dispatch(['inspect', folder]);
      expect(text.exit).toBe(0);
      expect(text.out.split('\n')).toEqual([
        'Plugin "greeter"', '  package:        @fixture/greeter@1.0.0', `  source:         folder ${folder}`,
        `  engines.squawk: ^${version} (this host runs Squawk ${version})`, '  entry:          index.mjs', `  digest:         ${inspection.digest}`, '',
        `Nothing changed. To accept only these files, run \`hsq plugins install <source> --expect-digest ${inspection.digest}\`.`,
      ]);
      const renamed = await dispatch(['inspect', folder, '--name', 'mine']);
      expect(renamed.out.split('\n').at(-1)).toBe(
        `Nothing changed. To accept only these files, run \`hsq plugins install <source> --name mine --expect-digest ${inspection.digest}\`.`,
      );
      expect(homeSnapshot(home)).toEqual(before);
    } finally {
      rmSync(join(folder, '..'), { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it('`hsq plugins install <folder> --yes` dispatches cold through the real command line and loads no plugin', async () => {
    vi.resetModules();
    const home = Home.sandbox(storeRoot());
    // This case injects no Squawk version, so the fixture must admit the one in package.json.
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    const folder = pluginFolder(`^${version}`);
    try {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { defaultCliDeps, main } = await import('../cli-dispatch.ts');
      const processStub = { argv: ['/bin/node', '/bin/hsq', 'plugins', 'install', folder, '--yes'], env: {}, cwd: vi.fn(() => '/work'), exitCode: undefined as number | undefined };
      await main({
        ...defaultCliDeps, process: processStub, console: { log: vi.fn(), error: vi.fn() },
        resolveCliHome: vi.fn(() => home), prepareOperatorHome: vi.fn(() => home),
      } as unknown as Parameters<typeof main>[0]);
      expect(processStub.exitCode).toBe(0);
      expect(log.mock.calls.flat().join('\n')).toMatch(/Installed plugin "greeter"/);
      expect((await import('./trust-store.ts')).readPluginsManifest(home)).toMatchObject({ kind: 'ok', manifest: { plugins: { greeter: { packageName: '@fixture/greeter' } } } });
      expect((await import('../core/runner-registry.ts')).runnersSealed()).toBe(false);
    } finally {
      rmSync(join(folder, '..'), { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it('refuses install, update and remove inside a Squawk task while keeping listing and help working', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = pluginFolder();
    try {
      const { runPluginsCommand } = await import('./cli.ts');
      const taskEnv = { HSQ_TASK_ID: 'task-123' };
      const homeFactory = vi.fn(() => home);
      for (const argv of [
        ['install', folder, '--yes'],
        ['install', folder, '--yes', '--json'],
        ['update', '--yes'],
        ['update', 'greeter', '--yes'],
        ['remove', 'greeter'],
      ]) {
        const { lines, io } = terminal();
        const console = out();
        const exit = await runPluginsCommand(argv, taskEnv, console, { home: homeFactory, context: { io, squawkVersion: '0.19.0', bundledIds: () => [] } });
        expect(exit, argv.join(' ')).toBe(1);
        expect(console.error.mock.calls.flat().join('\n'), argv.join(' ')).toMatch(/HSQ_TASK_ID/);
        expect(lines.out.map(line => JSON.parse(line)), argv.join(' ')).toEqual(argv.includes('--json') ? [{ error: { code: 'task-context', message: expect.stringMatching(/HSQ_TASK_ID/) } }] : []);
      }
      expect(homeFactory).not.toHaveBeenCalled();
      expect(existsSync(home.pluginsManifest)).toBe(false);

      // Listing and help remain available inside a task.
      const listConsole = out();
      expect(await runPluginsCommand(['--json'], taskEnv, listConsole, { home: () => home })).toBe(0);
      const helpConsole = out();
      expect(await runPluginsCommand(['install', '--help'], taskEnv, helpConsole, { home: homeFactory })).toBe(0);

      // Whitespace-only HSQ_TASK_ID is not a task context.
      const { io } = terminal();
      expect(await runPluginsCommand(['install', folder, '--yes'], { HSQ_TASK_ID: '   ' }, out(), { home: () => home, context: { io, squawkVersion: '0.19.0', bundledIds: () => [] } })).toBe(0);
    } finally {
      rmSync(join(folder, '..'), { recursive: true, force: true });
    }
  });
});
