// real-clock: trust records hold a fixed ISO time from context.now; no check compares them with the clock.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Home } from '../home/home.ts';
import { childEnv, cleanStoreRoots, storeRoot } from '../home/store.testkit.ts';
import { startGitHttpServer, type GitHttpServer } from './git-http.testkit.ts';
import {
  installPlugin,
  pluginsLockPath,
  PluginCommandError,
  removePlugin,
  updatePlugins,
  type PluginCommandContext,
  type PluginCommandIo,
} from './installer.ts';
import { pluginLeasesDir, pluginTreeDigest, readPluginsManifest, type InstalledPluginEntry } from './trust-store.ts';
import { npmInvocation, type CommandRunner } from './sources.ts';

const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const NOW = '2026-12-22T10:00:00.000Z';
const UUID = '0b0e3a52-5a3b-4a8e-9a43-2f7e0e3d6a11';

let work: string;
let gitServer: GitHttpServer;
beforeAll(async () => { gitServer = await startGitHttpServer(tmpdir()); });
afterAll(async () => { await gitServer.close(); });
beforeEach(() => {
  vi.resetModules();
  work = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-plugin-installer-')));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
  cleanStoreRoots();
});

// ---- Fixtures ----------------------------------------------------------------------------

/** Every path under `root`, sorted; empty when it is missing. */
function listing(root: string): string[] {
  return existsSync(root) ? (readdirSync(root, { recursive: true }) as string[]).map(path => path.split('\\').join('/')).sort() : [];
}

interface PluginFiles {
  name?: string;
  version?: string;
  engines?: string;
  packageJson?: Record<string, unknown>;
  index?: string;
  files?: Record<string, string>;
}

/** Write a plugin package folder and return its path. */
function writePlugin(folder: string, options: PluginFiles = {}): string {
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const packageJson = {
    name: options.name ?? '@fixture/greeter', version: options.version ?? '1.0.0', type: 'module', main: './index.mjs',
    engines: { squawk: options.engines ?? '^0.19.0' }, ...options.packageJson,
  };
  writeFileSync(join(folder, 'package.json'), JSON.stringify(packageJson));
  writeFileSync(join(folder, 'index.mjs'), options.index ?? 'export default function setup() {}\n');
  for (const [path, body] of Object.entries(options.files ?? {})) {
    mkdirSync(join(folder, path, '..'), { recursive: true });
    writeFileSync(join(folder, path), body);
  }
  return folder;
}

