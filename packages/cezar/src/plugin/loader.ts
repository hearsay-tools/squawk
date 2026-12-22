import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PluginHealthEntry, PluginsHealth } from '@open-mercato/cezar-contract';
import type { Home } from '../home/home.ts';
import { withHomeLock } from '../home/write-lock.ts';
import { markBundledCapability } from '../core/capability-registry.ts';
import { runPluginSetup, type PluginContributions, type PluginSetupOwner, type SquawkPlugin } from './api.ts';
import { bundledFeatureFolders, bundledFeaturesDir } from './bundled-features.ts';
import { bundledRunnerFolders, bundledRunnersDir } from './bundled-runners.ts';
import { readSquawkEngine } from './manifest.ts';
import { installPluginResolveHook } from './resolve-hook.ts';
import { satisfiesRange } from './semver.ts';
import {
  acquirePluginLease,
  hasTrustRecord,
  installedReleasePath,
  pluginLeasesDir,
  pluginTreeDigest,
  pruneStalePluginLeases,
  readPluginsManifest,
  type InstalledPluginEntry,
  type PluginLease,
  type PluginsManifestRead,
} from './trust-store.ts';

/**
 * The plugin loader (spec 2026-11-24-plugin-loader-and-runner-kit § 4). A plugin is one folder
 * whose `index.mjs` or `index.js` default-exports a setup function. The loader runs each folder's
 * setup through `runPluginSetup`, so a plugin that throws or collides commits nothing. A broken
 * host plugin is skipped with one stderr warning and never stops boot. The bundled runners
 * (`runners/<id>/index.ts`) load through the same setup first; a bundled runner that fails stops
 * boot, because it is a defect of Squawk itself.
 */

/**
 * `bundled` ships inside Squawk; `installed` is a package recorded in `<config>/plugins.json`
 * and stored under `<data>/plugins/`; `host` comes from `<config>/plugins/`.
 */
export type PluginSource = 'bundled' | 'installed' | 'host';

export interface LoadedPlugin {
  readonly name: string;
  readonly source: PluginSource;
  readonly path: string;
  /** An installed plugin's package version. */
  readonly version?: string;
  readonly contributions: PluginContributions;
}

/**
 * Why a plugin was skipped. Health sends only this; the message can carry any text. The last
 * four are the installed-plugin gates that run before `import()` (ADR 0087 § 2).
 */
export type PluginFailureReason =
  | 'missing-entry' | 'no-setup' | 'import' | 'setup'
  | 'not-trusted' | 'trust-mismatch' | 'trust-corrupt' | 'version-mismatch';

export interface FailedPlugin {
  readonly name: string;
  readonly source: PluginSource;
  readonly path: string;
  /** An installed plugin's package version, when its plugins.json entry parsed. */
  readonly version?: string;
  readonly reason: PluginFailureReason;
  /** The full message, for the operator: stderr and `hsq plugins`. Never sent on health. */
  readonly error: string;
}

class PluginLoadFailure extends Error {
  constructor(readonly reason: PluginFailureReason, message: string) {
    super(message);
  }
}

/** What this process loaded. `folders` lists every folder the loader read, in load order. */
export interface PluginLoadReport {
  readonly folders: readonly string[];
  readonly loaded: readonly LoadedPlugin[];
  readonly failed: readonly FailedPlugin[];
}

const EMPTY_REPORT: PluginLoadReport = Object.freeze({ folders: [], loaded: [], failed: [] });
let report: PluginLoadReport = EMPTY_REPORT;

/** The plugins this process loaded and skipped. `hsq plugins` and `GET /api/v1/health` read it. */
export function pluginLoadReport(): PluginLoadReport {
  return report;
}

/** The entry files the loader tries in each plugin folder, in order. */
export const PLUGIN_ENTRY_FILES = ['index.mjs', 'index.js'] as const;

export interface LoadPluginFolderOptions {
  /** The folder whose child folders are plugins. A missing folder loads nothing. */
  dir: string;
  source: PluginSource;
  /** Receives one line per skipped plugin. Default: stderr. */
  warn?: (line: string) => void;
}

/** Locale-independent code-point order, so every host loads plugins in the same order. */
function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isDirectoryEntry(dir: string, entry: Dirent): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(dir, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A thrown value as text. A value with no string conversion still gives a line. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return 'a thrown value with no string form';
  }
}

