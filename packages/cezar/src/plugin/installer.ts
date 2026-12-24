import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { inTaskContext } from '../core/product-env.ts';
import type { Home } from '../home/home.ts';
import { recordedProcessLive } from '../core/process-stat.ts';
import { assertHomePath } from '../home/boundary.ts';
import { ownProcessStartToken } from '../home/process-identity.ts';
import { privateDirectory, replacePrivate } from '../home/private-files.ts';
import { HomeStore } from '../home/store.ts';
import { withHomeLock } from '../home/write-lock.ts';
import { bundledFeatureFolders } from './bundled-features.ts';
import { bundledRunnerIds } from './bundled-runners.ts';
import { runningSquawkVersion } from './loader.ts';
import { defaultPluginId, PLUGIN_ID_PATTERN, PluginManifestError, readPluginManifest, type PluginManifest } from './manifest.ts';
import { satisfiesRange } from './semver.ts';
import {
  assertBundledDependencies,
  assertStagedTree,
  parsePluginSource,
  PluginSourceError,
  requestForSource,
  runCommand,
  stagePluginSource,
  type CommandRunner,
  type PluginSourceRequest,
} from './sources.ts';
import {
  EMPTY_PLUGINS_MANIFEST,
  hasTrustRecord,
  installedReleasePath,
  livePluginReleases,
  pluginTreeDigest,
  pruneStalePluginLeases,
  readPluginsManifest,
  releaseDirForDigest,
  type InstalledPluginEntry,
  type InstalledPluginSource,
  type PluginsManifest,
} from './trust-store.ts';

/**
 * `hsq plugins install`, `update` and `remove` (spec 2026-12-21-installable-plugins § 2 and
 * § 3, ADR 0087 § 1 and § 2). Every transaction runs under `<data>/plugins/.lock`, stages with no
 * plugin code run, asks the operator to trust the exact tree digest, renames the stage to
 * `<data>/plugins/<id>/releases/<digest16>`, and only then commits `<config>/plugins.json`.
 * Release directories that no entry names are removed by the next mutating command, unless a
 * live process lease names them. Boot never removes anything.
 *
 * Lock order: `.lock` -> the HomeStore `<config>` write lock (plugins.json commit) ->
 * `withHomeLock(home.data)` (lease-checked pruning and repair replacement). Never the reverse.
 */

/** A refusal or failure with the exit status the CLI returns (2: trust needs a terminal or --yes). */
export class PluginCommandError extends Error {
  constructor(message: string, readonly exitCode: 1 | 2 = 1) {
    super(message);
    this.name = 'PluginCommandError';
  }
}

/** The operator side of a command: output lines and the trust question. */
export interface PluginCommandIo {
  /** Result lines (stdout). */
  out(line: string): void;
  /** Metadata, the trust warning and warnings (stderr). */
  err(line: string): void;
  /** Whether a person can answer `confirm`. */
  readonly isTTY: boolean;
  confirm(question: string): Promise<boolean>;
}

/** A point a test stops the command at to prove crash consistency. */
export type PluginCommandStep = 'staged' | 'renamed';

export interface PluginCommandContext {
  readonly home: Home;
  readonly io: PluginCommandIo;
  /** Resolves relative source paths. */
  readonly cwd: string;
  /** Environment for git and npm. */
  readonly env: NodeJS.ProcessEnv;
  /** Default: the running package version. */
  readonly squawkVersion?: string;
  /** Default: the bundled runner and feature ids of this Squawk copy. */
  readonly bundledIds?: () => readonly string[];
  /** Default: `execFile` without a shell. */
  readonly run?: CommandRunner;
  /** How long a second command waits for `.lock`. Default 30 s. */
  readonly lockTimeoutMs?: number;
  readonly now?: () => Date;
  /** Test-only: runs after the named step, so a test can kill the process there. */
  readonly onStep?: (step: PluginCommandStep) => void | Promise<void>;
}

export const TRUST_WARNING = "This plugin will run inside Squawk's Node process with all of Squawk's file access and agent logins, "
  + 'and any cockpit UI it registers runs in the cockpit browser origin. Install only plugins you trust.';

const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const STAGE_NAME = /^\.stage-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RELEASE_NAME = /^[a-f0-9]{16}$/;