/** A `.tgz` of a folder, packed like npm: every file under `package/`. */
function packFolder(folder: string, tgz: string): string {
  const parent = mkdtempSync(join(work, 'pack-'));
  spawnSync('cp', ['-R', folder, join(parent, 'package')]);
  const result = spawnSync('tar', ['-czf', tgz, '-C', parent, 'package'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return tgz;
}

function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(work, 'no-gitconfig'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    npm_config_cache: join(work, 'npm-cache'), npm_config_offline: 'true', npm_config_userconfig: join(work, 'no-npmrc'), ...extra,
  };
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

/** Commit `folder` as a git repository and return its URL on the local git http server. */
function gitRepository(folder: string): string {
  git(folder, 'init', '-q', '-b', 'main');
  git(folder, 'add', '.');
  git(folder, 'commit', '-qm', 'release');
  return gitServer.url(folder);
}

interface Terminal extends PluginCommandIo {
  readonly lines: { out: string[]; err: string[] };
  readonly asked: string[];
}

function terminal(options: { isTTY?: boolean; answer?: () => Promise<boolean> } = {}): Terminal {
  const lines = { out: [] as string[], err: [] as string[] };
  const asked: string[] = [];
  return {
    lines, asked, isTTY: options.isTTY ?? false,
    out: line => lines.out.push(line), err: line => lines.err.push(line),
    confirm: async question => {
      asked.push(question);
      return options.answer ? options.answer() : false;
    },
  };
}

function context(home: Home, extra: Partial<PluginCommandContext> = {}): PluginCommandContext & { io: Terminal } {
  return {
    home, io: terminal(), cwd: work, env: gitEnv(), squawkVersion: '0.19.0', bundledIds: () => ['claude', 'reports'],
    lockTimeoutMs: 300, now: () => new Date(NOW), ...extra,
  } as PluginCommandContext & { io: Terminal };
}

function manifestOf(home: Home): Record<string, InstalledPluginEntry> {
  const read = readPluginsManifest(home);
  if (read.kind === 'corrupt') throw new Error(read.error);
  return read.kind === 'ok' ? read.manifest.plugins : {};
}

function releasePath(home: Home, entry: Pick<InstalledPluginEntry, 'id' | 'releaseDir'>): string {
  return join(home.installedPlugins, entry.id, ...entry.releaseDir.split('/'));
}

const stages = (home: Home) => listing(home.installedPlugins).filter(path => /^\.stage-[^/]+$/.test(path));

async function bootInstalled(home: Home) {
  vi.resetModules();
  const loader = await import('./loader.ts');
  const warnings: string[] = [];
  const report = await loader.loadManagedPlugins({ home, squawkVersion: '0.19.0', warn: line => warnings.push(line) });
  return { report, warnings };
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  return Number(child.stdout);
}

// ---- Install from every source form ------------------------------------------------------

describe('hsq plugins install: every source form', () => {
  type Form = { label: string; source: (home: Home) => string; run?: CommandRunner; expected: (source: string) => Record<string, unknown> };
  const forms: Form[] = [
    { label: 'a local folder', source: () => writePlugin(join(work, 'greeter')), expected: () => ({ kind: 'folder', spec: join(work, 'greeter') }) },
    {
      label: 'a local .tgz', source: () => packFolder(writePlugin(join(work, 'greeter')), join(work, 'greeter-1.0.0.tgz')),
      expected: () => ({ kind: 'tarball', spec: join(work, 'greeter-1.0.0.tgz'), integrity: expect.stringMatching(/^sha512-/) }),
    },
    {
      label: 'a git branch', source: () => { const url = gitRepository(writePlugin(join(work, 'greeter'))); git(join(work, 'greeter'), 'branch', 'dist'); return `git+${url}#dist`; },
      expected: () => ({ kind: 'git', url: gitServer.url(join(work, 'greeter')), ref: 'dist', commit: git(join(work, 'greeter'), 'rev-parse', 'HEAD') }),
    },
    {
      label: 'a git tag', source: () => { const url = gitRepository(writePlugin(join(work, 'greeter'))); git(join(work, 'greeter'), 'tag', 'v1.0.0'); return `git+${url}#v1.0.0`; },
      expected: () => ({ kind: 'git', url: gitServer.url(join(work, 'greeter')), ref: 'v1.0.0', commit: git(join(work, 'greeter'), 'rev-parse', 'HEAD') }),
    },
    {
      label: 'a git commit', source: () => { const url = gitRepository(writePlugin(join(work, 'greeter'))); return `git+${url}#${git(join(work, 'greeter'), 'rev-parse', 'HEAD')}`; },
      expected: () => ({ kind: 'git', url: gitServer.url(join(work, 'greeter')), ref: git(join(work, 'greeter'), 'rev-parse', 'HEAD'), commit: git(join(work, 'greeter'), 'rev-parse', 'HEAD') }),
    },
    {
      label: 'an npm spec', source: () => { packFolder(writePlugin(join(work, 'greeter')), join(work, 'fixture-greeter-1.0.0.tgz')); return '@fixture/greeter@^1.0.0'; },
      run: async (command, args) => {
        const npm = npmInvocation(['pack']);
        if (command !== npm.command || args[npm.args.length - 1] !== 'pack' || !args.includes('--ignore-scripts')) throw new Error(`unexpected ${command} ${args.join(' ')}`);
        const destination = args[args.indexOf('--pack-destination') + 1]!;
        writeFileSync(join(destination, 'fixture-greeter-1.0.0.tgz'), readFileSync(join(work, 'fixture-greeter-1.0.0.tgz')));
        return { stdout: JSON.stringify([{ filename: 'fixture-greeter-1.0.0.tgz', name: '@fixture/greeter' }]) };
      },
      expected: () => ({ kind: 'npm', spec: '@fixture/greeter@^1.0.0', resolvedName: '@fixture/greeter', integrity: expect.stringMatching(/^sha512-/) }),
    },
  ];

  it.each(forms)('installs from $label; after a restart it loads as installed and `hsq plugins` shows its source and version', async form => {
    const home = Home.sandbox(storeRoot());
    const source = form.source(home);
    const ctx = context(home, form.run ? { run: form.run } : {});
    const result = await installPlugin(source, { yes: true }, ctx);
    const entry = manifestOf(home).greeter!;
    expect(entry).toEqual({
      id: 'greeter', packageName: '@fixture/greeter', version: '1.0.0', entry: 'index.mjs', squawkEngine: '^0.19.0',
      source: form.expected(source), releaseDir: expect.stringMatching(/^releases\/[a-f0-9]{16}$/),
      digest: expect.stringMatching(/^sha256:/), installedAt: NOW, trustedAt: NOW,
    });
    expect(result).toEqual({ id: 'greeter', packageName: '@fixture/greeter', version: '1.0.0', source: entry.source, digest: entry.digest, releaseDir: entry.releaseDir });
    expect(pluginTreeDigest(releasePath(home, entry))).toBe(entry.digest);
    expect(listing(releasePath(home, entry))).toEqual(['index.mjs', 'package.json']);
    expect(stages(home)).toEqual([]);
    expect(existsSync(pluginsLockPath(home))).toBe(false);
    const { report, warnings } = await bootInstalled(home);
    expect(warnings).toEqual([]);
    expect(report.loaded).toMatchObject([{ name: 'greeter', source: 'installed', version: '1.0.0', path: releasePath(home, entry) }]);
    const { listPlugins, formatPluginReport } = await import('./cli.ts');
    const listed = listPlugins(report, home);
    expect(listed.loaded[0]!.installed).toEqual({ packageName: '@fixture/greeter', version: '1.0.0', source: entry.source, digest: entry.digest, releaseDir: entry.releaseDir, trust: 'trusted' });
    expect(formatPluginReport(listed)).toContain(`    version: 1.0.0  trust: trusted`);
  }, 60_000);

  it('installs under --name <id>, and needs it when the package name gives no valid id', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = writePlugin(join(work, 'greeter'), { name: '@fixture/9greeter' });
    await expect(installPlugin(folder, { yes: true }, context(home))).rejects.toThrow(/gives no valid plugin id\. Choose one with --name <id>/);
    await expect(installPlugin(folder, { yes: true, name: 'Bad Id' }, context(home))).rejects.toThrow(/is not a plugin id/);
    expect((await installPlugin(folder, { yes: true, name: 'hello' }, context(home))).id).toBe('hello');
    expect(Object.keys(manifestOf(home))).toEqual(['hello']);
  });

  it('an id that names an Object property, such as `constructor`, is a plain id: not installed until installed', async () => {
    const home = Home.sandbox(storeRoot());
    await expect(updatePlugins('constructor', {}, context(home))).rejects.toThrow(/No installed plugin is named "constructor"/);
    await expect(removePlugin('constructor', context(home))).rejects.toThrow(/No installed plugin is named "constructor"/);
    expect((await installPlugin(writePlugin(join(work, 'greeter')), { yes: true, name: 'constructor' }, context(home))).id).toBe('constructor');
    expect(await updatePlugins('constructor', {}, context(home))).toMatchObject([{ id: 'constructor', outcome: 'unchanged' }]);
    expect(await removePlugin('constructor', context(home))).toEqual({ id: 'constructor', kept: [], pruneSkipped: false });
  });

  it.each([
    ['.tgz', (folder: string) => packFolder(folder, join(work, 'bundled-1.0.0.tgz'))],
    ['folder', (folder: string) => folder],
  ] as const)('a %s whose node_modules/ ships every declared dependency installs with it, and runs no npm', async (_label, source) => {
    const home = Home.sandbox(storeRoot());
    const bundled = writePlugin(join(work, 'bundled'), {
      name: '@fixture/bundled', packageJson: { dependencies: { shipped: '^1.0.0', '@scope/tool': 'github:org/tool#v1' } },
      files: {
        'node_modules/shipped/package.json': JSON.stringify({ name: 'shipped', version: '1.0.0' }),
        'node_modules/@scope/tool/package.json': JSON.stringify({ name: '@scope/tool', version: '1.0.0' }),
      },
    });
    const noNpm: CommandRunner = async command => { throw new Error(`unexpected ${command}`); };
    const shipped = await installPlugin(source(bundled), { yes: true }, context(home, { run: noNpm }));
    expect(JSON.parse(readFileSync(join(releasePath(home, shipped), 'node_modules', 'shipped', 'package.json'), 'utf8'))).toEqual({ name: 'shipped', version: '1.0.0' });
    expect(pluginTreeDigest(releasePath(home, shipped))).toBe(shipped.digest);
  });

  it('refuses a legacy home, where installed and manual plugins would share one folder', async () => {
    const home = Home.sandbox(storeRoot(), { layout: 'legacy' });
    await expect(installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home))).rejects.toThrow(/legacy layout/);
    expect(existsSync(home.pluginsManifest)).toBe(false);
  });
});

// ---- Trust gate --------------------------------------------------------------------------

