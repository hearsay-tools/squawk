import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { ImportKind, Message } from 'esbuild';
import { COCKPIT_LIBRARIES, COCKPIT_MODULES } from './cockpit-modules.ts';
import { assertAcceptedPackage } from './installer.ts';
import { runningSquawkVersion } from './loader.ts';
import { PluginManifestError, SQUAWK_PACKAGE_NAMES } from './manifest.ts';
import {
  installedPackage, packPlugin, pluginEsbuild, PluginProjectError, readPluginProject, runningCockpitLibraries, SCREEN_FOLDER, type PluginProject,
} from './plugin-project.ts';
import { ENTRY_STABILITY } from './public-entries.ts';
import { bundleScreen, screenAssetNames, screenEntries, type ScreenTools } from './screen-build.ts';
import { parseSemVer, satisfiesRange } from './semver.ts';
import { runCommand } from './sources.ts';

/** The rules of `hsq plugins check`. A name is stable: a plugin's own scripts can read it from `--json`. */
export const PACKAGE_RULES = [
  /** `hsq plugins install` refuses the package. */
  'manifest',
  /** A file has an error, so no other rule can read it. */
  'syntax',
  'peer-dependency',
  'lifecycle-script',
  'package-files',
  'squawk-entry',
  'computed-import',
  'shipped-import',
  'bundle-source',
  /** A screen is built and tested with a library that the cockpit has in another version. */
  'cockpit-version',
] as const;
export type PackageRule = typeof PACKAGE_RULES[number];

/** One reason why a package is not ready. `file` is relative to the plugin, with `/` separators. */
export interface PackageProblem {
  readonly file: string;
  /** The line of a Squawk path or of an error in the source. */
  readonly line?: number;
  readonly rule: PackageRule;
  readonly message: string;
}

export interface CheckOptions {
  /** Accept Squawk entries that any release can change. */
  readonly allowUnstable?: boolean;
  /** The version that `engines.squawk` must match. Default: the running Squawk. */
  readonly squawkVersion?: string;
  /** The version of each cockpit library, by package name. Default: those of the running Squawk. */
  readonly cockpitLibraries?: Readonly<Record<string, string>>;
}

type Json = Readonly<Record<string, unknown>>;

const SQUAWK = '@hearsay-tools/squawk';
/** The names of Squawk's packages in its repository. */
const INTERNAL_NAMES = ['@open-mercato/', '@wjarka/cezarion'];
const LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishOnly', 'prepack', 'postpack'];
const ALLOWED_FILE = /^(?:package\.json|(?:README|LICENSE|CHANGELOG)[^/]*|(?:dist|node_modules)\/.+)$/;
/** `scheduler` is a part of React that no plugin installs itself. */
const ONE_COPY_PACKAGES = [...COCKPIT_LIBRARIES, 'scheduler'];
const CONSTANTS_FILE = 'src/constants.ts';

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const slashes = (path: string) => path.split(sep).join('/');

function filesBelow(root: string, folder = ''): string[] {
  const dir = join(root, folder);
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => slashes(relative(root, join(entry.parentPath, entry.name)))).sort();
}

/** Why a plugin may not use this Squawk path, or undefined when it may or when it is no Squawk path. */
export function squawkImportProblem(specifier: string, allowUnstable = false): string | undefined {
  if (specifier !== SQUAWK && !specifier.startsWith(`${SQUAWK}/`)) {
    const internal = INTERNAL_NAMES.some(name => specifier.startsWith(name)) || specifier.split('/').includes('node_modules');
    return internal ? `uses the private module ${specifier}` : undefined;
  }
  const stability = ENTRY_STABILITY.get(specifier.replace(SQUAWK, '.'));
  if (stability === 'stable' || (stability === 'unstable' && allowUnstable)) return undefined;
  return stability === 'unstable'
    ? `uses the unstable Squawk entry ${specifier}, which any release can change (--allow-unstable accepts it)`
    : `uses the private Squawk entry ${specifier}`;
}

const esbuildErrors = (error: unknown) => (error as { errors?: readonly Message[] }).errors ?? [];

/** `work`, or the errors that esbuild found in the files that it read. An error without a place belongs to `file`. */
async function orEsbuildProblems(file: string, rule: PackageRule, work: () => Promise<PackageProblem[]>): Promise<PackageProblem[]> {
  try {
    return await work();
  } catch (error) {
    const errors = esbuildErrors(error);
    if (errors.length === 0) throw error;
    return errors.map(({ text, location }) => ({ file: location?.file ?? file, ...(location ? { line: location.line } : {}), rule, message: text }));
  }
}

