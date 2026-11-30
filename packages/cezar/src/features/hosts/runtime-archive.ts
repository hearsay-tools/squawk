/**
 * Runtime archive builder and remote unpack/install lifecycle (spec § Architecture 2 step 2,
 * hearsay-tools/squawk#4539).
 *
 * - Builds a self-contained `.tar.gz` containing the Squawk package (`package.json`, `dist/`,
 *   `web/dist/`) and its resolved Node.js production dependency closure across global npm, `npx` /
 *   local npm, and pnpm checkouts.
 * - Fails with `NativeModuleError` when any dependency carries a native module.
 * - Unpacks to a temporary folder beside `<data>/runtime/`, verifies by running the unpacked
 *   package's own `hsq --version`, atomically renames to `<data>/runtime/<version>/`, sweeps
 *   stale temporary folders left by interrupted copies, handles concurrent installs without
 *   clobbering, and prunes old `<data>/runtime/<other>` folders when no server runs from them.
 */
import { execFile as execFileCallback, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { recordedProcessLive, type RecordedProcess } from '../../core/process-stat.ts';
import type { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import { readCockpitLeases, type CockpitLease } from '../../home/leases.ts';
import { ownProcessStartToken } from '../../home/process-identity.ts';
import { HostServerStoreError, readHostServerState } from '../../host-server-store.ts';
import { buildTarGzBuffer, streamTarGz, type TarEntryInput } from './tar-gz.ts';

const execFile = promisify(execFileCallback);

const RUNTIME_DIR_NAME = 'runtime';
const TEMP_DIR_PREFIX = '.runtime-tmp-';
const OWNER_FILE_NAME = 'owner.json';
const STAGED_PKG_DIR_NAME = 'pkg';
const SAFE_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const NATIVE_FILE_PATTERN = /\.(?:node|so|dylib|dll)$/i;
const NATIVE_INSTALL_SCRIPT_PATTERN = /\b(?:node-gyp|node-pre-gyp|prebuild-install|cmake-js)\b/;
const VERIFY_TIMEOUT_MS = 30_000;
const DEFAULT_UNOWNED_TEMP_GRACE_MS = 10 * 60 * 1000;

/** Active in-process temp folders so concurrent in-process installs never sweep each other. */
const activeTempDirs = new Set<string>();

export type RuntimeArchiveErrorCode =
  | 'missing_build'
  | 'missing_dependency'
  | 'invalid_version'
  | 'corrupt_archive'
  | 'verification_failed'
  | 'escaping_link'
  | 'invalid_staged_dir';

export class RuntimeArchiveError extends Error {
  readonly code: RuntimeArchiveErrorCode;

  constructor(code: RuntimeArchiveErrorCode, message: string) {
    super(message);
    this.name = 'RuntimeArchiveError';
    this.code = code;
  }
}

/** Named error thrown when the resolved production dependency closure contains a native module. */
export class NativeModuleError extends Error {
  readonly code = 'native_module' as const;
  readonly packageName: string;
  readonly reason: string;
  readonly filePath?: string | undefined;

  constructor(packageName: string, reason: string, filePath?: string) {
    super(
      filePath
        ? `Refusing to build runtime archive: dependency "${packageName}" contains a native module (${reason}: ${filePath}).`
        : `Refusing to build runtime archive: dependency "${packageName}" contains a native module (${reason}).`,
    );
    this.name = 'NativeModuleError';
    this.packageName = packageName;
    this.reason = reason;
    this.filePath = filePath;
  }
}

export interface ResolvedDependencyPackage {
  archivePath: string;
  sourceDir: string;
  name: string;
  version: string;
}

export interface ProductionClosure {
  packageRoot: string;
  name: string;
  version: string;
  packages: ResolvedDependencyPackage[];
}

interface PackageManifest {
  name?: string;
  version?: string;
  gypfile?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

/** Default root of the running Squawk package (`packages/cezar` or installed package dir). */
export function defaultRunningPackageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

export function hostRuntimesDir(home: Pick<Home, 'data'>): string {
  return join(home.data, RUNTIME_DIR_NAME);
}

export function validateRuntimeVersion(version: string): string {
  const trimmed = version.trim();
  if (!SAFE_VERSION_PATTERN.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new RuntimeArchiveError('invalid_version', `Invalid runtime version ${JSON.stringify(version)}.`);
  }
  return trimmed;
}

export function hostRuntimeVersionDir(home: Pick<Home, 'data'>, version: string): string {
  return join(hostRuntimesDir(home), validateRuntimeVersion(version));
}

function readPackageManifest(pkgDir: string): PackageManifest {
  const manifestPath = join(pkgDir, 'package.json');
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest;
  } catch (error) {
    throw new RuntimeArchiveError(
      'missing_build',
      `Cannot read ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Resolve `depName` the way Node.js walks enclosing `node_modules` directories from `fromDir`. */
function resolvePackageFrom(fromDir: string, depName: string): string | undefined {
  let current = fromDir;
  while (true) {
    const candidate = join(current, 'node_modules', depName, 'package.json');
    if (existsSync(candidate)) {
      return realpathSync(dirname(candidate));
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function scanPackageForNativeModule(pkgDir: string, pkgName: string, manifest: PackageManifest): void {
  if (manifest.gypfile === true) {
    throw new NativeModuleError(pkgName, 'gypfile is true');
  }
  const installScript = manifest.scripts?.install;
  if (typeof installScript === 'string' && NATIVE_INSTALL_SCRIPT_PATTERN.test(installScript)) {
    throw new NativeModuleError(pkgName, `install script invokes native build (${installScript})`);
  }
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (entry.name === 'binding.gyp' || NATIVE_FILE_PATTERN.test(entry.name)) {
        throw new NativeModuleError(pkgName, 'native binary or gyp build file', relative(pkgDir, fullPath));
      }
    }
  };
  visit(pkgDir);
}

/** What `archivePath` resolves `depName` to among already-placed packages in the archive tree. */
function resolveInArchiveTree(
  placed: ReadonlyMap<string, string>,
  archivePath: string,
  depName: string,
): { matchedPath: string; sourceDir: string } | undefined {
  let current = archivePath;
  while (true) {
    const candidate = current ? `${current}/node_modules/${depName}` : `node_modules/${depName}`;
    const existing = placed.get(candidate);
    if (existing !== undefined) return { matchedPath: candidate, sourceDir: existing };
    if (!current) return undefined;
    const idx = current.lastIndexOf('/node_modules/');
    current = idx === -1 ? '' : current.slice(0, idx);
  }
}

function collectDeclaredDeps(manifest: PackageManifest): Array<{ name: string; required: boolean }> {
  const seen = new Map<string, boolean>();
  for (const name of Object.keys(manifest.dependencies ?? {})) seen.set(name, true);
  for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
    if (!seen.has(name)) seen.set(name, false);
  }
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    if (!seen.has(name)) seen.set(name, false);
  }
  return [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, required]) => ({ name, required }));
}

/**
 * Resolve the production dependency closure of `packageRoot` following Node.js resolution.
 * Rejects any native module in the closure with `NativeModuleError`.
 */
export function resolveProductionClosure(packageRoot = defaultRunningPackageRoot()): ProductionClosure {
  const realRoot = realpathSync(packageRoot);
  const rootManifest = readPackageManifest(realRoot);
  const rootName = rootManifest.name ?? '@hearsay-tools/squawk';
  const rootVersion = validateRuntimeVersion(rootManifest.version ?? '');

  const placed = new Map<string, string>();
  const checkedNative = new Set<string>();
  const packages: ResolvedDependencyPackage[] = [];
  const queue: Array<{ sourceDir: string; archivePath: string; manifest: PackageManifest }> = [
    { sourceDir: realRoot, archivePath: '', manifest: rootManifest },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const dep of collectDeclaredDeps(current.manifest)) {
      const resolvedDir = resolvePackageFrom(current.sourceDir, dep.name);
      if (!resolvedDir) {
        if (dep.required) {
          throw new RuntimeArchiveError(
            'missing_dependency',
            `Cannot resolve required dependency "${dep.name}" from ${current.manifest.name ?? current.sourceDir}`,
          );
        }
        continue;
      }

      const depManifest = readPackageManifest(resolvedDir);
      if (!checkedNative.has(resolvedDir)) {
        checkedNative.add(resolvedDir);
        scanPackageForNativeModule(resolvedDir, depManifest.name ?? dep.name, depManifest);
      }

      const existing = resolveInArchiveTree(placed, current.archivePath, dep.name);
      if (existing?.sourceDir === resolvedDir) continue;

      const topLevel = `node_modules/${dep.name}`;
      const targetArchivePath = !placed.has(topLevel) && existing === undefined
        ? topLevel
        : current.archivePath
          ? `${current.archivePath}/node_modules/${dep.name}`
          : topLevel;

      placed.set(targetArchivePath, resolvedDir);
      packages.push({
        archivePath: targetArchivePath,
        sourceDir: resolvedDir,
        name: depManifest.name ?? dep.name,
        version: depManifest.version ?? '0.0.0',
      });
      queue.push({ sourceDir: resolvedDir, archivePath: targetArchivePath, manifest: depManifest });
    }
  }

  return { packageRoot: realRoot, name: rootName, version: rootVersion, packages };
}

function collectDirectoryEntries(
  sourceRoot: string,
  archivePrefix: string,
  entries: TarEntryInput[],
  options: { skipNodeModules: boolean; skipRootFiles?: ReadonlySet<string> },
): void {
  const realBase = realpathSync(sourceRoot);
  const visitedDirs = new Set<string>([realBase]);

  const walk = (dir: string, relPrefix: string): void => {
    const items = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      if (options.skipNodeModules && item.name === 'node_modules') continue;
      if (relPrefix === '' && options.skipRootFiles?.has(item.name)) continue;
      const fullPath = join(dir, item.name);
      const archiveName = relPrefix ? `${archivePrefix}/${relPrefix}/${item.name}` : `${archivePrefix}/${item.name}`;
      const lstat = lstatSync(fullPath);
      const targetPath = lstat.isSymbolicLink() ? realpathSync(fullPath) : fullPath;
      if (lstat.isSymbolicLink() && !insideRoot(realBase, targetPath)) {
        throw new RuntimeArchiveError(
          'escaping_link',
          `Refusing symlink outside package root while archiving: ${fullPath} -> ${targetPath}`,
        );
      }
      const stat = lstat.isSymbolicLink() ? statSync(targetPath) : lstat;
      if (stat.isDirectory()) {
        const realDir = realpathSync(targetPath);
        if (visitedDirs.has(realDir)) continue;
        visitedDirs.add(realDir);
        entries.push({ name: archiveName, kind: 'dir', mode: 0o755, mtimeSeconds: Math.floor(stat.mtimeMs / 1000) });
        walk(targetPath, relPrefix ? `${relPrefix}/${item.name}` : item.name);
      } else if (stat.isFile()) {
        entries.push({
          name: archiveName,
          kind: 'file',
          mode: stat.mode & 0o100 ? 0o755 : 0o644,
          content: readFileSync(targetPath),
          mtimeSeconds: Math.floor(stat.mtimeMs / 1000),
        });
      }
    }
  };

  entries.push({ name: archivePrefix, kind: 'dir', mode: 0o755 });
  walk(sourceRoot, '');
}

function collectRuntimeArchiveEntries(packageRoot: string): { closure: ProductionClosure; entries: TarEntryInput[] } {
  const closure = resolveProductionClosure(packageRoot);
  const distDir = join(closure.packageRoot, 'dist');
  const webDistDir = join(closure.packageRoot, 'web', 'dist');
  const hsqEntry = join(distDir, 'hsq.js');
  const webIndex = join(webDistDir, 'index.html');

  if (!existsSync(hsqEntry) || !existsSync(webIndex)) {
    throw new RuntimeArchiveError(
      'missing_build',
      `Runtime build artifacts are missing under ${closure.packageRoot} (expected dist/hsq.js and web/dist/index.html; run npm run build first).`,
    );
  }

  const entries: TarEntryInput[] = [];
  const pkgJsonPath = join(closure.packageRoot, 'package.json');
  const pkgStat = statSync(pkgJsonPath);
  entries.push({
    name: 'package.json',
    kind: 'file',
    mode: 0o644,
    content: readFileSync(pkgJsonPath),
    mtimeSeconds: Math.floor(pkgStat.mtimeMs / 1000),
  });

  collectDirectoryEntries(distDir, 'dist', entries, { skipNodeModules: true });
  entries.push({ name: 'web', kind: 'dir', mode: 0o755 });
  collectDirectoryEntries(webDistDir, 'web/dist', entries, { skipNodeModules: true });

  for (const dep of closure.packages) {
    collectDirectoryEntries(dep.sourceDir, dep.archivePath, entries, { skipNodeModules: true });
  }

  return { closure, entries };
}

export interface BuildRuntimeArchiveOptions {
  packageRoot?: string | undefined;
  outputPath?: string | undefined;
}

export interface BuiltRuntimeArchive {
  version: string;
  packageCount: number;
  entryCount: number;
  buffer?: Buffer | undefined;
  outputPath?: string | undefined;
}

/** Build the runtime `.tar.gz` archive (writing atomically to `outputPath` or returning a `Buffer`). */
export async function buildRuntimeArchive(options: BuildRuntimeArchiveOptions = {}): Promise<BuiltRuntimeArchive> {
  const { closure, entries } = collectRuntimeArchiveEntries(options.packageRoot ?? defaultRunningPackageRoot());
  if (options.outputPath) {
    mkdirSync(dirname(options.outputPath), { recursive: true });
    const stagePath = `${options.outputPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      const out = createWriteStream(stagePath, { mode: 0o600 });
      await streamTarGz(out, entries);
      renameSync(stagePath, options.outputPath);
    } finally {
      rmSync(stagePath, { force: true });
    }
    return {
      version: closure.version,
      packageCount: closure.packages.length,
      entryCount: entries.length,
      outputPath: options.outputPath,
    };
  }

  const buffer = await buildTarGzBuffer(entries);
  return {
    version: closure.version,
    packageCount: closure.packages.length,
    entryCount: entries.length,
    buffer,
  };
}

/** Stream the runtime `.tar.gz` archive directly to a `Writable` (such as an SSH child's stdin). */
export async function streamRuntimeArchive(
  destination: Writable,
  options: { packageRoot?: string | undefined } = {},
): Promise<{ version: string; packageCount: number; entryCount: number }> {
  const { closure, entries } = collectRuntimeArchiveEntries(options.packageRoot ?? defaultRunningPackageRoot());
  await streamTarGz(destination, entries);
  return { version: closure.version, packageCount: closure.packages.length, entryCount: entries.length };
}

export interface RuntimeInstallDeps {
  isProcessLive?: ((entry: RecordedProcess) => boolean) | undefined;
  readProcessCommand?: ((pid: number) => string | undefined) | undefined;
  listProcessCommands?: (() => string[] | undefined) | undefined;
  verifyRuntime?: ((pkgDir: string, expectedVersion: string) => Promise<void>) | undefined;
  readLeases?: ((home: Home) => CockpitLease[]) | undefined;
  nowMs?: (() => number) | undefined;
  unownedTempGraceMs?: number | undefined;
}

function writeTempOwnerAtomically(tempDir: string): void {
  const startToken = ownProcessStartToken();
  const payload = JSON.stringify({ pid: process.pid, ...(startToken !== undefined ? { startToken } : {}) });
  const stageFile = join(tempDir, `.${OWNER_FILE_NAME}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(stageFile, payload, { mode: 0o600 });
    renameSync(stageFile, join(tempDir, OWNER_FILE_NAME));
  } finally {
    rmSync(stageFile, { force: true });
  }
}

function latestTempMtimeMs(fullPath: string, rootMtimeMs: number): number {
  try {
    const pkgStat = lstatSync(join(fullPath, STAGED_PKG_DIR_NAME));
    return Math.max(rootMtimeMs, pkgStat.mtimeMs);
  } catch {
    return rootMtimeMs;
  }
}

function readTempOwner(tempDir: string): RecordedProcess | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(tempDir, OWNER_FILE_NAME), 'utf8')) as {
      pid?: unknown;
      startToken?: unknown;
    };
    if (typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      return {
        pid: parsed.pid,
        ...(typeof parsed.startToken === 'string' && parsed.startToken.length > 0
          ? { startToken: parsed.startToken }
          : {}),
      };
    }
  } catch {
    // missing or unreadable owner file
  }
  return undefined;
}

/**
 * Remove stale `.runtime-tmp-*` folders beside `<data>/runtime/`:
 * - Folders with an `owner.json` whose recorded process is dead are swept immediately.
 * - Folders without `owner.json` (creation window or external shell `tar` staging) are kept until
 *   older than `unownedTempGraceMs` so concurrent cross-process installs cannot delete each other.
 */
export function sweepStaleRuntimeTempDirs(
  home: Pick<Home, 'data'>,
  deps: Pick<RuntimeInstallDeps, 'isProcessLive' | 'nowMs' | 'unownedTempGraceMs'> = {},
): string[] {
  if (!existsSync(home.data)) return [];
  const dataRoot = realpathSync(home.data);
  const checkLive = deps.isProcessLive ?? recordedProcessLive;
  const nowMs = deps.nowMs ?? Date.now;
  const graceMs = deps.unownedTempGraceMs ?? DEFAULT_UNOWNED_TEMP_GRACE_MS;
  const removed: string[] = [];
  for (const name of readdirSync(dataRoot)) {
    if (!name.startsWith(TEMP_DIR_PREFIX)) continue;
    const fullPath = join(dataRoot, name);
    if (activeTempDirs.has(fullPath)) continue;
    let lstat;
    try {
      lstat = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (lstat.isSymbolicLink()) continue;
    const owner = readTempOwner(fullPath);
    if (owner) {
      if (checkLive(owner)) continue;
    } else if (nowMs() - latestTempMtimeMs(fullPath, lstat.mtimeMs) < graceMs) {
      continue;
    }
    rmSync(fullPath, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

function cleanVerifyEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const filtered = Object.fromEntries(
    Object.entries(env).filter(([key]) =>
      !['VITEST', 'NODE_TEST_CONTEXT', 'JEST_WORKER_ID', 'NODE_OPTIONS', 'NODE_PATH'].includes(key)
      && !key.startsWith('STRYKER_'),
    ),
  );
  return { ...filtered, NODE_OPTIONS: '', NODE_PATH: '' };
}

/** Check an unpacked runtime by running its own `hsq --version` and comparing stdout to `expectedVersion`. */
export async function verifyStagedRuntime(pkgDir: string, expectedVersion: string): Promise<void> {
  const entry = join(pkgDir, 'dist', 'hsq.js');
  if (!existsSync(entry)) {
    throw new RuntimeArchiveError('verification_failed', `Unpacked runtime is missing ${entry}.`);
  }
  try {
    const result = await execFile(process.execPath, [entry, '--version'], {
      cwd: pkgDir,
      env: cleanVerifyEnv(),
      timeout: VERIFY_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    const actual = result.stdout.trim();
    if (actual !== expectedVersion) {
      throw new RuntimeArchiveError(
        'verification_failed',
        `Unpacked runtime reported version "${actual}", expected "${expectedVersion}".`,
      );
    }
  } catch (error) {
    if (error instanceof RuntimeArchiveError) throw error;
    const err = error as { stderr?: string; message?: string };
    const detail = err.stderr?.trim() || err.message || String(error);
    throw new RuntimeArchiveError('verification_failed', `Unpacked runtime failed hsq --version check: ${detail}`);
  }
}

function defaultReadProcessCommand(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim() || undefined;
    } catch {
      return undefined;
    }
  }
  if (process.platform === 'darwin') {
    const ps = spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', timeout: 2_000 });
    return ps.status === 0 ? ps.stdout.trim() || undefined : undefined;
  }
  return undefined;
}

function defaultListOwnProcessCommands(): string[] | undefined {
  if (process.platform === 'linux') {
    try {
      const commands: string[] = [];
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const cmd = readFileSync(`/proc/${entry}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
          if (cmd) commands.push(cmd);
        } catch {
          // process exited or belongs to another user
        }
      }
      return commands;
    } catch {
      return undefined;
    }
  }
  if (process.platform === 'darwin') {
    const uid = process.getuid?.();
    const args = uid !== undefined ? ['-u', String(uid), '-o', 'args='] : ['-o', 'args='];
    const ps = spawnSync('ps', args, { encoding: 'utf8', timeout: 2_000 });
    if (ps.status !== 0) return undefined;
    return ps.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  }
  return undefined;
}

