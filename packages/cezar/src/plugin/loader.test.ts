// real-clock: installed-plugin trust records hold fixed ISO times as data; no check compares them with the clock.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Home } from '../home/home.ts';
import { childEnv, cleanStoreRoots, storeRoot } from '../home/store.testkit.ts';
import { pluginTreeDigest, releaseDirForDigest } from './trust-store.ts';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

let dir: string;

beforeEach(() => {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), 'hsq-plugins-'));
  (globalThis as { pluginLoadOrder?: string[] }).pluginLoadOrder = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete (globalThis as { pluginLoadOrder?: string[] }).pluginLoadOrder;
});

function plugin(name: string, source: string, file = 'index.mjs'): string {
  const folder = join(dir, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, file), source);
  return folder;
}

/** A plugin that records its load and registers one subcommand per name. */
function commandPlugin(name: string, commands: string[] = [], tail = ''): string {
  const registrations = commands.map(command =>
    `api.registerCliCommand({ name: ${JSON.stringify(command)}, usage: [], parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none', load: async () => async () => 0 });`).join('\n');
  return plugin(name, `export default async function setup(api) {\n  globalThis.pluginLoadOrder.push(${JSON.stringify(name)});\n${registrations}\n${tail}\n}\n`);
}

async function load() {
  const loader = await import('./loader.ts');
  const cli = await import('../core/cli-registry.ts');
  const warnings: string[] = [];
  const report = await loader.loadPluginFolder({ dir, source: 'host', warn: line => warnings.push(line) });
  cli.sealCliCommands();
  return { report, warnings, cli, loader };
}

const order = () => (globalThis as { pluginLoadOrder?: string[] }).pluginLoadOrder;

