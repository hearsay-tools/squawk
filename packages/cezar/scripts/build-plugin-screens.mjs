/**
 * Spike hearsay-tools/squawk#5394: Bundle each feature's browser screen (`screen-src/*.tsx`)
 * into a self-contained ES module (`dist/features/<id>/screen.mjs` + optional `style.css`)
 * that binds React, React Router, and `@hearsay-tools/squawk/cockpit-kit` through the cockpit's
 * browser import map.
 *
 * Also compiles Tailwind v4 utilities referenced by `screen-src/` against the cockpit's `@theme`
 * tokens (without preflight) and concatenates any custom route stylesheet, so the module never
 * relies on `packages/web` scanning its folder.
 */
import { build, transform } from 'esbuild';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = process.argv[2] ? resolve(process.argv[2]) : resolve(root, 'dist');
const webRoot = resolve(root, '../web');
const contractSrcDir = resolve(root, '../contract/src');
const CONTRACT_PREFIX = '@hearsay-tools/squawk/plugin/contract/';

const EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-router',
  '@hearsay-tools/squawk/cockpit-kit',
];

const SCREENS = [
  {
    id: 'automations',
    srcDir: resolve(root, 'src/features/automations/screen-src'),
    entry: resolve(root, 'src/features/automations/screen-src/automations-route.tsx'),
    outfile: resolve(distDir, 'features/automations/screen.mjs'),
    cssIn: resolve(root, 'src/features/automations/screen-src/automations.css'),
    cssOut: resolve(distDir, 'features/automations/style.css'),
  },
  {
    id: 'reports',
    srcDir: resolve(root, 'src/features/reports/screen-src'),
    entry: resolve(root, 'src/features/reports/screen-src/reports-screen.tsx'),
    outfile: resolve(distDir, 'features/reports/screen.mjs'),
  },
];

async function compilePluginCss(srcDir, customCssPath) {
  const twUrl = pathToFileURL(resolve(webRoot, 'node_modules/tailwindcss/dist/lib.mjs')).href;
  const { compile } = await import(twUrl);
  const webIndexCss = readFileSync(resolve(webRoot, 'src/styles/index.css'), 'utf8');
  const utilitiesCss = readFileSync(resolve(webRoot, 'node_modules/tailwindcss/utilities.css'), 'utf8');
  const themeCss = readFileSync(resolve(webRoot, 'node_modules/tailwindcss/theme.css'), 'utf8');
  const variants = [...webIndexCss.matchAll(/^@custom-variant\b[^\n]*(?:\n[\s\S]*?\n\})?/gm)].map(m => m[0]);
  const themes = [...webIndexCss.matchAll(/^@theme\b[\s\S]*?^\}/gm)].map(m => m[0]);
  // Use `@theme reference` so Tailwind resolves cockpit tokens without re-emitting `:root`
  // declarations that would override cockpit light/dark, density, or 44px touch-target rules.
  const refTheme = `${themeCss}\n${themes.join('\n')}`.replace(/@theme(?:\s+(?:static|inline|default))*\s*\{/g, '@theme reference {');
  const compiler = await compile(`${refTheme}\n${variants.join('\n')}\n@layer utilities {\n${utilitiesCss}\n}`);
  const candidates = new Set();
  for (const f of readdirSync(srcDir)) {
    if (!/\.(ts|tsx)$/.test(f)) continue;
    const txt = readFileSync(resolve(srcDir, f), 'utf8');
    for (const token of txt.split(/[\s"'`]+/)) {
      if (token.length > 0 && token.length < 120) candidates.add(token);
    }
  }
  const utilities = compiler.build([...candidates]);
  const custom = customCssPath && existsSync(customCssPath) ? readFileSync(customCssPath, 'utf8') : '';
  const combined = `${utilities}\n${custom}`;
  const minified = await transform(combined, { loader: 'css', minify: true });
  return minified.code;
}

for (const screen of SCREENS) {
  if (!existsSync(screen.entry)) continue;
  mkdirSync(dirname(screen.outfile), { recursive: true });
  await build({
    entryPoints: [screen.entry],
    outfile: screen.outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    minify: true,
    external: EXTERNALS,
    plugins: [
      {
        name: 'squawk-plugin-screen-resolve',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'ignore-css' }));
          b.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
          b.onResolve({ filter: /^@hearsay-tools\/squawk\/plugin\/contract\// }, (args) => {
            const sub = args.path.slice(CONTRACT_PREFIX.length);
            return { path: resolve(contractSrcDir, `${sub}.ts`) };
          });
        },
      },
    ],
  });
  if (screen.cssOut) {
    const css = await compilePluginCss(screen.srcDir, screen.cssIn);
    writeFileSync(screen.cssOut, css, 'utf8');
  }
}