function tryReadLeasesForPrune(
  home: Home,
  readLeases?: (home: Home) => CockpitLease[],
): CockpitLease[] | undefined {
  try {
    if (readLeases) return readLeases(home);
    if (!readInstallMarker(home.root)) return [];
    return readCockpitLeases(home);
  } catch {
    return undefined;
  }
}

function markReferencedRuntimes(
  runtimesRoot: string,
  resolvedRuntimesRoot: string,
  candidates: readonly string[],
  commands: readonly string[],
  inUse: Set<string>,
): void {
  for (const cmd of commands) {
    for (const candidate of candidates) {
      const candidatePath = join(runtimesRoot, candidate);
      const realCandidatePath = join(resolvedRuntimesRoot, candidate);
      if (cmd.includes(candidatePath) || cmd.includes(realCandidatePath)) {
        inUse.add(candidate);
      }
    }
  }
}

/**
 * Remove old `<data>/runtime/<version>/` folders when no server runs from them.
 * Fails safe: keeps any version held by a live start claim, a live cockpit lease, or any running
 * process of the user whose command line references it (protecting servers spawned from an old
 * runtime before they commit their claim); skips pruning if `host-server.db`, leases, or process
 * commands cannot be read.
 */
export function pruneOldRuntimes(
  home: Home,
  keepVersion: string,
  deps: Pick<RuntimeInstallDeps, 'isProcessLive' | 'readProcessCommand' | 'listProcessCommands' | 'readLeases'> = {},
): string[] {
  const runtimesRoot = hostRuntimesDir(home);
  if (!existsSync(runtimesRoot)) return [];
  const keep = validateRuntimeVersion(keepVersion);

  const inUse = new Set<string>([keep]);
  try {
    const storeState = readHostServerState(home, undefined, { isProcessLive: deps.isProcessLive });
    if (storeState.claimLive && storeState.claim) {
      inUse.add(storeState.claim.version);
    }
  } catch (error) {
    if (error instanceof HostServerStoreError) return [];
    throw error;
  }

  const leases = tryReadLeasesForPrune(home, deps.readLeases);
  if (leases === undefined) return [];
  const listCommands = deps.listProcessCommands ?? defaultListOwnProcessCommands;
  const ownCommands = listCommands();
  if (ownCommands === undefined) return [];

  const candidates = readdirSync(runtimesRoot);
  const resolvedRuntimesRoot = existsSync(runtimesRoot) ? realpathSync(runtimesRoot) : resolve(runtimesRoot);
  markReferencedRuntimes(runtimesRoot, resolvedRuntimesRoot, candidates, ownCommands, inUse);

  const readCmd = deps.readProcessCommand ?? defaultReadProcessCommand;
  for (const lease of leases) {
    const cmd = readCmd(lease.pid);
    if (cmd === undefined) return [];
    markReferencedRuntimes(runtimesRoot, resolvedRuntimesRoot, candidates, [cmd], inUse);
  }

  const pruned: string[] = [];
  for (const name of candidates) {
    if (inUse.has(name)) continue;
    rmSync(join(runtimesRoot, name), { recursive: true, force: true });
    pruned.push(name);
  }
  return pruned.sort();
}

