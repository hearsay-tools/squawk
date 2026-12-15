/**
 * Spike prototype B (hearsay-tools/squawk#5381): Bundle the reports plugin's browser screen
 * (`src/features/reports/screen-src/reports-screen.tsx`) into a self-contained ES module
 * (`dist/features/reports/screen.mjs`) that binds React to the cockpit host runtime.
 */
import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(root, 'src/features/reports/screen-src/reports-screen.tsx');
const outfile = resolve(root, 'dist/features/reports/screen.mjs');

const hostReactPlugin = {
  name: 'squawk-host-react',
  setup(b) {
    b.onResolve({ filter: /^react(?:\/jsx-runtime)?$/ }, (args) => ({
      path: args.path,
      namespace: 'squawk-host-react',
    }));
    b.onLoad({ filter: /.*/, namespace: 'squawk-host-react' }, (args) => {
      if (args.path === 'react/jsx-runtime') {
        return {
          contents: `const jr = globalThis.__SQUAWK_PLUGIN_HOST__.jsxRuntime; export const jsx = jr.jsx; export const jsxs = jr.jsxs; export const Fragment = jr.Fragment;`,
          loader: 'js',
        };
      }
      return {
        contents: `const R = globalThis.__SQUAWK_PLUGIN_HOST__.React; export default R; export const { useState, useEffect, useRef, useMemo, useCallback, useContext, Fragment, createElement } = R;`,
        loader: 'js',
      };
    });
  },
};

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  jsx: 'automatic',
  plugins: [hostReactPlugin],
});

console.log('build-reports-screen ok -> dist/features/reports/screen.mjs');