describe('loadPluginFolder', () => {
  it('loads nothing and warns nothing when <config>/plugins/ is absent', async () => {
    rmSync(dir, { recursive: true });
    const { report, warnings } = await load();
    expect(report).toEqual({ folders: [dir], loaded: [], failed: [] });
    expect(warnings).toEqual([]);
  });

  it('loads child folders in code-point order of name, ignores files and follows symlinked folders', async () => {
    for (const name of ['b', 'B', 'a', '_z', 'Ä']) commandPlugin(name);
    writeFileSync(join(dir, 'notes.txt'), 'not a plugin');
    const outside = mkdtempSync(join(tmpdir(), 'hsq-linked-plugin-'));
    try {
      writeFileSync(join(outside, 'index.mjs'), `export default () => { globalThis.pluginLoadOrder.push('linked'); };\n`);
      symlinkSync(outside, join(dir, 'linked'), 'dir');
      const { report, warnings } = await load();
      expect(order()).toEqual(['B', '_z', 'a', 'b', 'linked', 'Ä']);
      expect(report.loaded.map(entry => entry.name)).toEqual(['B', '_z', 'a', 'b', 'linked', 'Ä']);
      expect(report.loaded.every(entry => entry.source === 'host')).toBe(true);
      expect(report.loaded.find(entry => entry.name === 'linked')?.path).toBe(join(dir, 'linked'));
      expect(warnings).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('prefers index.mjs over index.js and accepts index.js alone', async () => {
    plugin('both', `export default () => { globalThis.pluginLoadOrder.push('mjs'); };\n`);
    writeFileSync(join(dir, 'both', 'index.js'), `export default () => { globalThis.pluginLoadOrder.push('js'); };\n`);
    writeFileSync(join(dir, 'both', 'package.json'), '{"type":"module"}');
    plugin('js-only', `export default () => { globalThis.pluginLoadOrder.push('js-only'); };\n`, 'index.js');
    writeFileSync(join(dir, 'js-only', 'package.json'), '{"type":"module"}');
    const { report } = await load();
    expect(order()).toEqual(['mjs', 'js-only']);
    expect(report.failed).toEqual([]);
  });

  it('reports cockpit IDs and rejects a conflicting destination without committing any part of that plugin', async () => {
    const firstRoute = `api.registerHttpRoute({ id: 'notice', method: 'GET', path: '/api/v1/notice', handle: () => new Response() });`;
    const firstLink = `api.registerCockpitNavigation({ id: 'notice', scope: 'project', label: 'Notice', icon: 'Bell', order: 10, target: { kind: 'route', path: '/api/v1/notice' } });`;
    const secondRoute = `api.registerHttpRoute({ id: 'news', method: 'GET', path: '/api/v1/news', handle: () => new Response() });`;
    const secondLink = `api.registerCockpitNavigation({ id: 'news', scope: 'project', label: 'News', icon: 'Bell', order: 10, target: { kind: 'route', path: '/api/v1/news' } });`;
    const secondDup = `api.registerCockpitNavigation({ id: 'news-dup', scope: 'project', label: 'News 2', icon: 'Bell', order: 20, target: { kind: 'route', path: '/api/v1/news' } });`;
    commandPlugin('first', [], `${firstRoute} ${firstLink} api.registerCockpitTaskLine({ id: 'origin', render: () => null });`);
    commandPlugin('second', ['partial'], `${secondRoute} ${secondLink} ${secondDup}`);
    const { report, warnings, cli } = await load();
    expect(report.loaded).toMatchObject([{ name: 'first', contributions: { cockpitNavigation: ['notice'], cockpitTaskLines: ['origin'] } }]);
    expect(report.failed).toMatchObject([{ name: 'second', reason: 'setup' }]);
    expect(warnings[0]).toMatch(/second.*project.*\/api\/v1\/news/);
    expect(cli.hasCliCommand('partial')).toBe(false);
  });

  it('commits a valid plugin and reports what it registered', async () => {
    commandPlugin('greeter', ['greet', 'wave']);
    const { report, cli } = await load();
    expect(report.loaded).toEqual([{
      name: 'greeter', source: 'host', path: join(dir, 'greeter'),
      contributions: { runners: [], agentTools: [], waitKinds: [], stepKinds: [], cliCommands: ['greet', 'wave'], httpRoutes: [], cockpitScreens: [], cockpitComponents: [], cockpitSettingsSections: [], cockpitSettingsFields: [], cockpitNavigation: [], cockpitTaskLines: [], cockpitTaskTabs: [], cockpitTaskFilters: [], cockpitTaskRowLabels: [], cockpitPageActions: [], liveTopics: [], serverHooks: [], capabilities: [], forges: [], removalSlots: 0, runLifecycleListeners: 0, launchParts: [], executionProviders: [], completionObligations: [], taskSpawnGates: [], activityRequestReaders: [], sessionRoutes: [], familyReconcileParticipants: [], cardKinds: [] },
    }]);
    expect(cli.cliCommand('greet')?.name).toBe('greet');
  });

  it.each([
    ['a folder without index.mjs or index.js', (name: string) => plugin(name, 'unused', 'readme.md'), 'missing index.mjs or index.js', 'missing-entry'],
    ['an entry without a default export', (name: string) => plugin(name, 'export const setup = () => {};\n'), 'index.mjs has no default-exported setup function', 'no-setup'],
    ['an entry whose default export is not a function', (name: string) => plugin(name, 'export default { setup() {} };\n'), 'index.mjs has no default-exported setup function', 'no-setup'],
    ['a setup that throws after registering', (name: string) => commandPlugin(name, ['partial'], "throw new Error('setup broke');"), 'setup broke', 'setup'],
    ['a setup that rejects after registering', (name: string) => commandPlugin(name, ['partial'], "await Promise.resolve(); throw new Error('async setup broke');"), 'async setup broke', 'setup'],
    ['a setup that throws a value with no string form', (name: string) => commandPlugin(name, ['partial'], 'throw Object.create(null);'), 'a thrown value with no string form', 'setup'],
    ['an entry that does not import', (name: string) => plugin(name, 'export default (;\n'), '', 'import'],
  ])('skips %s with a warning, commits nothing and loads the next plugin', async (_case, write, reason, expectedReason) => {
    write('broken');
    commandPlugin('next', ['next-command']);
    const { report, warnings, cli } = await load();
    expect(report.loaded.map(entry => entry.name)).toEqual(['next']);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]).toMatchObject({ name: 'broken', source: 'host', path: join(dir, 'broken'), reason: expectedReason });
    expect(report.failed[0]!.error).toContain(reason);
    expect(warnings).toEqual([`[hsq] plugin "broken" skipped: ${report.failed[0]!.error}`]);
    expect(cli.hasCliCommand('partial')).toBe(false);
    expect(cli.hasCliCommand('next-command')).toBe(true);
  });

  it('rolls back a whole plugin whose key collides with an earlier plugin and keeps the earlier one', async () => {
    commandPlugin('a-first', ['shared']);
    commandPlugin('b-second', ['own', 'shared']);
    const { report, warnings, cli } = await load();
    expect(report.loaded.map(entry => entry.name)).toEqual(['a-first']);
    expect(report.failed.map(entry => entry.name)).toEqual(['b-second']);
    expect(report.failed[0]!.reason).toBe('setup');
    expect(report.failed[0]!.error).toContain("'shared'");
    expect(warnings[0]).toMatch(/^\[hsq\] plugin "b-second" skipped: .*'shared'/);
    expect(cli.hasCliCommand('shared')).toBe(true);
    expect(cli.hasCliCommand('own')).toBe(false);
  });

  it('rolls back a plugin that collides with a built-in command', async () => {
    const { registerBuiltInCliCommands } = await import('../built-in-cli-commands.ts');
    registerBuiltInCliCommands();
    commandPlugin('clash', ['extra', 'serve']);
    const { report, cli } = await load();
    expect(report.failed.map(entry => entry.name)).toEqual(['clash']);
    expect(report.failed[0]!.error).toContain("'serve'");
    expect(cli.hasCliCommand('extra')).toBe(false);
  });

  it('skips and reports a host plugin whose live topic id is reserved or collides', async () => {
    plugin('a-reserved', `export default function setup(api) {
      api.registerCliCommand({ name: 'never-committed', usage: [], parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none', load: async () => async () => 0 });
      api.registerLiveTopic({ id: 'home', scope: 'project', publisher: () => undefined });
    }`);
    plugin('b-owner', `export default function setup(api) {
      api.registerLiveTopic({ id: 'custom-feed', scope: 'project', publisher: () => undefined });
    }`);
    plugin('c-dupe', `export default function setup(api) {
      api.registerLiveTopic({ id: 'custom-feed', scope: 'project', publisher: () => undefined });
    }`);
    const { report, warnings, cli } = await load();
    expect(report.loaded.map(entry => entry.name)).toEqual(['b-owner']);
    expect(report.loaded[0]!.contributions.liveTopics).toEqual(['custom-feed']);
    expect(report.failed.map(entry => entry.name)).toEqual(['a-reserved', 'c-dupe']);
    expect(report.failed[0]!.error).toContain("reserved for core");
    expect(report.failed[1]!.error).toContain("conflicting registration for 'custom-feed:project'");
    expect(warnings).toHaveLength(2);
    expect(cli.hasCliCommand('never-committed')).toBe(false);
  });

  it('adds each folder to one process report', async () => {
    commandPlugin('one');
    const loader = await import('./loader.ts');
    await loader.loadPluginFolder({ dir, source: 'host', warn: () => {} });
    const empty = join(dir, 'missing');
    const report = await loader.loadPluginFolder({ dir: empty, source: 'bundled', warn: () => {} });
    expect(report.folders).toEqual([dir, empty]);
    expect(loader.pluginLoadReport()).toBe(report);
    expect(Object.isFrozen(report.loaded)).toBe(true);
  });
});

describe('pluginHealth', () => {
  const none = { runners: [], agentTools: [], waitKinds: [], stepKinds: [], cliCommands: [], httpRoutes: [], cockpitScreens: [], cockpitComponents: [], cockpitSettingsSections: [], cockpitSettingsFields: [], cockpitNavigation: [], cockpitTaskLines: [], cockpitTaskTabs: [], cockpitTaskFilters: [], cockpitTaskRowLabels: [], cockpitPageActions: [], liveTopics: [], serverHooks: [], capabilities: [], forges: [], removalSlots: 0, runLifecycleListeners: 0, launchParts: [], executionProviders: [], completionObligations: [], taskSpawnGates: [], activityRequestReaders: [], sessionRoutes: [], familyReconcileParticipants: [], cardKinds: [] };
  const failure = (name: string, reason: 'missing-entry' | 'no-setup' | 'import' | 'setup', error: string) =>
    ({ name, source: 'host' as const, path: `/srv/My Plugins/${name}`, reason, error });
  const report = {
    folders: ['/srv/My Plugins'],
    loaded: [{ name: 'good', source: 'host' as const, path: '/srv/My Plugins/good', contributions: none }],
    failed: [
      failure('no-entry', 'missing-entry', 'missing index.mjs or index.js'),
      failure('no-setup', 'no-setup', 'index.mjs has no default-exported setup function'),
      failure('bad-import', 'import', "Cannot find module '/srv/My Plugins/bad-import/dep.mjs' imported from \\\\fileserver\\users\\alice\\index.mjs"),
      failure('leaky', 'setup', 'request failed: token=sk-secret-123'),
    ],
  };
  const texts = {
    'no-entry': 'missing index.mjs or index.js',
    'no-setup': 'the entry has no default-exported setup function',
    'bad-import': 'the entry failed to import; run `hsq plugins` on the host for the error',
    leaky: 'setup failed or a registration was refused; run `hsq plugins` on the host for the error',
  };

  it('sends folders and the fixed text for each reason to a local cockpit, never the plugin message', async () => {
    const { pluginHealth } = await import('./loader.ts');
    const health = pluginHealth(report, { hostPaths: true });
    expect(health.loaded).toEqual([{ name: 'good', source: 'host', path: '/srv/My Plugins/good' }]);
    expect(health.failed).toEqual(report.failed.map(({ name, path }) => ({ name, source: 'host', path, error: texts[name as keyof typeof texts] })));
    expect(JSON.stringify(health)).not.toContain('sk-secret');
  });

  it('sends no path and no plugin message in hosted mode', async () => {
    const { pluginHealth } = await import('./loader.ts');
    const health = pluginHealth(report, { hostPaths: false });
    expect(health.loaded).toEqual([{ name: 'good', source: 'host' }]);
    expect(health.failed).toEqual(report.failed.map(({ name }) => ({ name, source: 'host', error: texts[name as keyof typeof texts] })));
    expect(JSON.stringify(health)).not.toMatch(/My Plugins|fileserver|sk-secret/);
  });
});

describe('loadBundledRunners', () => {
  /** A bundled runner folder: an entry that declares `order` and records its load. */
  function bundled(name: string, order: number, body = '', file = 'index.mjs'): void {
    plugin(name, `export const displayOrder = ${order};\nexport default async function setup(api) {\n  globalThis.pluginLoadOrder.push(${JSON.stringify(name)});\n${body}\n}\n`, file);
  }

  it('loads the bundled runners in display order, skips a folder with no entry and reports them as bundled', async () => {
    bundled('zeta', 10);
    bundled('alpha', 20);
    mkdirSync(join(dir, 'fixture'));
    writeFileSync(join(dir, 'fixture', 'definition.testkit.ts'), 'export {};\n');
    const loader = await import('./loader.ts');
    const report = await loader.loadBundledRunners(dir);
    expect(order()).toEqual(['zeta', 'alpha']);
    expect(report).toMatchObject({ folders: [dir], loaded: [{ name: 'zeta', source: 'bundled', path: join(dir, 'zeta') }, { name: 'alpha', source: 'bundled' }], failed: [] });
    expect(loader.pluginLoadReport()).toBe(report);
  });

  it('commits what a bundled runner registers, through the same setup as a host plugin', async () => {
    bundled('one', 10, "  api.registerCliCommand({ name: 'bundled-cmd', usage: [], parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none', load: async () => async () => 0 });");
    const loader = await import('./loader.ts');
    const report = await loader.loadBundledRunners(dir);
    const cli = await import('../core/cli-registry.ts');
    cli.sealCliCommands();
    expect(cli.cliCommand('bundled-cmd')?.name).toBe('bundled-cmd');
    expect(report.loaded[0]?.contributions.cliCommands).toEqual(['bundled-cmd']);
  });

  it.each([
    ['setup throws', "  throw new Error('broken setup');", /Bundled runner "one" failed to load: broken setup/],
    ['import fails', "  missing(;", /Bundled runner "one" failed to load:/],
  ])('throws when a bundled runner fails (%s) and commits nothing of it', async (_case, body, message) => {
    bundled('one', 10, `  api.registerCliCommand({ name: 'half', usage: [], parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none', load: async () => async () => 0 });\n${body}`);
    const loader = await import('./loader.ts');
    await expect(loader.loadBundledRunners(dir)).rejects.toThrow(message);
    expect(loader.pluginLoadReport().loaded).toEqual([]);
    const cli = await import('../core/cli-registry.ts');
    cli.sealCliCommands();
    expect(cli.cliCommand('half')).toBeUndefined();
  });

  it('throws when the folder holds no bundled runner, instead of booting with none', async () => {
    mkdirSync(join(dir, 'fixture'));
    const loader = await import('./loader.ts');
    await expect(loader.loadBundledRunners(dir)).rejects.toThrow(`No bundled runner was found in ${dir}`);
    expect(loader.pluginLoadReport().folders).toEqual([]);
  });

  it('loads no bundled runner when allowEmpty is set for a test override', async () => {
    const loader = await import('./loader.ts');
    const report = await loader.loadBundledRunners(dir, { allowEmpty: true });
    expect(report).toEqual({ folders: [dir], loaded: [], failed: [] });
    expect(loader.pluginLoadReport()).toBe(report);
  });

  it('throws when an entry has no default-exported setup', async () => {
    plugin('one', 'export const displayOrder = 10;\n');
    const loader = await import('./loader.ts');
    await expect(loader.loadBundledRunners(dir)).rejects.toThrow(/Bundled runner "one" failed to load: index\.mjs has no default-exported setup function/);
  });
});

describe('loadBundledFeatures', () => {
  it('accepts absent and empty folders without advertising them', async () => {
    const loader = await import('./loader.ts');
    await loader.loadBundledFeatures(join(dir, 'absent'));
    expect(await loader.loadBundledFeatures(dir)).toEqual({ folders: [], loaded: [], failed: [] });
  });

  it('loads features in code-point order and commits bundled commands', async () => {
    commandPlugin('b', ['feature-b']);
    commandPlugin('A', ['feature-a']);
    const loader = await import('./loader.ts');
    const report = await loader.loadBundledFeatures(dir);
    expect(order()).toEqual(['A', 'b']);
    expect(report.folders).toEqual([dir]);
    expect(report.loaded.map(({ name, source, contributions }) => [name, source, contributions.cliCommands]))
      .toEqual([['A', 'bundled', ['feature-a']], ['b', 'bundled', ['feature-b']]]);
  });

  it.each([
    ['import error', 'export default (;'],
    ['missing default', 'export const setup = () => {};'],
    ['setup throw', "export default () => { throw new Error('broken'); };"],
  ])('stops on %s before loading later features', async (_case, source) => {
    plugin('broken', source);
    commandPlugin('next', ['next-feature']);
    const loader = await import('./loader.ts');
    await expect(loader.loadBundledFeatures(dir)).rejects.toThrow('Bundled feature "broken" failed to load:');
    expect(order()).toEqual([]);
  });

  it('fails on a key conflict and rolls back partial registrations', async () => {
    commandPlugin('a', ['shared-feature']);
    commandPlugin('b', ['partial-feature', 'shared-feature']);
    const loader = await import('./loader.ts');
    await expect(loader.loadBundledFeatures(dir)).rejects.toThrow('Bundled feature "b" failed to load:');
    const cli = await import('../core/cli-registry.ts');
    cli.sealCliCommands();
    expect(cli.hasCliCommand('shared-feature')).toBe(true);
    expect(cli.hasCliCommand('partial-feature')).toBe(false);
  });
});

describe('loadBundledFeatures default and explicit folders (regression)', () => {
  it('loadBundledFeatures() with no folder loads every shipped feature of this copy, as before', async () => {
    const { bundledFeatureFolders, bundledFeaturesDir } = await import('./bundled-features.ts');
    const loader = await import('./loader.ts');
    const expected = bundledFeatureFolders().map(folder => folder.id);
    expect(expected).toEqual(expect.arrayContaining(['jobs', 'reports']));
    const report = await loader.loadBundledFeatures();
    expect(report.folders).toEqual([bundledFeaturesDir()]);
    expect(report.loaded.map(plugin => [plugin.name, plugin.source])).toEqual(expected.map(id => [id, 'bundled']));
    expect(report.failed).toEqual([]);
  });

  it('loadBundledFeatures(emptyDir) scans only that folder and loads no feature, as before', async () => {
    const loader = await import('./loader.ts');
    expect(await loader.loadBundledFeatures(dir)).toEqual({ folders: [], loaded: [], failed: [] });
    expect(order()).toEqual([]);
  });
});

// ---- Installed (managed) plugins: ADR 0087 trust, digest and version gates ----------------

type Runs = Array<{ id: string; leases: string[] }>;
const runs = () => (globalThis as { managedPluginRuns?: Runs }).managedPluginRuns!;

interface InstallOptions {
  /** Extra package.json fields, or a replacement engines value. */
  packageJson?: Record<string, unknown>;
  /** The recorded engines.squawk. Default: the package's own. */
  squawkEngine?: unknown;
  /** Leave trustedAt and digest out of the entry. */
  untrusted?: boolean;
  /** Extra setup body. */
  setup?: string;
}

/** Write one installed plugin release under `<data>/plugins/<id>/releases/<digest16>/` and return its plugins.json entry. */
function installed(home: import('../home/home.ts').Home, id: string, options: InstallOptions = {}) {
  const stage = join(home.installedPlugins, id, 'stage');
  mkdirSync(stage, { recursive: true });
  const leases = join(home.installedPlugins, '.leases');
  const packageJson = { name: `@fixture/${id}`, version: '1.2.3', type: 'module', main: './index.mjs', engines: { squawk: '^0.19.0' }, ...options.packageJson };
  writeFileSync(join(stage, 'package.json'), JSON.stringify(packageJson));
  writeFileSync(join(stage, 'index.mjs'), `import { existsSync, readdirSync } from 'node:fs';
globalThis.managedPluginRuns.push({ id: ${JSON.stringify(id)}, leases: existsSync(${JSON.stringify(leases)}) ? readdirSync(${JSON.stringify(leases)}) : [] });
export default function setup(api) {
${options.setup ?? ''}
}
`);
  writeFileSync(join(stage, 'lib.mjs'), 'export const lib = 1;\n');
  const digest = pluginTreeDigest(stage);
  const releaseDir = releaseDirForDigest(digest);
  const release = join(home.installedPlugins, id, ...releaseDir.split('/'));
  mkdirSync(join(release, '..'), { recursive: true });
  renameSync(stage, release);
  const engines = (packageJson as { engines?: { squawk?: unknown } }).engines;
  return {
    release,
    entry: {
      id, packageName: `@fixture/${id}`, version: '1.2.3', entry: 'index.mjs',
      squawkEngine: options.squawkEngine ?? engines?.squawk ?? '^0.19.0',
      source: { kind: 'folder', spec: `/src/${id}` }, releaseDir,
      ...(options.untrusted ? {} : { digest, trustedAt: '2026-12-21T20:00:00.000Z' }),
      installedAt: '2026-12-21T20:00:00.000Z',
    },
  };
}

function trustPlugins(home: import('../home/home.ts').Home, entries: Array<{ entry: Record<string, unknown> }>): void {
  Home.seed(home, home.pluginsManifest, { schemaVersion: 1, plugins: Object.fromEntries(entries.map(({ entry }) => [entry.id, entry])) });
}

/** Every path under `root`, to prove a step created nothing. */
function listing(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[]).sort();
}

