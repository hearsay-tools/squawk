import type { Home } from './home/home.ts';
import * as migration from './home/migrate.ts';
import * as boot from './home/migration-boot.ts';
import * as cli from './home/migration-cli.ts';
import { launcherFile, pathHook, writeLaunchers } from './managed-install/launcher.ts';
import { readManifest, PACKAGE_NAME } from './managed-install/layout.ts';

const install: migration.ManagedInstall = {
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