/** Child folder names in load order; a missing folder is an empty list. */
function pluginFolders(dir: string, warn: (line: string) => void): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(`[hsq] plugin folder ${dir} unreadable: ${errorText(error)}`);
    return [];
  }
  return entries.filter(entry => isDirectoryEntry(dir, entry)).map(entry => entry.name).sort(byCodePoint);
}

/** Import one plugin folder's entry and run its setup. Throws the reason the plugin is skipped. */
async function loadOne(path: string, pluginName: string): Promise<PluginContributions> {
  const entry = PLUGIN_ENTRY_FILES.map(file => join(path, file)).find(isFile);
  if (!entry) throw new PluginLoadFailure('missing-entry', `missing ${PLUGIN_ENTRY_FILES.join(' or ')}`);
  return loadEntry(path, entry, { pluginName });
}

/** Import `entry`, the entry file of the plugin folder `path`, and run its setup. */
async function loadEntry(path: string, entry: string, owner: PluginSetupOwner = {}): Promise<PluginContributions> {
  const entryModule = await import(pathToFileURL(entry).href).catch((error: unknown) => {
    throw new PluginLoadFailure('import', errorText(error));
  }) as { default?: unknown };
  if (typeof entryModule.default !== 'function') throw new PluginLoadFailure('no-setup', `${entry.slice(path.length + 1)} has no default-exported setup function`);
  return runPluginSetup(entryModule.default as SquawkPlugin, owner).catch((error: unknown) => {
    throw new PluginLoadFailure('setup', errorText(error));
  });
}

function writeStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * Load every plugin folder under `dir` in code-point order of folder name and add the outcome to
 * the process report. Installs the `@hearsay-tools/squawk/plugin` resolve hook first.
 */
export async function loadPluginFolder({ dir, source, warn = writeStderr }: LoadPluginFolderOptions): Promise<PluginLoadReport> {
  const names = pluginFolders(dir, warn);
  const loaded: LoadedPlugin[] = [];
  const failed: FailedPlugin[] = [];
  if (names.length > 0) installPluginResolveHook();
  for (const name of names) {
    const path = join(dir, name);
    try {
      // A bundled or installed plugin loaded first keeps its id; the folder is skipped unread.
      const holder = report.loaded.find(plugin => plugin.name === name);
      if (holder) throw new PluginLoadFailure('setup', `the ${holder.source} plugin "${name}" is already loaded with this name`);
      const failedInstalled = report.failed.find(plugin => plugin.source === 'installed' && plugin.reason !== 'trust-corrupt' && plugin.name === name);
      if (failedInstalled) throw new PluginLoadFailure('setup', `the installed plugin "${name}" already reserves this name (${failedInstalled.reason})`);
      loaded.push(Object.freeze({ name, source, path, contributions: await loadOne(path, name) }));
    } catch (error) {
      const reason = error instanceof PluginLoadFailure ? error.reason : 'setup';
      const failure = Object.freeze({ name, source, path, reason, error: errorText(error) });
      failed.push(failure);
      warn(`[hsq] plugin "${name}" skipped: ${failure.error}`);
    }
  }
  return addToReport(dir, loaded, failed);
}

function addToReport(dir: string, loaded: readonly LoadedPlugin[], failed: readonly FailedPlugin[]): PluginLoadReport {
  for (const plugin of loaded) {
    if (plugin.source !== 'bundled') continue;
    for (const name of plugin.contributions.capabilities) markBundledCapability(name);
  }
  report = Object.freeze({
    folders: Object.freeze([...report.folders, dir]),
    loaded: Object.freeze([...report.loaded, ...loaded]),
    failed: Object.freeze([...report.failed, ...failed]),
  });
  return report;
}

export interface LoadBundledRunnersOptions {
  /**
   * Allow `dir` to hold no bundled runner. Test-only: `bootRuntime({ bundledRunnersDir })` sets
   * this when overriding the bundled folder so tests and live-run wrappers can boot with host
   * plugins only. Default boot keeps this false so an empty bundle fails closed.
   */
  allowEmpty?: boolean;
}

async function loadBundledEntries(
  kind: 'runner' | 'feature',
  dir: string,
  folders: ReadonlyArray<{ readonly id: string; readonly path: string; readonly entry: string }>,
): Promise<PluginLoadReport> {
  installPluginResolveHook();
  const loaded: LoadedPlugin[] = [];
  for (const { id, path, entry } of folders) {
    try {
      loaded.push(Object.freeze({
        name: id,
        source: 'bundled' as const,
        path,
        contributions: await loadEntry(path, entry, {
          pluginName: id,
          ...(kind === 'feature' ? { bundledFeature: id } : {}),
        }),
      }));
    } catch (error) {
      throw new Error(`Bundled ${kind} "${id}" failed to load: ${errorText(error)}`, { cause: error });
    }
  }
  return addToReport(dir, loaded, []);
}