interface FileImports {
  readonly specifiers: readonly string[];
  /** The packages that this file imports and `root` does not have. */
  readonly missing: ReadonlySet<string>;
  /** Whether an import names its module with an expression. */
  readonly computed: boolean;
}

const COMPUTED_IMPORTS = { 'unsupported-dynamic-import': 'warning', 'unsupported-require-call': 'warning' } as const;
const isPackageImport = (specifier: string) => !specifier.startsWith('.') && !isBuiltin(specifier);

/** The imports of one file, as esbuild parses them. TypeScript's type-only imports are not among them. */
export async function readImports(esbuild: ScreenTools['esbuild'], root: string, file: string): Promise<FileImports> {
  const specifiers = new Set<string>();
  const missing = new Set<string>();
  const inspected = Symbol('inspected');
  try {
    const { warnings } = await esbuild.build({
      absWorkingDir: root, entryPoints: [join(root, file)], bundle: true, write: false, outdir: 'out', format: 'esm', platform: 'node',
      jsx: 'automatic', logLevel: 'silent', logOverride: COMPUTED_IMPORTS,
      plugins: [{
        name: 'imports',
        setup(build) {
          const installed = async (path: string, options: { kind: ImportKind; importer: string; resolveDir: string }) => {
            const found = await build.resolve(path, { ...options, pluginData: inspected });
            return found.errors.length === 0 && resolve(found.path).startsWith(root + sep);
          };
          build.onResolve({ filter: /./ }, async ({ path, kind, importer, resolveDir, pluginData }) => {
            if (kind === 'entry-point' || pluginData === inspected) return undefined;
            specifiers.add(path);
            if (isPackageImport(path) && !(await installed(path, { kind, importer, resolveDir }))) missing.add(path);
            return { path, external: true };
          });
        },
      }],
    });
    return { specifiers: [...specifiers], missing, computed: warnings.some(warning => warning.id in COMPUTED_IMPORTS) };
  } catch (error) {
    // esbuild reads import(`./${name}.js`) as a search for files, and fails when it finds none.
    const errors = esbuildErrors(error);
    if (errors.length === 0 || !errors.every(({ text }) => text.startsWith('Could not resolve ') && text.includes('*'))) throw error;
    return { specifiers: [...specifiers], missing, computed: true };
  }
}

/** A comment or a string, whichever starts first: a comment can hold quotes, and a string can hold `//`. */
const COMMENT_OR_STRING = /\/\*[\s\S]*?\*\/|\/\/.*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;

/**
 * The strings that are exactly a Squawk path with an entry, and their first lines. They include the
 * types and the mocks, which esbuild does not report.
 */
export function quotedSquawkEntries(source: string): Map<string, number> {
  const lines = new Map<string, number>();
  for (const { 0: text, index } of source.matchAll(COMMENT_OR_STRING)) {
    const path = text.slice(1, -1);
    if (path.startsWith(`${SQUAWK}/`) && !lines.has(path)) lines.set(path, source.slice(0, index).split('\n').length);
  }
  return lines;
}

/** The package that a bundle input belongs to, or undefined for a file of the plugin. */
function inputPackage(input: string): { name: string; path: string } | undefined {
  const at = input.lastIndexOf('node_modules/');
  if (at === -1) return undefined;
  const parts = input.slice(at + 'node_modules/'.length).split('/');
  const name = parts.splice(0, parts[0]!.startsWith('@') ? 2 : 1).join('/');
  return { name, path: parts.join('/') };
}

/** Why the browser module of a screen may not contain this source file, or undefined. */
export function bundleInputProblem(input: string): string | undefined {
  const owner = inputPackage(input);
  if (!owner) {
    return input.startsWith(`${SCREEN_FOLDER}/`) || input === CONSTANTS_FILE
      ? undefined : `contains the server file ${input}; a screen can share only ${CONSTANTS_FILE} with the server`;
  }
  if (ONE_COPY_PACKAGES.includes(owner.name)) return `contains a second copy of ${owner.name} (${input})`;
  if ((SQUAWK_PACKAGE_NAMES as readonly string[]).includes(owner.name) && !owner.path.startsWith('dist/contract/pure/')) return `contains the Squawk file ${input}`;
  return undefined;
}

interface Checked {
  readonly project: PluginProject;
  /** The unpacked package, as an install has it. */
  readonly packed: string;
  readonly files: readonly string[];
  readonly screens: readonly string[];
  readonly esbuild: ScreenTools['esbuild'];
  readonly options: CheckOptions;
}