// ---- Command lock ------------------------------------------------------------------------

const lockOwnerSchema = z.object({ pid: z.number().int().positive(), startToken: z.string().optional() }).strict();
type LockOwner = z.infer<typeof lockOwnerSchema>;

/** `<data>/plugins/.lock`: one mutating plugin command at a time. */
export function pluginsLockPath(home: Pick<Home, 'installedPlugins'>): string {
  return join(home.installedPlugins, '.lock');
}

type LockRead = { kind: 'absent' } | { kind: 'owner'; owner: LockOwner } | { kind: 'unreadable' };

function readLock(path: string): LockRead {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'unreadable' };
  }
  try {
    const parsed = lockOwnerSchema.safeParse(JSON.parse(text));
    return parsed.success ? { kind: 'owner', owner: parsed.data } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  }
}

function ownOwner(): LockOwner {
  const startToken = ownProcessStartToken();
  return { pid: process.pid, ...(startToken === undefined ? {} : { startToken }) };
}

const sameOwner = (a: LockOwner, b: LockOwner) => a.pid === b.pid && a.startToken === b.startToken;

/**
 * One attempt under `withHomeLock(home.data)`: take a free lock, reclaim a dead owner's lock,
 * or return the live owner. An unreadable owner record fails closed and is never deleted.
 */
function tryTakeLock(home: Home, path: string): LockOwner | undefined {
  return withHomeLock(home.data, () => {
    const current = readLock(path);
    if (current.kind === 'unreadable') {
      throw new PluginCommandError(`The plugin command lock ${path} is unreadable, so another \`hsq plugins\` command may still run. `
        + `If none runs, delete ${path} and try again.`);
    }
    if (current.kind === 'owner' && recordedProcessLive(current.owner)) return current.owner;
    replacePrivate(path, JSON.stringify(ownOwner()));
    return undefined;
  });
}

function releaseLock(home: Home, path: string): void {
  withHomeLock(home.data, () => {
    const current = readLock(path);
    if (current.kind === 'owner' && sameOwner(current.owner, ownOwner())) rmSync(path, { force: true });
  });
}

const sleep = (ms: number) => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

