import { statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { createKeyedRegistry } from './registry.ts';

/**
 * A browser ES module screen registered by a plugin (spike hearsay-tools/squawk#5394).
 * In built packages and host plugins `<config>/plugins/`, `entryPath` is a prebuilt `.mjs`/`.js`
 * file and `stylePath` is an optional companion `.css` file. When booting directly from
 * TypeScript source (`tsx`), `entryPath` may be a `.tsx`/`.ts` file compiled on demand.
 */
export interface CockpitModuleDefinition {
  readonly id: string;
  readonly route: string;
  /** Absolute path to the browser ES module (`.mjs`/`.js`) or source entry (`.tsx`/`.ts`). */
  readonly entryPath: string;
  /** Optional absolute path to a companion CSS stylesheet (`.css`). */
  readonly stylePath?: string | undefined;
  readonly title?: string | undefined;
}

const VALID_ENTRY_EXTS = new Set(['.mjs', '.js', '.tsx', '.ts']);

const modules = createKeyedRegistry<string, CockpitModuleDefinition>({
  name: 'Cockpit modules',
  bootHint: 'register every cockpit module, then call sealCockpitModules() at the runtime boot boundary (boot.ts).',
});

export function checkCockpitModuleRegistration(mod: CockpitModuleDefinition): void {
  if (typeof mod !== 'object' || mod === null) throw new Error('Cockpit modules: definition must be an object.');
  if (typeof mod.id !== 'string' || !/^[a-z0-9-]+$/.test(mod.id)) {
    throw new Error(`Cockpit modules: invalid id ${JSON.stringify(mod.id)}.`);
  }
  if (typeof mod.route !== 'string' || !mod.route.startsWith('/')) {
    throw new Error(`Cockpit modules: '${mod.id}' route must start with '/'.`);
  }
  if (typeof mod.entryPath !== 'string' || !isAbsolute(mod.entryPath) || !VALID_ENTRY_EXTS.has(extname(mod.entryPath))) {
    throw new Error(`Cockpit modules: '${mod.id}' entryPath must be an absolute .mjs, .js, .ts, or .tsx path.`);
  }
  let stat;
  try { stat = statSync(mod.entryPath); } catch {
    throw new Error(`Cockpit modules: '${mod.id}' entry file does not exist: ${mod.entryPath}`);
  }
  if (!stat.isFile()) throw new Error(`Cockpit modules: '${mod.id}' entryPath must be a regular file.`);
  if (mod.stylePath !== undefined) {
    if (typeof mod.stylePath !== 'string' || !isAbsolute(mod.stylePath) || extname(mod.stylePath) !== '.css') {
      throw new Error(`Cockpit modules: '${mod.id}' stylePath must be an absolute .css path.`);
    }
    let styleStat;
    try { styleStat = statSync(mod.stylePath); } catch {
      throw new Error(`Cockpit modules: '${mod.id}' style file does not exist: ${mod.stylePath}`);
    }
    if (!styleStat.isFile()) throw new Error(`Cockpit modules: '${mod.id}' stylePath must be a regular file.`);
  }
  modules.check(mod.id, mod);
}

export function registerCockpitModule(mod: CockpitModuleDefinition): void {
  checkCockpitModuleRegistration(mod);
  modules.register(mod.id, mod);
}

export function sealCockpitModules(): void { modules.seal(); }

export function registeredCockpitModules(): CockpitModuleDefinition[] {
  return modules.isSealed() ? modules.values() : [];
}

export function getCockpitModule(id: string): CockpitModuleDefinition | undefined {
  return modules.isSealed() ? modules.get(id) : undefined;
}