function manifestProblems({ project: { manifest }, packed, options }: Checked): PackageProblem[] {
  const problems: PackageProblem[] = [];
  const add = (rule: PackageRule, text: string) => problems.push({ file: 'package.json', rule, message: text });
  try {
    assertAcceptedPackage(packed, options.squawkVersion ?? runningSquawkVersion());
  } catch (error) {
    add('manifest', message(error).replace(/\.$/, ''));
  }
  const peers = isObject(manifest.peerDependencies) ? Object.keys(manifest.peerDependencies) : [];
  if (peers.length > 0) add('peer-dependency', `has the peer dependencies ${peers.join(', ')}, which no install supplies`);
  const scripts = isObject(manifest.scripts) ? manifest.scripts : {};
  for (const script of LIFECYCLE_SCRIPTS) if (scripts[script]) add('lifecycle-script', `has the lifecycle script ${script}, which Squawk does not run`);
  return problems;
}

/** Whether the cockpit has what a screen can use of `version`: the same major version, and no older minor version. */
function cockpitHas(cockpit: string, version: string): boolean {
  const built = parseSemVer(version);
  return built !== undefined && satisfiesRange(cockpit, `^${built.major}.${built.minor}.0`);
}

/** The version in the package.json of `folder`. A broken install can have none. */
function installedVersion(folder: string): string {
  try {
    const { version } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as Json;
    if (typeof version === 'string') return version;
  } catch { /* The message names it. */ }
  return '(unknown version)';
}

/** npm does not compare these versions, because Squawk declares no dependency on the libraries. */
function versionProblems({ project: { root }, screens, options }: Checked): PackageProblem[] {
  const installed = screens.length === 0 ? [] : COCKPIT_LIBRARIES.flatMap(name => {
    const folder = installedPackage(root, name);
    return folder ? [{ name, version: installedVersion(folder) }] : [];
  });
  if (installed.length === 0) return [];
  const cockpit = options.cockpitLibraries ?? runningCockpitLibraries();
  const wrong = installed.filter(({ name, version }) => !cockpitHas(cockpit[name]!, version));
  if (wrong.length === 0) return [];
  const has = wrong.map(({ name }) => `${name} ${cockpit[name]}`).join(', ');
  return [{
    file: 'package.json', rule: 'cockpit-version',
    message: `installs ${wrong.map(({ name, version }) => `${name} ${version}`).join(', ')}, but the cockpit of Squawk ${options.squawkVersion ?? runningSquawkVersion()} has ${has}. `
      + `Run: npm install --save-dev --save-exact ${wrong.map(({ name }) => `${name}@${cockpit[name]}`).join(' ')}`,
  }];
}

/** Every file that an install needs, as a pattern on the packed files. */
function requiredFiles({ project, screens }: Checked): Array<{ file: string; pattern: RegExp }> {
  const exact = (file: string) => ({ file, pattern: new RegExp(`^${file.replaceAll('.', '\\.')}$`) });
  return [
    { file: 'README.md', pattern: /^README[^/]*$/ },
    { file: 'LICENSE', pattern: /^LICENSE[^/]*$/ },
    ...screens.map(screenAssetNames).flatMap(({ module, style }) => [
      exact(`dist/${module}`),
      // A screen without styles has no stylesheet.
      ...(existsSync(join(project.root, 'dist', style)) ? [exact(`dist/${style}`)] : []),
    ]),
  ];
}

function fileProblems(checked: Checked): PackageProblem[] {
  const { files } = checked;
  return [
    ...files.filter(file => !ALLOWED_FILE.test(file)).map(file => ({ file, rule: 'package-files' as const, message: 'is in the package, which ships only dist/, node_modules/, package.json, README, LICENSE and CHANGELOG' })),
    ...requiredFiles(checked).filter(({ pattern }) => !files.some(file => pattern.test(file)))
      .map(({ file }) => ({ file, rule: 'package-files' as const, message: 'is not in the package' })),
  ];
}

const COMPUTED = 'has a computed import, which no check can read';

async function sourceProblems({ project: { root }, esbuild, options }: Checked): Promise<PackageProblem[]> {
  const sources = ['src', 'test'].flatMap(folder => filesBelow(root, folder)).filter(file => /\.[cm]?[jt]sx?$/.test(file));
  const found = await Promise.all(sources.map(file => orEsbuildProblems(file, 'syntax', async () => {
    const { specifiers, computed } = await readImports(esbuild, root, file);
    const lines = quotedSquawkEntries(readFileSync(join(root, file), 'utf8'));
    return [
      ...[...new Set([...specifiers, ...lines.keys()])].flatMap((path): PackageProblem[] => {
        const problem = squawkImportProblem(path, options.allowUnstable);
        const line = lines.get(path);
        return problem ? [{ file, ...(line === undefined ? {} : { line }), rule: 'squawk-entry', message: problem }] : [];
      }),
      ...(computed ? [{ file, rule: 'computed-import' as const, message: COMPUTED }] : []),
    ];
  })));
  return found.flat();
}

