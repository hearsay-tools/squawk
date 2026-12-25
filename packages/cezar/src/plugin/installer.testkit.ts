import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import type { Home } from '../home/home.ts';
import { cleanStoreRoots } from '../home/store.testkit.ts';
import { startGitHttpServer, type GitHttpServer } from './git-http.testkit.ts';
import type { PluginCommandContext, PluginCommandIo } from './installer.ts';
import { npmInvocation, type CommandRunner } from './sources.ts';
import { readPluginsManifest, type InstalledPluginEntry } from './trust-store.ts';

export const NOW = '2026-12-22T10:00:00.000Z';

/** The folder of the running test, for package sources and temporary files. */
export let work: string;
export let gitServer: GitHttpServer;

/** Register the fixtures of a test file: a fresh `work` folder and home roots for each test, and one git server. */
export function installFixtures(): void {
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
}

/** Every path under `root`, sorted; empty when it is missing. */
export function listing(root: string): string[] {
  return existsSync(root) ? (readdirSync(root, { recursive: true }) as string[]).map(path => path.split('\\').join('/')).sort() : [];
}

export interface PluginFiles {
  name?: string;
  version?: string;
  engines?: string;
  packageJson?: Record<string, unknown>;
  index?: string;
  files?: Record<string, string>;
}

/** Write a plugin package folder and return its path. */
export function writePlugin(folder: string, options: PluginFiles = {}): string {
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
export function packFolder(folder: string, tgz: string): string {
  const parent = mkdtempSync(join(work, 'pack-'));
  spawnSync('cp', ['-R', folder, join(parent, 'package')]);
  const result = spawnSync('tar', ['-czf', tgz, '-C', parent, 'package'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return tgz;
}

export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(work, 'no-gitconfig'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    npm_config_cache: join(work, 'npm-cache'), npm_config_offline: 'true', npm_config_userconfig: join(work, 'no-npmrc'), ...extra,
  };
}

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

/** Commit `folder` as a git repository and return its URL on the local git http server. */
export function gitRepository(folder: string): string {
  git(folder, 'init', '-q', '-b', 'main');
  git(folder, 'add', '.');
  git(folder, 'commit', '-qm', 'release');
  return gitServer.url(folder);
}

export interface Terminal extends PluginCommandIo {
  readonly lines: { out: string[]; err: string[] };
  readonly asked: string[];
}

export function terminal(options: { isTTY?: boolean; answer?: () => Promise<boolean> } = {}): Terminal {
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

export function context(home: Home, extra: Partial<PluginCommandContext> = {}): PluginCommandContext & { io: Terminal } {
  return {
    home, io: terminal(), cwd: work, env: gitEnv(), squawkVersion: '0.19.0', bundledIds: () => ['claude', 'reports'],
    lockTimeoutMs: 300, now: () => new Date(NOW), ...extra,
  } as PluginCommandContext & { io: Terminal };
}

export function manifestOf(home: Home): Record<string, InstalledPluginEntry> {
  const read = readPluginsManifest(home);
  if (read.kind === 'corrupt') throw new Error(read.error);
  return read.kind === 'ok' ? read.manifest.plugins : {};
}

export function releasePath(home: Home, entry: Pick<InstalledPluginEntry, 'id' | 'releaseDir'>): string {
  return join(home.installedPlugins, entry.id, ...entry.releaseDir.split('/'));
}

/**
 * Every file and folder of a sandbox home (config, state, data, cache and run) with its identity,
 * times and bytes: any write, also one undone later, changes it.
 */
export function homeSnapshot(home: Home): Array<Record<string, unknown>> {
  const root = dirname(home.config);
  return ['.', ...listing(root)].map(path => {
    const absolute = join(root, path);
    const { ino, mode, mtimeNs, ctimeNs } = lstatSync(absolute, { bigint: true });
    return { path, ino, mode, mtimeNs, ctimeNs, bytes: lstatSync(absolute).isFile() ? readFileSync(absolute, 'base64') : undefined };
  });
}

export interface SourceForm {
  readonly label: string;
  readonly source: (home: Home) => string;
  readonly run?: CommandRunner;
  readonly expected: (source: string) => Record<string, unknown>;
}

/** One package in every source form that `install` and `inspect` take. */
export const sourceForms: SourceForm[] = [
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

/**
 * A git repository whose entry module writes a marker on import, whose lifecycle scripts write
 * markers, which ships a dependency whose postinstall writes a marker, and whose user git
 * config names a hooks folder whose hooks write markers.
 */
export function markerPackage() {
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