async function loadManaged(home: import('../home/home.ts').Home, squawkVersion = '0.19.0') {
  const loader = await import('./loader.ts');
  const warnings: string[] = [];
  const report = await loader.loadManagedPlugins({ home, squawkVersion, warn: line => warnings.push(line) });
  return { loader, report, warnings };
}

describe('loadManagedPlugins', () => {
  beforeEach(() => { (globalThis as { managedPluginRuns?: Runs }).managedPluginRuns = []; });
  afterEach(() => { delete (globalThis as { managedPluginRuns?: Runs }).managedPluginRuns; cleanStoreRoots(); });

  it('loads a trusted installed plugin as `installed` with its version, holding a live lease during import (Live)', async () => {
    const home = Home.sandbox(storeRoot());
    const plugin = installed(home, 'good', { setup: "  api.registerCliCommand({ name: 'installed-cmd', usage: [], parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none', load: async () => async () => 0 });" });
    trustPlugins(home, [plugin]);
    const { report, warnings } = await loadManaged(home);
    expect(warnings).toEqual([]);
    expect(report.folders).toEqual([home.installedPlugins]);
    expect(report.loaded).toMatchObject([{ name: 'good', source: 'installed', version: '1.2.3', path: plugin.release, contributions: { cliCommands: ['installed-cmd'] } }]);
    expect(runs()).toEqual([{ id: 'good', leases: [expect.stringMatching(new RegExp(`^${process.pid}-[0-9a-f-]{36}\\.json$`))] }]);
    const { readPluginLeases } = await import('./trust-store.ts');
    expect(readPluginLeases(home)).toMatchObject([{ state: 'live', lease: { pid: process.pid, pluginId: 'good', releaseDir: plugin.entry.releaseDir } }]);
  });

  it('skips an entry with no trust record before import() as not-trusted, and removes its lease again', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'untrusted', { untrusted: true })]);
    const { report, warnings } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.loaded).toEqual([]);
    expect(report.failed).toMatchObject([{ name: 'untrusted', source: 'installed', reason: 'not-trusted', version: '1.2.3' }]);
    expect(warnings).toEqual([expect.stringMatching(/^\[hsq\] plugin "untrusted" skipped: plugins\.json holds no trust record/)]);
    expect(readdirSync(join(home.installedPlugins, '.leases'))).toEqual([]);
  });

  it.each([
    ['changed', (release: string) => writeFileSync(join(release, 'lib.mjs'), 'export const lib = 2;\n')],
    ['added', (release: string) => writeFileSync(join(release, 'extra.mjs'), 'globalThis.managedPluginRuns.push("extra");\n')],
    ['deleted', (release: string) => rmSync(join(release, 'lib.mjs'))],
  ] as const)('skips a plugin with one file %s after trust before import() as trust-mismatch', async (_kind, tamper) => {
    const home = Home.sandbox(storeRoot());
    const plugin = installed(home, 'tampered');
    trustPlugins(home, [plugin]);
    tamper(plugin.release);
    const { report, warnings } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.loaded).toEqual([]);
    expect(report.failed).toMatchObject([{ name: 'tampered', reason: 'trust-mismatch' }]);
    expect(warnings).toEqual([expect.stringMatching(/^\[hsq\] plugin "tampered" skipped: its installed files changed after trust \(trusted sha256:[a-f0-9]{64}, found sha256:[a-f0-9]{64}\)$/)]);
    expect(readdirSync(join(home.installedPlugins, '.leases'))).toEqual([]);
  });

  it('skips a plugin whose release directory is gone, or holds a symlink, as trust-mismatch', async () => {
    const home = Home.sandbox(storeRoot());
    const gone = installed(home, 'gone');
    const linked = installed(home, 'linked');
    trustPlugins(home, [gone, linked]);
    rmSync(gone.release, { recursive: true });
    symlinkSync(join(linked.release, 'lib.mjs'), join(linked.release, 'alias.mjs'));
    const { report } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.failed.map(plugin => [plugin.name, plugin.reason])).toEqual([['gone', 'trust-mismatch'], ['linked', 'trust-mismatch']]);
  });

  it('skips an incompatible engines.squawk before import() as version-mismatch, naming plugin, range and running version in stderr and `hsq plugins`', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'old', { packageJson: { engines: { squawk: '^0.18.0' } } })]);
    const { report, warnings } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.failed).toMatchObject([{ name: 'old', reason: 'version-mismatch', version: '1.2.3' }]);
    expect(warnings).toEqual(['[hsq] plugin "old" skipped: requires Squawk ^0.18.0, but this host runs Squawk 0.19.0']);
    const { formatPluginReport } = await import('./cli.ts');
    const printed = formatPluginReport(report);
    expect(printed).toContain('old  installed');
    expect(printed).toContain('error: requires Squawk ^0.18.0, but this host runs Squawk 0.19.0');
  });

  it('loads a normal engines.squawk range on a matching prerelease build and skips a non-matching one', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'normal', { packageJson: { engines: { squawk: '^0.19.0' } } })]);
    for (const version of ['0.19.0-nightly.20261222.1', '0.19.1-pr5736.1']) {
      vi.resetModules();
      const loaded = await loadManaged(home, version);
      expect(loaded.report.loaded.map(plugin => plugin.name), version).toEqual(['normal']);
      expect(loaded.report.failed, version).toEqual([]);
    }
    vi.resetModules();
    const skipped = await loadManaged(home, '0.20.0-nightly.1');
    expect(skipped.report.loaded).toEqual([]);
    expect(skipped.report.failed).toMatchObject([{ name: 'normal', reason: 'version-mismatch' }]);
  });

  it.each([
    ['a recorded range the host does not match', { squawkEngine: '>=0.20.0' }, 'requires Squawk >=0.20.0, but this host runs Squawk 0.19.0'],
    ['a malformed recorded range', { squawkEngine: 'latest' }, 'declares engines.squawk "latest", which is not a valid range; this host runs Squawk 0.19.0'],
    ['a missing on-disk range', { packageJson: { engines: {} }, squawkEngine: '^0.19.0' }, 'declares engines.squawk missing, which is not a valid range; this host runs Squawk 0.19.0'],
    ['a non-string on-disk range', { packageJson: { engines: { squawk: true } }, squawkEngine: '^0.19.0' }, 'declares engines.squawk true, which is not a valid range; this host runs Squawk 0.19.0'],
    ['a malformed on-disk range', { packageJson: { engines: { squawk: '^^1' } }, squawkEngine: '^0.19.0' }, 'declares engines.squawk "^^1", which is not a valid range; this host runs Squawk 0.19.0'],
    ['an on-disk range the host does not match', { packageJson: { engines: { squawk: '~0.18.1' } }, squawkEngine: '^0.19.0' }, 'requires Squawk ~0.18.1, but this host runs Squawk 0.19.0'],
  ] as const)('skips %s before import() as version-mismatch', async (_case, options, message) => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'p', options)]);
    const { report, warnings } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.failed).toMatchObject([{ name: 'p', reason: 'version-mismatch', error: message }]);
    expect(warnings).toEqual([`[hsq] plugin "p" skipped: ${message}`]);
  });

  it('skips every installed plugin on a corrupt plugins.json with one stderr error, while bundled and manual plugins still load', async () => {
    const home = Home.sandbox(storeRoot());
    installed(home, 'would-run');
    Home.seedBytes(home, home.pluginsManifest, Buffer.from('{ "schemaVersion": 1, "plugins": '));
    commandPlugin('bundled-one', ['bundled-cmd']);
    const manual = mkdtempSync(join(tmpdir(), 'hsq-manual-'));
    try {
      mkdirSync(join(manual, 'manual-one'));
      writeFileSync(join(manual, 'manual-one', 'index.mjs'), "export default () => { globalThis.pluginLoadOrder.push('manual-one'); };\n");
      const loader = await import('./loader.ts');
      await loader.loadBundledFeatures(dir);
      const { report, warnings } = await loadManaged(home);
      const final = await loader.loadPluginFolder({ dir: manual, source: 'host', warn: line => warnings.push(line) });
      expect(runs()).toEqual([]);
      expect(warnings).toEqual([`[hsq] installed plugins skipped: ${home.pluginsManifest}: it is not valid JSON; restore it with \`hsq backup restore plugins.json\``]);
      expect(report.failed).toEqual([{ name: 'plugins.json', source: 'installed', path: home.pluginsManifest, reason: 'trust-corrupt', error: `${home.pluginsManifest}: it is not valid JSON` }]);
      expect(final.loaded.map(plugin => [plugin.name, plugin.source])).toEqual([['bundled-one', 'bundled'], ['manual-one', 'host']]);
      expect(order()).toEqual(['bundled-one', 'manual-one']);
      expect(existsSync(join(home.installedPlugins, '.leases'))).toBe(false);
    } finally {
      rmSync(manual, { recursive: true, force: true });
    }
  });

  it('reports a schema-invalid plugins.json as trust-corrupt too', async () => {
    const home = Home.sandbox(storeRoot());
    const plugin = installed(home, 'p');
    Home.seed(home, home.pluginsManifest, { schemaVersion: 1, plugins: { p: { ...plugin.entry, extra: true } } });
    const { report, warnings } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.failed.map(plugin => plugin.reason)).toEqual(['trust-corrupt']);
    expect(warnings).toHaveLength(1);
  });

  it('never loads a directory under <data>/plugins/ that no trusted plugins.json entry names', async () => {
    const home = Home.sandbox(storeRoot());
    const listed = installed(home, 'listed');
    installed(home, 'orphan');
    mkdirSync(join(home.installedPlugins, '.stage-01234567-89ab-cdef-0123-456789abcdef'), { recursive: true });
    writeFileSync(join(home.installedPlugins, '.stage-01234567-89ab-cdef-0123-456789abcdef', 'index.mjs'), 'globalThis.managedPluginRuns.push("stage");\n');
    trustPlugins(home, [listed]);
    const { report } = await loadManaged(home);
    expect(runs().map(run => run.id)).toEqual(['listed']);
    expect(report.loaded.map(plugin => plugin.name)).toEqual(['listed']);
    expect(report.failed).toEqual([]);
  });

  it('refuses two plugins.json keys that name one id as trust-corrupt, so the plugin never imports twice', async () => {
    const home = Home.sandbox(storeRoot());
    const plugin = installed(home, 'x');
    Home.seed(home, home.pluginsManifest, { schemaVersion: 1, plugins: { a: plugin.entry, b: plugin.entry } });
    const { report, warnings } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.loaded).toEqual([]);
    expect(report.failed.map(entry => [entry.name, entry.reason])).toEqual([['plugins.json', 'trust-corrupt']]);
    expect(warnings).toEqual([expect.stringContaining('each plugins key must equal its entry id')]);
    expect(existsSync(join(home.installedPlugins, '.leases'))).toBe(false);
  });

  it('reads the running version from packages/cezar/package.json', async () => {
    const loader = await import('./loader.ts');
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { name: string; version: string };
    expect(pkg.name).toBe('@wjarka/cezarion');
    expect(loader.runningSquawkVersion()).toBe(pkg.version);
    expect(loader.runningSquawkVersion()).not.toBe('0.0.0');
  });

  it('loads installed plugins in code-point order of id', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'zeta'), installed(home, 'a.b'), installed(home, 'a-b')]);
    await loadManaged(home);
    expect(runs().map(run => run.id)).toEqual(['a-b', 'a.b', 'zeta']);
  });

  it('Absent at defaults: a plugins.json with zero entries takes no lock and creates no file or directory', async () => {
    const home = Home.sandbox(storeRoot());
    Home.seed(home, home.pluginsManifest, { schemaVersion: 1, plugins: {} });
    const before = listing(home.root);
    const { report, warnings } = await loadManaged(home);
    expect(report).toEqual({ folders: [], loaded: [], failed: [] });
    expect(warnings).toEqual([]);
    expect(listing(home.root)).toEqual(before);
    expect(existsSync(home.installedPlugins)).toBe(false);
    expect(existsSync(join(home.data, '.locks'))).toBe(false);
  });

  it('a legacy home loads no installed plugin: no lease, no lock, no file (<data>/plugins is <config>/plugins there)', async () => {
    const root = storeRoot();
    const home = Home.sandbox(root, { layout: 'legacy' });
    expect(home.installedPlugins).toBe(home.plugins);
    const plugin = installed(home, 'legacy');
    writeFileSync(home.pluginsManifest, JSON.stringify({ schemaVersion: 1, plugins: { legacy: plugin.entry } }));
    const before = listing(root);
    const { report, warnings } = await loadManaged(home);
    expect(report).toEqual({ folders: [], loaded: [], failed: [] });
    expect(warnings).toEqual([]);
    expect(runs()).toEqual([]);
    expect(listing(root)).toEqual(before);
  });

  it('prunes stale leases (Stale -> Absent) and keeps unreadable ones without throwing when plugins.json has entries', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'p')]);
    const leases = join(home.installedPlugins, '.leases');
    mkdirSync(leases, { recursive: true });
    const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' }).pid!;
    const stale = join(leases, `${dead}-01234567-89ab-cdef-0123-456789abcdef.json`);
    const unreadable = join(leases, '1-11111111-89ab-cdef-0123-456789abcdef.json');
    writeFileSync(stale, JSON.stringify({ pid: dead, pluginId: 'p', releaseDir: 'releases/0000000000000000' }));
    writeFileSync(unreadable, '{ not json');
    const { report } = await loadManaged(home);
    expect(report.loaded.map(plugin => plugin.name)).toEqual(['p']);
    expect(existsSync(stale)).toBe(false);
    expect(readFileSync(unreadable, 'utf8')).toBe('{ not json');
  });

  it('skips an installed id that a bundled plugin already loaded, before import()', async () => {
    const home = Home.sandbox(storeRoot());
    commandPlugin('dup');
    trustPlugins(home, [installed(home, 'dup')]);
    const loader = await import('./loader.ts');
    await loader.loadBundledFeatures(dir);
    const { report } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.failed).toMatchObject([{ name: 'dup', source: 'installed', reason: 'setup', error: 'the bundled plugin "dup" is already loaded with this name' }]);
  });

  it('skips a manual <config>/plugins/ folder whose name an installed plugin already loaded', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'shared')]);
    plugin('shared', "export default () => { globalThis.pluginLoadOrder.push('manual-shared'); };\n");
    const { loader } = await loadManaged(home);
    const warnings: string[] = [];
    const report = await loader.loadPluginFolder({ dir, source: 'host', warn: line => warnings.push(line) });
    expect(order()).toEqual([]);
    expect(report.loaded.map(entry => [entry.name, entry.source])).toEqual([['shared', 'installed']]);
    expect(report.failed).toMatchObject([{ name: 'shared', source: 'host', reason: 'setup' }]);
    expect(warnings).toEqual(['[hsq] plugin "shared" skipped: the installed plugin "shared" is already loaded with this name']);
  });

  it.each([
    ['not-trusted', (home: Home) => installed(home, 'reserved', { untrusted: true }), 'not-trusted'],
    ['trust-mismatch', (home: Home) => {
      const record = installed(home, 'reserved');
      writeFileSync(join(record.release, 'lib.mjs'), 'tampered');
      return record;
    }, 'trust-mismatch'],
    ['version-mismatch', (home: Home) => installed(home, 'reserved', { squawkEngine: '^0.18.0' }), 'version-mismatch'],
    ['missing-entry', (home: Home) => {
      const record = installed(home, 'reserved');
      return { entry: { ...record.entry, entry: 'absent.mjs' } };
    }, 'missing-entry'],
    ['import', (home: Home) => installed(home, 'reserved', { setup: "}\nthrow new Error('import broke');\nfunction rest() {" }), 'import'],
    ['setup', (home: Home) => installed(home, 'reserved', { setup: "  throw new Error('setup broke');" }), 'setup'],
  ])('skips a manual <config>/plugins/ folder whose id an installed plugin reserved despite failing (%s)', async (_label, makeRecord, expectedReason) => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [makeRecord(home)]);
    plugin('reserved', "globalThis.pluginLoadOrder.push('manual-reserved-imported');\nexport default () => { globalThis.pluginLoadOrder.push('manual-reserved'); };\n");
    plugin('other', "export default () => { globalThis.pluginLoadOrder.push('manual-other'); };\n");
    const { loader } = await loadManaged(home);
    const warnings: string[] = [];
    const report = await loader.loadPluginFolder({ dir, source: 'host', warn: line => warnings.push(line) });
    expect(order()).toEqual(['manual-other']);
    expect(report.loaded.map(entry => [entry.name, entry.source])).toEqual([['other', 'host']]);
    expect(report.failed).toContainEqual(expect.objectContaining({ name: 'reserved', source: 'installed', reason: expectedReason }));
    expect(report.failed).toContainEqual(expect.objectContaining({ name: 'reserved', source: 'host', reason: 'setup' }));
    expect(warnings).toEqual([`[hsq] plugin "reserved" skipped: the installed plugin "reserved" already reserves this name (${expectedReason})`]);
  });

  it('hosted health omits path and local source paths and sends only fixed failure texts; local health sends the release path', async () => {
    const home = Home.sandbox(storeRoot());
    const good = installed(home, 'good');
    const old = installed(home, 'old', { packageJson: { engines: { squawk: '^0.18.0' } } });
    const untrusted = installed(home, 'untrusted', { untrusted: true });
    const tampered = installed(home, 'tampered');
    trustPlugins(home, [good, old, untrusted, tampered]);
    writeFileSync(join(tampered.release, 'lib.mjs'), 'changed');
    const { loader, report } = await loadManaged(home);
    const hosted = loader.pluginHealth(report, { hostPaths: false });
    expect(hosted).toEqual({
      loaded: [{ name: 'good', source: 'installed', version: '1.2.3' }],
      failed: [
        { name: 'old', source: 'installed', version: '1.2.3', error: 'incompatible Squawk version; run `hsq plugins` on the host for details' },
        { name: 'tampered', source: 'installed', version: '1.2.3', error: 'the installed plugin changed after it was trusted; run `hsq plugins` on the host for details' },
        { name: 'untrusted', source: 'installed', version: '1.2.3', error: 'the installed plugin has no trust record; run `hsq plugins` on the host for details' },
      ],
    });
    expect(JSON.stringify(hosted)).not.toContain(home.root);
    expect(JSON.stringify(hosted)).not.toContain('/src/');
    expect(loader.pluginHealth(report, { hostPaths: true }).loaded).toEqual([{ name: 'good', source: 'installed', version: '1.2.3', path: good.release }]);
  });

  it('hosted health for a corrupt plugins.json sends only the fixed text', async () => {
    const home = Home.sandbox(storeRoot());
    Home.seedBytes(home, home.pluginsManifest, Buffer.from('nope'));
    const { loader, report } = await loadManaged(home);
    expect(loader.pluginHealth(report, { hostPaths: false })).toEqual({
      loaded: [],
      failed: [{ name: 'plugins.json', source: 'installed', error: 'plugins.json is unreadable or invalid; run `hsq plugins` on the host for details' }],
    });
  });
});