describe('hsq plugins install: no plugin code runs before the operator trusts it', () => {
  /**
   * A git repository whose entry module writes a marker on import, whose lifecycle scripts write
   * markers, which ships a dependency whose postinstall writes a marker, and whose user git
   * config names a hooks folder whose hooks write markers.
   */
  function markerPackage() {
    const markers = join(work, 'markers');
    mkdirSync(markers);
    const write = (name: string) => `node -e "require('fs').writeFileSync(require('path').join(${JSON.stringify(markers)}, '${name}'), 'ran')"`;
    const dependency = JSON.stringify({ name: 'marker-dep', version: '1.0.0', main: 'index.js', scripts: { postinstall: write('dependency-postinstall') } });
    const folder = writePlugin(join(work, 'marked'), {
      name: '@fixture/marked',
      packageJson: {
        scripts: { preinstall: write('preinstall'), install: write('install'), postinstall: write('postinstall'), prepare: write('prepare') },
        dependencies: { 'marker-dep': '^1.0.0' },
      },
      files: { 'node_modules/marker-dep/package.json': dependency, 'node_modules/marker-dep/index.js': '' },
      index: `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(markers, 'entry-module'))}, 'ran');\nexport default function setup() {}\n`,
    });
    const url = gitRepository(folder);
    const hooks = join(work, 'hooks');
    mkdirSync(hooks);
    for (const hook of ['post-checkout', 'post-merge', 'post-rewrite', 'reference-transaction']) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\necho ran > "${join(markers, `git-${hook}`)}"\n`, { mode: 0o755 });
    }
    writeFileSync(join(work, 'hooked-gitconfig'), `[core]\n\thooksPath = ${hooks}\n`);
    return { markers, source: `git+${url}#main`, env: gitEnv({ GIT_CONFIG_GLOBAL: join(work, 'hooked-gitconfig') }) };
  }

  it.skipIf(process.platform === 'win32').each([
    ['after staging (and after a trusted install)', { isTTY: false, yes: true }],
    ['after a declined prompt', { isTTY: true, yes: false }],
    ['after a non-TTY refusal', { isTTY: false, yes: false }],
  ] as const)('no marker of the entry module, a package script or a git hook exists %s', async (label, mode) => {
    const home = Home.sandbox(storeRoot());
    const { markers, source, env } = markerPackage();
    let stagedChecks = 0;
    const ctx = context(home, {
      env, io: terminal({ isTTY: mode.isTTY, answer: async () => false }),
      onStep: step => {
        if (step !== 'staged') return;
        stagedChecks += 1;
        expect(readdirSync(markers)).toEqual([]);
        // The shipped dependency is in the stage; nothing ran its postinstall.
        const stage = stages(home)[0]!;
        expect(existsSync(join(home.installedPlugins, stage, 'package', 'node_modules', 'marker-dep', 'package.json'))).toBe(true);
      },
    });
    const install = installPlugin(source, { yes: mode.yes }, ctx);
    if (mode.yes) await install;
    else await expect(install).rejects.toMatchObject({ exitCode: mode.isTTY ? 1 : 2 });
    expect(stagedChecks).toBe(1);
    expect(readdirSync(markers)).toEqual([]);
    expect(stages(home)).toEqual([]);
    if (label.startsWith('after staging')) return;
    expect(ctx.io.asked).toEqual(mode.isTTY ? ['Trust and install plugin "marked"? [y/N] '] : []);
    expect(existsSync(home.pluginsManifest)).toBe(false);
    expect(listing(home.installedPlugins)).toEqual([]);
  }, 120_000);

  it('a non-TTY install without --yes exits 2 and leaves plugins.json and <data>/plugins without a new entry or release', async () => {
    const home = Home.sandbox(storeRoot());
    await installPlugin(writePlugin(join(work, 'first'), { name: 'first' }), { yes: true }, context(home));
    const before = { manifest: readFileSync(home.pluginsManifest, 'utf8'), files: listing(home.installedPlugins) };
    const { runPluginsCommand } = await import('./cli.ts');
    const io = terminal({ isTTY: false });
    const out = { log: vi.fn(), error: vi.fn() } as unknown as Console;
    const exit = await runPluginsCommand(['install', writePlugin(join(work, 'second'), { name: 'second' })], {}, out, { home: () => home, context: { ...context(home), io } });
    expect(exit).toBe(2);
    expect(io.lines.err.at(-1)).toBe('Plugin "second" was not installed: trusting it needs a terminal answer. Run the command again with --yes to trust it.');
    expect(io.lines.err).toContain(`Warning: This plugin will run inside Squawk's Node process with all of Squawk's file access and agent logins, and any cockpit UI it registers runs in the cockpit browser origin. Install only plugins you trust.`);
    expect(io.lines.err.some(line => /^ {2}digest: {9}sha256:[a-f0-9]{64}$/.test(line))).toBe(true);
    expect(readFileSync(home.pluginsManifest, 'utf8')).toBe(before.manifest);
    expect(listing(home.installedPlugins)).toEqual(before.files);
  });

  it('a yes on the terminal prompt installs it', async () => {
    const home = Home.sandbox(storeRoot());
    const ctx = context(home, { io: terminal({ isTTY: true, answer: async () => true }) });
    await installPlugin(writePlugin(join(work, 'greeter')), {}, ctx);
    expect(ctx.io.asked).toEqual(['Trust and install plugin "greeter"? [y/N] ']);
    expect(Object.keys(manifestOf(home))).toEqual(['greeter']);
  });
});

// ---- Install refusals --------------------------------------------------------------------

