import * as esbuild from 'esbuild';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COCKPIT_LIBRARIES } from '../src/plugin/cockpit-modules.ts';
import * as screens from '../src/plugin/screen-build.ts';
import { bundleReports } from './bundle-reports.mjs';

export { bundleReports };

const root = resolve(import.meta.dirname, '..');
const web = resolve(root, '../web');
const requireWeb = createRequire(join(web, 'package.json'));
const read = file => readFileSync(file, 'utf8');

export function discoverScreens(features = join(root, 'src/features')) {
  return readdirSync(features).sort()
    .flatMap(id => screens.screenEntries(join(features, id, 'screen-src')).map(entry => ({ id, entry })));
}

export async function compileScreen(entry) {
  const alias = { '@hearsay-tools/squawk/plugin/contract': resolve(root, '../contract/src') };
  return (await screens.bundleScreen(esbuild, entry, root, { alias })).code;
}

/** The theme of this checkout. The package ships it as `dist/plugin/cockpit-theme.css` for `hsq plugins build`. */
export const cockpitTheme = () => screens.cockpitTheme(read(requireWeb.resolve('tailwindcss/theme.css')), read(join(web, 'src/styles/index.css')));

/** The version of each library in this checkout's cockpit. The package ships it as `dist/plugin/cockpit-libraries.json` for `hsq plugins check`. */
export const cockpitLibraries = () => Object.fromEntries(COCKPIT_LIBRARIES.map(name => [name, requireWeb(`${name}/package.json`).version]));

export const compileScreenStyle = (entry, stylePath) =>
  screens.compileScreenStyle({ esbuild, tailwind: requireWeb('tailwindcss') }, cockpitTheme(), entry, stylePath);

export async function screenAssets(id, entry) {
  const base = `dist/features/${id}`;
  const names = screens.screenAssetNames(entry);
  return [`${base}/${names.module}`, ...((await compileScreenStyle(entry)) ? [`${base}/${names.style}`] : [])];
}

export async function buildScreen(entry, out) {
  const js = await compileScreen(entry);
  const css = await compileScreenStyle(entry);
  mkdirSync(out, { recursive: true });
  const names = screens.screenAssetNames(entry);
  writeFileSync(join(out, names.module), js);
  const style = join(out, names.style);
  if (css) writeFileSync(style, css);
  else rmSync(style, { force: true });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dist = resolve(process.argv[2] ?? join(root, 'dist'));
  for (const { id, entry } of discoverScreens()) await buildScreen(entry, join(dist, 'features', id));
  mkdirSync(join(dist, 'plugin'), { recursive: true });
  writeFileSync(join(dist, 'plugin/cockpit-theme.css'), cockpitTheme());
  writeFileSync(join(dist, 'plugin/cockpit-libraries.json'), `${JSON.stringify(cockpitLibraries(), null, 2)}\n`);
  await bundleReports(dist);
}
