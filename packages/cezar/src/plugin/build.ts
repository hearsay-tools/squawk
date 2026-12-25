import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PluginProjectError, pluginEsbuild, pluginTailwind, pluginTsc, readPluginProject, runningCockpitTheme, SCREEN_FOLDER } from './plugin-project.ts';
import { bundleScreen, compileScreenStyle, screenAssetNames, screenEntries } from './screen-build.ts';

const SERVER_CONFIG = 'tsconfig.build.json';
/** The new files until the build is done. It is beside dist/, so that the paths in source maps are the same there. */
const BUILD_FOLDER = '.hsq-build';
/** The old dist/ while the new one takes its place. */
const OLD_FOLDER = `${BUILD_FOLDER}-old`;
const BUILD_INFO = join(BUILD_FOLDER, 'tsconfig.tsbuildinfo');
/**
 * What the plugin's config cannot change: tsc writes every module. An incremental build with the state
 * of an earlier build writes only the changed ones, so its state is in the new folder.
 */
const EMIT_ALL = ['--noEmit', 'false', '--emitDeclarationOnly', 'false', '--incremental', '--tsBuildInfoFile', BUILD_INFO];

/**
 * `hsq plugins build`: write `dist/` of the plugin in `folder` and return the names of its screen
 * files. `tsc` writes one module for each server file. The new files replace the old `dist/` only
 * when every step is done.
 */
export async function buildPlugin(folder: string, theme: () => string = runningCockpitTheme, warn: (line: string) => void = console.warn): Promise<string[]> {
  const project = readPluginProject(folder);
  const { root } = project;
  const dist = join(root, 'dist');
  const old = join(root, OLD_FOLDER);
  // A build that was killed while it replaced dist/ leaves only the old one.
  if (existsSync(old) && !existsSync(dist)) renameSync(old, dist);
  if (!existsSync(join(root, SERVER_CONFIG))) {
    throw new PluginProjectError(`${join(root, SERVER_CONFIG)} is missing. It names the server files of the plugin, without ${SCREEN_FOLDER}/`);
  }
  const tsc = pluginTsc(project);
  const screens = await compileScreens(project, theme);

  const output = join(root, BUILD_FOLDER);
  // A killed build leaves its folder.
  rmSync(output, { recursive: true, force: true });
  try {
    mkdirSync(output);
    const ignore = join(output, '.gitignore');
    writeFileSync(ignore, '*\n');
    const { status, signal, error } = spawnSync(process.execPath, [tsc, '-p', SERVER_CONFIG, '--rootDir', 'src', '--outDir', BUILD_FOLDER, ...EMIT_ALL], { cwd: root, stdio: 'inherit' });
    if (error) throw error;
    if (status !== 0) throw new PluginProjectError(`tsc -p ${SERVER_CONFIG} ended with ${signal ?? `code ${status}`}`);
    for (const [name, text] of screens) writeFileSync(join(output, name), text);
    // npm also reads this file, and would leave out all of dist/.
    rmSync(ignore);
    rmSync(join(root, BUILD_INFO));
    // A removal can fail halfway, so the old dist/ makes room as a whole.
    rmSync(old, { recursive: true, force: true });
    if (existsSync(dist)) renameSync(dist, old);
    try {
      renameSync(output, dist);
    } catch (error) {
      if (existsSync(old)) renameSync(old, dist);
      throw error;
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
  try {
    rmSync(old, { recursive: true, force: true });
  } catch (error) {
    warn(`dist/ is new, but the old one could not be removed. Remove ${old} before the next build: ${String(error)}`);
  }
  return [...screens.keys()];
}

async function compileScreens(project: ReturnType<typeof readPluginProject>, theme: () => string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const entries = screenEntries(join(project.root, SCREEN_FOLDER));
  if (entries.length === 0) return files;
  const tools = { esbuild: await pluginEsbuild(project), tailwind: await pluginTailwind(project) };
  const css = theme();
  for (const entry of entries) {
    const names = screenAssetNames(entry);
    files.set(names.module, (await bundleScreen(tools.esbuild, entry, project.root)).code);
    const style = await compileScreenStyle(tools, css, entry);
    if (style) files.set(names.style, style);
  }
  return files;
}