describe('hsq plugins install: refusals', () => {
  it('install and update refuse an engines.squawk that does not match the running Squawk, naming plugin, range and version', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = join(work, 'greeter');
    writePlugin(folder, { engines: '^0.18.0' });
    await expect(installPlugin(folder, { yes: true }, context(home)))
      .rejects.toThrow('Plugin "@fixture/greeter" requires Squawk ^0.18.0, but this host runs Squawk 0.19.0.');
    expect(existsSync(home.pluginsManifest)).toBe(false);
    writePlugin(folder);
    await installPlugin(folder, { yes: true }, context(home));
    const before = manifestOf(home).greeter!;
    writePlugin(folder, { version: '2.0.0', engines: '^0.18.0' });
    expect(await updatePlugins('greeter', { yes: true }, context(home))).toEqual([{
      id: 'greeter', outcome: 'failed', exitCode: 1, error: 'Plugin "@fixture/greeter" requires Squawk ^0.18.0, but this host runs Squawk 0.19.0.',
    }]);
    expect(manifestOf(home).greeter).toEqual(before);
    expect(pluginTreeDigest(releasePath(home, before))).toBe(before.digest);
  });

  it.each([
    ['lists @hearsay-tools/squawk in dependencies', () => writePlugin(join(work, 'p'), { packageJson: { dependencies: { '@hearsay-tools/squawk': '^0.19.0' } } }), /dependencies lists @hearsay-tools\/squawk/],
    ['bundles node_modules/@hearsay-tools/squawk', () => {
      const folder = writePlugin(join(work, 'p'), { files: { 'node_modules/@hearsay-tools/squawk/package.json': '{}' } });
      return packFolder(folder, join(work, 'bundled.tgz'));
    }, /bundles a copy of Squawk/],
    ['contains an escaping symlink', () => { const folder = writePlugin(join(work, 'p')); symlinkSync('/etc/hostname', join(folder, 'leak')); return folder; }, /leak is a symlink/],
    ['contains a non-regular file', () => { const folder = writePlugin(join(work, 'p')); spawnSync('mkfifo', [join(folder, 'pipe')]); return folder; }, /pipe is not a regular file/],
  ])('refuses a package that %s before the trust prompt, and writes no entry or release', async (_label, source, message) => {
    if (process.platform === 'win32') return;
    const home = Home.sandbox(storeRoot());
    const ctx = context(home, { io: terminal({ isTTY: true, answer: async () => true }) });
    await expect(installPlugin(source(), {}, ctx)).rejects.toThrow(message);
    expect(ctx.io.asked).toEqual([]);
    expect(existsSync(home.pluginsManifest)).toBe(false);
    expect(listing(home.installedPlugins)).toEqual([]);
  });

  it.each([
    ['a registry range', { tool: '^1.0.0' }, 'tool'],
    ['a file: tarball', { tool: 'file:./vendor/tool-1.0.0.tgz' }, 'tool'],
    ['git specs', { tool: 'github:org/tool#v1', other: 'git+https://example.invalid/other.git' }, 'tool, other'],
  ] as const)('refuses declared dependencies (%s) without node_modules/, before the trust prompt, with exit 1, and runs no npm', async (_label, dependencies, names) => {
    const home = Home.sandbox(storeRoot());
    const noNpm: CommandRunner = async command => { throw new Error(`unexpected ${command}`); };
    const ctx = context(home, { run: noNpm, io: terminal({ isTTY: true, answer: async () => true }) });
    const refused = writePlugin(join(work, 'greeter'), { packageJson: { dependencies }, files: { 'vendor/tool-1.0.0.tgz': 'not read' } });
    const error = await installPlugin(packFolder(refused, join(work, 'greeter-1.0.0.tgz')), {}, ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PluginCommandError);
    expect(error).toMatchObject({
      exitCode: 1,
      message: `The plugin package was refused: dependencies lists ${names}, but the package ships no node_modules/; runtime dependencies must ship in node_modules/.`,
    });
    expect(ctx.io.asked).toEqual([]);
    expect(existsSync(home.pluginsManifest)).toBe(false);
    expect(listing(home.installedPlugins)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32').each([
    ['folder', (folder: string) => folder, 'node_modules/.bin/tool is a symlink'],
    ['.tgz', (folder: string) => packFolder(folder, join(work, 'greeter-1.0.0.tgz')), 'the tarball holds the link "package/node_modules/.bin/tool"'],
    ['git source', (folder: string) => gitRepository(folder), 'node_modules/.bin/tool is a symlink'],
  ] as const)('refuses a %s with an npm link in node_modules/.bin/, before the trust prompt, with exit 1 and the fix; without .bin/ it installs', async (_label, source, refused) => {
    const home = Home.sandbox(storeRoot());
    const folder = writePlugin(join(work, 'greeter'), {
      packageJson: { dependencies: { tool: '^1.0.0' } },
      files: { 'node_modules/tool/package.json': JSON.stringify({ name: 'tool', version: '1.0.0', bin: 'cli.js' }), 'node_modules/tool/cli.js': '' },
    });
    mkdirSync(join(folder, 'node_modules', '.bin'));
    symlinkSync('../tool/cli.js', join(folder, 'node_modules', '.bin', 'tool'));
    const ctx = context(home, { io: terminal({ isTTY: true, answer: async () => true }) });
    const error = await installPlugin(source(folder), {}, ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PluginCommandError);
    expect(error).toMatchObject({
      exitCode: 1,
      message: `The plugin package was refused: ${refused}; plugin packages hold regular files only; delete every node_modules/.bin/ folder in the plugin, then try again.`,
    });
    expect(ctx.io.asked).toEqual([]);
    expect(existsSync(home.pluginsManifest)).toBe(false);
    expect(listing(home.installedPlugins)).toEqual([]);
    rmSync(join(folder, 'node_modules', '.bin'), { recursive: true });
    await installPlugin(source(folder), {}, ctx);
    expect(Object.keys(manifestOf(home))).toEqual(['greeter']);
  });

  it.skipIf(process.platform === 'win32')('refuses a nested node_modules/a/node_modules/.bin/ link with the same fix, and installs once that folder is gone', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = writePlugin(join(work, 'greeter'), {
      packageJson: { dependencies: { a: '^1.0.0' } },
      files: { 'node_modules/a/package.json': '{}', 'node_modules/a/node_modules/b/package.json': '{}', 'node_modules/a/node_modules/b/cli.js': '' },
    });
    const nested = join(folder, 'node_modules', 'a', 'node_modules', '.bin');
    mkdirSync(nested);
    symlinkSync('../b/cli.js', join(nested, 'b'));
    await expect(installPlugin(folder, { yes: true }, context(home))).rejects.toMatchObject({
      exitCode: 1,
      message: 'The plugin package was refused: node_modules/a/node_modules/.bin/b is a symlink; plugin packages hold regular files only; delete every node_modules/.bin/ folder in the plugin, then try again.',
    });
    rmSync(nested, { recursive: true });
    expect((await installPlugin(folder, { yes: true }, context(home))).id).toBe('greeter');
  });

  it.each([
    ['an npm alias', 'greeter@npm:other@1.0.0', '"greeter@npm:other@1.0.0" is not a registry npm spec: npm sources name a package and, optionally, a version, range or tag'],
    ['an npm git spec', 'greeter@github:org/greeter', '"greeter@github:org/greeter" is not a registry npm spec: npm sources name a package and, optionally, a version, range or tag'],
    ['an npm tarball URL', 'greeter@https://example.invalid/greeter-1.0.0.tgz', '"greeter@https://example.invalid/greeter-1.0.0.tgz" is not a registry npm spec: npm sources name a package and, optionally, a version, range or tag'],
    ['a local git transport', 'git+file:///srv/greeter#main', '"git+file:///srv/greeter#main" is not a remote git URL: git sources use https, ssh or git://; install a local repository as a folder (hsq plugins install <path>)'],
    ['a file URL', 'file:///srv/greeter', '"file:///srv/greeter" is a file URL: install a local folder or .tgz by its path (hsq plugins install <path>)'],
  ])('refuses %s as a source, with exit 1, before any fetch', async (_label, source, message) => {
    const home = Home.sandbox(storeRoot());
    const nothing: CommandRunner = async command => { throw new Error(`unexpected ${command}`); };
    const error = await installPlugin(source, { yes: true }, context(home, { run: nothing })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PluginCommandError);
    expect(error).toMatchObject({ exitCode: 1, message });
    expect(listing(home.installedPlugins)).toEqual([]);
  });

  it('refuses a package that ships only some of its dependencies in node_modules/, before the trust prompt, with exit 1', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = writePlugin(join(work, 'greeter'), {
      packageJson: { dependencies: { shipped: '^1.0.0', missing: '^1.0.0' } },
      files: { 'node_modules/shipped/package.json': JSON.stringify({ name: 'shipped', version: '1.0.0' }) },
    });
    const noNpm: CommandRunner = async command => { throw new Error(`unexpected ${command}`); };
    const ctx = context(home, { run: noNpm, io: terminal({ isTTY: true, answer: async () => true }) });
    const error = await installPlugin(packFolder(folder, join(work, 'greeter-1.0.0.tgz')), {}, ctx).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PluginCommandError);
    expect(error).toMatchObject({ exitCode: 1, message: 'The plugin package was refused: node_modules/ ships some of its dependencies but not missing; ship every declared dependency.' });
    expect(ctx.io.asked).toEqual([]);
    expect(existsSync(home.pluginsManifest)).toBe(false);
    expect(listing(home.installedPlugins)).toEqual([]);
  });

  it.each([
    ['a bundled plugin', (_home: Home) => undefined, 'reports', /"reports" is the id of a bundled plugin\. Choose another id with --name <id>\./],
    ['an installed plugin', async (home: Home) => { await installPlugin(writePlugin(join(work, 'first')), { yes: true, name: 'greeter' }, context(home)); }, 'greeter',
      /Plugin "greeter" is already installed\. Run `hsq plugins update greeter` to update it\./],
    ['a manual <config>/plugins/<id> folder', (home: Home) => { mkdirSync(join(home.plugins, 'greeter'), { recursive: true }); }, 'greeter',
      /"greeter" is a manual plugin folder at .*\. Choose another id with --name <id>\./],
  ])('refuses an id that collides with %s', async (_label, setup, id, message) => {
    const home = Home.sandbox(storeRoot());
    await setup(home);
    const before = existsSync(home.pluginsManifest) ? readFileSync(home.pluginsManifest, 'utf8') : undefined;
    const files = listing(home.installedPlugins);
    await expect(installPlugin(writePlugin(join(work, 'greeter'), { name: '@other/thing' }), { yes: true, name: id }, context(home))).rejects.toThrow(message);
    expect(existsSync(home.pluginsManifest) ? readFileSync(home.pluginsManifest, 'utf8') : undefined).toBe(before);
    expect(listing(home.installedPlugins)).toEqual(files);
  });
});

// ---- Update ------------------------------------------------------------------------------

