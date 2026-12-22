import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PluginManifestError, isPackageName, packageTreeFiles } from './manifest.ts';
import type { InstalledPluginSource } from './trust-store.ts';

/**
 * Plugin package sources (spec 2026-12-21-installable-plugins § 1, ADR 0087 § 1). Each source
 * form is copied into a stage directory with no plugin code run: git runs with hooks off and no
 * submodules, the folder copy and the tarball extractor write regular files only, and npm runs
 * with `--ignore-scripts`. Nothing here imports or executes the staged package.
 */

/** What the operator asked to install, before anything is fetched. */
export type PluginSourceRequest =
  | { readonly kind: 'git'; readonly url: string; readonly ref?: string }
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'tarball'; readonly path: string }
  | { readonly kind: 'npm'; readonly spec: string };

/** A source text that is no supported form, or a fetch that failed. */
export class PluginSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginSourceError';
  }
}

/** Runs one program without a shell. Rejects when it exits non-zero. */
export type CommandRunner = (command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<{ stdout: string }>;

const COMMAND_TIMEOUT_MS = 10 * 60_000;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
const MAX_TAR_ENTRIES = 100_000;

/** The default runner: `execFile`, never a shell, with a timeout. */
export const runCommand: CommandRunner = (command, args, { cwd, env }) => new Promise((resolvePromise, reject) => {
  execFile(command, [...args], { cwd, env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    if (error) reject(new PluginSourceError(`${command} ${args[0] ?? ''} failed: ${(stderr || error.message).trim()}`));
    else resolvePromise({ stdout });
  });
});

// ---- Parsing -----------------------------------------------------------------------------

const GIT_URL = /^(?:git\+[a-z][a-z0-9+.-]*:\/\/|https?:\/\/|ssh:\/\/|git:\/\/|git@[^\s:/]+:)/i;
const GIT_REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const TARBALL = /\.(?:tgz|tar\.gz)$/i;
const NPM_SPEC = /^((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)(?:@([^\s]+))?$/;

function isLocalPath(text: string): boolean {
  return text === '.' || text === '..' || /^\.{1,2}[\\/]/.test(text) || isAbsolute(text) || /^[a-zA-Z]:[\\/]/.test(text) || TARBALL.test(text);
}

function parseGit(text: string): PluginSourceRequest {
  const hash = text.lastIndexOf('#');
  const locator = hash === -1 ? text : text.slice(0, hash);
  const ref = hash === -1 ? undefined : text.slice(hash + 1);
  const url = locator.startsWith('git+') ? locator.slice('git+'.length) : locator;
  if (/\s/.test(url) || url.startsWith('-')) throw new PluginSourceError(`"${text}" is not a git URL`);
  if (ref !== undefined && (!GIT_REF.test(ref) || ref.includes('..'))) throw new PluginSourceError(`"${ref}" is not a git branch, tag or commit`);
  return ref === undefined ? { kind: 'git', url } : { kind: 'git', url, ref };
}

/**
 * Classify a source argument: a git URL (`git+https://...#ref`, `https://...#ref`,
 * `git@host:org/repo.git#ref`, `ssh://...#ref`), a local `.tgz` or `.tar.gz`, a local folder
 * (`./dir`, `/abs/dir`, `file:./dir`) or an npm spec (`name`, `@scope/name@range`).
 */
export function parsePluginSource(text: string, cwd: string): PluginSourceRequest {
  if (text === '' || text.startsWith('-') || text.includes('\0')) throw new PluginSourceError(`"${text}" is not a plugin source`);
  if (GIT_URL.test(text)) return parseGit(text);
  const local = text.startsWith('file:') ? text.slice('file:'.length) : isLocalPath(text) ? text : undefined;
  if (local !== undefined) {
    const path = resolve(cwd, local);
    return TARBALL.test(path) ? { kind: 'tarball', path } : { kind: 'folder', path };
  }
  const npm = NPM_SPEC.exec(text);
  if (npm && isPackageName(npm[1])) return { kind: 'npm', spec: text };
  throw new PluginSourceError(`"${text}" is not a plugin source: use a git URL, a local folder (./dir), a local .tgz file or an npm package name`);
}

/** The request that fetches an installed plugin again from its recorded source (`update`). */
export function requestForSource(source: InstalledPluginSource): PluginSourceRequest {
  switch (source.kind) {
    case 'git': return source.ref === undefined ? { kind: 'git', url: source.url } : { kind: 'git', url: source.url, ref: source.ref };
    case 'folder': return { kind: 'folder', path: source.spec };
    case 'tarball': return { kind: 'tarball', path: source.spec };
    case 'npm': return { kind: 'npm', spec: source.spec };
  }
}

// ---- Staging -----------------------------------------------------------------------------

export interface StageOptions {
  readonly run: CommandRunner;
  readonly env: NodeJS.ProcessEnv;
}

/** A staged package: `root` is `<stage>/package`, the tree that becomes a release. */
export interface StagedSource {
  readonly root: string;
  readonly source: InstalledPluginSource;
}

/**
 * Copy `request` into `<stage>/package` and return it with the source fields to record. `stage`
 * is an existing empty directory. Runs no plugin script, git hook or import.
 */
export async function stagePluginSource(request: PluginSourceRequest, stage: string, options: StageOptions): Promise<StagedSource> {
  const root = join(stage, 'package');
  switch (request.kind) {
    case 'git': return { root, source: await stageGit(request.url, request.ref, root, options) };
    case 'folder': return { root, source: stageFolder(request.path, root, stage) };
    case 'tarball': return { root, source: stageTarball(request.path, root) };
    case 'npm': return { root, source: await stageNpm(request.spec, stage, root, options) };
  }
}

/** Git settings on every git call: no hook, no submodule, no fsmonitor program, no ext transport. */
function safeGitSettings(): Array<readonly [string, string]> {
  return [['core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null'], ['submodule.recurse', 'false'],
    ['core.fsmonitor', 'false'], ['protocol.ext.allow', 'never'], ['advice.detachedHead', 'false']];
}

function safeGitConfig(): string[] {
  return safeGitSettings().flatMap(([key, value]) => ['-c', `${key}=${value}`]);
}

/** `env` without the names `drop` matches. Names compare in upper case: Windows treats them case-insensitively. */
function withoutNames(env: NodeJS.ProcessEnv, drop: (upperName: string) => boolean): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !drop(name.toUpperCase())));
}

