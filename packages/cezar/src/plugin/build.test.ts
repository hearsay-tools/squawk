import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cockpitTheme, compileScreenStyle } from '../../scripts/build-plugin-screens.mjs';
import { buildPlugin } from './build.ts';
import { cleanPluginProjects, pluginProject, PLUGIN_SOURCES, SCREEN_SOURCES } from './plugin-project.testkit.ts';
import { runningCockpitTheme } from './plugin-project.ts';

afterEach(cleanPluginProjects);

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
    expect(readFileSync(join(root, 'dist/index.js'), 'utf8')).toContain("from './store/notes.js'");
    const screen = readFileSync(join(root, 'dist/screen.mjs'), 'utf8');
    expect(screen).toContain('"react"');
    expect(screen).toContain('"react/jsx-runtime"');
    const style = readFileSync(join(root, 'dist/style.css'), 'utf8');
    expect(style).toMatch(/^@scope \(\[data-slot="plugin-screen-host"\]/);
    expect(style).toContain('.bg-card{background-color:');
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

  it('fails when tsc finds an error in the server code', async () => {
    const root = pluginProject({ ...PLUGIN_SOURCES, 'src/index.ts': "export const wrong: number = 'text';\n" }, ['typescript']);
    await expect(buildPlugin(root)).rejects.toThrow(/^tsc -p tsconfig\.build\.json ended with code [12]$/);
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