// ---- Leases of every selected release ----------------------------------------------------

const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
/** Module code that opens `home` in another process as `home`. */
const openHome = (home: Home) => `const { kindHomePaths } = await import(${moduleUrl('../home/home.ts')});
const home = kindHomePaths(${JSON.stringify({ config: home.config, state: home.state, data: home.data, runtime: home.runtime, cache: home.cache })}, 'split', process.platform);
`;
const nodeArgs = (code: string) => ['--import', 'tsx', '--input-type=module', '-e', code];

/** Run module code in a separate process to its end and return the JSON it prints. */
function runProcess(code: string): unknown {
  const child = spawnSync(process.execPath, nodeArgs(code), { cwd: PACKAGE_ROOT, env: childEnv(), encoding: 'utf8' });
  if (child.status !== 0) throw new Error(child.stderr || String(child.error));
  return JSON.parse(child.stdout);
}

/** Code of the real installer command `call`, run with --yes as its own `hsq plugins` process would. */
const commandCode = (home: Home, call: string) => `${openHome(home)}const { installPlugin, updatePlugins, removePlugin } = await import(${moduleUrl('./installer.ts')});
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'HSQ_TASK_ID'));
const context = { home, io: { out() {}, err() {}, isTTY: false, confirm: async () => false }, cwd: ${JSON.stringify(dir)}, env, squawkVersion: '0.19.0', bundledIds: () => [] };
console.log(JSON.stringify(await ${call}));`;
const command = (home: Home, call: string) => runProcess(commandCode(home, call));