function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...withoutNames(env, name => name === 'GIT_TERMINAL_PROMPT'), GIT_TERMINAL_PROMPT: '0' };
}

/**
 * No system or user config and no inherited `GIT_CONFIG*` variable in any letter case, for the git
 * steps that run locally and write the tree: a user's filter driver, hook or line-ending setting
 * never applies there.
 */
function isolatedGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...withoutNames(gitEnv(env), name => name.startsWith('GIT_CONFIG')), GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

/**
 * A shallow fetch of one ref (a branch, a tag, a commit, or HEAD) into a fresh repository with
 * no template, then a detached checkout. Records the resolved commit and removes `.git/`. Only the
 * fetch reads the user's git config, for credentials, proxies and URL rewrites; the steps that
 * write the tree read none.
 */
async function stageGit(url: string, ref: string | undefined, root: string, { run, env }: StageOptions): Promise<InstalledPluginSource> {
  const cwd = dirname(root);
  const local = (...args: string[]) => run('git', [...safeGitConfig(), ...args], { cwd, env: isolatedGitEnv(env) });
  await local('init', '-q', '--template=', root);
  await run('git', [...safeGitConfig(), '-C', root, 'fetch', '-q', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--', url, ref ?? 'HEAD'], { cwd, env: gitEnv(env) });
  await local('-C', root, 'checkout', '-q', '--detach', 'FETCH_HEAD');
  const commit = (await local('-C', root, 'rev-parse', 'HEAD')).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new PluginSourceError(`git resolved ${url} to "${commit}", which is not a commit`);
  rmSync(join(root, '.git'), { recursive: true, force: true });
  return ref === undefined ? { kind: 'git', url, commit } : { kind: 'git', url, ref, commit };
}

/** The folders a folder copy leaves out at the package root: VCS data and dev installs. */
const FOLDER_SKIP = new Set(['.git', 'node_modules']);

function copyRegularTree(from: string, to: string, relativePath: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (relativePath === '' && FOLDER_SKIP.has(name)) continue;
    const child = relativePath === '' ? name : `${relativePath}/${name}`;
    const stat = lstatSync(join(from, name));
    if (stat.isSymbolicLink()) throw new PluginManifestError('tree', `${child} is a symlink; plugin packages hold regular files only`);
    if (stat.isDirectory()) copyRegularTree(join(from, name), join(to, name), child);
    else if (stat.isFile()) copyFileSync(join(from, name), join(to, name), constants.COPYFILE_EXCL);
    else throw new PluginManifestError('tree', `${child} is not a regular file or directory`);
  }
}

function stageFolder(path: string, root: string, stage: string): InstalledPluginSource {
  let spec: string;
  try {
    spec = realpathSync(path);
  } catch {
    throw new PluginSourceError(`${path} does not exist`);
  }
  if (!lstatSync(spec).isDirectory()) throw new PluginSourceError(`${path} is not a folder`);
  const inside = relative(spec, stage);
  if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) throw new PluginSourceError(`${path} contains the Squawk plugin store; choose the plugin folder itself`);
  copyRegularTree(spec, root, '');
  return { kind: 'folder', spec };
}