const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Why a shipped file may not import `specifier`: an install has only the package, Node and Squawk. */
export function shippedImportProblem(specifier: string, from: { root: string; file: string; screen: boolean; missing: ReadonlySet<string> }): string | undefined {
  if (from.screen) return COCKPIT_MODULES.includes(specifier) ? undefined : `imports ${specifier}, which the cockpit does not supply`;
  if (specifier.startsWith('.')) {
    const target = resolve(from.root, dirname(from.file), specifier);
    return target.startsWith(from.root + sep) && isFile(target) ? undefined : `imports the missing file ${specifier}`;
  }
  return from.missing.has(specifier) && !specifier.startsWith(`${SQUAWK}/`) ? `imports ${specifier}, which an install does not have` : undefined;
}

async function shippedProblems({ packed, files, screens, esbuild, options }: Checked): Promise<PackageProblem[]> {
  const modules = screens.map(entry => `dist/${screenAssetNames(entry).module}`);
  const shipped = files.filter(file => /\.[cm]?js$/.test(file) && !file.split('/').includes('node_modules'));
  const found = await Promise.all(shipped.map(file => orEsbuildProblems(file, 'syntax', async () => {
    const { specifiers, missing, computed } = await readImports(esbuild, packed, file);
    const screen = modules.includes(file);
    return [
      ...specifiers.flatMap((specifier): PackageProblem[] => {
        const shippedProblem = shippedImportProblem(specifier, { root: packed, file, screen, missing });
        if (shippedProblem) return [{ file, rule: 'shipped-import', message: shippedProblem }];
        const entryProblem = squawkImportProblem(specifier, options.allowUnstable);
        return entryProblem ? [{ file, rule: 'squawk-entry', message: entryProblem }] : [];
      }),
      ...(computed ? [{ file, rule: 'computed-import' as const, message: COMPUTED }] : []),
    ];
  })));
  return found.flat();
}

async function bundleProblems({ project: { root }, screens, esbuild }: Checked): Promise<PackageProblem[]> {
  const found = await Promise.all(screens.map(entry => orEsbuildProblems(slashes(relative(root, entry)), 'bundle-source', async () => {
    const { inputs } = await bundleScreen(esbuild, entry, root, { logLevel: 'silent' });
    return inputs.map(bundleInputProblem).filter(problem => problem !== undefined)
      .map(problem => ({ file: `dist/${screenAssetNames(entry).module}`, rule: 'bundle-source' as const, message: problem }));
  })));
  return found.flat();
}

function readScreens({ root }: PluginProject): { screens: string[]; problems: PackageProblem[] } {
  try {
    return { screens: screenEntries(join(root, SCREEN_FOLDER)), problems: [] };
  } catch (error) {
    return { screens: [], problems: [{ file: SCREEN_FOLDER, rule: 'package-files', message: message(error) }] };
  }
}

/** Check the package that is unpacked in `packed` against the sources of its project. */
export async function checkPackedPlugin(project: PluginProject, packed: string, options: CheckOptions = {}): Promise<PackageProblem[]> {
  const { screens, problems } = readScreens(project);
  const checked: Checked = { project, packed, options, files: filesBelow(packed), screens, esbuild: await pluginEsbuild(project) };
  return [
    ...problems,
    ...manifestProblems(checked), ...versionProblems(checked), ...fileProblems(checked),
    ...(await Promise.all([sourceProblems(checked), shippedProblems(checked), bundleProblems(checked)])).flat(),
  ];
}

const manifestProblem = (error: Error): PackageProblem[] => [{ file: 'package.json', rule: 'manifest', message: error.message }];

/**
 * `hsq plugins check`: pack the plugin in `folder` as npm publishes it, and return every problem of
 * that package. It throws only when it cannot check: npm, esbuild or the file system fails.
 */
export async function checkPlugin(folder: string, options: CheckOptions = {}): Promise<PackageProblem[]> {
  let project: PluginProject;
  try {
    project = readPluginProject(folder);
  } catch (error) {
    if (error instanceof PluginProjectError) return manifestProblem(error);
    throw error;
  }
  const stage = mkdtempSync(join(realpathSync(tmpdir()), 'hsq-plugin-check-'));
  try {
    return await checkPackedPlugin(project, await packPlugin(project.root, stage, { run: runCommand, env: process.env }), options);
  } catch (error) {
    if (error instanceof PluginManifestError) return manifestProblem(error);
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
