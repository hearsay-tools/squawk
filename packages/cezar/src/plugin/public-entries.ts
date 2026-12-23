import { CONTRACT_ENTRIES } from './contract-modules.ts';

/** `stable`: a breaking change follows semver (ADR 0087 § 3). `unstable`: any release may change it. */
export type EntryStability = 'stable' | 'unstable' | 'not a plugin entry';

/** An `exports` target of package.json: a module whose declarations sit beside it, or both files. */
export type ExportTarget = string | { readonly types: string; readonly default: string };
export type PackageExports = Readonly<Record<string, ExportTarget>>;

const PACKAGE_NAME = '@hearsay-tools/squawk';
const STABLE_CONTRACTS: readonly string[] = ['attention-constants', 'project-limits', 'zoned-time'];

/**
 * The stability of every package.json export, by export key (spec 2026-12-21-installable-plugins § 4).
 * The build writes each value into the entry's declarations; `check:pack` compares both with the exports.
 */
export const ENTRY_STABILITY: ReadonlyMap<string, EntryStability> = new Map<string, EntryStability>([
  ['.', 'not a plugin entry'],
  ['./app-type', 'not a plugin entry'],
  ['./package.json', 'not a plugin entry'],
  ['./plugin', 'stable'],
  ['./plugin/feature', 'stable'],
  ['./plugin/cli', 'stable'],
  ['./plugin/test', 'stable'],
  ['./cockpit-kit', 'stable'],
  ['./cockpit-kit/test', 'stable'],
  ['./plugin/runtime', 'unstable'],
  ['./plugin/model-settings', 'unstable'],
  ['./plugin/managed-cli', 'unstable'],
  ['./plugin/pi-rpc', 'unstable'],
  ['./plugin/acp', 'unstable'],
  ...Array.from(CONTRACT_ENTRIES, ([specifier, module]): [string, EntryStability] =>
    [specifier.replace(PACKAGE_NAME, '.'), STABLE_CONTRACTS.includes(module) ? 'stable' : 'unstable']),
]);

const packagePath = (target: string) => target.replace(/^\.\//, '');

/** The declaration file of an export, as a path in the package. A JSON export has none. */
export function declarationFile(target: ExportTarget): string | undefined {
  if (typeof target !== 'string') return packagePath(target.types);
  return target.endsWith('.js') ? packagePath(target).replace(/\.js$/, '.d.ts') : undefined;
}

/** Every file an export needs in the package: its module and its declarations. */
export function exportedFiles(target: ExportTarget): string[] {
  const declaration = declarationFile(target);
  return [packagePath(typeof target === 'string' ? target : target.default), ...(declaration ? [declaration] : [])];
}

const MARK = /^\/\*\* @stability (stable|unstable) \*\/\n/;

/** The stability a built declaration file states, or undefined when it has no mark. */
export function readStabilityMark(declarations: string): string | undefined {
  return MARK.exec(declarations)?.[1];
}

/** `declarations` with its mark as the first line. A second build replaces the first one's mark. */
export function markStability(declarations: string, stability: EntryStability): string {
  return `/** @stability ${stability} */\n${declarations.replace(MARK, '')}`;
}