/**
 * Load the bundled runners under `dir` (default: the `runners/` folder of this Squawk copy) in
 * display order, each through `runPluginSetup` like a host plugin, and add them to the report as
 * `bundled`. A folder with no bundled runner (unless `allowEmpty` is set), or a bundled runner
 * that fails to import or to register, throws: Squawk shipped it, so the cockpit would miss a
 * runner it promises, and boot stops instead of hiding the defect.
 */
export async function loadBundledRunners(
  dir: string = bundledRunnersDir(),
  { allowEmpty = false }: LoadBundledRunnersOptions = {},
): Promise<PluginLoadReport> {
  const folders = bundledRunnerFolders(dir);
  // Squawk always ships its runners: none found means a broken build, never an empty cockpit.
  if (folders.length === 0 && !allowEmpty) {
    throw new Error(`No bundled runner was found in ${dir}: Squawk ships runners/<id>/index.js for each runner; rebuild it.`);
  }
  return loadBundledEntries('runner', dir, folders);
}

/**
 * Load shipped features after runners. A broken shipped feature stops boot. An omitted `dir`
 * stays `undefined` for `bundledFeatureFolders`, so its default discovery decides which
 * folders a source checkout scans; an explicit `dir` scans only that folder.
 */
export async function loadBundledFeatures(dir?: string): Promise<PluginLoadReport> {
  const folders = bundledFeatureFolders(dir);
  // Do not advertise absent or unused feature folders in `hsq plugins`.
  if (folders.length === 0) return report;
  return loadBundledEntries('feature', dir ?? bundledFeaturesDir(), folders);
}

/** The version of the running Squawk package, from its `package.json`; `0.0.0` when unreadable. */
export function runningSquawkVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export interface LoadManagedPluginsOptions {
  /** The home whose `<config>/plugins.json` lists the installed plugins under `<data>/plugins/`. */
  home: Home;
  /** The version `engines.squawk` must match. Default: the running package's version. */
  squawkVersion?: string;
  /** Receives one line per skipped plugin, and one line for a corrupt plugins.json. Default: stderr. */
  warn?: (line: string) => void;
}

/**
 * Refuse an `engines.squawk` value that does not admit `current`. The message names the declared
 * range (or the invalid value) and the running version; the caller's line names the plugin.
 */
function assertEngineAdmits(declared: { ok: true; range: string } | { ok: false; declared: string }, current: string): void {
  if (!declared.ok) {
    throw new PluginLoadFailure('version-mismatch', `declares engines.squawk ${declared.declared}, which is not a valid range; this host runs Squawk ${current}`);
  }
  if (!satisfiesRange(current, declared.range)) {
    throw new PluginLoadFailure('version-mismatch', `requires Squawk ${declared.range}, but this host runs Squawk ${current}`);
  }
}

