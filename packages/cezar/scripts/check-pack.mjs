#!/usr/bin/env node
// Tarball bundle check (`npm run check:pack`, last leg of `npm run build`):
// fail loudly when the published package would ship without the built UI —
// phase R1 of the cockpit redesign once published a tarball with no cockpit
// in it, and this pins that bug class before every publish (prepublishOnly →
// build → check:pack).
//
// Asks npm itself what it would pack (`npm pack --dry-run --json`) and hands
// the file list to the pure, unit-tested decision in src/pack-check.ts.
// Imports from dist/, so it must run AFTER `tsc` — `npm run build` orders
// tsc → build:web → check:pack, which also guarantees web/dist exists in a
// fresh checkout by the time the check looks for it.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { findPackGaps } from '../dist/pack-check.js';
import { declarationFile } from '../dist/plugin/public-entries.js';
import { bundledRunnerIds } from '../dist/plugin/bundled-runners.js';
import { bundledFeatureFolders } from '../dist/plugin/bundled-features.js';
import { listRunnerAssets } from './copy-runner-assets.mjs';
import { discoverScreens, screenAssets } from './build-plugin-screens.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Under `npm run`, npm_execpath is npm's own cli.js — running it through
// process.execPath works on every platform (no .cmd shim needed on Windows).
// pnpm 12 sets npm_execpath to a native executable; these operations need npm.
const npmExecpath = /(?:^|[\\/])npm-cli\.js$/.test(process.env.npm_execpath ?? '')
  ? process.env.npm_execpath : undefined;
const packArgs = ['pack', '--dry-run', '--json'];
const npmCli = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const stdout = npmExecpath
  ? execFileSync(process.execPath, [npmExecpath, ...packArgs], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  : execFileSync(npmCli, packArgs, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' });

/** @type {{ files?: { path: string }[] }[]} */
const reports = JSON.parse(stdout);
const files = (reports[0]?.files ?? []).map((f) => f.path);
if (files.length === 0) {
  console.error('check:pack: `npm pack --dry-run --json` reported no files — refusing to publish an empty package');
  process.exit(1);
}

// The bundled runners the source declares: each must ship its built plugin entry and copied .mjs assets.
const srcRunnersDir = path.join(repoRoot, 'src/runners');
const runnerIds = bundledRunnerIds(srcRunnersDir);
const runnerAssets = listRunnerAssets(srcRunnersDir, runnerIds).map((rel) => `dist/runners/${rel}`);
// The bundled features the source declares: each must ship its built plugin entry.
const featureIds = bundledFeatureFolders(path.join(repoRoot, 'src/features')).map((folder) => folder.id);
const screens = await Promise.all(discoverScreens().map(({ id, entry }) => screenAssets(id, entry)));
const { exports } = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const standalonePlugins = listStandalonePlugins(path.resolve(repoRoot, '../../plugins'));
const gaps = findPackGaps({
  packedFiles: files, exports, declarations: readDeclarations(exports), kitImports: await readKitImports(),
  bundledRunnerIds: runnerIds, runnerAssetFiles: runnerAssets, bundledFeatureIds: featureIds, screenFiles: screens.flat(), standalonePlugins,
});
if (gaps.length > 0) {
  console.error('check:pack: the npm tarball would ship a broken cockpit:');
  for (const gap of gaps) console.error(`  - ${gap}`);
  process.exit(1);
}

const uiFiles = files.filter((f) => f.startsWith('web/dist/')).length;
console.log(`check:pack ok — ${files.length} files, ${uiFiles} under web/dist (shell + assets present), bundled runners ${runnerIds.join(', ')}, ${runnerAssets.length} runner asset(s), bundled features ${featureIds.join(', ') || 'none'}, `
  + `${Object.keys(exports).length} exports, standalone plugins ${standalonePlugins.map(({ id }) => id).join(', ') || 'none'}`);

function readDeclarations(packageExports) {
  const declarations = Object.values(packageExports).map(declarationFile).filter(file => file && existsSync(path.join(repoRoot, file)));
  return new Map(declarations.map(file => [file, readFileSync(path.join(repoRoot, file), 'utf8')]));
}

/** The specifiers each built cockpit-kit entry imports. A missing entry is a gap of its export. */
async function readKitImports() {
  const entryPoints = ['dist/cockpit-kit.js', 'dist/cockpit-kit-test.js'].filter(file => existsSync(path.join(repoRoot, file)));
  const { metafile } = await build({
    absWorkingDir: repoRoot, entryPoints, outdir: 'dist', bundle: true, write: false, metafile: true, format: 'esm', external: ['*'],
  });
  return new Map(entryPoints.map(file => [file, metafile.inputs[file].imports.map(item => item.path)]));
}

/** Each `<repo>/plugins/<id>/` package and the files it built. No folder means no standalone plugin. */
function listStandalonePlugins(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().filter(id => existsSync(path.join(dir, id, 'package.json'))).map(id => {
    const dist = path.join(dir, id, 'dist');
    const built = existsSync(dist) ? readdirSync(dist, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()) : [];
    return { id, distFiles: built.map(entry => path.relative(dist, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')) };
  });
}
