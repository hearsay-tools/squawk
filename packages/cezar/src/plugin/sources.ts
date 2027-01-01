import { execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { SessionDescendants } from '../core/session-descendants.ts';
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

export interface CommandOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** An abort stops the program and the processes it started. The run then settles once they have ended. */
  readonly signal?: AbortSignal;
}

/** Runs one program without a shell. Rejects when it exits non-zero. */
export type CommandRunner = (command: string, args: readonly string[], options: CommandOptions) => Promise<{ stdout: string }>;

const COMMAND_TIMEOUT_MS = 10 * 60_000;
const STOP_GRACE_MS = 2_000;
const KILL_WAIT_MS = 1_000;
const STOP_POLL_MS = 50;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
const MAX_TAR_ENTRIES = 100_000;

/**
 * End `child` and its descendants: SIGTERM, then SIGKILL for what outlives the grace. Settles once
 * none of them runs. git leaves its transport helper running when it ends.
 */
async function stopCommand(child: ChildProcess): Promise<void> {
  const descendants = new SessionDescendants(child);
  const running = () => {
    descendants.capture();
    return (child.exitCode === null && child.signalCode === null) || descendants.signal(0).length > 0;
  };
  for (const [signal, waitMs] of [['SIGTERM', STOP_GRACE_MS], ['SIGKILL', KILL_WAIT_MS]] as const) {
    descendants.capture();
    descendants.signal(signal);
    child.kill(signal);
    const deadline = performance.now() + waitMs;
    while (running() && performance.now() < deadline) await delay(STOP_POLL_MS);
  }
}

/** The default runner: `execFile`, never a shell, with a timeout. */
export const runCommand: CommandRunner = (command, args, { cwd, env, signal }) => new Promise((resolvePromise, reject) => {
  signal?.throwIfAborted();
  let stopping = false;
  const stop = () => {
    stopping = true;
    void stopCommand(child).then(() => reject(new PluginSourceError(`${command} ${args[0] ?? ''} was stopped`)), reject);
  };
  const child = execFile(command, [...args], { cwd, env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
    signal?.removeEventListener('abort', stop);
    if (stopping) return;
    if (error) reject(new PluginSourceError(`${command} ${args[0] ?? ''} failed: ${(stderr || error.message).trim()}`));
    else resolvePromise({ stdout });
  });
  signal?.addEventListener('abort', stop, { once: true });
});

// ---- Parsing -----------------------------------------------------------------------------

const GIT_URL = /^(?:git\+[a-z][a-z0-9+.-]*:\/\/|https?:\/\/|ssh:\/\/|git:\/\/|git@[^\s:/]+:)/i;
/** Remote git transports. A local repository is served by a local git process under its own config. */
const REMOTE_GIT_URL = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|git@[^\s:/]+:)/i;
/** A registry version, range or dist-tag: no `:`, `/`, `#` or `@`, so no alias, URL, path or git form. */
const NPM_REGISTRY_SELECTOR = /^[A-Za-z0-9._\-+*^~<>=|]+$/;
const GIT_REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const TARBALL = /\.(?:tgz|tar\.gz)$/i;
const NPM_SPEC = /^((?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*)(?:@([^\s]+))?$/;

function isLocalPath(text: string): boolean {
  return text === '.' || text === '..' || /^\.{1,2}[\\/]/.test(text) || isAbsolute(text) || /^[a-zA-Z]:[\\/]/.test(text);
}

/** An archive name without a path, such as `notes.tgz`. `@scope/notes.tgz` is an npm package name, as in npm. */
function isBareArchive(text: string): boolean {
  return TARBALL.test(text) && !text.includes(':') && !(text.startsWith('@') && isPackageName(text));
}

const GIT_CREDENTIALS_ERROR = 'git plugin source URLs cannot contain a user name or password; configure credentials in git or SSH instead';

/**
 * Refuse credentials in a git URL without echoing the URL or secret. Only the standard SSH login
 * user `git@` (with no password) is accepted on `ssh://` and SCP-style URLs.
 */
function assertSafeGitUrl(url: string): void {
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    const afterScheme = url.slice(schemeMatch[0].length);
    // Check the raw input: a question mark or backslash can hide the @ from a URL parser.
    const authorityEnd = afterScheme.indexOf('/');
    const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
    const at = authority.lastIndexOf('@');
    if (at !== -1 && (scheme !== 'ssh' || authority.slice(0, at) !== 'git')) throw new PluginSourceError(GIT_CREDENTIALS_ERROR);
    return;
  }
  const scp = /^git@([^\s:/]+):/i.exec(url);
  if (scp && scp[1]!.includes('@')) throw new PluginSourceError(GIT_CREDENTIALS_ERROR);
}

