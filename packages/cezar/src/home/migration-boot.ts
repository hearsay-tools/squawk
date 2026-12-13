import { commandText } from './command.ts';
import type { Home } from './home.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveHome } from './resolve.ts';
import { assertNoMigration } from './migration-guard.ts';
import { migrationHolderLive } from './migration-claim.ts';
import { readInstallMarker, type InstallMarker } from './install-marker.ts';
import { readMigrationRecord } from './migration-record.ts';
import { migrateLegacyHome, type ManagedInstall } from './migrate.ts';
import { legacyHomeEmpty } from './migration-plan.ts';
import { finishDeferredAccounts } from './migration-accounts.ts';
import { listServerInstances } from '../server-install/state.ts';
import { MIGRATABLE_PLATFORM_IDS } from '../server-install/types.ts';

export interface MigrationBootOptions { legacy?: Home; deferFresh?: boolean }
export type MigrationBootResult = { kind: 'ready' } | { kind: 'staged' } | { kind: 'fresh'; prepare: () => void } | { kind: 'legacy'; home: Home };

/**
 * A staged group reads the target without writes. A legacy home that records an installed server with group migration support
 * keeps serving until `hsq server-migrate` commits the target: only that command stops the group,
 * stages the home and rolls every instance back on failure (spec §4 "Server installs").
 */
export function prepareMigrationHome(install: ManagedInstall, home: Home, env: NodeJS.ProcessEnv, {
  deferFresh = false, legacy = resolveHome({ purpose: 'cli', env, layout: 'legacy' }),
}: MigrationBootOptions = {}): MigrationBootResult {
  if (migrationHolderLive(legacy.root)) assertNoMigration(legacy.root);
  if (migrationHolderLive(home.config)) assertNoMigration(home.config);
  // The serve lifecycle prepares the selected home again. Never migrate a legacy fallback into itself.
  if (home.layout === 'legacy') return { kind: 'ready' };
  const marker = readInstallMarker(home.config);
  legacy = recordedSource(home, legacy, marker);
  // Only a finished commit:false copy is a staged server group. A crashed or failed run leaves a
  // pending home without stagedAt, or a stale claim: restart it at step 4 (spec §4 step 3).
  if (isStagedHome(home, legacy, marker)) return { kind: 'staged' };
  if (marker?.state !== 'committed' && hasInstalledServer(legacy)) {
    console.warn(commandText(existsSync(join(home.config, 'install.json.failed'))
      ? `[hsq] server migration was rolled back; serving legacy home ${legacy.root}. Run hsq server-migrate to retry.`
      : `[hsq] ${legacy.root} records a server install; using it until hsq server-migrate moves every instance and the home as one group. Run hsq server-migrate.`));
    return { kind: 'legacy', home: legacy };
  }
  if (deferFresh && !marker && !legacySourceExists(home, legacy)) {
    return { kind: 'fresh', prepare: () => {
      // A legacy server install or a staged group can appear before the first write. Never write the split home then.
      if (prepareMigrationHome(install, home, env, { legacy }).kind === 'ready') return;
      throw new Error(commandText(`[hsq] refusing to write home ${home.root}: a server install in ${legacy.root} must move first. Run hsq server-migrate.`));
    } };
  }
  return migrateAtBoot(install, home, legacy, env);
}

/** An explicit HSQ_HOME is its own source (resolveHome): its root exists, but it is a legacy source only once it holds a legacy file. */
function legacySourceExists(home: Home, legacy: Home): boolean {
  if (!existsSync(legacy.root)) return false;
  const ownRoot = home.rootOverride !== undefined && resolve(home.rootOverride) === resolve(legacy.root);
  return !ownRoot || !legacyHomeEmpty(legacy);
}

/** The migration source for `home`: the one its install marker records, or the env's legacy home. */
export function migrationSource(home: Home, env: NodeJS.ProcessEnv): Home {
  return recordedSource(home, resolveHome({ purpose: 'cli', env, layout: 'legacy' }), readInstallMarker(home.config));
}

/** A committed, pending or rolled-back home names its source. A later launch may name only
 *  HSQ_HOME, so the env no longer selects it; a pending or rolled-back migration continues from
 *  the source it started with. A rollback renames the marker to `install.json.failed`, which keeps
 *  `migratedFrom` even when the rollback came before the migration record was written. */
function recordedSource(home: Home, legacy: Home, marker: InstallMarker | undefined): Home {
  const rolledBack = !marker && existsSync(join(home.config, 'install.json.failed'));
  const source = marker?.state ? marker.migratedFrom
    : rolledBack ? failedMarkerSource(home) ?? readMigrationRecord(home)?.legacyRoot : undefined;
  if (!source || resolve(source) === resolve(legacy.root)) return legacy;
  return resolveHome({ purpose: 'cli', env: { CEZ_HOME: source }, layout: 'legacy' });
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
function migrateAtBoot(install: ManagedInstall, home: Home, legacy: Home, env: NodeJS.ProcessEnv): MigrationBootResult {
  try {
    migrateLegacyHome(install, legacy, home, { env });
    finishDeferredAccounts(legacy, home);
    return { kind: 'ready' };
  } catch (error) {
    if (!UNWRITABLE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    const committed = readInstallMarker(home.config)?.state === 'committed';
    console.warn(`[hsq] cannot finish the home migration from ${legacy.root} to ${home.root} (${(error as Error).message}); `
      + (committed ? 'serving the migrated home.' : `serving ${legacy.root} until both homes are writable.`));
    return committed ? { kind: 'ready' } : { kind: 'legacy', home: legacy };
  }
}

/** Only a completed server install needs the explicit group migration command. */
function hasInstalledServer(legacy: Home): boolean {
  return listServerInstances(legacy).some(({ state }) =>
    state.installed && !state.dryRun && MIGRATABLE_PLATFORM_IDS.some((id) => id === state.platform));
}

/** A crash without stagedAt must restart migration instead of serving partial copies. */
function isStagedHome(home: Home, legacy: Home, marker: InstallMarker | undefined): boolean {
  return marker?.state === 'pending' && !existsSync(join(legacy.root, '.migrating'))
    && readMigrationRecord(home)?.stagedAt !== undefined;
}