/** Write the source folder of a plugin package; `top` runs when its entry is imported. */
function packageFolder(id: string, version: string, top = ''): string {
  const folder = plugin(id, `${top}\nexport default function setup() {}\n`);
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: `@fixture/${id}`, version, type: 'module', main: './index.mjs', engines: { squawk: '^0.19.0' } }));
  return folder;
}

const install = (home: Home, folder: string) => command(home, `installPlugin(${JSON.stringify(folder)}, { yes: true }, context)`) as { id: string; releaseDir: string };

describe('loadManagedPlugins leases every selected release before the first import', () => {
  beforeEach(() => { (globalThis as { managedPluginRuns?: Runs }).managedPluginRuns = []; });
  afterEach(() => {
    vi.doUnmock('../home/write-lock.ts');
    vi.doUnmock('./trust-store.ts');
    vi.resetModules();
    delete (globalThis as { managedPluginRuns?: Runs }).managedPluginRuns;
    cleanStoreRoots();
  });

  /** Run `before` when boot first asks for the data lock: after its first plugins.json read, before any lease. */
  function beforeFirstDataLock(home: Home, before: () => void): { calls: number } {
    const lock = { calls: 0 };
    vi.doMock('../home/write-lock.ts', async original => {
      const real = await original<typeof import('../home/write-lock.ts')>();
      let depth = 0;
      return {
        ...real,
        withHomeLock: <T>(root: string, operation: () => T): T => {
          if (root === home.data && depth === 0 && ++lock.calls === 1) before();
          depth += 1;
          try { return real.withHomeLock(root, operation); } finally { depth -= 1; }
        },
      };
    });
    return lock;
  }

  /** The plugin ids this process holds a live lease for. */
  async function leasedIds(home: Home): Promise<string[]> {
    const { readPluginLeases } = await import('./trust-store.ts');
    return readPluginLeases(home).flatMap(lease => lease.state === 'live' ? [lease.lease.pluginId] : []).sort();
  }

  it.each([
    ['update', "updatePlugins('beta', { yes: true }, context)", (_old: string) => [{ id: 'beta', outcome: 'updated' }]],
    ['remove', "removePlugin('beta', context)", (old: string) => ({ id: 'beta', kept: [`beta/${old}`], pruneSkipped: false })],
  ])('a plugin that waits for its turn loads from the release boot selected when a real %s of it runs to its end first', async (_verb, call, outcome) => {
    const home = Home.sandbox(storeRoot());
    // alpha loads first; its import does not end before the hook that boot sets has returned.
    install(home, packageFolder('alpha', '1.0.0', 'await globalThis.duringFirstImport();'));
    const old = install(home, packageFolder('beta', '1.0.0')).releaseDir;
    const oldRelease = join(home.installedPlugins, 'beta', ...old.split('/'));
    packageFolder('beta', '2.0.0');

    const boot = runProcess(`import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
${openHome(home)}const { loadManagedPlugins } = await import(${moduleUrl('./loader.ts')});
let command;
globalThis.duringFirstImport = async () => { command = spawnSync(process.execPath, ${JSON.stringify(nodeArgs(commandCode(home, call)))}, { encoding: 'utf8' }); };
const warnings = [];
const report = await loadManagedPlugins({ home, squawkVersion: '0.19.0', warn: line => warnings.push(line) });
console.log(JSON.stringify({ command: { status: command.status, stdout: command.stdout, stderr: command.stderr }, warnings, loaded: report.loaded.map(({ name, version, path }) => ({ name, version, path })), onDisk: existsSync(${JSON.stringify(oldRelease)}) }));`) as {
      command: { status: number; stdout: string; stderr: string }; warnings: string[]; loaded: unknown[]; onDisk: boolean;
    };

    expect(boot.command.status, boot.command.stderr).toBe(0);
    expect(JSON.parse(boot.command.stdout)).toMatchObject(outcome(old));
    expect(boot.warnings).toEqual([]);
    expect(boot.loaded).toMatchObject([{ name: 'alpha' }, { name: 'beta', version: '1.0.0', path: oldRelease }]);
    expect(boot.onDisk).toBe(true);
    // The boot process exited, so its leases are gone; it removed no release itself.
    expect(existsSync(oldRelease)).toBe(true);
    command(home, "updatePlugins('alpha', { yes: true }, context)");
    expect(existsSync(oldRelease)).toBe(false);
  }, 60_000);

  it('acts on the plugins.json a real update committed and pruned for while boot waited for the data lock', async () => {
    const home = Home.sandbox(storeRoot());
    const old = install(home, packageFolder('beta', '1.0.0')).releaseDir;
    packageFolder('beta', '2.0.0');
    beforeFirstDataLock(home, () => {
      expect(command(home, "updatePlugins('beta', { yes: true }, context)")).toMatchObject([{ outcome: 'updated' }]);
      expect(existsSync(join(home.installedPlugins, 'beta', ...old.split('/')))).toBe(false);
    });
    const { report, warnings } = await loadManaged(home);
    expect(warnings).toEqual([]);
    expect(report.loaded).toMatchObject([{ name: 'beta', version: '2.0.0' }]);
  }, 60_000);

  it.each([
    ['absent', (home: Home) => rmSync(home.pluginsManifest), []],
    ['empty', (home: Home) => writeFileSync(home.pluginsManifest, JSON.stringify({ schemaVersion: 1, plugins: {} })), []],
    ['corrupt', (home: Home) => writeFileSync(home.pluginsManifest, 'nope'), ['trust-corrupt']],
  ])('treats a plugins.json that turned %s before the data lock like the first read, with no lease', async (_state, change, reasons) => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'p')]);
    beforeFirstDataLock(home, () => change(home));
    const { report, warnings } = await loadManaged(home);
    expect(runs()).toEqual([]);
    expect(report.loaded).toEqual([]);
    expect(report.failed.map(failure => failure.reason)).toEqual(reasons);
    expect(warnings).toHaveLength(reasons.length);
    expect(existsSync(join(home.installedPlugins, '.leases'))).toBe(false);
  });

  it('releases the lease of every entry it skips before import(), and keeps one whose import() started, also when import or setup fails', async () => {
    const home = Home.sandbox(storeRoot());
    commandPlugin('bundled');
    const gone = installed(home, 'gone');
    const noEntry = installed(home, 'no-entry');
    trustPlugins(home, [
      installed(home, 'bad-import', { setup: "}\nthrow new Error('import broke');\nfunction rest() {" }),
      installed(home, 'bad-setup', { setup: "  throw new Error('setup broke');" }),
      installed(home, 'bundled'), gone, installed(home, 'good'),
      { entry: { ...noEntry.entry, entry: 'absent.mjs' } },
      installed(home, 'old', { squawkEngine: '^0.18.0' }),
    ]);
    rmSync(gone.release, { recursive: true });
    const loader = await import('./loader.ts');
    await loader.loadBundledFeatures(dir);
    const { report, warnings } = await loadManaged(home);
    expect(report.failed.map(({ name, reason }) => [name, reason])).toEqual([
      ['bad-import', 'import'], ['bad-setup', 'setup'], ['bundled', 'setup'], ['gone', 'trust-mismatch'], ['no-entry', 'missing-entry'], ['old', 'version-mismatch'],
    ]);
    expect(warnings[3]).toMatch(/^\[hsq\] plugin "gone" skipped: its installed files cannot be verified: ENOENT/);
    expect(await leasedIds(home)).toEqual(['bad-import', 'bad-setup', 'good']);
  });

  it('skips only the entry whose lease write fails, as import, and loads the others', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, ['a', 'b', 'c'].map(id => installed(home, id)));
    vi.doMock('./trust-store.ts', async original => {
      const real = await original<typeof import('./trust-store.ts')>();
      const acquirePluginLease: typeof real.acquirePluginLease = (target, release) => {
        if (release.pluginId === 'b') throw new Error('disk full');
        return real.acquirePluginLease(target, release);
      };
      return { ...real, acquirePluginLease };
    });
    const { report, warnings } = await loadManaged(home);
    expect(runs().map(run => run.id)).toEqual(['a', 'c']);
    expect(report.failed).toMatchObject([{ name: 'b', reason: 'import' }]);
    expect(warnings).toEqual(['[hsq] plugin "b" skipped: cannot record its process lease: disk full']);
  });

  it('skips every entry as import after one wait when the data lock cannot be taken, without throwing', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'a'), installed(home, 'b')]);
    mkdirSync(join(home.installedPlugins, '.leases'));
    const lock = beforeFirstDataLock(home, () => { throw new Error('lock timed out'); });
    const { report, warnings } = await loadManaged(home);
    expect(lock.calls).toBe(1);
    expect(runs()).toEqual([]);
    expect(report.failed.map(({ name, reason }) => [name, reason])).toEqual([['a', 'import'], ['b', 'import']]);
    expect(warnings).toEqual([
      '[hsq] stale plugin leases were not pruned: lock timed out',
      '[hsq] plugin "a" skipped: cannot record its process lease: lock timed out',
      '[hsq] plugin "b" skipped: cannot record its process lease: lock timed out',
    ]);
  });

  it('leaves no lease for an entry whose import never started when it ends early on a throw', async () => {
    const home = Home.sandbox(storeRoot());
    trustPlugins(home, [installed(home, 'a'), installed(home, 'b', { untrusted: true }), installed(home, 'c')]);
    const loader = await import('./loader.ts');
    const warn = () => { throw new Error('stderr closed'); };
    await expect(loader.loadManagedPlugins({ home, squawkVersion: '0.19.0', warn })).rejects.toThrow('stderr closed');
    expect(runs()).toMatchObject([{ id: 'a', leases: { length: 3 } }]);
    expect(await leasedIds(home)).toEqual(['a']);
  });
});

