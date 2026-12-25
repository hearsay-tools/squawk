import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readPluginManifest } from './manifest.ts';
import type { ScreenTools } from './screen-build.ts';
import { PluginSourceError, stagePluginSource, type StageOptions } from './sources.ts';

/** The source folder of a plugin, for the author commands `hsq plugins build`, `check` and `compat` (ADR 0091). */
export interface PluginProject {
  readonly root: string;
  readonly manifest: Readonly<Record<string, unknown>>;
}

/** What an author command refuses or cannot do. Its message is for the plugin author. */
export class PluginProjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginProjectError';
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read the plugin in `folder`. A folder whose package.json names no `engines.squawk` is no plugin, so no command changes it. */
export function readPluginProject(folder: string): PluginProject {
  // esbuild names the real path of each file.
  const root = existsSync(folder) ? realpathSync(folder) : resolve(folder);
  const file = join(root, 'package.json');
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new PluginProjectError(`${file} is missing or not JSON (${(error as NodeJS.ErrnoException).code ?? 'parse error'})`);
  }
  if (!isObject(manifest)) throw new PluginProjectError(`${file} is not a JSON object`);
  if (!isObject(manifest.engines) || manifest.engines.squawk === undefined) {
    throw new PluginProjectError(`${file} has no engines.squawk, so ${root} is not a Squawk plugin`);
  }
  return { root, manifest };
}

/**
 * The package that npm publishes from the folder `root`, unpacked in `stage`. No script of the plugin
 * runs. A package that no install accepts throws `PluginManifestError`.
 */
export async function packPlugin(root: string, stage: string, options: StageOptions): Promise<string> {
  try {
    return (await stagePluginSource({ kind: 'npm', spec: root }, stage, options)).root;
  } catch (error) {
    // npm does not pack a package without a valid name or version, and does not name the field.
    if (error instanceof PluginSourceError) readPluginManifest(root);
    throw error;
  }
}

export type PluginTool = 'esbuild' | 'tailwindcss' | 'typescript';

/** The folder of the package `name` that `folder` uses: npm also installs in a folder above a workspace member. */
export function installedPackage(folder: string, name: string): string | undefined {
  const found = join(folder, 'node_modules', name);
  if (existsSync(found)) return found;
  return dirname(folder) === folder ? undefined : installedPackage(dirname(folder), name);
}

/** Node also looks in NODE_PATH. pnpm sets it, to a folder with packages that the plugin does not install. */
function resolvedFile(root: string, specifier: string): string | undefined {
  try {
    return createRequire(join(root, 'package.json')).resolve(specifier);
  } catch {
    return undefined;
  }
}

/**
 * The file that `specifier` names in the plugin's own dependencies. Squawk does not install these
 * tools, because only a plugin author needs them.
 */
function resolveTool({ root, manifest }: PluginProject, tool: PluginTool, specifier: string): string {
  const folder = installedPackage(root, tool);
  if (folder) {
    const file = resolvedFile(root, specifier);
    if (file && realpathSync(file).startsWith(realpathSync(folder) + sep)) return file;
  }
  throw new PluginProjectError(`hsq plugins needs ${tool}, which ${String(manifest.name ?? root)} does not install. Run: npm install --save-dev ${tool}`);
}

async function importTool<T>(project: PluginProject, tool: PluginTool): Promise<T> {
  const module = await import(pathToFileURL(resolveTool(project, tool, tool)).href) as T & { default?: T };
  return module.default ?? module;
}

export const pluginEsbuild = (project: PluginProject) => importTool<ScreenTools['esbuild']>(project, 'esbuild');
export const pluginTailwind = (project: PluginProject) => importTool<ScreenTools['tailwind']>(project, 'tailwindcss');

/** The `tsc` script of the plugin's TypeScript. */
export function pluginTsc(project: PluginProject): string {
  const file = resolveTool(project, 'typescript', 'typescript/package.json');
  const { bin } = JSON.parse(readFileSync(file, 'utf8')) as { bin: { tsc: string } };
  return join(dirname(file), bin.tsc);
}

/** The screens of a plugin and the files that they share with its server. */
export const SCREEN_FOLDER = 'src/screen';

/** A file that the build of Squawk writes beside this module for the author commands. */
function builtFile(name: string, content: string, moduleUrl: string): string {
  const file = fileURLToPath(new URL(name, moduleUrl));
  if (existsSync(file)) return readFileSync(file, 'utf8');
  throw new PluginProjectError(extname(fileURLToPath(moduleUrl)) === '.ts'
    ? `A source checkout has no ${content}: only a built Squawk has it (run \`npm run build\`)`
    : `This Squawk has no ${content} (${file}). Install it again.`);
}

/** The theme of the running Squawk, which its build cuts from the cockpit's styles. */
export const runningCockpitTheme = (moduleUrl: string = import.meta.url): string => builtFile('./cockpit-theme.css', 'cockpit theme', moduleUrl);

/** The version of each `COCKPIT_LIBRARIES` package in the cockpit of the running Squawk. */
export const runningCockpitLibraries = (moduleUrl: string = import.meta.url): Readonly<Record<string, string>> =>
  JSON.parse(builtFile('./cockpit-libraries.json', 'list of cockpit libraries', moduleUrl)) as Record<string, string>;
