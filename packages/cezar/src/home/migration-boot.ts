import { MIGRATION_CLI } from './migration-cli.ts';
import type { Home } from './home.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveHome } from './resolve.ts';
import { assertNoMigration } from './migration-guard.ts';
import { migrationHolderLive } from './migration-claim.ts';
import { readInstallMarker, type InstallMarker } from './install-marker.ts';
import { readMigrationRecord } from './migration-record.ts';
import { migrateLegacyHome, prepareFreshHome, type ManagedInstall } from './migrate.ts';
import { legacyHomeEmpty } from './migration-plan.ts';
import { finishDeferredAccounts } from './migration-accounts.ts';

export interface MigrationInstall extends ManagedInstall {
  hasInstalledServer(legacy: Home): boolean;
}

export interface MigrationBootOptions { legacy?: Home; deferFresh?: boolean }
export type MigrationBootResult = { kind: 'ready' } | { kind: 'staged' } | { kind: 'fresh'; prepare: () => void };

function migrationRequired(legacy: Home, server = false): Error {
  return new Error(`[hsq] Cannot use legacy home ${legacy.root}. Run ${MIGRATION_CLI} ${server ? 'server-migrate' : 'migrate'} first.`);
}

/** Only an existing migration may resume here. A staged server group reads the target without writes. */
export function prepareMigrationHome(install: MigrationInstall, home: Home, env: NodeJS.ProcessEnv, {
  deferFresh = false, legacy = resolveHome({ purpose: 'cli', env, layout: 'legacy' }),
}: MigrationBootOptions = {}): MigrationBootResult {
  if (migrationHolderLive(legacy.root)) assertNoMigration(legacy.root);
  if (migrationHolderLive(home.config)) assertNoMigration(home.config);
  if (home.layout === 'legacy') throw migrationRequired(home, install.hasInstalledServer(home));
  const marker = readInstallMarker(home.config);
  const source = recordedSource(home, marker);
  if (source) legacy = sourceHome(legacy, source);
  // An empty backup identifies a fresh split install. Never publish MOVED into its parent.
  if (marker?.state === 'committed' && readMigrationRecord(home)?.backup === '') return { kind: 'ready' };
  if (isStagedHome(home, legacy, marker)) return { kind: 'staged' };
  if (marker?.state !== 'committed' && install.hasInstalledServer(legacy)) throw migrationRequired(legacy, true);
  if (source) return migrateAtBoot(install, home, legacy, env, true);
  return freshHome(install, home, legacy, env, marker, deferFresh);
}

/** A damaged migration marker is not authority to replace any saved files. */
function freshHome(install: MigrationInstall, home: Home, legacy: Home, env: NodeJS.ProcessEnv,
  marker: InstallMarker | undefined, deferFresh: boolean): MigrationBootResult {
  if (marker?.state || existsSync(join(home.config, 'install.json.failed')) || hasLegacyData(legacy)) throw migrationRequired(legacy);
  if (deferFresh && !marker) {
    return { kind: 'fresh', prepare: () => {
      // A server or a migration can appear between a conditional read and its first write.
      if (prepareMigrationHome(install, home, env, { legacy }).kind !== 'ready') throw migrationRequired(legacy, true);
    } };
  }
  return migrateAtBoot(install, home, legacy, env, false);
}

function hasLegacyData(legacy: Home): boolean {
  return !legacyHomeEmpty(legacy) || ['versions', 'tracker-connections', 'application-updates']
    .some(path => existsSync(resolve(legacy.root, path)));
}

/** The migration source for `home`: the one its install marker records, or the env's legacy home. */
export function migrationSource(home: Home, env: NodeJS.ProcessEnv): Home {
  const legacy = resolveHome({ purpose: 'cli', env, layout: 'legacy' });
  const source = recordedSource(home, readInstallMarker(home.config));
  return source ? sourceHome(legacy, source) : legacy;
}

/** A committed, pending or rolled-back home names its source. A later launch may name only
 *  HSQ_HOME, so the env no longer selects it; a pending or rolled-back migration continues from
 *  the source it started with. A rollback renames the marker to `install.json.failed`, which keeps
 *  `migratedFrom` even when the rollback came before the migration record was written. */
function recordedSource(home: Home, marker: InstallMarker | undefined): string | undefined {
  const rolledBack = !marker?.state && existsSync(join(home.config, 'install.json.failed'));
  return marker?.state ? marker.migratedFrom
    : rolledBack ? failedMarkerSource(home) ?? readMigrationRecord(home)?.legacyRoot : undefined;
}

function sourceHome(legacy: Home, source: string): Home {
  if (resolve(source) === resolve(legacy.root)) return legacy;
  return resolveHome({ purpose: 'cli', env: { HSQ_HOME: source }, layout: 'legacy' });
}

/** The `migratedFrom` a rolled-back marker kept. A marker that does not parse names no source. */
function failedMarkerSource(home: Home): string | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(join(home.config, 'install.json.failed'), 'utf8'));
    const source = (value as { migratedFrom?: unknown } | null)?.migratedFrom;
    return typeof source === 'string' && source ? source : undefined;
  } catch { return undefined; }
}

const UNWRITABLE = new Set(['EROFS', 'EACCES', 'EPERM']);

/** Zero config: a read-only home degrades the cockpit, never fails the boot. */
function migrateAtBoot(install: ManagedInstall, home: Home, legacy: Home, env: NodeJS.ProcessEnv, resume: boolean): MigrationBootResult {
  try {
    if (resume) {
      migrateLegacyHome(install, legacy, home, { env });
      finishDeferredAccounts(legacy, home);
    } else prepareFreshHome(legacy, home);
    return { kind: 'ready' };
  } catch (error) {
    if (!UNWRITABLE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    const committed = readInstallMarker(home.config)?.state === 'committed';
    if (resume && !committed) throw migrationRequired(legacy);
    console.warn(`[hsq] cannot prepare ${home.root} (${(error as Error).message}); `
      + (committed ? 'serving the migrated home.' : 'continuing without a writable home.'));
    return { kind: 'ready' };
  }
}

/** A crash without stagedAt must restart migration instead of serving partial copies. */
function isStagedHome(home: Home, legacy: Home, marker: InstallMarker | undefined): boolean {
  return marker?.state === 'pending' && !existsSync(join(legacy.root, '.migrating'))
    && readMigrationRecord(home)?.stagedAt !== undefined;
}
