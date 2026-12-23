import { registerHooks } from 'node:module';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PURE_CONTRACT_MODULES, CONTRACT_ENTRIES } from './contract-modules.ts';

/** The primary public plugin entry (spec 2026-11-24-plugin-loader-and-runner-kit § 4). */
export const PLUGIN_ENTRY_SPECIFIER = '@hearsay-tools/squawk/plugin';

/**
 * Allowed `@hearsay-tools/squawk/plugin*` specifiers and their module stem next to this file.
 * Narrow subpaths keep `bootRuntime()` and runner `definition.ts` modules off eager
 * `node:child_process`, TOML/YAML parsers, managed-CLI storage, Pi RPC, and ACP code.
 */
export const PLUGIN_ENTRY_SUBPATHS: Readonly<Record<string, string>> = {
  [PLUGIN_ENTRY_SPECIFIER]: 'index',
  '@hearsay-tools/squawk/plugin/runtime': 'runtime',
  '@hearsay-tools/squawk/plugin/model-settings': 'model-settings',
  '@hearsay-tools/squawk/plugin/managed-cli': 'managed-cli',
  '@hearsay-tools/squawk/plugin/pi-rpc': 'pi-rpc',
  '@hearsay-tools/squawk/plugin/feature': 'feature',
  '@hearsay-tools/squawk/plugin/cli': 'cli-kit',
  '@hearsay-tools/squawk/plugin/acp': 'acp',
  '@hearsay-tools/squawk/plugin/test': 'test-kit',
};

/** The browser test kit. Only a build bundles it, so a source checkout has no module to resolve it to. */
const COCKPIT_TEST_KIT = '@hearsay-tools/squawk/cockpit-kit/test';

/**
 * The running copy's plugin entry: `<stem>.ts` next to this file under source (tsx, Node type
 * stripping, Vitest), `<stem>.js` next to it under the built `dist/`.
 */
export function runningPluginEntryUrl(moduleUrl: string = import.meta.url, stem = 'index'): string {
  return new URL(`./${stem}${extname(fileURLToPath(moduleUrl))}`, moduleUrl).href;
}

let installed = false;

/** Squawk's own package. Any specifier in it outside the allowlisted plugin entries is refused. */
const PACKAGE_NAME = '@hearsay-tools/squawk';

/** Resolve only the running kit. Source uses individual modules; only schema entries share a bundle. */
export function resolvePluginEntry(specifier: string, moduleUrl = import.meta.url): string | undefined {
  if (specifier !== PACKAGE_NAME && !specifier.startsWith(`${PACKAGE_NAME}/`)) return undefined;
  if (Object.hasOwn(PLUGIN_ENTRY_SUBPATHS, specifier)) return runningPluginEntryUrl(moduleUrl, PLUGIN_ENTRY_SUBPATHS[specifier]);
  if (specifier === COCKPIT_TEST_KIT) {
    if (extname(fileURLToPath(moduleUrl)) === '.ts') throw new Error(`Cannot import ${specifier} from a source checkout: only a built Squawk has it (run \`npm run build\`).`);
    return new URL('../cockpit-kit-test.js', moduleUrl).href;
  }
  const contract = CONTRACT_ENTRIES.get(specifier);
  if (contract) {
    const ext = extname(fileURLToPath(moduleUrl));
    const built = PURE_CONTRACT_MODULES.includes(contract) ? `pure/${contract}` : 'index';
    const path = ext === '.ts' ? `../../../contract/src/${contract}.ts` : `../contract/${built}${ext}`;
    return new URL(path, moduleUrl).href;
  }
  throw new Error(`Cannot import ${specifier}: a plugin imports Squawk only from ${PLUGIN_ENTRY_SPECIFIER} (or its documented kit subpaths).`);
}

/**
 * Map the allowlisted `@hearsay-tools/squawk/plugin*` entries to the running copy for every later
 * import in this process, so a plugin outside the repository and a built-in runner share one set
 * of module state. Any other specifier in the package (its root or an unknown subpath) is refused:
 * an installed copy would split process state. Installs once; a second call does nothing. Loads no
 * runner code.
 */
export function installPluginResolveHook(): void {
  if (installed) return;
  installed = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const target = resolvePluginEntry(specifier);
      if (target !== undefined) return { url: target, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
}