describe('zero-config boot', () => {
  afterEach(() => {
    vi.doUnmock('node:child_process');
    vi.resetModules();
    vi.restoreAllMocks();
    cleanStoreRoots();
  });

  it('zero-config boot: no plugins.json and no manual plugin folder makes no prompt, creates no file or directory, starts no child process and makes no network call', async () => {
    const home = Home.sandbox(storeRoot());
    const empty = storeRoot();
    const before = listing(home.root);
    const childProcessCalls: string[] = [];
    vi.doMock('node:child_process', async original => {
      const real = await original<typeof import('node:child_process')>();
      const wrap = <K extends 'spawn' | 'spawnSync' | 'exec' | 'execSync' | 'execFile' | 'execFileSync' | 'fork'>(name: K) =>
        vi.fn((...args: Parameters<typeof real[K]>) => {
          childProcessCalls.push(`${name}(${String(args[0])})`);
          return (real[name] as (...a: unknown[]) => unknown)(...args);
        });
      const wrapped = {
        spawn: wrap('spawn'),
        spawnSync: wrap('spawnSync'),
        exec: wrap('exec'),
        execSync: wrap('execSync'),
        execFile: wrap('execFile'),
        execFileSync: wrap('execFileSync'),
        fork: wrap('fork'),
      };
      return { ...real, ...wrapped, default: { ...real, ...wrapped } };
    });
    vi.resetModules();
    const net = await import('node:net');
    const dns = await import('node:dns');
    const readline = await import('node:readline');
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    const lookup = vi.spyOn(dns.default, 'lookup');
    const fetch = vi.spyOn(globalThis, 'fetch');
    const prompt = vi.spyOn(readline.default, 'createInterface');
    const stdin = vi.spyOn(process.stdin, 'on');
    const stderr = vi.spyOn(process.stderr, 'write');
    const boot = await import('../boot.ts');
    const roots = boot.hostPluginRoots(() => home);
    expect(roots).toEqual({ pluginsDir: home.plugins, managedHome: home });
    await boot.bootRuntime({ ...roots, bundledRunnersDir: empty, bundledFeaturesDir: empty });
    expect(listing(home.root)).toEqual(before);
    expect(existsSync(home.pluginsManifest)).toBe(false);
    expect(existsSync(home.installedPlugins)).toBe(false);
    expect(childProcessCalls).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect(stdin).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    const { pluginLoadReport } = await import('./loader.ts');
    expect(pluginLoadReport()).toEqual({ folders: [empty, home.plugins], loaded: [], failed: [] });
  });
});