describe('hsq plugins update', () => {
  async function installed(home: Home) {
    const folder = writePlugin(join(work, 'greeter'));
    await installPlugin(folder, { yes: true }, context(home));
    return { folder, entry: manifestOf(home).greeter! };
  }

  it('changes nothing when the digest is unchanged: no prompt, no plugins.json write, no release change', async () => {
    const home = Home.sandbox(storeRoot());
    const { entry } = await installed(home);
    const before = { manifest: readFileSync(home.pluginsManifest), files: listing(home.installedPlugins) };
    const ctx = context(home, { io: terminal({ isTTY: true, answer: async () => true }) });
    expect(await updatePlugins('greeter', {}, ctx)).toEqual([{ id: 'greeter', outcome: 'unchanged', version: '1.0.0', digest: entry.digest }]);
    expect(await updatePlugins(undefined, {}, ctx)).toEqual([{ id: 'greeter', outcome: 'unchanged', version: '1.0.0', digest: entry.digest }]);
    expect(ctx.io.asked).toEqual([]);
    expect(readFileSync(home.pluginsManifest).equals(before.manifest)).toBe(true);
    expect(listing(home.installedPlugins)).toEqual(before.files);
  });

  it('asks to trust an unchanged plugin whose entry holds no complete trust record, then records it, instead of reporting it unchanged', async () => {
    const home = Home.sandbox(storeRoot());
    const { entry } = await installed(home);
    const { trustedAt: _trustedAt, ...untrusted } = entry;
    Home.seed(home, home.pluginsManifest, { schemaVersion: 1, plugins: { greeter: untrusted } });
    const ctx = context(home, { io: terminal({ isTTY: true, answer: async () => true }) });
    expect(await updatePlugins('greeter', {}, ctx)).toMatchObject([{ id: 'greeter', outcome: 'updated', to: { digest: entry.digest, releaseDir: entry.releaseDir } }]);
    expect(ctx.io.asked).toEqual(['Trust and update plugin "greeter"? [y/N] ']);
    expect(manifestOf(home).greeter).toMatchObject({ digest: entry.digest, releaseDir: entry.releaseDir, installedAt: entry.installedAt, trustedAt: expect.any(String) });
  });

  it('repairs a missing release from its source after trust confirmation, and refuses non-TTY without --yes', async () => {
    const home = Home.sandbox(storeRoot());
    const { entry } = await installed(home);
    rmSync(releasePath(home, entry), { recursive: true, force: true });
    expect((await bootInstalled(home)).report.failed).toMatchObject([{ name: 'greeter', reason: 'trust-mismatch' }]);

    const nonTty = context(home, { io: terminal({ isTTY: false }) });
    expect(await updatePlugins('greeter', {}, nonTty)).toMatchObject([{ id: 'greeter', outcome: 'failed', exitCode: 2, error: /needs a terminal answer/ }]);
    expect(nonTty.io.lines.err).toContain('  repair:         installed release files are missing on disk; restoring from source');
    expect(existsSync(releasePath(home, entry))).toBe(false);

    const ctx = context(home, { io: terminal({ isTTY: true, answer: async () => true }), now: () => new Date('2026-12-23T11:00:00.000Z') });
    expect(await updatePlugins('greeter', {}, ctx)).toEqual([{
      id: 'greeter', outcome: 'updated', repaired: 'missing',
      from: { version: '1.0.0', digest: entry.digest },
      to: expect.objectContaining({ id: 'greeter', version: '1.0.0', digest: entry.digest, releaseDir: entry.releaseDir }),
    }]);
    expect(ctx.io.asked).toEqual(['Trust and update plugin "greeter"? [y/N] ']);
    expect(manifestOf(home).greeter).toMatchObject({ installedAt: NOW, trustedAt: '2026-12-23T11:00:00.000Z', digest: entry.digest });
    expect(pluginTreeDigest(releasePath(home, entry))).toBe(entry.digest);
    expect((await bootInstalled(home)).report.loaded.map(plugin => plugin.name)).toEqual(['greeter']);
  });

  it('repairs a modified release on disk after trust confirmation, keeps tampered files if declined, and refuses while leased', async () => {
    const home = Home.sandbox(storeRoot());
    const { entry } = await installed(home);
    const target = releasePath(home, entry);
    writeFileSync(join(target, 'index.mjs'), 'export default () => "tampered";\n');
    expect((await bootInstalled(home)).report.failed).toMatchObject([{ name: 'greeter', reason: 'trust-mismatch' }]);

    // Declined repair leaves the directory untouched.
    const declined = context(home, { io: terminal({ isTTY: true, answer: async () => false }) });
    expect(await updatePlugins('greeter', {}, declined)).toMatchObject([{ id: 'greeter', outcome: 'failed', exitCode: 1, error: /you did not trust it/ }]);
    expect(declined.io.lines.err).toContain('  repair:         installed release files changed on disk; replacing from source');
    expect(readFileSync(join(target, 'index.mjs'), 'utf8')).toContain('tampered');

    // A live lease on the release blocks overwriting it.
    mkdirSync(pluginLeasesDir(home), { recursive: true });
    const leaseFile = join(pluginLeasesDir(home), `${process.pid}-${UUID}.json`);
    writeFileSync(leaseFile, JSON.stringify({ pid: process.pid, pluginId: 'greeter', releaseDir: entry.releaseDir }));
    expect(await updatePlugins('greeter', { yes: true }, context(home))).toMatchObject([{
      id: 'greeter', outcome: 'failed', exitCode: 1, error: /still used by a running Squawk process/,
    }]);
    rmSync(leaseFile);

    // Once no live lease holds it, --yes restores the exact trusted tree and boot loads it cleanly.
    const repaired = await updatePlugins('greeter', { yes: true }, context(home, { now: () => new Date('2026-12-23T12:00:00.000Z') }));
    expect(repaired).toEqual([{
      id: 'greeter', outcome: 'updated', repaired: 'changed',
      from: { version: '1.0.0', digest: entry.digest },
      to: expect.objectContaining({ id: 'greeter', version: '1.0.0', digest: entry.digest, releaseDir: entry.releaseDir }),
    }]);
    expect(pluginTreeDigest(target)).toBe(entry.digest);
    expect(stages(home)).toEqual([]);
    expect((await bootInstalled(home)).report.loaded.map(plugin => plugin.name)).toEqual(['greeter']);
  });

  interface FailedUpdate { label: string; io?: () => Terminal; change?: (folder: string) => void; exitCode: 1 | 2; message: RegExp }
  const failedUpdates: FailedUpdate[] = [
    { label: 'refused without a terminal', io: () => terminal({ isTTY: false }), exitCode: 2, message: /needs a terminal answer/ },
    { label: 'declined', io: () => terminal({ isTTY: true, answer: async () => false }), exitCode: 1, message: /you did not trust it/ },
    { label: 'of another package', change: folder => writePlugin(folder, { name: '@fixture/other', version: '2.0.0' }), exitCode: 1, message: /now holds package @fixture\/other, not @fixture\/greeter/ },
    { label: 'whose source is gone', change: folder => rmSync(folder, { recursive: true }), exitCode: 1, message: /does not exist/ },
  ];

  it.each(failedUpdates)('keeps the old release and trust record active when the update is $label', async ({ io, change, exitCode, message }) => {
    const home = Home.sandbox(storeRoot());
    const { folder, entry } = await installed(home);
    (change ?? ((path: string) => writePlugin(path, { version: '2.0.0' })))(folder);
    const ctx = context(home, io ? { io: io() } : {});
    const [result] = await updatePlugins('greeter', {}, ctx);
    expect(result).toMatchObject({ id: 'greeter', outcome: 'failed', exitCode, error: expect.stringMatching(message) });
    expect(manifestOf(home).greeter).toEqual(entry);
    expect(readdirSync(join(home.installedPlugins, 'greeter', 'releases'))).toEqual([entry.releaseDir.slice('releases/'.length)]);
    expect(pluginTreeDigest(releasePath(home, entry))).toBe(entry.digest);
    expect(stages(home)).toEqual([]);
    const { report } = await bootInstalled(home);
    expect(report.loaded).toMatchObject([{ name: 'greeter', version: '1.0.0', path: releasePath(home, entry) }]);
  });

  it('a trusted update activates the new release, keeps installedAt, and prunes the superseded release no lease holds', async () => {
    const home = Home.sandbox(storeRoot());
    const { folder, entry } = await installed(home);
    writePlugin(folder, { version: '2.0.0' });
    const ctx = context(home, { now: () => new Date('2026-12-23T10:00:00.000Z') });
    const [result] = await updatePlugins(undefined, { yes: true }, ctx);
    const next = manifestOf(home).greeter!;
    expect(result).toEqual({ id: 'greeter', outcome: 'updated', from: { version: '1.0.0', digest: entry.digest }, to: expect.objectContaining({ version: '2.0.0', digest: next.digest }) });
    expect(next).toMatchObject({ version: '2.0.0', installedAt: NOW, trustedAt: '2026-12-23T10:00:00.000Z' });
    expect(ctx.io.lines.err).toContain(`  replaces:       1.0.0 folder ${folder} ${entry.digest}`);
    expect(existsSync(releasePath(home, entry))).toBe(false);
    expect(pluginTreeDigest(releasePath(home, next))).toBe(next.digest);
  });

  it('names a plugin that is not installed, bundled or a manual folder', async () => {
    const home = Home.sandbox(storeRoot());
    mkdirSync(join(home.plugins, 'manual'), { recursive: true });
    await expect(updatePlugins('reports', {}, context(home))).rejects.toThrow(/"reports" is a bundled plugin/);
    await expect(updatePlugins('manual', {}, context(home))).rejects.toThrow(/"manual" is a manual plugin folder/);
    await expect(updatePlugins('nothing', {}, context(home))).rejects.toThrow(/No installed plugin is named "nothing"/);
    expect(await updatePlugins(undefined, {}, context(home))).toEqual([]);
  });
});

