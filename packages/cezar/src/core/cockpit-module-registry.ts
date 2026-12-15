/**
 * Spike prototype B (hearsay-tools/squawk#5381): register-then-seal registry of plugin-shipped
 * browser ES module screens. The server serves the registered entry file from the plugin folder;
 * the cockpit dynamically imports it at runtime.
 */
import { statSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { createKeyedRegistry } from './registry.ts';

export interface CockpitModuleDefinition {
  readonly id: string;
  readonly route: string;
  /** Absolute path to the prebuilt browser ES module inside the plugin folder. */
  readonly entryPath: string;
  readonly title?: string | undefined;
}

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
  if (typeof mod.entryPath !== 'string' || !isAbsolute(mod.entryPath) || !['.mjs', '.js'].includes(extname(mod.entryPath))) {
    throw new Error(`Cockpit modules: '${mod.id}' entryPath must be an absolute .mjs or .js path.`);
  }
  let stat;
  try { stat = statSync(mod.entryPath); } catch { throw new Error(`Cockpit modules: '${mod.id}' entry file does not exist: ${mod.entryPath}`); }
  if (!stat.isFile()) throw new Error(`Cockpit modules: '${mod.id}' entryPath must be a regular file.`);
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