function parseGit(text: string): PluginSourceRequest {
  const hash = text.lastIndexOf('#');
  const locator = hash === -1 ? text : text.slice(0, hash);
  const ref = hash === -1 ? undefined : text.slice(hash + 1);
  const url = locator.replace(/^git\+/i, '');
  assertSafeGitUrl(url);
  if (/\s/.test(url) || url.startsWith('-')) throw new PluginSourceError(`"${text}" is not a git URL`);
  if (!REMOTE_GIT_URL.test(url)) {
    throw new PluginSourceError(`"${text}" is not a remote git URL: git sources use https, ssh or git://; install a local repository as a folder (hsq plugins install <path>)`);
  }
  if (ref !== undefined && (!GIT_REF.test(ref) || ref.includes('..'))) throw new PluginSourceError('Invalid git branch, tag or commit');
  return ref === undefined ? { kind: 'git', url } : { kind: 'git', url, ref };
}

/**
 * Classify a source argument: a remote git URL (`git+https://...#ref`, `https://...#ref`,
 * `git@host:org/repo.git#ref`, `ssh://...#ref`), a local folder (`./dir`, `/abs/dir`,
 * `file:./dir`), a local `.tgz` or `.tar.gz` (`./file.tgz`, `/abs/file.tgz`, `file:file.tgz`) or a
 * registry npm spec (`name`, `@scope/name@version`, a range or a dist-tag). A local source starts
 * with a path or `file:`. An archive name without a path, a local git transport and a
 * non-registry npm spec are refused.
 */
export function parsePluginSource(text: string, cwd: string): PluginSourceRequest {
  if (text === '' || text.startsWith('-') || text.includes('\0')) throw new PluginSourceError('Invalid plugin source');
  if (GIT_URL.test(text)) return parseGit(text);
  // File URLs and nested npm locators otherwise echo their input in usage errors.
  if (/:\/\/[^/]*@/.test(text)) throw new PluginSourceError(GIT_CREDENTIALS_ERROR);
  if (/^[^\s/@]*:[^\s/@]*@[^\s/:]+:(?!\/\/)/.test(text)) throw new PluginSourceError(GIT_CREDENTIALS_ERROR);
  if (/^file:\/\//i.test(text)) {
    throw new PluginSourceError(`"${text}" is a file URL: install a local folder or .tgz by its path (hsq plugins install <path>)`);
  }
  const local = text.startsWith('file:') ? text.slice('file:'.length) : isLocalPath(text) ? text : undefined;
  if (local !== undefined) {
    const path = resolve(cwd, local);
    return TARBALL.test(path) ? { kind: 'tarball', path } : { kind: 'folder', path };
  }
  if (isBareArchive(text)) throw new PluginSourceError(`"${text}" has no path: a local archive starts with a path, such as ./${text}`);
  const npm = NPM_SPEC.exec(text);
  if (npm && isPackageName(npm[1])) {
    if (npm[2] !== undefined && !NPM_REGISTRY_SELECTOR.test(npm[2])) {
      throw new PluginSourceError(`"${text}" is not a registry npm spec: npm sources name a package and, optionally, a version, range or tag`);
    }
    return { kind: 'npm', spec: text };
  }
  throw new PluginSourceError('Invalid plugin source: use a remote git URL, a local folder (./dir), a local archive (./file.tgz) or a registry npm package name');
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
  /** The real path of the installed plugins, when `stage` is outside them. A folder source must not contain them. */
  readonly store?: string;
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
    case 'folder': return { root, source: stageFolder(request.path, root, [stage, options.store ?? stage]) };
    case 'tarball': return { root, source: stageTarball(request.path, root) };
    case 'npm': return { root, source: await stageNpm(request.spec, stage, root, options) };
  }
}

/**
 * Git settings on every git call: no hook, no submodule, no fsmonitor program, no ext transport, and
 * no automatic maintenance, which git detaches: it would still change `.git/` after the call ends.
 */