function readPackageJson(root: string): unknown {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The gates an installed plugin passes before `import()` (spec 2026-12-21-installable-plugins
 * § 3): a trust record, the recorded `engines.squawk`, the SHA-256 tree digest of its release
 * directory, then the `engines.squawk` of the verified on-disk `package.json`. Reading the
 * on-disk range after the digest means it reads only trusted bytes. Throws the skip reason.
 */
function checkInstalledPlugin(entry: InstalledPluginEntry, releasePath: string, squawkVersion: string): string {
  if (!hasTrustRecord(entry)) {
    throw new PluginLoadFailure('not-trusted', 'plugins.json holds no trust record for it (trustedAt and digest); install it again with `hsq plugins install`');
  }
  assertEngineAdmits(readSquawkEngine({ engines: { squawk: entry.squawkEngine } }), squawkVersion);
  let digest: string;
  try {
    digest = pluginTreeDigest(releasePath);
  } catch (error) {
    throw new PluginLoadFailure('trust-mismatch', `its installed files cannot be verified: ${errorText(error)}`);
  }
  if (digest !== entry.digest) {
    throw new PluginLoadFailure('trust-mismatch', `its installed files changed after trust (trusted ${entry.digest}, found ${digest})`);
  }
  assertEngineAdmits(readSquawkEngine(readPackageJson(releasePath)), squawkVersion);
  const entryPath = join(releasePath, ...entry.entry.split('/'));
  if (!isFile(entryPath)) throw new PluginLoadFailure('missing-entry', `missing its entry ${entry.entry}`);
  return entryPath;
}

/** One plugins.json entry boot acts on, with its process lease or the reason it has none. */
interface SelectedPlugin {
  readonly entry: InstalledPluginEntry;
  readonly lease: PluginLease | PluginLoadFailure;
  /** Set just before `import()`: from then on the process may hold the module's files. */
  importStarted: boolean;
}

interface PluginSelection {
  readonly read: PluginsManifestRead;
  readonly plugins: readonly SelectedPlugin[];
  readonly pruneError?: unknown;
}

/** The entries in load order: code-point order of id. None when plugins.json is absent, corrupt or empty. */
function manifestEntries(read: PluginsManifestRead): InstalledPluginEntry[] {
  return read.kind === 'ok' ? Object.values(read.manifest.plugins).sort((a, b) => byCodePoint(a.id, b.id)) : [];
}

function leaseFailure(error: unknown): PluginLoadFailure {
  return new PluginLoadFailure('import', `cannot record its process lease: ${errorText(error)}`);
}

function selectPlugin(home: Home, entry: InstalledPluginEntry): SelectedPlugin {
  let lease: PluginLease | PluginLoadFailure;
  try {
    lease = acquirePluginLease(home, { pluginId: entry.id, releaseDir: entry.releaseDir });
  } catch (error) {
    lease = leaseFailure(error);
  }
  return { entry, lease, importStarted: false };
}

/** Release the lease of an entry whose `import()` never started. A started import keeps it until exit. */
function releaseUnusedLease({ lease, importStarted }: SelectedPlugin): void {
  if (!importStarted && !(lease instanceof PluginLoadFailure)) lease.release();
}

/**
 * Read plugins.json and lease every release it names in one `withHomeLock(home.data)` section.
 * A command commits plugins.json before it prunes under the same lock, so its prune runs either
 * before this read, which then sees the new entries, or after it, when it sees every lease.
 * Other commands wait for this lock: no gate, digest or import runs here. When the lock cannot
 * be taken, each entry of `first`, the read that found entries, fails with that one error.
 */
function selectInstalledPlugins(home: Home, first: PluginsManifestRead): PluginSelection {
  const plugins: SelectedPlugin[] = [];
  try {
    return withHomeLock(home.data, () => {
      let pruneError: unknown;
      try {
        pruneStalePluginLeases(home);
      } catch (error) {
        pruneError = error;
      }
      const read = readPluginsManifest(home);
      for (const entry of manifestEntries(read)) plugins.push(selectPlugin(home, entry));
      return { read, plugins, pruneError };
    });
  } catch (error) {
    plugins.forEach(releaseUnusedLease);
    return {
      read: first,
      plugins: manifestEntries(first).map(entry => ({ entry, lease: leaseFailure(error), importStarted: false })),
      ...(existsSync(pluginLeasesDir(home)) ? { pruneError: error } : {}),
    };
  }
}

/** The outcome of a plugins.json with no entry to load: a corrupt one is reported, absent and empty are not. */
function reportWithoutEntries(home: Home, read: PluginsManifestRead, warn: (line: string) => void): PluginLoadReport {
  if (read.kind !== 'corrupt') return report;
  const error = `${home.pluginsManifest}: ${read.error}`;
  warn(`[hsq] installed plugins skipped: ${error}; restore it with \`hsq backup restore plugins.json\``);
  return addToReport(home.installedPlugins, [], [Object.freeze({ name: 'plugins.json', source: 'installed' as const, path: home.pluginsManifest, reason: 'trust-corrupt' as const, error })]);
}

/** Run the gates of a leased release, then import and set it up. */
async function loadInstalledPlugin(plugin: SelectedPlugin, releasePath: string, squawkVersion: string): Promise<PluginContributions> {
  if (plugin.lease instanceof PluginLoadFailure) throw plugin.lease;
  const entryPath = checkInstalledPlugin(plugin.entry, releasePath, squawkVersion);
  plugin.importStarted = true;
  return loadEntry(releasePath, entryPath, { pluginName: plugin.entry.id });
}

/**
 * Load the installed plugins `<config>/plugins.json` lists, in code-point order of id, after the
 * bundled features and before `<config>/plugins/`. Every selected release is leased before the
 * first gate or `import()`, so a concurrent `hsq plugins update` or `remove` cannot prune one that
 * waits for its turn. Each entry passes the trust, version and digest gates before `import()`; a
 * directory under `<data>/plugins/` that no entry names never loads. A missing or empty
 * plugins.json, or a legacy home (where `<data>/plugins` is `<config>/plugins`), reads and writes
 * nothing more: no lock, no lease, no directory. A corrupt plugins.json skips every installed
 * plugin as `trust-corrupt` with one stderr line.
 */
export async function loadManagedPlugins({ home, squawkVersion = runningSquawkVersion(), warn = writeStderr }: LoadManagedPluginsOptions): Promise<PluginLoadReport> {
  if (home.layout === 'legacy') return report;
  const first = readPluginsManifest(home);
  if (manifestEntries(first).length === 0) return reportWithoutEntries(home, first, warn);
  const { read, plugins, pruneError } = selectInstalledPlugins(home, first);
  try {
    if (pruneError !== undefined) warn(`[hsq] stale plugin leases were not pruned: ${errorText(pruneError)}`);
    if (plugins.length === 0) return reportWithoutEntries(home, read, warn);
    installPluginResolveHook();
    return await loadSelectedPlugins(home, plugins, squawkVersion, warn);
  } finally {
    plugins.forEach(releaseUnusedLease);
  }
}

async function loadSelectedPlugins(home: Home, plugins: readonly SelectedPlugin[], squawkVersion: string, warn: (line: string) => void): Promise<PluginLoadReport> {
  const loaded: LoadedPlugin[] = [];
  const failed: FailedPlugin[] = [];
  for (const plugin of plugins) {
    const { entry } = plugin;
    const path = installedReleasePath(home, entry);
    try {
      // The schema keeps ids unique within plugins.json; this pass's own loads count as loaded too.
      const holder = [...report.loaded, ...loaded].find(other => other.name === entry.id);
      if (holder) throw new PluginLoadFailure('setup', `the ${holder.source} plugin "${entry.id}" is already loaded with this name`);
      const contributions = await loadInstalledPlugin(plugin, path, squawkVersion);
      loaded.push(Object.freeze({ name: entry.id, source: 'installed' as const, path, version: entry.version, contributions }));
    } catch (error) {
      releaseUnusedLease(plugin);
      const reason = error instanceof PluginLoadFailure ? error.reason : 'setup';
      const failure = Object.freeze({ name: entry.id, source: 'installed' as const, path, version: entry.version, reason, error: errorText(error) });
      failed.push(failure);
      warn(`[hsq] plugin "${entry.id}" skipped: ${failure.error}`);
    }
  }
  return addToReport(home.installedPlugins, loaded, failed);
}

/**
 * The text health sends for each reason. A plugin's own message can name host paths or carry a
 * secret, and health is CORS-open, so health never sends it; `hsq plugins` on the host does.
 */
export const PLUGIN_FAILURE_TEXT: Readonly<Record<PluginFailureReason, string>> = {
  'missing-entry': 'missing index.mjs or index.js',
  'no-setup': 'the entry has no default-exported setup function',
  import: 'the entry failed to import; run `hsq plugins` on the host for the error',
  setup: 'setup failed or a registration was refused; run `hsq plugins` on the host for the error',
  'not-trusted': 'the installed plugin has no trust record; run `hsq plugins` on the host for details',
  'trust-mismatch': 'the installed plugin changed after it was trusted; run `hsq plugins` on the host for details',
  'trust-corrupt': 'plugins.json is unreadable or invalid; run `hsq plugins` on the host for details',
  'version-mismatch': 'incompatible Squawk version; run `hsq plugins` on the host for details',
};

/**
 * The health payload for a report. A local cockpit sends each plugin's folder; a hosted one
 * (`HSQ_REMOTE=1` or a non-loopback bind) sends no path. A skipped plugin's error is always the
 * fixed text for its reason.
 */
export function pluginHealth(source: PluginLoadReport, { hostPaths }: { hostPaths: boolean }): PluginsHealth {
  const entry = (plugin: LoadedPlugin | FailedPlugin): PluginHealthEntry => ({
    name: plugin.name,
    source: plugin.source,
    ...(plugin.version === undefined ? {} : { version: plugin.version }),
    ...(hostPaths ? { path: plugin.path } : {}),
  });
  return {
    loaded: source.loaded.map(entry),
    failed: source.failed.map(plugin => ({ ...entry(plugin), error: PLUGIN_FAILURE_TEXT[plugin.reason] })),
  };
}