/** npm's integrity form, `sha512-<base64>`. */
export function tarballIntegrity(bytes: Buffer): string {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

function readTarball(path: string): { spec: string; bytes: Buffer } {
  let spec: string;
  try {
    spec = realpathSync(path);
  } catch {
    throw new PluginSourceError(`${path} does not exist`);
  }
  const stat = lstatSync(spec);
  if (!stat.isFile()) throw new PluginSourceError(`${path} is not a file`);
  if (stat.size > MAX_TARBALL_BYTES) throw new PluginSourceError(`${path} is larger than ${MAX_TARBALL_BYTES} bytes`);
  return { spec, bytes: readFileSync(spec) };
}

function stageTarball(path: string, root: string): InstalledPluginSource {
  const { spec, bytes } = readTarball(path);
  extractPackageTarball(bytes, root);
  return { kind: 'tarball', spec, integrity: tarballIntegrity(bytes) };
}

interface NpmPackResult { filename: string; name: string; integrity?: string }

function parsePackOutput(stdout: string, spec: string): NpmPackResult {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new PluginSourceError(`npm pack ${spec} printed no JSON`);
  }
  const first = Array.isArray(value) ? value[0] as Partial<NpmPackResult> | undefined : undefined;
  if (!first || typeof first.filename !== 'string' || typeof first.name !== 'string' || basename(first.filename) !== first.filename) {
    throw new PluginSourceError(`npm pack ${spec} did not name one tarball`);
  }
  return { filename: first.filename, name: first.name, ...(typeof first.integrity === 'string' ? { integrity: first.integrity } : {}) };
}

/** How to start npm without a shell: on Windows `npm.cmd` needs cmd.exe, so run npm's own CLI with this Node. */
export function npmInvocation(args: readonly string[], platform: NodeJS.Platform = process.platform, execPath = process.execPath): { command: string; args: string[] } {
  if (platform !== 'win32') return { command: 'npm', args: [...args] };
  return { command: execPath, args: [win32.join(win32.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args] };
}

/**
 * npm's `git` setting on every npm call: a path inside our own working folder that never exists,
 * so npm cannot start git. A package or dependency that npm would fetch with git fails instead.
 */
function noGitPath(cwd: string): string {
  return join(cwd, '.squawk-no-git', 'git');
}

/** Run npm; when it failed because it needed git, throw `needsGit()` instead. */
async function runNpm(run: CommandRunner, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, needsGit: () => Error): Promise<{ stdout: string }> {
  const invocation = npmInvocation(args);
  const git = noGitPath(cwd);
  try {
    return await run(invocation.command, invocation.args, { cwd, env: npmEnv(env, git) });
  } catch (error) {
    if (error instanceof Error && error.message.includes(git)) throw needsGit();
    throw error;
  }
}

/** The npm settings Squawk forces. Environment settings win over every npm config file. */
const NPM_SETTINGS = { git: '', ignore_scripts: 'true', update_notifier: 'false', fund: 'false', audit: 'false' } as const;

function npmEnv(env: NodeJS.ProcessEnv, git: string): NodeJS.ProcessEnv {
  const forced = new Set(Object.keys(NPM_SETTINGS).map(key => `npm_config_${key}`));
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !forced.has(name.toLowerCase().replaceAll('-', '_'))));
  const settings = Object.fromEntries(Object.entries({ ...NPM_SETTINGS, git }).map(([key, value]) => [`npm_config_${key}`, value]));
  return { ...kept, GIT_TERMINAL_PROMPT: '0', ...settings };
}

