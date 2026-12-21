import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseSemVer, parseSemVerRange } from './semver.ts';

/**
 * Installable plugin package manifests (spec 2026-12-21-installable-plugins § 1, ADR 0087 § 1).
 * Install, update and boot validate a plugin's `package.json` with these helpers before any
 * plugin code runs. Nothing here imports or executes the package.
 */

/** Package names that are a copy of Squawk. A plugin must never ship one (ADR 0070 single copy). */
export const SQUAWK_PACKAGE_NAMES = ['@hearsay-tools/squawk', '@wjarka/cezarion'] as const;

/** An installed plugin id: the `--name` override and every `<config>/plugins.json` key. */
export const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9._-]{0,79}$/;

/** npm's package-name rule: lowercase, URL-safe, optional scope, at most 214 characters. */
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const MAX_PACKAGE_NAME_LENGTH = 214;

/** The fallback entry files, tried in order, when `package.json` names no entry. */
export const PACKAGE_FALLBACK_ENTRIES = ['index.mjs', 'index.js'] as const;

/** Why a package was refused. S2 maps each code to its install message and exit status. */
export type PluginManifestProblem =
  | 'package-json'
  | 'name'
  | 'version'
  | 'engine'
  | 'entry'
  | 'squawk-copy'
  | 'tree';

/** A refused package. `message` names the field and value; it never contains file content. */
export class PluginManifestError extends Error {
  constructor(readonly problem: PluginManifestProblem, message: string) {
    super(message);
    this.name = 'PluginManifestError';
  }
}

