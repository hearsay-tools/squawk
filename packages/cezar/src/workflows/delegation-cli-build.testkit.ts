import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, transform } from 'esbuild';
import { bundledFeatureFolders } from '../plugin/bundled-features.ts';
import { bundledRunnerFolders } from '../plugin/bundled-runners.ts';
import { PLUGIN_ENTRY_SUBPATHS } from '../plugin/resolve-hook.ts';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const entry = join(sourceRoot, 'index.ts');

/** Modules that find plugin entries next to themselves: they take URLs inside the build directory. */
const RELOCATED = new Set(['plugin/bundled-features.ts', 'plugin/bundled-runners.ts', 'plugin/resolve-hook.ts']);

interface PluginFolder { readonly kind: 'runners' | 'features'; readonly id: string; readonly entry: string }

function pluginFolders(): PluginFolder[] {
  return [
    ...bundledRunnerFolders().map(folder => ({ kind: 'runners' as const, id: folder.id, entry: folder.entry })),
    ...bundledFeatureFolders().map(folder => ({ kind: 'features' as const, id: folder.id, entry: folder.entry })),
  ];
}

/** Each output name and its source: the CLI, the plugin kit entries and each bundled runner or feature. */
function entryPoints(cli: string, folders: readonly PluginFolder[]): Record<string, string> {
  const points: Record<string, string> = { cli, 'contract/index': join(sourceRoot, '../../contract/src/index.ts') };
  for (const stem of new Set(Object.values(PLUGIN_ENTRY_SUBPATHS))) points[`plugin/${stem}`] = join(sourceRoot, 'plugin', `${stem}.ts`);
  for (const folder of folders) points[`${folder.kind}/${folder.id}/plugin`] = folder.entry;
  return points;
}

/** The loader's `index.mjs` for a compiled plugin, with the `displayOrder` line the runner reader parses as text. */
function writePluginIndex(directory: string, folder: PluginFolder): void {
  const order = readFileSync(folder.entry, 'utf8').split('\n').filter(line => line.startsWith('export const displayOrder = '));
  mkdirSync(join(directory, folder.kind, folder.id), { recursive: true });
  writeFileSync(join(directory, folder.kind, folder.id, 'index.mjs'), [...order, "export { default } from './plugin.mjs';", ''].join('\n'));
}

function moduleUrl(directory: string, path: string): string {
  const name = relative(sourceRoot, path).split(sep).join('/');
  return pathToFileURL(RELOCATED.has(name) ? join(directory, `${name.slice(0, -'.ts'.length)}.mjs`) : path).href;
}

/**
 * Compile once for a fixture. The CLI, the plugin kit and the bundled runners and features share
 * one module graph, so a CLI child loads no TypeScript at runtime. Each module keeps its source
 * URL as its asset base, except the modules that locate plugin entries.
 */
export async function buildDelegationCli(sourceEntry: string = entry) {
  const directory = mkdtempSync(join(tmpdir(), 'cez-delegation-cli-'));
  const close = () => rmSync(directory, { recursive: true, force: true });
  try {
    symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(directory, 'node_modules'), 'junction');
    const folders = pluginFolders();
    await build({
      entryPoints: entryPoints(sourceEntry, folders), outdir: directory, outExtension: { '.js': '.mjs' },
      chunkNames: 'chunks/[name]-[hash]', splitting: true, bundle: true,
      platform: 'node', format: 'esm', packages: 'external',
      plugins: [{ name: 'source-module-urls', setup(builder) {
        builder.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
          const result = await transform(readFileSync(path, 'utf8'), {
            loader: 'ts', format: 'esm',
            define: { 'import.meta.url': JSON.stringify(moduleUrl(directory, path)) },
          });
          return { contents: result.code, loader: 'js' };
        });
      } }],
    });
    for (const folder of folders) writePluginIndex(directory, folder);
    return { entry: join(directory, 'cli.mjs'), close };
  } catch (error) { close(); throw error; }
}
