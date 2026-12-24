import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PluginProjectError, pluginEsbuild, pluginTailwind, pluginTsc, readPluginProject, runningCockpitTheme, SCREEN_FOLDER } from './plugin-project.ts';
import { bundleScreen, compileScreenStyle, screenAssetNames, screenEntries } from './screen-build.ts';

const SERVER_CONFIG = 'tsconfig.build.json';

/**
 * `hsq plugins build`: write `dist/` of the plugin in `folder` and return the names of its screen
 * files. `tsc` writes one module for each server file. It finds every input and tool before it
 * deletes the old `dist/`.
 */
export async function buildPlugin(folder: string, theme: () => string = runningCockpitTheme): Promise<string[]> {
  const project = readPluginProject(folder);
  const { root } = project;
  if (!existsSync(join(root, SERVER_CONFIG))) {
    throw new PluginProjectError(`${join(root, SERVER_CONFIG)} is missing. It names the server files of the plugin, without ${SCREEN_FOLDER}/`);
  }
  const tsc = pluginTsc(project);
  const screens = await compileScreens(project, theme);

  const dist = join(root, 'dist');
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist);
  const { status, signal, error } = spawnSync(process.execPath, [tsc, '-p', SERVER_CONFIG, '--rootDir', 'src', '--outDir', 'dist'], { cwd: root, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new PluginProjectError(`tsc -p ${SERVER_CONFIG} ended with ${signal ?? `code ${status}`}`);
  for (const [name, text] of screens) writeFileSync(join(dist, name), text);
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