// ---- Remove ------------------------------------------------------------------------------

describe('hsq plugins remove', () => {
  it('removes the entry, then the release dirs no live lease holds and <data>/plugins/<id>/, and never touches project data, runs.db or artifacts', async () => {
    const home = Home.sandbox(storeRoot());
    await installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home));
    await installPlugin(writePlugin(join(work, 'other'), { name: 'other' }), { yes: true }, context(home));
    const project = join(work, 'project');
    const keep = {
      [join(home.data, 'runs.db')]: 'runs', [join(home.data, 'artifacts', 'greeter', 'report.html')]: 'report',
      [join(project, '.ai', 'squawk', 'runs.db')]: 'project runs', [join(project, '.ai', 'squawk', 'reports', 'greeter.json')]: 'saved report',
    };
    for (const [path, body] of Object.entries(keep)) {
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, body);
    }
    const result = await removePlugin('greeter', context(home, { cwd: project }));
    expect(result).toEqual({ id: 'greeter', kept: [], pruneSkipped: false });
    expect(Object.keys(manifestOf(home))).toEqual(['other']);
    expect(existsSync(join(home.installedPlugins, 'greeter'))).toBe(false);
    expect(existsSync(releasePath(home, manifestOf(home).other!))).toBe(true);
    for (const [path, body] of Object.entries(keep)) expect(readFileSync(path, 'utf8')).toBe(body);
  });

  it.each([
    ['a bundled plugin', 'reports', (_home: Home) => {}, /"reports" is a bundled plugin\. It ships with Squawk; `hsq plugins remove` cannot change it\./],
    ['a manual folder', 'manual', (home: Home) => { mkdirSync(join(home.plugins, 'manual'), { recursive: true }); }, /"manual" is a manual plugin folder at .*; change that folder by hand\./],
    ['an unknown id', 'nothing', (_home: Home) => {}, /No installed plugin is named "nothing"/],
  ])('refuses %s and changes nothing', async (_label, id, setup, message) => {
    const home = Home.sandbox(storeRoot());
    setup(home);
    await expect(removePlugin(id, context(home))).rejects.toThrow(message);
    expect(existsSync(home.pluginsManifest)).toBe(false);
    if (id === 'manual') expect(existsSync(join(home.plugins, 'manual'))).toBe(true);
  });
});

// ---- A running server keeps the files it loaded ------------------------------------------

/** A separate Squawk server process: S1's loader loads the installed plugins, then the cockpit screen route serves them over HTTP. */
function startServer(home: Home): Promise<{ child: ChildProcess; port: number; loaded: string[] }> {
  const modules = {
    loader: fileURLToPath(new URL('./loader.ts', import.meta.url)),
    places: fileURLToPath(new URL('../core/cockpit-places/index.ts', import.meta.url)),
    screens: fileURLToPath(new URL('../server/cockpit-screen-serve.ts', import.meta.url)),
    home: fileURLToPath(new URL('../home/home.ts', import.meta.url)),
  };
  const roots = { config: home.config, state: home.state, data: home.data, runtime: home.runtime, cache: home.cache };
  const code = `const { loadManagedPlugins } = await import(${JSON.stringify(modules.loader)});
const { sealCockpitPlaces } = await import(${JSON.stringify(modules.places)});
const { createCockpitScreenRoutes } = await import(${JSON.stringify(modules.screens)});
const { kindHomePaths } = await import(${JSON.stringify(modules.home)});
const { Hono } = await import('hono');
const { serve } = await import('@hono/node-server');
const home = kindHomePaths(${JSON.stringify(roots)}, 'split', process.platform);
const report = await loadManagedPlugins({ home, squawkVersion: '0.19.0' });
sealCockpitPlaces();
const app = new Hono().route('/api/v1', createCockpitScreenRoutes());
serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, info => console.log(JSON.stringify({ port: info.port, loaded: report.loaded.map(plugin => plugin.name) })));
process.stdin.resume();`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: PACKAGE_ROOT, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  return new Promise((resolveStart, reject) => {
    let stdout = '';
    let stderr = '';
    child.stderr!.on('data', chunk => { stderr += String(chunk); });
    child.stdout!.on('data', chunk => {
      stdout += String(chunk);
      const line = stdout.split('\n').find(text => text.startsWith('{'));
      if (line) resolveStart({ child, ...(JSON.parse(line) as { port: number; loaded: string[] }) });
    });
    child.on('exit', code => reject(new Error(`server exited ${code}: ${stderr}`)));
  });
}

describe('update and remove while a server runs the plugin', () => {
  const screenPlugin = (folder: string, version: string) => writePlugin(folder, {
    version,
    index: `import { fileURLToPath } from 'node:url';
export default function setup(api) {
  api.registerCockpitScreen({ id: 'notes', route: '/notes', title: 'Notes', entryPath: fileURLToPath(new URL('./screen.js', import.meta.url)) });
}
`,
    files: { 'screen.js': `export default () => ${JSON.stringify(version)};\n` },
  });

  it('keeps /api/v1/cockpit/screens/... at 200 until the restart; the superseded release a live lease holds is kept, then removed by the next command after that process exits', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = screenPlugin(join(work, 'greeter'), '1.0.0');
    await installPlugin(folder, { yes: true }, context(home));
    const first = manifestOf(home).greeter!;
    const server = await startServer(home);
    try {
      expect(server.loaded).toEqual(['greeter']);
      const screen = async () => {
        const response = await fetch(`http://127.0.0.1:${server.port}/api/v1/cockpit/screens/notes/entry.mjs`);
        return { status: response.status, body: await response.text() };
      };
      expect(await screen()).toEqual({ status: 200, body: 'export default () => "1.0.0";\n' });

      screenPlugin(folder, '2.0.0');
      expect(await updatePlugins('greeter', { yes: true }, context(home))).toMatchObject([{ outcome: 'updated' }]);
      const second = manifestOf(home).greeter!;
      expect(existsSync(releasePath(home, first))).toBe(true);
      expect(await screen()).toEqual({ status: 200, body: 'export default () => "1.0.0";\n' });

      const removed = await removePlugin('greeter', context(home));
      expect(removed).toEqual({ id: 'greeter', kept: [`greeter/${first.releaseDir}`], pruneSkipped: false });
      expect(existsSync(releasePath(home, second))).toBe(false);
      expect(existsSync(releasePath(home, first))).toBe(true);
      expect(await screen()).toEqual({ status: 200, body: 'export default () => "1.0.0";\n' });
    } finally {
      const exited = new Promise(resolveExit => server.child.once('exit', resolveExit));
      server.child.kill('SIGKILL');
      await exited;
    }
    // The killed server left a stale lease. The next mutating command reclaims it and removes the release.
    expect(readdirSync(pluginLeasesDir(home))).toHaveLength(1);
    expect(await updatePlugins(undefined, {}, context(home))).toEqual([]);
    expect(existsSync(join(home.installedPlugins, 'greeter'))).toBe(false);
    expect(readdirSync(pluginLeasesDir(home))).toEqual([]);
  }, 60_000);

  it('an unreadable lease keeps every release, prints one warning, and the command still succeeds', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = writePlugin(join(work, 'greeter'));
    await installPlugin(folder, { yes: true }, context(home));
    const first = manifestOf(home).greeter!;
    mkdirSync(pluginLeasesDir(home), { recursive: true });
    writeFileSync(join(pluginLeasesDir(home), `1-${UUID}.json`), '{');
    writePlugin(folder, { version: '2.0.0' });
    const ctx = context(home);
    expect(await updatePlugins('greeter', { yes: true }, ctx)).toMatchObject([{ outcome: 'updated' }]);
    expect(existsSync(releasePath(home, first))).toBe(true);
    expect(ctx.io.lines.err.filter(line => /unreadable/.test(line))).toEqual([expect.stringMatching(/^\[hsq\] a plugin lease under .* is unreadable; no release directory was removed\./)]);
    expect(readFileSync(join(pluginLeasesDir(home), `1-${UUID}.json`), 'utf8')).toBe('{');
  });
});

