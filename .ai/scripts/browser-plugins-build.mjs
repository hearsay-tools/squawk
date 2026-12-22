import { existsSync, linkSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { declarations, installation, resolvePlugins } from './browser-plugins.mjs';

const server = resolve(import.meta.dirname, '../../packages/cezar');
const src = join(server, 'src');
const plugins = resolve(import.meta.dirname, '../../plugins');

/** An explicit folder is the only one read, as in `bundledFeatureFolders()`. */
export function selectedFeatures(key, features) {
  const available = [features ?? join(src, 'features'), ...(features ? [] : [plugins])].flatMap(dir => readdirSync(dir)).sort();
  if (key === 'default') return available;
  const ids = key === 'core' ? [] : key.split(',');
  for (const id of ids) {
    if (!available.includes(id) || !/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`Unknown browser plugin: ${id}`);
  }
  return ids;
}

// Include only requested roots. Keep the package's exclusions (tests, lint,
// screen sources) and reject any import that brings another feature back.
function configure(out, ids) {
  const roots = readdirSync(src, { withFileTypes: true }).filter(entry => entry.name !== 'features')
    .map(entry => join(src, entry.name, entry.isDirectory() ? '**/*.ts' : ''));
  const include = [...roots.filter(path => path.endsWith('.ts')), ...ids.map(id => join(src, 'features', id, '**/*.ts'))];
  writeFileSync(join(out, 'tsconfig.json'), JSON.stringify({ extends: join(server, 'tsconfig.json'), include }));
}

export async function buildScreens(out, ids, build, features = join(src, 'features')) {
  const screens = join(out, 'screen-sources');
  mkdirSync(screens);
  const packaged = ids.filter(id => !existsSync(join(features, id)));
  for (const id of ids) if (!packaged.includes(id)) symlinkSync(join(features, id), join(screens, id), 'dir');
  for (const { id, entry } of build.discoverScreens(screens)) await build.buildScreen(entry, join(out, 'dist/features', id));
  if (packaged.includes('reports')) await build.bundleReports(join(out, 'dist'));
}

// Hard links keep module URLs (including child CLI paths) inside the installation.
// Symlinking JS would resolve them back into the complete build instead.
function linkTree(source, dest, omit = '') {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name === omit || entry.name.endsWith('.d.ts') || entry.name.endsWith('.js.map')) continue;
    const from = join(source, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) linkTree(from, to);
    else linkSync(from, to);
  }
}

export function installSets(out, key, ids) {
  const dist = join(out, 'dist');
  const features = join(dist, 'features');
  const emitted = existsSync(features) ? readdirSync(features).sort() : [];
  if (emitted.join() !== ids.join() || ids.some(id => !existsSync(join(features, id, 'index.js')))) {
    throw new Error(`Expected browser features [${ids}], emitted [${emitted}]`);
  }
  const sets = new Map(Object.keys(declarations).map(spec => {
    const plugins = resolvePlugins(spec);
    return [installation(plugins), plugins];
  }));
  for (const [name, plugins] of sets) {
    if (!plugins || !plugins.every(id => ids.includes(id))) continue;
    const dir = join(out, 'sets', name);
    linkTree(dist, join(dir, 'dist'), 'features');
    for (const id of plugins) linkTree(join(features, id), join(dir, 'dist/features', id));
    for (const asset of ['web', 'scripts', 'node_modules', 'package.json']) {
      symlinkSync(`../../${asset}`, join(dir, asset), asset === 'package.json' ? 'file' : 'dir');
    }
  }
  // In a focused run the shared browser provider needs only core, never the
  // union of several private installations. Default runs retain the full CLI.
  if (key !== 'default' && emitted.length) renameSync(features, join(out, 'compiled-features'));
  writeFileSync(join(out, 'installation'), key);
}

if (import.meta.main) {
  const [command, out] = process.argv.slice(2);
  const key = process.env.E2E_PLUGIN_SET || 'default';
  if (command === 'configure') configure(out, selectedFeatures(key));
  else if (command === 'screens') await buildScreens(out, selectedFeatures(key), await import('../../packages/cezar/scripts/build-plugin-screens.mjs'));
  else if (command === 'install') installSets(out, key, selectedFeatures(key));
  else throw new Error(`Unknown browser build step: ${command}`);
}
