import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ScreenTools } from './screen-build.ts';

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
  const root = resolve(folder);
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

export type PluginTool = 'esbuild' | 'tailwindcss' | 'typescript';

/**
 * The file that `specifier` names in the plugin's own dependencies. Squawk does not install these
 * tools, because only a plugin author needs them.
 */
function resolveTool({ root, manifest }: PluginProject, tool: PluginTool, specifier: string): string {
  try {
    return createRequire(join(root, 'package.json')).resolve(specifier);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    throw new PluginProjectError(`hsq plugins needs ${tool}, which ${String(manifest.name ?? root)} does not install. Run: npm install --save-dev ${tool}`);
  }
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

/** The theme of the running Squawk, which its build cuts from the cockpit's styles. */
export function runningCockpitTheme(moduleUrl: string = import.meta.url): string {
  const file = fileURLToPath(new URL('./cockpit-theme.css', moduleUrl));
  if (existsSync(file)) return readFileSync(file, 'utf8');
  throw new PluginProjectError(extname(fileURLToPath(moduleUrl)) === '.ts'
    ? 'A source checkout has no cockpit theme: only a built Squawk has it (run `npm run build`)'
    : `This Squawk has no cockpit theme (${file}). Install it again.`);
}