// ---- Command lock ------------------------------------------------------------------------

describe('the command lock <data>/plugins/.lock', () => {
  function deferred() {
    let resolveAnswer!: (value: boolean) => void;
    const promise = new Promise<boolean>(resolveDeferred => { resolveAnswer = resolveDeferred; });
    return { promise, resolve: resolveAnswer };
  }

  async function until(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('timed out');
      await new Promise(resolveTick => setTimeout(resolveTick, 25)); // bound: polls a step of an in-process command, 15 s at most
    }
  }

  it('a second command never interleaves: it fails after the lock timeout and names the lock and its owner pid', async () => {
    const home = Home.sandbox(storeRoot());
    const answer = deferred();
    const firstContext = context(home, { io: terminal({ isTTY: true, answer: () => answer.promise }) });
    const first = installPlugin(writePlugin(join(work, 'first'), { name: 'first' }), {}, firstContext);
    await until(() => firstContext.io.asked.length === 1);
    const second = installPlugin(writePlugin(join(work, 'second'), { name: 'second' }), { yes: true }, context(home, { lockTimeoutMs: 200 }));
    await expect(second).rejects.toThrow(`Another \`hsq plugins\` command (pid ${process.pid}) holds ${pluginsLockPath(home)}. Wait for it to finish, then try again.`);
    answer.resolve(true);
    await first;
    expect(Object.keys(manifestOf(home))).toEqual(['first']);
    expect(existsSync(pluginsLockPath(home))).toBe(false);
  });

  it('a second command waits and runs after the first ends', async () => {
    const home = Home.sandbox(storeRoot());
    const answer = deferred();
    const order: string[] = [];
    const firstContext = context(home, { io: terminal({ isTTY: true, answer: () => answer.promise }) });
    const first = installPlugin(writePlugin(join(work, 'first'), { name: 'first' }), {}, firstContext).then(() => order.push('first'));
    await until(() => firstContext.io.asked.length === 1);
    const second = installPlugin(writePlugin(join(work, 'second'), { name: 'second' }), { yes: true }, context(home, { lockTimeoutMs: 10_000 })).then(() => order.push('second'));
    await new Promise(resolveTick => setTimeout(resolveTick, 100)); // bound: lets the second command poll the held lock a few times
    expect(order).toEqual([]);
    answer.resolve(true);
    await Promise.all([first, second]);
    expect(order).toEqual(['first', 'second']);
    expect(Object.keys(manifestOf(home)).sort()).toEqual(['first', 'second']);
  });

  it('reclaims a lock whose owner process is gone', async () => {
    const home = Home.sandbox(storeRoot());
    mkdirSync(home.installedPlugins, { recursive: true });
    writeFileSync(pluginsLockPath(home), JSON.stringify({ pid: deadPid() }));
    await installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home));
    expect(Object.keys(manifestOf(home))).toEqual(['greeter']);
    expect(existsSync(pluginsLockPath(home))).toBe(false);
  });

  it.each([['not JSON', '{'], ['an unknown shape', JSON.stringify({ owner: 'someone' })]])(
    'fails closed on an owner record that is %s: names the lock with removal guidance and never deletes it',
    async (_label, body) => {
      const home = Home.sandbox(storeRoot());
      mkdirSync(home.installedPlugins, { recursive: true });
      writeFileSync(pluginsLockPath(home), body);
      for (const command of [
        () => installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home)),
        () => updatePlugins(undefined, {}, context(home)),
        () => removePlugin('greeter', context(home)),
      ]) {
        const error = await command().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(PluginCommandError);
        expect((error as Error).message).toBe(`The plugin command lock ${pluginsLockPath(home)} is unreadable, so another \`hsq plugins\` command may still run. If none runs, delete ${pluginsLockPath(home)} and try again.`);
      }
      expect(readFileSync(pluginsLockPath(home), 'utf8')).toBe(body);
      expect(existsSync(home.pluginsManifest)).toBe(false);
    },
  );

  it('releases the lock after a failure', async () => {
    const home = Home.sandbox(storeRoot());
    await expect(installPlugin(join(work, 'missing'), { yes: true }, context(home))).rejects.toThrow(/does not exist/);
    expect(existsSync(pluginsLockPath(home))).toBe(false);
  });
});

// ---- plugins.json states -----------------------------------------------------------------

describe('plugins.json for mutating commands', () => {
  it.each([['not JSON', '{"schemaVersion":'], ['schema-invalid', JSON.stringify({ schemaVersion: 2, plugins: {} })]])(
    'an invalid plugins.json (%s) makes install, update and remove refuse with `hsq backup restore` guidance and never overwrites it',
    async (_label, body) => {
      const home = Home.sandbox(storeRoot());
      Home.seedBytes(home, home.pluginsManifest, Buffer.from(body));
      const commands = [
        () => installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home)),
        () => updatePlugins(undefined, { yes: true }, context(home)),
        () => removePlugin('greeter', context(home)),
      ];
      for (const command of commands) await expect(command()).rejects.toThrow(/is invalid: .*restore it with `hsq backup restore plugins\.json`\.$/);
      expect(readFileSync(home.pluginsManifest, 'utf8')).toBe(body);
      expect(listing(home.installedPlugins)).toEqual([]);
    },
  );
});

// ---- Crash consistency -------------------------------------------------------------------