/** The fields of a valid plugin `package.json` that install records and boot checks. */
export interface PluginManifest {
  readonly name: string;
  readonly version: string;
  /** The declared `engines.squawk` range text, as written. */
  readonly squawkEngine: string;
  /** The entry file: a normalized POSIX path relative to the package root, ending in `.mjs` or `.js`. */
  readonly entry: string;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A short, safe description of a JSON value for an error line. */
export function describeValue(value: unknown): string {
  if (value === undefined) return 'missing';
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** Whether `name` is a valid npm package name. */
export function isPackageName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= MAX_PACKAGE_NAME_LENGTH && PACKAGE_NAME_PATTERN.test(name);
}

/**
 * The default plugin id for a package name: the unscoped name (`@scope/squawk-plugin-reports`
 * gives `squawk-plugin-reports`). Undefined when that name is not a valid id; install then
 * needs `--name <id>`.
 */
export function defaultPluginId(packageName: string): string | undefined {
  const unscoped = packageName.startsWith('@') ? packageName.slice(packageName.indexOf('/') + 1) : packageName;
  return PLUGIN_ID_PATTERN.test(unscoped) ? unscoped : undefined;
}

/**
 * The declared `engines.squawk` range of a parsed `package.json`, or a refusal that names the
 * value found. A missing, non-string, empty or unparseable range is refused.
 */
export function readSquawkEngine(packageJson: unknown): { ok: true; range: string } | { ok: false; declared: string } {
  const engines = isObject(packageJson) ? packageJson.engines : undefined;
  const value = isObject(engines) ? engines.squawk : undefined;
  if (typeof value === 'string' && parseSemVerRange(value)) return { ok: true, range: value };
  return { ok: false, declared: describeValue(value) };
}

/**
 * Normalize a declared entry path to a POSIX path inside the package root, or undefined when it
 * is absolute, leaves the root, or is not a `.mjs` or `.js` file.
 */
export function normalizePluginEntry(entry: unknown): string | undefined {
  if (typeof entry !== 'string' || entry === '' || entry.includes('\0') || entry.includes('\\')) return undefined;
  if (posix.isAbsolute(entry) || /^[a-zA-Z]:/.test(entry)) return undefined;
  const normalized = posix.normalize(entry);
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return undefined;
  if (normalized.split('/').includes('..')) return undefined;
  return /\.(?:mjs|js)$/.test(normalized) ? normalized : undefined;
}

/** `exports["."]` (or a string `exports`) as one path, preferring `import` over `default`. */
function exportsEntry(exportsField: unknown): unknown {
  if (typeof exportsField === 'string') return exportsField;
  if (!isObject(exportsField)) return undefined;
  const dot = '.' in exportsField ? exportsField['.'] : exportsField;
  if (typeof dot === 'string') return dot;
  if (isObject(dot)) return dot.import ?? dot.default;
  return undefined;
}

function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The entry file of a package: `squawk.entry`, then `exports["."]`, then `main`, then
 * `index.mjs` or `index.js`. The first declared field decides; it must name a regular file
 * inside `root` ending in `.mjs` or `.js`.
 */
export function resolvePluginEntry(packageJson: Json, root: string): string {
  const squawk = isObject(packageJson.squawk) ? packageJson.squawk : undefined;
  const declared = squawk?.entry ?? exportsEntry(packageJson.exports) ?? packageJson.main;
  if (declared === undefined) {
    const fallback = PACKAGE_FALLBACK_ENTRIES.find(file => isRegularFile(join(root, file)));
    if (!fallback) throw new PluginManifestError('entry', `package.json names no entry and ${PACKAGE_FALLBACK_ENTRIES.join(' and ')} are missing`);
    return fallback;
  }
  const entry = normalizePluginEntry(declared);
  if (!entry) throw new PluginManifestError('entry', `entry ${describeValue(declared)} must be a relative .mjs or .js file inside the package`);
  if (!isRegularFile(join(root, ...entry.split('/')))) throw new PluginManifestError('entry', `entry ${entry} is not a regular file in the package`);
  return entry;
}

/** Refuse a package that depends on a copy of Squawk at run time (ADR 0070 single copy). */
function assertNoSquawkDependency(packageJson: Json): void {
  for (const field of ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies'] as const) {
    const value = packageJson[field];
    const names = Array.isArray(value) ? value : isObject(value) ? Object.keys(value) : [];
    const copy = names.find(name => (SQUAWK_PACKAGE_NAMES as readonly unknown[]).includes(name));
    if (copy !== undefined) {
      throw new PluginManifestError('squawk-copy', `${field} lists ${String(copy)}; put it in devDependencies, because plugins run against the running Squawk`);
    }
  }
}

/**
 * Validate a parsed plugin `package.json` whose package root is `root` and return its manifest.
 * Throws `PluginManifestError` for the first refused field. Reads only `root` for the entry file.
 */
export function validatePluginManifest(packageJson: unknown, root: string): PluginManifest {
  if (!isObject(packageJson)) throw new PluginManifestError('package-json', 'package.json is not a JSON object');
  const { name, version } = packageJson;
  if (!isPackageName(name)) throw new PluginManifestError('name', `name ${describeValue(name)} is not a valid npm package name`);
  if (typeof version !== 'string' || !parseSemVer(version) || version.trim() !== version) {
    throw new PluginManifestError('version', `version ${describeValue(version)} is not a semver version`);
  }
  const engine = readSquawkEngine(packageJson);
  if (!engine.ok) throw new PluginManifestError('engine', `engines.squawk ${engine.declared} is not a semver range`);
  assertNoSquawkDependency(packageJson);
  return { name, version, squawkEngine: engine.range, entry: resolvePluginEntry(packageJson, root) };
}

/** Read and validate `<root>/package.json`. */
export function readPluginManifest(root: string): PluginManifest {
  let packageJson: unknown;
  try {
    packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch (error) {
    throw new PluginManifestError('package-json', `package.json is missing or not JSON (${(error as NodeJS.ErrnoException).code ?? 'parse error'})`);
  }
  return validatePluginManifest(packageJson, root);
}

/** Whether a POSIX relative path is inside a bundled copy of Squawk (`node_modules/<squawk>/...`). */
function insideSquawkCopy(relative: string): boolean {
  const parts = relative.split('/');
  for (let index = 0; index < parts.length - 1; index += 1) {
    if (parts[index] !== 'node_modules') continue;
    const scoped = `${parts[index + 1]}/${parts[index + 2] ?? ''}`;
    if ((SQUAWK_PACKAGE_NAMES as readonly string[]).includes(scoped)) return true;
  }
  return false;
}

/** Code-point order of UTF-8 bytes, identical on every platform and locale. */
function byBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Every regular file under a package root as normalized POSIX relative paths, in code-point
 * order. Enforces tree hygiene: a symlink, FIFO, socket or device anywhere in the tree, or a
 * bundled copy of Squawk under `node_modules/`, throws `PluginManifestError('tree')`. v1 refuses
 * every symlink, so the tree digest covers regular-file bytes only. A missing root throws too.
 */
export function packageTreeFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (relative: string): void => {
    const absolute = relative === '' ? root : join(root, ...relative.split('/'));
    for (const name of readdirSync(absolute)) {
      const child = relative === '' ? name : `${relative}/${name}`;
      const stat = lstatSync(join(absolute, name));
      if (stat.isSymbolicLink()) throw new PluginManifestError('tree', `${child} is a symlink; plugin packages hold regular files only`);
      if (stat.isDirectory()) {
        if (insideSquawkCopy(`${child}/`)) throw new PluginManifestError('squawk-copy', `${child} bundles a copy of Squawk; plugins run against the running Squawk`);
        walk(child);
      } else if (stat.isFile()) {
        files.push(child);
      } else {
        throw new PluginManifestError('tree', `${child} is not a regular file or directory`);
      }
    }
  };
  if (!lstatSync(root).isDirectory()) throw new PluginManifestError('tree', 'the package root is not a directory');
  walk('');
  return files.sort(byBytes);
}
