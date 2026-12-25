import { build } from 'esbuild';
import { copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dirname;

/** The cockpit import map has these four modules and no other. */
export const COCKPIT_MODULES = ['react', 'react/jsx-runtime', 'react-router', '@hearsay-tools/squawk/cockpit-kit'];

/** Writes the whole package output. Squawk supplies every external module when it loads the plugin. */
export async function buildReports(out = join(root, 'dist')) {
  rmSync(out, { recursive: true, force: true });
  await Promise.all([
    build({
      absWorkingDir: root, entryPoints: ['src/index.ts'], outfile: join(out, 'index.js'), bundle: true,
      platform: 'node', format: 'esm', target: 'es2022', external: ['@hearsay-tools/squawk/*'],
    }),
    build({
      absWorkingDir: root, entryPoints: ['src/screen/index.tsx'], outfile: join(out, 'screen.mjs'), bundle: true, minify: true,
      platform: 'browser', format: 'esm', target: 'es2022', jsx: 'automatic',
      external: COCKPIT_MODULES,
    }),
  ]);
  copyFileSync(join(root, 'src/screen/style.css'), join(out, 'style.css'));
}

if (import.meta.main) await buildReports();