describe('crash consistency', () => {
  /** Run `hsq plugins install --yes` in a child process that SIGKILLs itself right after `step`. */
  function crashInstall(home: Home, source: string, step: 'staged' | 'renamed'): void {
    const installer = fileURLToPath(new URL('./installer.ts', import.meta.url));
    const homeModule = fileURLToPath(new URL('../home/home.ts', import.meta.url));
    const roots = { config: home.config, state: home.state, data: home.data, runtime: home.runtime, cache: home.cache };
    const code = `const { installPlugin } = await import(${JSON.stringify(installer)});
const { kindHomePaths } = await import(${JSON.stringify(homeModule)});
const home = kindHomePaths(${JSON.stringify(roots)}, 'split', process.platform);
const io = { out() {}, err() {}, isTTY: false, confirm: async () => false };
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'HSQ_TASK_ID'));
await installPlugin(${JSON.stringify(source)}, { yes: true }, { home, io, cwd: process.cwd(), env, squawkVersion: '0.19.0', bundledIds: () => [],
  onStep: step => { if (step === ${JSON.stringify(step)}) process.kill(process.pid, 'SIGKILL'); } });
console.log('not killed');`;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: PACKAGE_ROOT, env: childEnv(), encoding: 'utf8' });
    expect(child.signal).toBe('SIGKILL');
    expect(child.stdout).not.toContain('not killed');
  }

  it.each([
    ['between staging and the rename (Orphan stage)', 'staged' as const, false],
    ['between the rename and the plugins.json commit (Orphan release)', 'renamed' as const, true],
  ])('a crash %s leaves a state boot ignores, and the next mutating command cleans it', async (_label, step, orphanRelease) => {
    const home = Home.sandbox(storeRoot());
    await installPlugin(writePlugin(join(work, 'other'), { name: 'other' }), { yes: true }, context(home));
    const manifest = readFileSync(home.pluginsManifest, 'utf8');
    crashInstall(home, writePlugin(join(work, 'greeter')), step);
    expect(readFileSync(home.pluginsManifest, 'utf8')).toBe(manifest);
    expect(stages(home)).toHaveLength(1);
    expect(existsSync(join(home.installedPlugins, 'greeter'))).toBe(orphanRelease);
    expect(JSON.parse(readFileSync(pluginsLockPath(home), 'utf8'))).toMatchObject({ pid: expect.any(Number) });

    // Boot loads only plugins.json entries and removes nothing.
    const { report } = await bootInstalled(home);
    expect(report.loaded.map(plugin => plugin.name)).toEqual(['other']);
    expect(report.failed).toEqual([]);
    expect(stages(home)).toHaveLength(1);
    expect(existsSync(join(home.installedPlugins, 'greeter'))).toBe(orphanRelease);

    // The next mutating command reclaims the dead owner's lock and removes the orphans.
    expect(await updatePlugins(undefined, {}, context(home))).toMatchObject([{ id: 'other', outcome: 'unchanged' }]);
    expect(stages(home)).toEqual([]);
    expect(existsSync(join(home.installedPlugins, 'greeter'))).toBe(false);
    expect(existsSync(pluginsLockPath(home))).toBe(false);
    expect(readFileSync(home.pluginsManifest, 'utf8')).toBe(manifest);
    await installPlugin(join(work, 'greeter'), { yes: true }, context(home));
    expect(Object.keys(manifestOf(home)).sort()).toEqual(['greeter', 'other']);
  }, 60_000);

  it('removes an orphan stage of a dead command, but never a release a plugins.json entry names', async () => {
    const home = Home.sandbox(storeRoot());
    await installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home));
    const orphan = join(home.installedPlugins, `.stage-${randomUUID()}`);
    mkdirSync(join(orphan, 'package'), { recursive: true });
    writeFileSync(join(orphan, 'package', 'index.mjs'), '');
    await updatePlugins(undefined, {}, context(home));
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(releasePath(home, manifestOf(home).greeter!))).toBe(true);
  });
});

// ---- Task-context refusal ----------------------------------------------------------------

describe('task-context refusal', () => {
  it('refuses installPlugin, updatePlugins and removePlugin when HSQ_TASK_ID is set, before touching home or lock', async () => {
    const home = Home.sandbox(storeRoot());
    const source = writePlugin(join(work, 'greeter'));
    await installPlugin(source, { yes: true }, context(home));
    const manifestBefore = readFileSync(home.pluginsManifest, 'utf8');
    const taskCtx = context(home, { env: gitEnv({ HSQ_TASK_ID: 'task-42' }) });

    for (const run of [
      () => installPlugin(writePlugin(join(work, 'other'), { name: 'other' }), { yes: true }, taskCtx),
      () => updatePlugins(undefined, { yes: true }, taskCtx),
      () => updatePlugins('greeter', { yes: true }, taskCtx),
      () => removePlugin('greeter', taskCtx),
    ]) {
      const error = await run().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PluginCommandError);
      expect((error as PluginCommandError).exitCode).toBe(1);
      expect((error as Error).message).toMatch(/HSQ_TASK_ID/);
    }
    expect(readFileSync(home.pluginsManifest, 'utf8')).toBe(manifestBefore);
    expect(existsSync(pluginsLockPath(home))).toBe(false);
  });
});

// ---- Repair locking and interleaved boot -------------------------------------------------

describe('repair locking and interleaved boot', () => {
  afterEach(() => {
    vi.doUnmock('../home/write-lock.ts');
    vi.resetModules();
  });

  function observeDataLockTransitions(home: Home, file: string): Array<{ before: string | undefined; after: string | undefined }> {
    const transitions: Array<{ before: string | undefined; after: string | undefined }> = [];
    const readIfPresent = () => (existsSync(file) ? readFileSync(file, 'utf8') : undefined);
    vi.resetModules();
    vi.doMock('../home/write-lock.ts', async original => {
      const real = await original<typeof import('../home/write-lock.ts')>();
      let depth = 0;
      return {
        ...real,
        withHomeLock: <T>(root: string, operation: () => T): T => {
          if (root !== home.data) return real.withHomeLock(root, operation);
          const outer = depth === 0;
          const before = outer ? readIfPresent() : undefined;
          depth += 1;
          try {
            return real.withHomeLock(root, operation);
          } finally {
            depth -= 1;
            if (outer) transitions.push({ before, after: readIfPresent() });
          }
        },
      };
    });
    return transitions;
  }

  it('holds the data lock across lease check, replacement swap, and unleased rollback', async () => {
    const home = Home.sandbox(storeRoot());
    const entry = await installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home));
    const target = releasePath(home, entry);
    const entryFile = join(target, 'index.mjs');
    writeFileSync(entryFile, 'export default () => "tampered";\n');

    const transitions = observeDataLockTransitions(home, entryFile);
    const { updatePlugins: lockedUpdate } = await import('./installer.ts');
    const failed = await lockedUpdate('greeter', { yes: true }, context(home, {
      onStep: step => { if (step === 'renamed') throw new Error('stop before commit'); },
    }));
    expect(failed).toMatchObject([{ id: 'greeter', outcome: 'failed', error: /stop before commit/ }]);
    expect(transitions.some(({ before, after }) => before?.includes('tampered') && after !== undefined && !after.includes('tampered'))).toBe(true);
    expect(transitions.some(({ before, after }) => before !== undefined && !before.includes('tampered') && after?.includes('tampered'))).toBe(true);
    expect(readFileSync(entryFile, 'utf8')).toContain('tampered');
    expect(stages(home)).toEqual([]);
  });

  it('keeps the repaired release if a concurrent boot leases it before a failed commit rolls back', async () => {
    const home = Home.sandbox(storeRoot());
    const entry = await installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home));
    const target = releasePath(home, entry);
    writeFileSync(join(target, 'index.mjs'), 'export default () => "tampered";\n');

    let bootedNames: string[] = [];
    const failed = await updatePlugins('greeter', { yes: true }, context(home, {
      onStep: async step => {
        if (step !== 'renamed') return;
        const { report } = await bootInstalled(home);
        bootedNames = report.loaded.map(plugin => plugin.name);
        throw new Error('commit failed after concurrent boot');
      },
    }));
    expect(failed).toMatchObject([{ id: 'greeter', outcome: 'failed', error: /commit failed after concurrent boot/ }]);
    expect(bootedNames).toEqual(['greeter']);
    expect(pluginTreeDigest(target)).toBe(entry.digest);
    expect(stages(home)).toEqual([]);
  });
});
