import { build, transform } from 'esbuild';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundleReports } from './bundle-reports.mjs';

export { bundleReports };

const root = resolve(import.meta.dirname, '..');
const web = resolve(root, '../web');
const requireWeb = createRequire(join(web, 'package.json'));
const read = file => readFileSync(file, 'utf8');

export function discoverScreens(features = join(root, 'src/features')) {
  return readdirSync(features).sort().flatMap(id => {
    const dir = join(features, id, 'screen-src');
    if (!existsSync(dir)) return [];
    const entries = ['index', 'components'].flatMap(stem => {
      const files = ['tsx', 'ts'].map(ext => join(dir, `${stem}.${ext}`)).filter(file => existsSync(file));
      if (files.length > 1) throw new Error(`${dir} has two ${stem} entries`);
      return files.map(entry => ({ id, entry }));
    });
    if (!entries.length) throw new Error(`${dir} requires an index or components entry`);
    return entries;
  });
}

export async function compileScreen(entry) {
  const result = await build({
    entryPoints: [entry], write: false, bundle: true, minify: true, platform: 'browser',
    format: 'esm', target: 'es2022', jsx: 'automatic', loader: { '.css': 'empty' },
    external: ['react', 'react/jsx-runtime', 'react-router', '@hearsay-tools/squawk/cockpit-kit'],
    alias: { '@hearsay-tools/squawk/plugin/contract': resolve(root, '../contract/src') },
  });
  return result.outputFiles[0].text;
}

function screenSources(dir, stylePath) {
  const candidates = new Set();
  const styles = new Set();
  for (const name of readdirSync(dir, { recursive: true }).sort()) {
    const file = join(dir, name);
    if (name.endsWith('.css')) styles.add(file);
    if (!/\.tsx?$/.test(name) || /\.(?:test|testkit)\.tsx?$/.test(name)) continue;
    // Scan each string delimiter separately: quotes inside arbitrary variants are significant.
    const source = read(file);
    for (const delimiter of [/[\s"]+/, /[\s']+/, /[\s`]+/]) {
      for (const token of source.split(delimiter)) if (token) candidates.add(token);
    }
  }
  if (stylePath) styles.add(stylePath);
  return { candidates: [...candidates], custom: [...styles].map(read).join('\n') };
}

/** Resolve tokens without re-declaring :root. Unlayered cockpit accessibility rules win. */
export async function compileScreenStyle(entry, stylePath) {
  const { compile } = requireWeb('tailwindcss');
  const index = read(join(web, 'src/styles/index.css'));
  const variants = index.match(/^@custom-variant [^\n{]+(?:;|\{[\s\S]*?^\})/gm) ?? [];
  const themes = index.match(/^@theme\b[\s\S]*?^\}/gm) ?? [];
  const theme = [read(requireWeb.resolve('tailwindcss/theme.css')), ...themes].join('\n')
    .replace(/@theme[^{}]*\{/g, '@theme reference {');
  const compiler = await compile(`${theme}\n${variants.join('\n')}\n@layer utilities { @tailwind utilities; }`);
  const { candidates, custom } = screenSources(dirname(entry), stylePath);
  const css = compiler.build(candidates) + (custom ? `\n@layer components {${custom}}` : '');
  const { code } = await transform(css, { loader: 'css', minify: true, legalComments: 'none' });
  if (code.includes(':root')) throw new Error(`${entry} cannot redefine cockpit root tokens`);
  if (!code.trim() || code.trim() === '@layer utilities;') return '';
  // Late utilities such as .hidden must not override the cockpit sidebar's md:flex.
  return `@scope ([data-slot="plugin-screen-host"], [data-slot="plugin-component-host"]){${code.trim()}}`;
}

function assetNames(entry) {
  return /^components\.tsx?$/.test(basename(entry))
    ? { module: 'components.mjs', style: 'components.css' }
    : { module: 'screen.mjs', style: 'style.css' };
}

export async function screenAssets(id, entry) {
  const base = `dist/features/${id}`;
  const names = assetNames(entry);
  return [`${base}/${names.module}`, ...((await compileScreenStyle(entry)) ? [`${base}/${names.style}`] : [])];
}

export async function buildScreen(entry, out) {
  const js = await compileScreen(entry);
  const css = await compileScreenStyle(entry);
  mkdirSync(out, { recursive: true });
  const names = assetNames(entry);
  writeFileSync(join(out, names.module), js);
  const style = join(out, names.style);
  if (css) writeFileSync(style, css);
  else rmSync(style, { force: true });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dist = resolve(process.argv[2] ?? join(root, 'dist'));
  for (const { id, entry } of discoverScreens()) await buildScreen(entry, join(dist, 'features', id));
  await bundleReports(dist);
}
