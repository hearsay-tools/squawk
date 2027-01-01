import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { Home } from '../home/home.ts';
import { recordedProcessLive } from '../core/process-stat.ts';
import { assertHomePath } from '../home/boundary.ts';
import { ownProcessStartToken } from '../home/process-identity.ts';
import { replacePrivate } from '../home/private-files.ts';
import { withHomeLock } from '../home/write-lock.ts';
import { normalizePluginEntry, packageTreeFiles, PLUGIN_ID_PATTERN } from './manifest.ts';
import { parseSemVer } from './semver.ts';

/**
 * The installed-plugin trust store (spec 2026-12-21-installable-plugins § 1 and § 3, ADR 0087
 * § 2): the strict schema of `<config>/plugins.json`, the SHA-256 tree digest of a release
 * directory, and the process leases under `<data>/plugins/.leases/` that keep a release a
 * running process loaded from being pruned. Nothing here imports plugin code.
 */

/** `sha256:<64 hex>`, the tree digest of one release directory. */
export const PLUGIN_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
/** `releases/<first 16 hex of the digest>`, relative to `<data>/plugins/<id>/`. */
export const PLUGIN_RELEASE_DIR_PATTERN = /^releases\/[a-f0-9]{16}$/;

const sourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('git'), url: z.string().min(1), ref: z.string().min(1).optional(), commit: z.string().regex(/^[a-f0-9]{40}$/) }).strict(),
  z.object({ kind: z.literal('folder'), spec: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('tarball'), spec: z.string().min(1), integrity: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('npm'), spec: z.string().min(1), resolvedName: z.string().min(1), integrity: z.string().min(1) }).strict(),
]);
export type InstalledPluginSource = z.infer<typeof sourceSchema>;

/**
 * One `<config>/plugins.json` entry. `trustedAt` and `digest` stay optional strings in the
 * schema: an entry without a valid pair is well formed but `not-trusted`, not corrupt.
 */
export const installedPluginEntrySchema = z.object({
  id: z.string().regex(PLUGIN_ID_PATTERN),
  packageName: z.string().min(1).max(214),
  version: z.string().refine(value => parseSemVer(value) !== undefined, 'version must be semver'),
  entry: z.string().refine(value => normalizePluginEntry(value) === value, 'entry must be a normalized relative .mjs or .js path'),
  /** The `engines.squawk` range recorded at install. Boot re-checks it and the on-disk one. */
  squawkEngine: z.string(),
  source: sourceSchema,
  releaseDir: z.string().regex(PLUGIN_RELEASE_DIR_PATTERN),
  digest: z.string().optional(),
  installedAt: z.iso.datetime(),
  trustedAt: z.string().optional(),
}).strict();
export type InstalledPluginEntry = z.infer<typeof installedPluginEntrySchema>;