function safeGitSettings(): Array<readonly [string, string]> {
  return [['core.hooksPath', process.platform === 'win32' ? 'NUL' : '/dev/null'], ['submodule.recurse', 'false'],
    ['core.fsmonitor', 'false'], ['protocol.ext.allow', 'never'], ['advice.detachedHead', 'false'],
    ['gc.auto', '0'], ['maintenance.auto', 'false']];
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
 * fetch reads the user's git config, for credentials, proxies and URL rewrites, and it refuses the
 * local file transport; the steps that write the tree read none.
 */
async function stageGit(url: string, ref: string | undefined, root: string, { run, env }: StageOptions): Promise<InstalledPluginSource> {
  assertSafeGitUrl(url);
  const cwd = dirname(root);
  const local = (...args: string[]) => run('git', [...safeGitConfig(), ...args], { cwd, env: isolatedGitEnv(env) });
  await local('init', '-q', '--template=', root);
  await run('git', [...safeGitConfig(), '-c', 'protocol.file.allow=never', '-C', root, 'fetch', '-q', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--', url, ref ?? 'HEAD'], { cwd, env: gitEnv(env) });
  await local('-C', root, 'checkout', '-q', '--detach', 'FETCH_HEAD');
  const commit = (await local('-C', root, 'rev-parse', 'HEAD')).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new PluginSourceError(`git resolved ${url} to "${commit}", which is not a commit`);
  // Not rmSync: when another process deletes an entry first, it stops, reports success and leaves the rest.
  await rm(join(root, '.git'), { recursive: true, force: true });
  return ref === undefined ? { kind: 'git', url, commit } : { kind: 'git', url, ref, commit };
}

/**
 * The folders a folder copy leaves out at the package root: VCS data, and `node_modules/`, a dev
 * install unless the package declares runtime dependencies (then `stageFolder` copies it too).
 */
const FOLDER_SKIP = new Set(['.git', 'node_modules']);

function copyRegularTree(from: string, to: string, relativePath: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (relativePath === '' && FOLDER_SKIP.has(name)) continue;
    copyRegularEntry(from, to, name, relativePath === '' ? name : `${relativePath}/${name}`);
  }
}

/**
 * How to fix a refused link under a `node_modules/.bin/` folder, or '' for any other path. npm
 * writes those links on Linux and macOS. The fix names no npm command: npm in an untrusted package
 * can run its code, through lifecycle scripts or a `git` program its `.npmrc` names.
 */
function binLinkHint(path: string): string {
  return /(?:^|\/)node_modules\/\.bin(?:\/|$)/.test(path)
    ? '; delete every node_modules/.bin/ folder in the plugin, then try again'
    : '';
}

const refuseSymlink = (path: string): never => {
  throw new PluginManifestError('tree', `${path} is a symlink; plugin packages hold regular files only${binLinkHint(path)}`);
};

function copyRegularEntry(from: string, to: string, name: string, child: string): void {
  const stat = lstatSync(join(from, name));
  if (stat.isSymbolicLink()) refuseSymlink(child);
  if (stat.isDirectory()) copyRegularTree(join(from, name), join(to, name), child);
  else if (stat.isFile()) copyFileSync(join(from, name), join(to, name), constants.COPYFILE_EXCL);
  else throw new PluginManifestError('tree', `${child} is not a regular file or directory`);
}

/** Whether the staged package.json declares runtime dependencies. An unreadable one declares none; the manifest check refuses it. */
function declaresDependencies(root: string): boolean {
  try {
    return Object.keys(runtimeDependencies(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>)).length > 0;
  } catch {
    return false;
  }
}

function containsPath(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return !(inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

function stageFolder(path: string, root: string, refused: readonly string[]): InstalledPluginSource {
  let spec: string;
  try {
    spec = realpathSync(path);
  } catch {
    throw new PluginSourceError(`${path} does not exist`);
  }
  if (!lstatSync(spec).isDirectory()) throw new PluginSourceError(`${path} is not a folder`);
  if (refused.some(inner => containsPath(spec, inner))) throw new PluginSourceError(`${path} contains the Squawk plugin store; choose the plugin folder itself`);
  copyRegularTree(spec, root, '');
  if (declaresDependencies(root) && existsSync(join(spec, 'node_modules'))) copyRegularEntry(spec, root, 'node_modules', 'node_modules');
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

/** The runtime `dependencies` a package.json declares; none when the field is missing or no object. */
function runtimeDependencies(packageJson: Record<string, unknown>): Record<string, unknown> {
  const declared = packageJson.dependencies;
  return typeof declared === 'object' && declared !== null ? declared as Record<string, unknown> : {};
}

/** The declared runtime dependencies that `<root>/node_modules/` does not ship. */
function missingDependencies(root: string, dependencies: Record<string, unknown>): string[] {
  return Object.keys(dependencies).filter(name => !existsSync(join(root, 'node_modules', ...name.split('/'), 'package.json')));
}

/**
 * Runtime `dependencies` ship in the package: Squawk never runs `npm install`.
 * - no dependencies: accepted;
 * - a shipped `node_modules/` that holds every declared dependency: accepted;
 * - a shipped `node_modules/` that misses some: refused, naming them;
 * - no shipped `node_modules/`: refused.
 */
export function assertBundledDependencies(root: string, packageJson: Record<string, unknown>): void {
  const dependencies = runtimeDependencies(packageJson);
  if (Object.keys(dependencies).length === 0) return;
  if (!existsSync(join(root, 'node_modules'))) {
    throw new PluginManifestError('tree', `dependencies lists ${Object.keys(dependencies).join(', ')}, but the package ships no node_modules/; runtime dependencies must ship in node_modules/`);
  }
  const missing = missingDependencies(root, dependencies);
  if (missing.length > 0) {
    throw new PluginManifestError('tree', `node_modules/ ships some of its dependencies but not ${missing.join(', ')}; ship every declared dependency`);
  }
}

/** Tree hygiene of a staged package: regular files only, no Squawk copy. */
export function assertStagedTree(root: string): void {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    refuseSymlink(relative(root, join(entry.parentPath, entry.name)).split('\\').join('/'));
  }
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
  if (kind === 'link') refuseTar(`holds the link ${JSON.stringify(path)}; plugin packages hold regular files only${binLinkHint(path)}`);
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