/** `npm pack --ignore-scripts` into `<stage>/pack`, then the safe extractor. Never `npm install <spec>`. */
async function stageNpm(spec: string, stage: string, root: string, { run, env }: StageOptions): Promise<InstalledPluginSource> {
  const packDir = join(stage, 'pack');
  mkdirSync(packDir, { recursive: true });
  const { stdout } = await runNpm(run, ['pack', spec, '--json', '--ignore-scripts', '--pack-destination', packDir], packDir, env,
    () => new PluginSourceError(`npm needed git to fetch ${spec}; Squawk fetches no npm package from git: install it as a git source instead`));
  const packed = parsePackOutput(stdout, spec);
  const { bytes } = readTarball(join(packDir, packed.filename));
  const integrity = tarballIntegrity(bytes);
  if (packed.integrity !== undefined && packed.integrity !== integrity) throw new PluginSourceError(`npm pack ${spec} reported integrity ${packed.integrity}, but the tarball hashes to ${integrity}`);
  extractPackageTarball(bytes, root);
  return { kind: 'npm', spec, resolvedName: packed.name, integrity };
}

/** The declared runtime dependencies that `<root>/node_modules/` does not ship. */
function missingDependencies(root: string, dependencies: Record<string, unknown>): string[] {
  return Object.keys(dependencies).filter(name => !existsSync(join(root, 'node_modules', ...name.split('/'), 'package.json')));
}

const GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'gist.github.com']);

/**
 * Whether npm would fetch `spec` with git: a `git+` or `git://` URL, a `github:`, `gitlab:`,
 * `bitbucket:` or `gist:` shorthand, an `ssh://` or `user@host:path` address, an `owner/repo`
 * GitHub shorthand, a URL ending in `.git`, or a page URL on a known git host.
 */
export function isGitDependencySpec(spec: unknown): boolean {
  if (typeof spec !== 'string') return false;
  const text = spec.trim();
  if (/^(?:git\+|git:\/\/|ssh:\/\/|github:|gitlab:|bitbucket:|gist:)/i.test(text)) return true;
  if (/^[^@\s/:]+@[^\s/:]+:/.test(text)) return true;
  if (/^https?:\/\//i.test(text)) {
    const path = text.split('#')[0]!;
    if (/\.git$/i.test(path)) return true;
    let host: string;
    try {
      host = new URL(path).hostname.toLowerCase();
    } catch {
      return false;
    }
    return GIT_HOSTS.has(host) && !/\.(?:tgz|tar\.gz)$/i.test(path);
  }
  return /^[^.@\s/:~][^\s/:]*\/[^\s/:#]+(?:#\S*)?$/.test(text);
}

/** A runtime dependency npm would fetch with git. Squawk never runs git that a dependency's attributes steer. */
function refuseGitDependencies(dependencies: Record<string, unknown>): void {
  const git = Object.entries(dependencies).filter(([, spec]) => isGitDependencySpec(spec));
  if (git.length === 0) return;
  const named = git.map(([name, spec]) => `${name} (${String(spec)})`).join(', ');
  throw new PluginManifestError('tree', `dependencies lists the git ${git.length === 1 ? 'dependency' : 'dependencies'} ${named}; ship node_modules/ with every dependency instead`);
}

/**
 * A dependency spec for the sibling npm folder: a relative `file:` path is made absolute against
 * the package root, where the file ships. Every other spec is passed as written.
 */
function rootedSpec(root: string, spec: unknown): unknown {
  if (typeof spec !== 'string' || !spec.startsWith('file:')) return spec;
  const path = spec.slice('file:'.length);
  return isAbsolute(path) ? spec : `file:${resolve(root, path)}`;
}

/** A package that ships `node_modules/` without some declared dependencies. Squawk never merges two dependency trees. */
function refusePartialBundle(missing: readonly string[]): never {
  throw new PluginManifestError('tree', `node_modules/ ships some of its dependencies but not ${missing.join(', ')}; ship all of them or none`);
}

/**
 * Install the runtime `dependencies` of a staged package, with scripts off. Squawk never combines
 * a shipped dependency tree with an npm one:
 * - no dependencies: npm never runs;
 * - a shipped `node_modules/` that holds every declared dependency: npm never runs;
 * - a shipped `node_modules/` that misses some: refused;
 * - no shipped `node_modules/` and a git dependency, direct or of a dependency: refused (npm
 *   cannot start git);
 * - no shipped `node_modules/`: npm installs every dependency in a sibling folder that holds only
 *   the package name, version and dependencies (relative `file:` specs made absolute against the
 *   package root, and a local folder copied, never linked), so no file of the plugin (its scripts
 *   or its `.npmrc`) reaches npm; every declared dependency must arrive, and the resulting
 *   `node_modules/` moves into the package whole.
 * Returns whether npm ran.
 */
export async function installRuntimeDependencies(root: string, packageJson: Record<string, unknown>, { run, env }: StageOptions): Promise<boolean> {
  const declared = packageJson.dependencies;
  if (typeof declared !== 'object' || declared === null || Object.keys(declared).length === 0) return false;
  const dependencies = declared as Record<string, unknown>;
  if (existsSync(join(root, 'node_modules'))) {
    const missing = missingDependencies(root, dependencies);
    if (missing.length > 0) refusePartialBundle(missing);
    return false;
  }
  refuseGitDependencies(dependencies);
  const work = join(dirname(root), 'deps');
  mkdirSync(work, { recursive: true });
  const install = Object.fromEntries(Object.entries(dependencies).map(([name, spec]) => [name, rootedSpec(root, spec)]));
  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: packageJson.name, version: packageJson.version, private: true, dependencies: install }));
  await runNpm(run, ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--no-bin-links', '--install-links', '--workspaces=false'], work, env,
    () => new PluginManifestError('tree', 'npm needed git to fetch a dependency of a dependency; Squawk fetches no git dependencies: ship node_modules/ with every dependency instead'));
  const notInstalled = missingDependencies(work, dependencies);
  if (notInstalled.length > 0) throw new PluginSourceError(`npm install finished without ${notInstalled.join(', ')}`);
  renameSync(join(work, 'node_modules'), join(root, 'node_modules'));
  rmSync(work, { recursive: true, force: true });
  return true;
}