/** Hash the entire schema-parsed entry in schema field order, including its source and trust times. */
export function pluginEntryRevision(entry: InstalledPluginEntry): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(entry)).digest('hex')}`;
}

/** `<config>/plugins.json`. Each key equals its entry's `id`. */
export const pluginsManifestSchema = z.object({
  schemaVersion: z.literal(1),
  plugins: z.record(z.string(), installedPluginEntrySchema),
}).strict().refine(
  value => Object.entries(value.plugins).every(([key, entry]) => key === entry.id),
  'each plugins key must equal its entry id',
);
export type PluginsManifest = z.infer<typeof pluginsManifestSchema>;

/** The manifest a missing `plugins.json` stands for. */
export const EMPTY_PLUGINS_MANIFEST: PluginsManifest = Object.freeze({ schemaVersion: 1, plugins: Object.freeze({}) }) as PluginsManifest;

export type PluginsManifestRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly manifest: PluginsManifest }
  | { readonly kind: 'corrupt'; readonly error: string };

/**
 * Read `<config>/plugins.json` without a lock and without creating any file. `absent` when it
 * does not exist; `corrupt` when it is unreadable, not JSON, or fails the strict schema.
 * `HomeStore.writeJson` replaces it atomically, so a plain read sees one whole version.
 */
export function readPluginsManifest(home: Pick<Home, 'pluginsManifest'>): PluginsManifestRead {
  let text: string;
  try {
    text = readFileSync(home.pluginsManifest, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'corrupt', error: `cannot read it (${(error as NodeJS.ErrnoException).code ?? 'read error'})` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'corrupt', error: 'it is not valid JSON' };
  }
  const parsed = pluginsManifestSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? issue.path.join('.') : 'the file';
    return { kind: 'corrupt', error: `${where} does not match the schema${issue ? ` (${issue.message})` : ''}` };
  }
  return { kind: 'ok', manifest: parsed.data };
}

/** Whether an entry carries a trust record: a valid `trustedAt` time and a `sha256:` digest. */
export function hasTrustRecord<T extends object>(entry: T): entry is T & { trustedAt: string; digest: string } {
  const { trustedAt, digest } = entry as { trustedAt?: unknown; digest?: unknown };
  return typeof trustedAt === 'string' && z.iso.datetime().safeParse(trustedAt).success
    && typeof digest === 'string' && PLUGIN_DIGEST_PATTERN.test(digest);
}

/** `<data>/plugins/<id>/<releaseDir>`: the release directory an entry names. */
export function installedReleasePath(home: Pick<Home, 'installedPlugins'>, entry: Pick<InstalledPluginEntry, 'id' | 'releaseDir'>): string {
  return join(home.installedPlugins, entry.id, ...entry.releaseDir.split('/'));
}

/**
 * The deterministic SHA-256 tree digest of a package directory, `sha256:<hex>`. Files are
 * hashed in code-point order of their POSIX relative path as `F\0<path>\0<byteLength>\0<bytes>\0`.
 * Directories add nothing. Throws `PluginManifestError` when the tree holds a symlink, a
 * non-regular file or a bundled copy of Squawk, and a filesystem error when `root` is missing.
 */
export function pluginTreeDigest(root: string): string {
  const hash = createHash('sha256');
  for (const relative of packageTreeFiles(root)) {
    const bytes = readFileSync(join(root, ...relative.split('/')));
    hash.update('F\0');
    hash.update(relative, 'utf8');
    hash.update(`\0${bytes.length}\0`);
    hash.update(bytes);
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

/** The release directory name for a digest: its first 16 hex characters. */
export function releaseDirForDigest(digest: string): string {
  if (!PLUGIN_DIGEST_PATTERN.test(digest)) throw new Error(`Not a plugin digest: ${digest}`);
  return `releases/${digest.slice('sha256:'.length, 'sha256:'.length + 16)}`;
}

// ---- Process leases ---------------------------------------------------------------------

/** A lease file body: the process that loaded `releaseDir` of plugin `pluginId`. */
export const pluginLeaseSchema = z.object({
  pid: z.number().int().positive(),
  startToken: z.string().optional(),
  pluginId: z.string().regex(PLUGIN_ID_PATTERN),
  releaseDir: z.string().regex(PLUGIN_RELEASE_DIR_PATTERN),
}).strict();
export type PluginLeaseRecord = z.infer<typeof pluginLeaseSchema>;

/** Lease files are `<pid>-<uuid>.json`; any other name (a temp file) is not a lease. */
const LEASE_FILE = /^\d+-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.json$/;

/** `<data>/plugins/.leases/`. */
export function pluginLeasesDir(home: Pick<Home, 'installedPlugins'>): string {
  return join(home.installedPlugins, '.leases');
}

/**
 * One lease file and its state. `live`: the recorded process runs (same incarnation).
 * `stale`: it parses, and the process is gone or its start token differs. `unreadable`: it
 * does not parse or fails the schema, so its liveness is unknown; nothing deletes it, and
 * release pruning keeps every release while one exists.
 */
export type PluginLeaseState =
  | { readonly state: 'live' | 'stale'; readonly path: string; readonly lease: PluginLeaseRecord }
  | { readonly state: 'unreadable'; readonly path: string };

function classifyLease(path: string): PluginLeaseState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return { state: 'unreadable', path };
  }
  const parsed = pluginLeaseSchema.safeParse(value);
  if (!parsed.success) return { state: 'unreadable', path };
  return { state: recordedProcessLive(parsed.data) ? 'live' : 'stale', path, lease: parsed.data };
}

/** Every lease file under `<data>/plugins/.leases/` with its state. A missing folder is no lease. */
export function readPluginLeases(home: Pick<Home, 'installedPlugins'>): PluginLeaseState[] {
  const directory = pluginLeasesDir(home);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names.filter(name => LEASE_FILE.test(name)).sort()
    .flatMap(name => classifyLease(join(directory, name)) ?? []);
}

/**
 * The releases live processes hold, as `<id>/<releaseDir>` keys. `unreadable` is true while any
 * lease's liveness is unknown: a caller that prunes releases must then keep every release.
 */
export function livePluginReleases(home: Pick<Home, 'installedPlugins'>): { readonly releases: ReadonlySet<string>; readonly unreadable: boolean } {
  const releases = new Set<string>();
  let unreadable = false;
  for (const lease of readPluginLeases(home)) {
    if (lease.state === 'unreadable') unreadable = true;
    else if (lease.state === 'live') releases.add(`${lease.lease.pluginId}/${lease.lease.releaseDir}`);
  }
  return { releases, unreadable };
}

/**
 * Delete stale leases under `withHomeLock(home.data)` and return how many it deleted. It never
 * deletes a live or unreadable lease, and never a release directory.
 */
export function pruneStalePluginLeases(home: Pick<Home, 'data' | 'installedPlugins'>): number {
  if (!existsSync(pluginLeasesDir(home))) return 0;
  return withHomeLock(home.data, () => {
    let pruned = 0;
    for (const lease of readPluginLeases(home)) {
      if (lease.state !== 'stale') continue;
      rmSync(assertHomePath(home.data, lease.path), { force: true });
      pruned += 1;
    }
    return pruned;
  });
}

/** A lease this process holds. `release()` removes its file; a second call does nothing. */
export interface PluginLease {
  readonly path: string;
  readonly record: PluginLeaseRecord;
  release(): void;
}

const heldLeases = new Set<string>();
let exitHookInstalled = false;

function removeLeaseFile(path: string): void {
  heldLeases.delete(path);
  try {
    rmSync(path, { force: true });
  } catch {
    // Best effort: a lease left behind turns stale and the next prune removes it.
  }
}

/** On normal exit the process removes its own leases (best effort; a crash leaves them stale). */
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const path of [...heldLeases]) removeLeaseFile(path);
  });
}

/**
 * Record that this process uses `<data>/plugins/<pluginId>/<releaseDir>`: write
 * `<data>/plugins/.leases/<pid>-<uuid>.json` atomically (temp file and rename) under
 * `withHomeLock(home.data)`, so no prune that holds the lock can delete the release while this
 * process checks and imports it. The lease goes away on `release()` or on normal exit.
 */
export function acquirePluginLease(home: Pick<Home, 'data' | 'installedPlugins'>, target: { pluginId: string; releaseDir: string }): PluginLease {
  const startToken = ownProcessStartToken();
  const record = pluginLeaseSchema.parse({
    pid: process.pid, ...(startToken === undefined ? {} : { startToken }), pluginId: target.pluginId, releaseDir: target.releaseDir,
  });
  const path = assertHomePath(home.data, join(pluginLeasesDir(home), `${process.pid}-${randomUUID()}.json`));
  withHomeLock(home.data, () => replacePrivate(path, JSON.stringify(record)));
  heldLeases.add(path);
  installExitHook();
  let released = false;
  return {
    path,
    record,
    release() {
      if (released) return;
      released = true;
      removeLeaseFile(path);
    },
  };
}