/** Run `operation` while holding `<data>/plugins/.lock`; release it on success and on every failure. */
export async function withPluginsLock<T>(context: PluginCommandContext, operation: () => Promise<T>): Promise<T> {
  const { home } = context;
  const path = assertHomePath(home.data, pluginsLockPath(home));
  privateDirectory(home.installedPlugins);
  const deadline = Date.now() + (context.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  for (;;) {
    const owner = tryTakeLock(home, path);
    if (owner === undefined) break;
    if (Date.now() >= deadline) {
      throw new PluginCommandError(`Another \`hsq plugins\` command (pid ${owner.pid}) holds ${path}. Wait for it to finish, then try again.`);
    }
    await sleep(50);
  }
  try {
    return await operation();
  } finally {
    releaseLock(home, path);
  }
}

// ---- plugins.json ------------------------------------------------------------------------

/** plugins.json for a mutating command: missing is empty; invalid refuses and is never overwritten. */
export function readManifestForMutation(home: Home): PluginsManifest {
  const read = readPluginsManifest(home);
  if (read.kind === 'absent') return EMPTY_PLUGINS_MANIFEST;
  if (read.kind === 'ok') return read.manifest;
  throw new PluginCommandError(`${home.pluginsManifest} is invalid: ${read.error}. Squawk changes no installed plugin until it is valid; `
    + 'restore it with `hsq backup restore plugins.json`.');
}

/** Re-read plugins.json, apply `change`, and write it through HomeStore (the `<config>` lock). */
function commitManifest(home: Home, change: (current: PluginsManifest) => PluginsManifest): void {
  const next = change(readManifestForMutation(home));
  new HomeStore(home).writeJson(home.pluginsManifest, next);
}

/** The entry of `id`. Reads own keys only, so an id such as `constructor` never names an inherited property. */
export function installedEntry(manifest: PluginsManifest, id: string): InstalledPluginEntry | undefined {
  return Object.hasOwn(manifest.plugins, id) ? manifest.plugins[id] : undefined;
}

function withEntry(manifest: PluginsManifest, entry: InstalledPluginEntry): PluginsManifest {
  return { schemaVersion: 1, plugins: { ...manifest.plugins, [entry.id]: entry } };
}

function withoutEntry(manifest: PluginsManifest, id: string): PluginsManifest {
  const plugins = { ...manifest.plugins };
  delete plugins[id];
  return { schemaVersion: 1, plugins };
}

// ---- Cleanup and pruning -----------------------------------------------------------------

function removeTree(home: Home, path: string): void {
  // rmSync removes a symlink itself and never follows it.
  rmSync(assertHomePath(home.data, path), { recursive: true, force: true });
}

function directoryNames(path: string): string[] {
  try {
    return readdirSync(path).filter(name => lstatSync(join(path, name)).isDirectory());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Remove every `.stage-*` directory. Only the `.lock` holder calls this, before it stages. */
export function cleanOrphanStages(home: Home): string[] {
  const removed = directoryNames(home.installedPlugins).filter(name => STAGE_NAME.test(name));
  for (const name of removed) removeTree(home, join(home.installedPlugins, name));
  return removed;
}

export interface PruneResult {
  /** `<id>/releases/<digest16>` keys removed. */
  readonly removed: readonly string[];
  /** Unreferenced releases a live lease keeps. */
  readonly kept: readonly string[];
  /** True when an unreadable lease stopped all release pruning. */
  readonly skipped: boolean;
}

function referencedReleases(home: Home): Set<string> {
  const read = readPluginsManifest(home);
  if (read.kind === 'corrupt') throw new PluginCommandError(`${home.pluginsManifest} changed and is invalid; no release was pruned`);
  const plugins = read.kind === 'ok' ? Object.values(read.manifest.plugins) : [];
  return new Set(plugins.map(entry => `${entry.id}/${entry.releaseDir}`));
}

function removeIfEmpty(path: string): void {
  try {
    if (readdirSync(path).length === 0) rmdirSync(path);
  } catch {
    // Missing or not empty: nothing to do.
  }
}

function pruneUnderDataLock(home: Home, warn: (line: string) => void): PruneResult {
  const leases = livePluginReleases(home);
  if (leases.unreadable) {
    warn(`[hsq] a plugin lease under ${join(home.installedPlugins, '.leases')} is unreadable; no release directory was removed. Remove the unreadable lease file once no Squawk process runs.`);
    return { removed: [], kept: [], skipped: true };
  }
  const referenced = referencedReleases(home);
  const removed: string[] = [];
  const kept: string[] = [];
  for (const id of directoryNames(home.installedPlugins).filter(name => PLUGIN_ID_PATTERN.test(name))) {
    const releases = join(home.installedPlugins, id, 'releases');
    for (const name of directoryNames(releases).filter(release => RELEASE_NAME.test(release))) {
      const key = `${id}/releases/${name}`;
      if (referenced.has(key)) continue;
      if (leases.releases.has(key)) {
        kept.push(key);
        continue;
      }
      removeTree(home, join(releases, name));
      removed.push(key);
    }
    removeIfEmpty(releases);
    removeIfEmpty(join(home.installedPlugins, id));
  }
  return { removed, kept, skipped: false };
}

/**
 * Remove release directories that plugins.json does not name and no live lease holds (Superseded
 * and Orphan releases), then empty `<id>/` folders. Prunes stale leases first. Any unreadable
 * lease keeps every release (fail closed) with one warning. The caller holds `.lock`.
 */
export function prunePluginReleases(home: Home, warn: (line: string) => void): PruneResult {
  if (!existsSync(home.installedPlugins)) return { removed: [], kept: [], skipped: false };
  return withHomeLock(home.data, () => {
    pruneStalePluginLeases(home);
    return pruneUnderDataLock(home, warn);
  });
}

/** A warning sink that prints each distinct line once per command. */
function warnOnce(context: PluginCommandContext): (line: string) => void {
  const printed = new Set<string>();
  return line => {
    if (printed.has(line)) return;
    printed.add(line);
    context.io.err(line);
  };
}

/** The start of every mutating command, under `.lock` and with a valid plugins.json. */
function cleanBeforeCommand(context: PluginCommandContext, warn: (line: string) => void): void {
  cleanOrphanStages(context.home);
  prunePluginReleases(context.home, warn);
}

// ---- Staging and validation --------------------------------------------------------------

interface Candidate {
  readonly stage: string;
  readonly root: string;
  readonly manifest: PluginManifest;
  readonly source: InstalledPluginSource;
  readonly digest: string;
}

function squawkVersion(context: PluginCommandContext): string {
  return context.squawkVersion ?? runningSquawkVersion();
}

function readStagedManifest(root: string): { manifest: PluginManifest; packageJson: Record<string, unknown> } {
  const manifest = readPluginManifest(root);
  return { manifest, packageJson: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown> };
}

/** The `engines.squawk` refusal of install and update. */
export function assertEngineMatches(manifest: PluginManifest, current: string): void {
  if (!satisfiesRange(current, manifest.squawkEngine)) {
    throw new PluginCommandError(`Plugin "${manifest.name}" requires Squawk ${manifest.squawkEngine}, but this host runs Squawk ${current}.`);
  }
}

/**
 * Refuse an unpacked package that no install accepts, and return its manifest. `hsq plugins check`
 * uses it too, so a package that passes the check also installs.
 */
export function assertAcceptedPackage(root: string, current: string): PluginManifest {
  assertStagedTree(root);
  const { manifest, packageJson } = readStagedManifest(root);
  assertEngineMatches(manifest, current);
  assertBundledDependencies(root, packageJson);
  return manifest;
}

async function buildCandidate(context: PluginCommandContext, request: PluginSourceRequest, stage: string): Promise<Candidate> {
  const options = { run: context.run ?? runCommand, env: context.env };
  const { root, source } = await stagePluginSource(request, stage, options);
  const manifest = assertAcceptedPackage(root, squawkVersion(context));
  const digest = pluginTreeDigest(root);
  return { stage, root, manifest, source, digest };
}

/**
 * Stage a source into a new `.stage-<uuid>` and validate it. A refusal or failure removes the
 * stage before it throws. The caller removes the stage after the transaction.
 */
async function stageCandidate(context: PluginCommandContext, request: PluginSourceRequest): Promise<Candidate> {
  const stage = assertHomePath(context.home.data, join(context.home.installedPlugins, `.stage-${randomUUID()}`));
  mkdirSync(stage, { mode: 0o700 });
  try {
    const candidate = await buildCandidate(context, request, stage);
    await context.onStep?.('staged');
    return candidate;
  } catch (error) {
    removeTree(context.home, stage);
    throw refusal(error);
  }
}

/** Map a manifest or source failure to the command's error. */
function refusal(error: unknown): unknown {
  if (error instanceof PluginManifestError) return new PluginCommandError(`The plugin package was refused: ${error.message}.`);
  if (error instanceof PluginSourceError) return new PluginCommandError(error.message);
  return error;
}

function defaultBundledIds(): string[] {
  return [...bundledRunnerIds(), ...bundledFeatureFolders().map(feature => feature.id)];
}

function bundledIds(context: PluginCommandContext): readonly string[] {
  return (context.bundledIds ?? defaultBundledIds)();
}

/** Why an id is not an installed plugin this command can change. */
function notInstalled(context: PluginCommandContext, id: string, verb: 'update' | 'remove'): PluginCommandError {
  if (bundledIds(context).includes(id)) return new PluginCommandError(`"${id}" is a bundled plugin. It ships with Squawk; \`hsq plugins ${verb}\` cannot change it.`);
  const manual = join(context.home.plugins, id);
  if (existsSync(manual)) return new PluginCommandError(`"${id}" is a manual plugin folder at ${manual}. \`hsq plugins ${verb}\` changes installed plugins only; change that folder by hand.`);
  return new PluginCommandError(`No installed plugin is named "${id}". Run \`hsq plugins\` to list the plugins.`);
}

function assertInstallableId(context: PluginCommandContext, manifest: PluginsManifest, id: string): void {
  if (bundledIds(context).includes(id)) throw new PluginCommandError(`"${id}" is the id of a bundled plugin. Choose another id with --name <id>.`);
  if (installedEntry(manifest, id)) throw new PluginCommandError(`Plugin "${id}" is already installed. Run \`hsq plugins update ${id}\` to update it.`);
  const manual = join(context.home.plugins, id);
  if (existsSync(manual)) throw new PluginCommandError(`"${id}" is a manual plugin folder at ${manual}. Choose another id with --name <id>.`);
}

// ---- Trust decision ----------------------------------------------------------------------

/** One line naming where a source came from, with its commit or integrity. */
export function describeSource(source: InstalledPluginSource): string {
  switch (source.kind) {
    case 'git': return `git ${source.url}${source.ref === undefined ? '' : `#${source.ref}`} (commit ${source.commit})`;
    case 'folder': return `folder ${source.spec}`;
    case 'tarball': return `tarball ${source.spec} (integrity ${source.integrity})`;
    case 'npm': return `npm ${source.spec} (package ${source.resolvedName}, integrity ${source.integrity})`;
  }
}

type RepairReason = 'missing' | 'changed';

function candidateLines(
  context: PluginCommandContext,
  id: string,
  candidate: Candidate,
  previous?: InstalledPluginEntry,
  repair?: RepairReason,
): string[] {
  const { manifest } = candidate;
  return [
    `Plugin "${id}"`,
    `  package:        ${manifest.name}@${manifest.version}`,
    `  source:         ${describeSource(candidate.source)}`,
    `  engines.squawk: ${manifest.squawkEngine} (this host runs Squawk ${squawkVersion(context)})`,
    `  entry:          ${manifest.entry}`,
    `  digest:         ${candidate.digest}`,
    ...(previous ? [`  replaces:       ${previous.version} ${describeSource(previous.source)} ${previous.digest ?? '(no trust record)'}`] : []),
    ...(repair === 'missing' ? ['  repair:         installed release files are missing on disk; restoring from source'] : []),
    ...(repair === 'changed' ? ['  repair:         installed release files changed on disk; replacing from source'] : []),
    '',
    `Warning: ${TRUST_WARNING}`,
  ];
}

/** Show the metadata and warning, then require --yes, or a yes on a terminal. Non-TTY without --yes exits 2. */
async function decideTrust(
  context: PluginCommandContext,
  yes: boolean,
  id: string,
  candidate: Candidate,
  previous?: InstalledPluginEntry,
  repair?: RepairReason,
): Promise<void> {
  for (const line of candidateLines(context, id, candidate, previous, repair)) context.io.err(line);
  if (yes) return;
  const [verb, done] = previous ? ['update', 'updated'] : ['install', 'installed'];
  if (!context.io.isTTY) {
    throw new PluginCommandError(`Plugin "${id}" was not ${done}: trusting it needs a terminal answer. Run the command again with --yes to trust it.`, 2);
  }
  if (!(await context.io.confirm(`Trust and ${verb} plugin "${id}"? [y/N] `))) {
    throw new PluginCommandError(`Plugin "${id}" was not ${done}: you did not trust it.`);
  }
}

// ---- Activation --------------------------------------------------------------------------

interface Activated {
  readonly releaseDir: string;
  readonly path: string;
  readonly created: boolean;
  readonly replacedBackup?: string;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function existingDigest(path: string): string | undefined {
  try {
    return pluginTreeDigest(path);
  } catch {
    return undefined;
  }
}

type InstalledReleaseState = 'intact' | 'missing' | 'changed';

function inspectInstalledRelease(home: Home, entry: InstalledPluginEntry): InstalledReleaseState {
  const path = assertHomePath(home.data, installedReleasePath(home, entry));
  if (!pathExists(path)) return 'missing';
  if (entry.digest === undefined) return 'changed';
  return existingDigest(path) === entry.digest ? 'intact' : 'changed';
}

function assertReleaseNotLeasedLocked(home: Home, id: string, releaseDir: string, path: string): void {
  pruneStalePluginLeases(home);
  const leases = livePluginReleases(home);
  if (leases.unreadable) {
    throw new PluginCommandError(`A plugin lease under ${join(home.installedPlugins, '.leases')} is unreadable, so ${path} cannot be replaced safely. Remove the unreadable lease file once no Squawk process runs, then try again.`);
  }
  if (leases.releases.has(`${id}/${releaseDir}`)) {
    throw new PluginCommandError(`${path} is still used by a running Squawk process. Stop that process before repairing plugin "${id}".`);
  }
}

/**
 * Restore a missing release or replace a damaged release under one `withHomeLock(home.data)`
 * section so a concurrent boot cannot lease the directory between the lease check and the swap.
 */
function replaceDamagedRelease(home: Home, id: string, releaseDir: string, path: string, candidate: Candidate): Activated {
  return withHomeLock(home.data, () => {
    if (!pathExists(path)) {
      privateDirectory(dirname(path));
      renameSync(candidate.root, path);
      return { releaseDir, path, created: true };
    }
    assertReleaseNotLeasedLocked(home, id, releaseDir, path);
    const replacedBackup = assertHomePath(home.data, join(candidate.stage, 'replaced-release'));
    renameSync(path, replacedBackup);
    try {
      renameSync(candidate.root, path);
    } catch (error) {
      try { renameSync(replacedBackup, path); } catch { /* best-effort restore */ }
      throw error;
    }
    return { releaseDir, path, created: true, replacedBackup };
  });
}

/** Rename the stage to `<id>/releases/<digest16>`, reuse an intact copy, or replace a damaged copy when repairing. */
function activateRelease(context: PluginCommandContext, id: string, candidate: Candidate, replaceReleaseDir?: string): Activated {
  const releaseDir = releaseDirForDigest(candidate.digest);
  const path = assertHomePath(context.home.data, installedReleasePath(context.home, { id, releaseDir }));
  if (pathExists(path) && existingDigest(path) === candidate.digest) return { releaseDir, path, created: false };
  if (replaceReleaseDir === releaseDir) return replaceDamagedRelease(context.home, id, releaseDir, path, candidate);
  if (pathExists(path)) {
    throw new PluginCommandError(`${path} already exists with other files. Run \`hsq plugins\` once no Squawk process uses it, or remove that folder, then try again.`);
  }
  privateDirectory(dirname(path));
  renameSync(candidate.root, path);
  return { releaseDir, path, created: true };
}

/** After a failed commit: remove a release this command created, or restore one it replaced under the data lock if unleased. */
function rollBackRelease(context: PluginCommandContext, id: string, activated: Activated): void {
  if (!activated.created) return;
  if (activated.replacedBackup !== undefined) {
    withHomeLock(context.home.data, () => {
      pruneStalePluginLeases(context.home);
      const leases = livePluginReleases(context.home);
      if (leases.unreadable || leases.releases.has(`${id}/${activated.releaseDir}`)) return;
      const discard = assertHomePath(context.home.data, `${activated.replacedBackup}-discard`);
      renameSync(activated.path, discard);
      try {
        renameSync(activated.replacedBackup!, activated.path);
      } catch (error) {
        try { renameSync(discard, activated.path); } catch { /* best-effort restore */ }
        throw error;
      }
    });
    return;
  }
  const read = readPluginsManifest(context.home);
  if (read.kind === 'ok' && installedEntry(read.manifest, id)?.releaseDir === activated.releaseDir) return;
  removeTree(context.home, activated.path);
  removeIfEmpty(dirname(activated.path));
  removeIfEmpty(dirname(dirname(activated.path)));
}

function entryFor(context: PluginCommandContext, id: string, candidate: Candidate, releaseDir: string): InstalledPluginEntry {
  const now = (context.now?.() ?? new Date()).toISOString();
  const { manifest } = candidate;
  return {
    id, packageName: manifest.name, version: manifest.version, entry: manifest.entry, squawkEngine: manifest.squawkEngine,
    source: candidate.source, releaseDir, digest: candidate.digest, installedAt: now, trustedAt: now,
  };
}

/** Rename, commit plugins.json with `change`, and roll back the release on any failure before the commit. */
async function activateAndCommit(
  context: PluginCommandContext,
  id: string,
  candidate: Candidate,
  change: (current: PluginsManifest, entry: InstalledPluginEntry) => PluginsManifest,
  replaceReleaseDir?: string,
): Promise<InstalledPluginEntry> {
  const activated = activateRelease(context, id, candidate, replaceReleaseDir);
  try {
    await context.onStep?.('renamed');
    const entry = entryFor(context, id, candidate, activated.releaseDir);
    commitManifest(context.home, current => change(current, entry));
    return entry;
  } catch (error) {
    rollBackRelease(context, id, activated);
    throw error;
  }
}

function assertSplitHome(home: Home): void {
  if (home.layout === 'legacy') {
    throw new PluginCommandError(`This Squawk home (${home.root}) uses the legacy layout, where installed and manual plugins share one folder. `
      + 'Installed plugins need the split home layout.');
  }
}

function assertNotInTaskContext(env: NodeJS.ProcessEnv, verb: 'install' | 'update' | 'remove'): void {
  if (inTaskContext(env)) {
    throw new PluginCommandError(`hsq plugins ${verb} is host-only and refuses to run inside a Squawk task (HSQ_TASK_ID is set).`);
  }
}

// ---- Transactions ------------------------------------------------------------------------

export interface InstallOptions {
  readonly yes?: boolean;
  /** The plugin id. Default: the unscoped package name. */
  readonly name?: string;
}

export interface InstalledResult {
  readonly id: string;
  readonly packageName: string;
  readonly version: string;
  readonly source: InstalledPluginSource;
  readonly digest: string;
  readonly releaseDir: string;
}

function resultFor(entry: InstalledPluginEntry): InstalledResult {
  return { id: entry.id, packageName: entry.packageName, version: entry.version, source: entry.source, digest: entry.digest!, releaseDir: entry.releaseDir };
}

function pluginIdFor(candidate: Candidate, name: string | undefined): string {
  if (name !== undefined) return name;
  const id = defaultPluginId(candidate.manifest.name);
  if (id === undefined) throw new PluginCommandError(`The package name ${candidate.manifest.name} gives no valid plugin id. Choose one with --name <id>.`);
  return id;
}

/** The install transaction for one candidate. The caller removes the stage. */
async function installCandidate(context: PluginCommandContext, candidate: Candidate, options: InstallOptions): Promise<InstalledResult> {
  const id = pluginIdFor(candidate, options.name);
  assertInstallableId(context, readManifestForMutation(context.home), id);
  await decideTrust(context, options.yes === true, id, candidate);
  const entry = await activateAndCommit(context, id, candidate, (current, next) => {
    if (installedEntry(current, id)) throw new PluginCommandError(`Plugin "${id}" was installed while this command ran; nothing changed.`);
    return withEntry(current, next);
  });
  return resultFor(entry);
}

/**
 * `hsq plugins install <source>`: clean orphan stages and releases, stage, validate, show the
 * trust decision, rename, commit plugins.json, prune. Any refusal before the commit leaves
 * plugins.json and every release as they were.
 */
export async function installPlugin(sourceText: string, options: InstallOptions, context: PluginCommandContext): Promise<InstalledResult> {
  assertNotInTaskContext(context.env, 'install');
  assertSplitHome(context.home);
  if (options.name !== undefined && !PLUGIN_ID_PATTERN.test(options.name)) {
    throw new PluginCommandError(`--name ${JSON.stringify(options.name)} is not a plugin id: use a lowercase letter, then up to 79 of a-z, 0-9, ".", "_" and "-".`);
  }
  let request: PluginSourceRequest;
  try {
    request = parsePluginSource(sourceText, context.cwd);
  } catch (error) {
    throw refusal(error);
  }
  return withPluginsLock(context, async () => {
    readManifestForMutation(context.home);
    const warn = warnOnce(context);
    cleanBeforeCommand(context, warn);
    const candidate = await stageCandidate(context, request);
    try {
      const result = await installCandidate(context, candidate, options);
      prunePluginReleases(context.home, warn);
      return result;
    } finally {
      removeTree(context.home, candidate.stage);
    }
  });
}

export type UpdateResult =
  | { readonly id: string; readonly outcome: 'unchanged'; readonly version: string; readonly digest: string }
  | { readonly id: string; readonly outcome: 'updated'; readonly from: { readonly version: string; readonly digest: string | undefined }; readonly to: InstalledResult; readonly repaired?: RepairReason }
  | { readonly id: string; readonly outcome: 'failed'; readonly error: string; readonly exitCode: 1 | 2 };

async function updateCandidate(context: PluginCommandContext, previous: InstalledPluginEntry, candidate: Candidate, yes: boolean): Promise<UpdateResult> {
  const { id } = previous;
  if (candidate.manifest.name !== previous.packageName) {
    throw new PluginCommandError(`The source of plugin "${id}" now holds package ${candidate.manifest.name}, not ${previous.packageName}; nothing changed.`);
  }
  const releaseState = inspectInstalledRelease(context.home, previous);
  if (candidate.digest === previous.digest && hasTrustRecord(previous) && releaseState === 'intact') {
    return { id, outcome: 'unchanged', version: previous.version, digest: previous.digest };
  }
  const repaired = releaseState === 'intact' ? undefined : releaseState;
  await decideTrust(context, yes, id, candidate, previous, repaired);
  const entry = await activateAndCommit(context, id, candidate, (current, next) => {
    const now = installedEntry(current, id);
    if (!now || now.releaseDir !== previous.releaseDir || now.digest !== previous.digest) {
      throw new PluginCommandError(`Plugin "${id}" changed while this command ran; nothing changed.`);
    }
    return withEntry(current, { ...next, installedAt: previous.installedAt });
  }, repaired === 'changed' ? previous.releaseDir : undefined);
  return {
    id,
    outcome: 'updated',
    from: { version: previous.version, digest: previous.digest },
    to: resultFor(entry),
    ...(repaired === undefined ? {} : { repaired }),
  };
}

async function updateOne(context: PluginCommandContext, previous: InstalledPluginEntry, yes: boolean): Promise<UpdateResult> {
  try {
    const candidate = await stageCandidate(context, requestForSource(previous.source));
    try {
      return await updateCandidate(context, previous, candidate, yes);
    } finally {
      removeTree(context.home, candidate.stage);
    }
  } catch (error) {
    if (error instanceof PluginCommandError) return { id: previous.id, outcome: 'failed', error: error.message, exitCode: error.exitCode };
    return { id: previous.id, outcome: 'failed', error: error instanceof Error ? error.message : String(error), exitCode: 1 };
  }
}

/**
 * `hsq plugins update [<id>]`: fetch each named installed plugin again from its recorded source.
 * An unchanged digest changes nothing. A refusal, decline or failure keeps the old entry and
 * release active. After the commits, the old releases become Superseded and are pruned unless
 * a live lease holds them.
 */
export async function updatePlugins(id: string | undefined, options: { readonly yes?: boolean }, context: PluginCommandContext): Promise<UpdateResult[]> {
  assertNotInTaskContext(context.env, 'update');
  assertSplitHome(context.home);
  return withPluginsLock(context, async () => {
    const manifest = readManifestForMutation(context.home);
    if (id !== undefined && !installedEntry(manifest, id)) throw notInstalled(context, id, 'update');
    const warn = warnOnce(context);
    cleanBeforeCommand(context, warn);
    const entries = id !== undefined ? [installedEntry(manifest, id)!] : Object.values(manifest.plugins).sort((a, b) => (a.id < b.id ? -1 : 1));
    const results: UpdateResult[] = [];
    for (const entry of entries) results.push(await updateOne(context, entry, options.yes === true));
    if (results.some(result => result.outcome === 'updated')) prunePluginReleases(context.home, warn);
    return results;
  });
}

export interface RemoveResult {
  readonly id: string;
  /** Releases of this plugin a live process still uses; the next mutating command after it exits removes them. */
  readonly kept: readonly string[];
  /** True when an unreadable lease kept every release. */
  readonly pruneSkipped: boolean;
}

/**
 * `hsq plugins remove <id>`: refuse bundled ids and manual folders, commit plugins.json without
 * the entry, then prune releases no live lease holds and `<data>/plugins/<id>/` once empty. It
 * never touches project data, runs.db or saved artifacts.
 */
export async function removePlugin(id: string, context: PluginCommandContext): Promise<RemoveResult> {
  assertNotInTaskContext(context.env, 'remove');
  assertSplitHome(context.home);
  return withPluginsLock(context, async () => {
    const manifest = readManifestForMutation(context.home);
    if (!installedEntry(manifest, id)) throw notInstalled(context, id, 'remove');
    cleanOrphanStages(context.home);
    commitManifest(context.home, current => withoutEntry(current, id));
    const pruned = prunePluginReleases(context.home, line => context.io.err(line));
    return { id, kept: pruned.kept.filter(key => key.startsWith(`${id}/`)), pruneSkipped: pruned.skipped };
  });
}
