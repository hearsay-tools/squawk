import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cockpitTheme, compileScreenStyle } from '../../scripts/build-plugin-screens.mjs';
import { buildPlugin } from './build.ts';
import { cleanPluginProjects, pluginProject, PLUGIN_SOURCES, SCREEN_SOURCES } from './plugin-project.testkit.ts';
import { runningCockpitTheme } from './plugin-project.ts';

const disk = vi.hoisted(() => ({ refusedRename: '' }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, renameSync: (from: string, to: string) => {
    if (disk.refusedRename && from.endsWith(disk.refusedRename)) throw new Error('EPERM: the disk refuses it');
    fs.renameSync(from, to);
  } };
});
afterEach(() => {
  disk.refusedRename = '';
  cleanPluginProjects();
});

const ALL_TOOLS = ['typescript', 'esbuild', 'tailwindcss'] as const;
const dist = (root: string) => (readdirSync(join(root, 'dist'), { recursive: true }) as string[]).sort();

/** A folder with an old build, to see whether a refused build kept it. */
function withOldDist(root: string): string {
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist/old.js'), '');
  return root;
}

describe('hsq plugins build', () => {
  it('writes the server files with their folders, and the screen with the cockpit theme, and removes the old build', async () => {
    const root = withOldDist(pluginProject({ ...PLUGIN_SOURCES, ...SCREEN_SOURCES }, ALL_TOOLS));
    expect(await buildPlugin(root, cockpitTheme)).toEqual(['screen.mjs', 'style.css']);
    expect(dist(root)).toEqual(['index.js', 'screen.mjs', 'store', 'store/notes.js', 'style.css']);
    expect(readdirSync(root).filter(name => name.startsWith('.'))).toEqual([]);
    expect(readFileSync(join(root, 'dist/index.js'), 'utf8')).toContain("from './store/notes.js'");
    const screen = readFileSync(join(root, 'dist/screen.mjs'), 'utf8');
    expect(screen).toContain('"react"');
    expect(screen).toContain('"react/jsx-runtime"');
    const style = readFileSync(join(root, 'dist/style.css'), 'utf8');
    expect(style).toMatch(/^@scope \(\[data-slot="plugin-screen-host"\]/);
    expect(style).toContain('.bg-card{background-color:');
  });

  it('gives source maps the paths from dist/, and removes what a killed build left', async () => {
    const config = JSON.parse(PLUGIN_SOURCES['tsconfig.build.json']) as { compilerOptions: object };
    const root = pluginProject({
      ...PLUGIN_SOURCES, 'tsconfig.build.json': JSON.stringify({ ...config, compilerOptions: { ...config.compilerOptions, sourceMap: true } }), '.hsq-build/left.js': '',
    }, ['typescript']);
    await buildPlugin(root);
    expect(dist(root)).not.toContain('left.js');
    expect(JSON.parse(readFileSync(join(root, 'dist/store/notes.js.map'), 'utf8'))).toMatchObject({ sources: ['../../src/store/notes.ts'] });
  });

  it.each([{ incremental: true }, { composite: true }, { noEmit: true }, { emitDeclarationOnly: true, declaration: true }])('writes every server file on each build with %o', async options => {
    const config = JSON.parse(PLUGIN_SOURCES['tsconfig.build.json']) as { compilerOptions: object };
    const root = pluginProject({ ...PLUGIN_SOURCES, 'tsconfig.build.json': JSON.stringify({ ...config, compilerOptions: { ...config.compilerOptions, ...options } }) }, ['typescript']);
    for (const build of ['first', 'second']) {
      await buildPlugin(root);
      expect(dist(root).filter(name => !name.endsWith('.d.ts')), build).toEqual(['index.js', 'store', 'store/notes.js']);
    }
  });

  it.skipIf(process.getuid?.() === 0)('puts the whole new build in dist/ and warns when it cannot remove the old one, and keeps dist/ while the old one is there', async () => {
    const root = withOldDist(pluginProject(PLUGIN_SOURCES, ['typescript']));
    mkdirSync(join(root, 'dist/locked'));
    writeFileSync(join(root, 'dist/locked/old.js'), '');
    chmodSync(join(root, 'dist/locked'), 0o555);
    try {
      const warnings: string[] = [];
      await buildPlugin(root, undefined, line => { warnings.push(line); });
      expect(warnings).toEqual([expect.stringMatching(/^dist\/ is new, but .* Remove \S+\/\.hsq-build-old before the next build: .*EACCES/)]);
      expect(dist(root)).toEqual(['index.js', 'store', 'store/notes.js']);
      await expect(buildPlugin(root)).rejects.toThrow(/EACCES.*\.hsq-build-old/);
      expect(dist(root)).toEqual(['index.js', 'store', 'store/notes.js']);
    } finally {
      for (const folder of ['dist', '.hsq-build-old']) if (existsSync(join(root, folder, 'locked'))) chmodSync(join(root, folder, 'locked'), 0o755);
    }
  });

  it('puts the old dist/ back when the new one cannot take its place, also after a build that was killed there', async () => {
    const root = withOldDist(pluginProject(PLUGIN_SOURCES, ['typescript']));
    disk.refusedRename = '.hsq-build';
    await expect(buildPlugin(root)).rejects.toThrow(/the disk refuses it/);
    expect(dist(root)).toEqual(['old.js']);

    renameSync(join(root, 'dist'), join(root, '.hsq-build-old'));
    await expect(buildPlugin(root)).rejects.toThrow(/the disk refuses it/);
    expect(dist(root)).toEqual(['old.js']);
    expect(readdirSync(root).filter(name => name.startsWith('.'))).toEqual([]);
  });

  it('builds a server-only plugin without esbuild, tailwindcss or a theme', async () => {
    const root = pluginProject(PLUGIN_SOURCES, ['typescript']);
    expect(await buildPlugin(root, () => { throw new Error('no theme'); })).toEqual([]);
    expect(dist(root)).toEqual(['index.js', 'store', 'store/notes.js']);
  });

  it.each(ALL_TOOLS)('names %s and how to install it when the plugin does not have it, and keeps the old build', async missing => {
    const root = withOldDist(pluginProject({ ...PLUGIN_SOURCES, ...SCREEN_SOURCES }, ALL_TOOLS.filter(tool => tool !== missing)));
    await expect(buildPlugin(root, cockpitTheme)).rejects
      .toThrow(`hsq plugins needs ${missing}, which @fixture/notes does not install. Run: npm install --save-dev ${missing}`);
    expect(dist(root)).toEqual(['old.js']);
  });

  it.each(['no folder', 'an empty folder'])('does not take a tool from NODE_PATH, which pnpm sets for each command, when the plugin has %s of it', installed => {
    const root = pluginProject(PLUGIN_SOURCES);
    if (installed === 'an empty folder') mkdirSync(join(root, 'node_modules/esbuild'), { recursive: true });
    const { href } = new URL('./plugin-project.ts', import.meta.url);
    const script = `const { pluginEsbuild, readPluginProject } = await import(${JSON.stringify(href)});
      console.log(await pluginEsbuild(readPluginProject(${JSON.stringify(root)})).then(() => 'found', error => error.message));`;
    const { stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: import.meta.dirname, env: { ...process.env, NODE_PATH: join(pluginProject({}, ['esbuild']), 'node_modules') }, encoding: 'utf8',
    });
    expect(stdout, stderr).toMatch(/^hsq plugins needs esbuild, /);
  });

  it.each([
    ['package.json is missing', { 'package.json': undefined }, /package\.json is missing or not JSON \(ENOENT\)/],
    ['package.json names no engines.squawk', { 'package.json': '{"name":"other"}' }, /has no engines\.squawk/],
    ['there is no tsconfig.build.json', { 'tsconfig.build.json': undefined }, /tsconfig\.build\.json is missing/],
    ['a screen folder has no entry', { 'src/screen/other.tsx': '' }, /requires an index or components entry/],
    ['a screen sets a root token', { ...SCREEN_SOURCES, 'src/screen/x.css': ':root{--a:1}' }, /cannot redefine cockpit root tokens/],
  ])('keeps dist/ when %s', async (_case, change, problem) => {
    const files = Object.entries({ ...PLUGIN_SOURCES, ...change }).filter((entry): entry is [string, string] => entry[1] !== undefined);
    const root = withOldDist(pluginProject(Object.fromEntries(files), ALL_TOOLS));
    await expect(buildPlugin(root, cockpitTheme)).rejects.toThrow(problem);
    expect(dist(root)).toEqual(['old.js']);
  });

  it.each([
    ['the server code has an error', { 'src/index.ts': "export const wrong: number = 'text';\n" }],
    ['tsconfig.build.json names a missing file', { 'tsconfig.build.json': '{"files":["src/gone.ts"]}' }],
  ])('keeps dist/ and leaves no other folder when %s', async (_case, change) => {
    const root = withOldDist(pluginProject({ ...PLUGIN_SOURCES, ...change }, ['typescript']));
    await expect(buildPlugin(root)).rejects.toThrow(/^tsc -p tsconfig\.build\.json ended with code [12]$/);
    expect(dist(root)).toEqual(['old.js']);
    expect(readdirSync(root).filter(name => name.startsWith('.'))).toEqual([]);
  });

  it('gives a plugin the same styles as the build of a bundled screen', async () => {
    const root = pluginProject({ ...PLUGIN_SOURCES, ...SCREEN_SOURCES }, ALL_TOOLS);
    await buildPlugin(root, cockpitTheme);
    expect(readFileSync(join(root, 'dist/style.css'), 'utf8')).toBe(await compileScreenStyle(join(root, 'src/screen/index.tsx')));
  });
});

describe('the theme of the running Squawk', () => {
  it('is the file beside the built module, and a source checkout says how to get it', () => {
    const root = pluginProject({ 'dist/plugin/cockpit-theme.css': '@theme reference {}', 'src/plugin/x.ts': '' });
    const at = (path: string) => pathToFileURL(join(root, path)).href;
    expect(runningCockpitTheme(at('dist/plugin/plugin-project.js'))).toBe('@theme reference {}');
    expect(() => runningCockpitTheme(at('src/plugin/plugin-project.ts'))).toThrow('A source checkout has no cockpit theme');
    expect(() => runningCockpitTheme(at('dist/plugin-project.js'))).toThrow('Install it again');
  });
});