/** Tree hygiene of a staged package before any npm run: regular files only, no Squawk copy. */
export function assertStagedTree(root: string): void {
  packageTreeFiles(root);
}

// ---- Tarball extraction ------------------------------------------------------------------

interface TarEntry { readonly path: string; readonly kind: 'file' | 'dir'; readonly data: Buffer; readonly executable: boolean }

const refuseTar = (message: string): never => {
  throw new PluginManifestError('tree', `the tarball ${message}`);
};

function tarText(block: Buffer, start: number, end: number): string {
  const slice = block.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function tarNumber(block: Buffer, start: number, end: number, field: string): number {
  if ((block[start]! & 0x80) !== 0) refuseTar(`uses a binary ${field} field`);
  const text = tarText(block, start, end).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) refuseTar(`has an invalid ${field} field`);
  return parseInt(text, 8);
}

function checksumMatches(block: Buffer): boolean {
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 32 : block[index]!;
  return tarNumber(block, 148, 156, 'checksum') === sum;
}

/** The `path` record of a PAX extended header, if any. */
function paxPath(data: Buffer): string | undefined {
  let offset = 0;
  let path: string | undefined;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = space === -1 ? NaN : Number(data.subarray(offset, space).toString('ascii'));
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > data.length) refuseTar('has an invalid PAX header');
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (record.slice(0, equals) === 'path') path = record.slice(equals + 1);
    offset += length;
  }
  return path;
}

/** A safe relative POSIX path: no absolute path, drive, backslash, NUL, `.` or `..` segment. */
function safeArchivePath(raw: string): string {
  const cleaned = raw.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  const parts = cleaned.split('/');
  if (cleaned === '' || cleaned.includes('\0') || cleaned.includes('\\') || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)
    || parts.some(part => part === '' || part === '.' || part === '..')) {
    refuseTar(`holds the unsafe path ${JSON.stringify(raw)}`);
  }
  return cleaned;
}

const TAR_KIND: Readonly<Record<string, 'file' | 'dir' | 'link' | 'special'>> = {
  '0': 'file', '\0': 'file', '7': 'file', '5': 'dir', '1': 'link', '2': 'link', '3': 'special', '4': 'special', '6': 'special',
};