export interface InstallRuntimeResult {
  version: string;
  runtimeDir: string;
  alreadyInstalled: boolean;
  prunedVersions: string[];
}

function renameIntoRuntimeDir(pkgDir: string, targetDir: string): boolean {
  mkdirSync(dirname(targetDir), { recursive: true, mode: 0o700 });
  try {
    renameSync(pkgDir, targetDir);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if ((code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EISDIR' || code === 'EPERM') && existsSync(targetDir)) {
      return true;
    }
    throw error;
  }
}

function validateStagedTempDir(home: Pick<Home, 'data'>, stagedDir: string): string {
  if (!existsSync(home.data) || !existsSync(stagedDir)) {
    throw new RuntimeArchiveError('invalid_staged_dir', `Staged runtime directory ${stagedDir} does not exist under ${home.data}.`);
  }
  const lstat = lstatSync(stagedDir);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new RuntimeArchiveError('invalid_staged_dir', `Staged runtime path ${stagedDir} must be a non-symlink directory.`);
  }
  const realDataRoot = realpathSync(home.data);
  const realStagedRoot = realpathSync(stagedDir);
  if (dirname(realStagedRoot) !== realDataRoot || !basename(realStagedRoot).startsWith(TEMP_DIR_PREFIX)) {
    throw new RuntimeArchiveError(
      'invalid_staged_dir',
      `Staged runtime directory ${realStagedRoot} must be a direct ${TEMP_DIR_PREFIX}* folder under ${realDataRoot}.`,
    );
  }
  return realStagedRoot;
}

