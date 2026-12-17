import { readFileSync } from 'node:fs';
import type { Home } from './home/home.ts';
import * as migration from './home/migrate.ts';
import * as boot from './home/migration-boot.ts';
import * as cli from './home/migration-cli.ts';
import { launcherFile, pathHook, writeLaunchers } from './managed-install/launcher.ts';
import { readManifest, PACKAGE_NAME } from './managed-install/layout.ts';
import { listServerInstances } from './server-install/state.ts';
import { MIGRATABLE_PLATFORM_IDS } from './server-install/types.ts';

/** Only a completed server install needs the explicit group migration command. */
function hasInstalledServer(legacy: Home): boolean {
  return listServerInstances(legacy, path => readFileSync(path, 'utf8')).some(({ state }) =>
    state.installed && !state.dryRun && MIGRATABLE_PLATFORM_IDS.some((id) => id === state.platform));
}

// Forward at call time so spies such as the writeLaunchers crash injection see the live binding.
const install: boot.MigrationInstall = {
  hasInstalledServer,
  PACKAGE_NAME,
  readManifest: (id, env, home) => readManifest(id, env, home),
  writeLaunchers: (env, home) => writeLaunchers(env, home),
  launcherFile: (dir, name) => launcherFile(dir, name),
  pathHook: (dir, env) => pathHook(dir, env),
};

export function migrateLegacyHome(legacy: Home, target: Home, options?: migration.MigrationOptions) {
  return migration.migrateLegacyHome(install, legacy, target, options);
}

export function commitLegacyMigration(target: Home, env?: NodeJS.ProcessEnv) {
  migration.commitLegacyMigration(install, target, env);
}

export function prepareMigrationHome(home: Home, env: NodeJS.ProcessEnv, options?: boot.MigrationBootOptions) {
  return boot.prepareMigrationHome(install, home, env, options);
}

export function runMigrationCommand(argv: string[], env: NodeJS.ProcessEnv, target?: Home, legacy?: Home) {
  return cli.runMigrationCommand(install, argv, env, target, legacy);
}