interface TarHeader { readonly name: string; readonly size: number; readonly type: string; readonly mode: number }

function readHeader(block: Buffer): TarHeader {
  if (!checksumMatches(block)) refuseTar('has a header with a bad checksum');
  const ustar = tarText(block, 257, 263) === 'ustar';
  const prefix = ustar ? tarText(block, 345, 500) : '';
  const name = tarText(block, 0, 100);
  return { name: prefix ? `${prefix}/${name}` : name, size: tarNumber(block, 124, 136, 'size'), type: String.fromCharCode(block[156]!), mode: tarNumber(block, 100, 108, 'mode') };
}

function entryFor(header: TarHeader, path: string, data: Buffer): TarEntry {
  const kind = TAR_KIND[header.type];
  if (kind === 'link') refuseTar(`holds the link ${JSON.stringify(path)}; plugin packages hold regular files only`);
  if (kind !== 'file' && kind !== 'dir') refuseTar(`holds ${JSON.stringify(path)}, which is not a regular file or directory`);
  return { path: safeArchivePath(path), kind: kind as 'file' | 'dir', data, executable: (header.mode & 0o111) !== 0 };
}

/** The archive's own root folder, `./` or `.`, which `tar -C <folder> .` writes first. */
function isArchiveRoot(header: TarHeader, path: string): boolean {
  return TAR_KIND[header.type] === 'dir' && /^(?:\.\/)+\.?$|^\.$/.test(path);
}

/** Parse every entry of an uncompressed tar. Refuses links, devices, FIFOs and unsafe paths. */
export function parseTarEntries(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every(byte => byte === 0)) break;
    const header = readHeader(block);
    const data = tar.subarray(offset + 512, offset + 512 + header.size);
    if (data.length !== header.size) refuseTar('is truncated');
    offset += 512 + Math.ceil(header.size / 512) * 512;
    if (header.type === 'x') longName = paxPath(data) ?? longName;
    else if (header.type === 'L') longName = tarText(data, 0, data.length);
    else if (header.type !== 'g') {
      const path = longName ?? header.name;
      longName = undefined;
      if (isArchiveRoot(header, path)) continue;
      entries.push(entryFor(header, path, data));
      if (entries.length > MAX_TAR_ENTRIES) refuseTar(`holds more than ${MAX_TAR_ENTRIES} entries`);
    }
  }
  return entries;
}

/** npm packs everything under one top folder (`package/`); strip a folder that every entry shares. */
function stripCommonTop(entries: readonly TarEntry[]): TarEntry[] {
  const top = entries[0]?.path.split('/')[0];
  const shared = top !== undefined && entries.every(entry => entry.path === top || entry.path.startsWith(`${top}/`))
    && entries.some(entry => entry.path.startsWith(`${top}/`));
  if (!shared) return [...entries];
  return entries.filter(entry => entry.path !== top).map(entry => ({ ...entry, path: entry.path.slice(top.length + 1) }));
}

/**
 * Extract a `.tgz` (or plain `.tar`) in process into `root`, which must not exist. Every path
 * is checked before it is written, only regular files and directories are created, and a
 * duplicate path is refused, so nothing can land outside `root`.
 */
export function extractPackageTarball(bytes: Buffer, root: string): void {
  let tar: Buffer;
  try {
    tar = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: MAX_UNPACKED_BYTES }) : bytes;
  } catch (error) {
    throw new PluginManifestError('tree', `the tarball does not decompress (${(error as NodeJS.ErrnoException).code ?? 'gzip error'})`);
  }
  const entries = stripCommonTop(parseTarEntries(tar));
  const seen = new Set<string>();
  mkdirSync(root);
  for (const entry of entries) {
    if (seen.has(entry.path)) refuseTar(`holds ${JSON.stringify(entry.path)} twice`);
    seen.add(entry.path);
    const target = join(root, ...entry.path.split('/'));
    try {
      if (entry.kind === 'dir') {
        mkdirSync(target, { recursive: true });
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, entry.data, { flag: 'wx', mode: entry.executable ? 0o755 : 0o644 });
    } catch (error) {
      refuseTar(`cannot place ${JSON.stringify(entry.path)} (${(error as NodeJS.ErrnoException).code ?? 'write error'})`);
    }
  }
}