function resolveStagedPkgDir(stagedRoot: string): string {
  const candidate = join(stagedRoot, STAGED_PKG_DIR_NAME);
  let pkgStat;
  try {
    pkgStat = lstatSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return stagedRoot;
    throw error;
  }
  if (pkgStat.isSymbolicLink() || !pkgStat.isDirectory()) {
    throw new RuntimeArchiveError(
      'invalid_staged_dir',
      `Staged package path ${candidate} must be a non-symlink directory.`,
    );
  }
  const realPkg = realpathSync(candidate);
  if (!insideRoot(stagedRoot, realPkg)) {
    throw new RuntimeArchiveError('invalid_staged_dir', `Staged package directory ${candidate} escapes ${stagedRoot}.`);
  }
  return realPkg;
}

/**
 * Verify a staged runtime folder beside `<data>/runtime/`, atomically rename it to
 * `<data>/runtime/<version>/`, clean up the temporary folder, sweep stale temp folders, and prune
 * unused old runtime versions.
 */
export async function finalizeStagedRuntime(input: {
  home: Home;
  stagedDir: string;
  version: string;
  deps?: RuntimeInstallDeps | undefined;
}): Promise<InstallRuntimeResult> {
  const version = validateRuntimeVersion(input.version);
  const deps = input.deps ?? {};
  const stagedRoot = validateStagedTempDir(input.home, input.stagedDir);
  const pkgDir = resolveStagedPkgDir(stagedRoot);

  activeTempDirs.add(stagedRoot);
  try {
    // Always refresh owner.json to this process so retrying a previously dead install reclaims
    // ownership before verification and another process's sweep cannot delete the staged folder.
    writeTempOwnerAtomically(stagedRoot);
    sweepStaleRuntimeTempDirs(input.home, deps);
    const verify = deps.verifyRuntime ?? verifyStagedRuntime;
    await verify(pkgDir, version);
    const targetDir = hostRuntimeVersionDir(input.home, version);
    const alreadyInstalled = renameIntoRuntimeDir(pkgDir, targetDir);
    const prunedVersions = pruneOldRuntimes(input.home, version, deps);
    return { version, runtimeDir: targetDir, alreadyInstalled, prunedVersions };
  } finally {
    activeTempDirs.delete(stagedRoot);
    rmSync(stagedRoot, { recursive: true, force: true });
  }
}
