import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundleInputProblem, checkPackedPlugin, quotedSquawkEntries, readImports, shippedImportProblem, squawkImportProblem, type CheckOptions } from './check.ts';
import { runPluginsCommand } from './cli.ts';
import { COCKPIT_LIBRARIES } from './cockpit-modules.ts';
import { cleanPluginProjects, pluginProject, PLUGIN_SOURCES, SCREEN_SOURCES, tempFolder } from './plugin-project.testkit.ts';
import { readPluginProject, runningCockpitLibraries } from './plugin-project.ts';
import { parseSemVer } from './semver.ts';
import { cockpitLibraries as builtLibraries } from '../../scripts/build-plugin-screens.mjs';

afterEach(cleanPluginProjects);

const ENTRY = '@hearsay-tools/squawk/plugin';
const MANIFEST = JSON.parse(PLUGIN_SOURCES['package.json']) as Record<string, unknown>;
const PACKED = { 'package.json': PLUGIN_SOURCES['package.json'], 'README.md': '', LICENSE: '', 'dist/index.js': "import './store/notes.js';\n", 'dist/store/notes.js': '' };

type Files = Readonly<Record<string, string | undefined>>;
const present = (files: Files) => Object.fromEntries(Object.entries(files).filter((entry): entry is [string, string] => entry[1] !== undefined));

/** The problems of a package that differs from a correct one by `source` and `packed`, as `file: message (rule)`. */
async function problems({ source = {}, packed = {}, ...options }: { source?: Files; packed?: Files } & CheckOptions): Promise<string[]> {
  const project = readPluginProject(pluginProject(present({ ...PLUGIN_SOURCES, ...source }), ['esbuild']));
  const found = await checkPackedPlugin(project, pluginProject(present({ ...PACKED, ...packed })), options);
  return found.map(({ file, line, rule, message }) => `${file}${line === undefined ? '' : `:${line}`}: ${message} (${rule})`);
}

/** The same package.json in the source and in the package. */
const manifest = (change: Record<string, unknown>) => {
  const file = { 'package.json': JSON.stringify({ ...MANIFEST, ...change }) };
  return { source: file, packed: file };
};

describe('hsq plugins check: imports', () => {
  it('finds every module that a source names, and a computed import', async () => {
    const root = pluginProject({
      'a.ts': [
        "import setup from './a.ts';", 'import"side-effect";export*from"b";', "// import 'a comment'", "/** import('another comment') */",
        'const e = await import("e");', 'const copied = "Copied from " + name;', 'setup(e);',
      ].join('\n'),
      'named.ts': 'await import(name);\n',
      'pattern.ts': 'await import(`./parts/${name}.js`);\n',
      'called.js': 'require(name);\n',
    });
    expect(await readImports(esbuild, root, 'a.ts')).toEqual({ specifiers: ['./a.ts', 'side-effect', 'b', 'e'], missing: new Set(['side-effect', 'b', 'e']), computed: false });
    for (const file of ['named.ts', 'pattern.ts', 'called.js']) expect((await readImports(esbuild, root, file)).computed, file).toBe(true);
  });

  it.each([
    ['a type import', `import type { Run } from '${ENTRY}/runtime';`],
    ['a type export', `export type { Run } from "${ENTRY}/runtime";`],
    ['an import type', `type Run = import('${ENTRY}/runtime').Run;`],
    ['a mock', `vi.mock('${ENTRY}/runtime');`],
  ])('finds the Squawk entry of %s and its line', (_case, code) => {
    expect(quotedSquawkEntries(`const a = 'x';\n${code}\n`)).toEqual(new Map([[`${ENTRY}/runtime`, 2]]));
  });

  it.each([
    ['a line comment', `// '${ENTRY}/runtime'`],
    ['a comment after code', `run(); // see '${ENTRY}/runtime'`],
    ['a block comment', `/**\n * import('${ENTRY}/runtime')\n */`],
    ['the package name', "install('@hearsay-tools/squawk');"],
    ['a package version', "install('@hearsay-tools/squawk@latest');"],
    ['a file path', "join(root, 'node_modules/@hearsay-tools/squawk/package.json');"],
    ['a sentence', `throw new Error("No ${ENTRY}/runtime here");`],
  ])('reads %s as data, not as an import', (_case, code) => {
    expect(quotedSquawkEntries(code).size).toBe(0);
  });

  it('reads code after a string that looks like a comment', () => {
    expect([...quotedSquawkEntries(`fetch('https://x.test/*'); load('${ENTRY}/runtime'); // '*/`).keys()]).toEqual([`${ENTRY}/runtime`]);
  });

  it.each([
    [ENTRY, undefined],
    [`${ENTRY}/contract/attention-constants`, undefined],
    [`${ENTRY}/runtime`, `uses the unstable Squawk entry ${ENTRY}/runtime, which any release can change (--allow-unstable accepts it)`],
    [`${ENTRY}/contract`, `uses the unstable Squawk entry ${ENTRY}/contract, which any release can change (--allow-unstable accepts it)`],
    ['@hearsay-tools/squawk', 'uses the private Squawk entry @hearsay-tools/squawk'],
    ['@hearsay-tools/squawk/dist/runs/store.js', 'uses the private Squawk entry @hearsay-tools/squawk/dist/runs/store.js'],
    ['../node_modules/@hearsay-tools/squawk/dist/index.js', 'uses the private module ../node_modules/@hearsay-tools/squawk/dist/index.js'],
    ['@open-mercato/cezar-contract', 'uses the private module @open-mercato/cezar-contract'],
    ['zod', undefined],
    ['node_modules-helper', undefined],
  ])('judges the import of %s in the source', (specifier, problem) => {
    expect(squawkImportProblem(specifier)).toBe(problem);
  });

  it('accepts unstable entries, and no private one, with allowUnstable', () => {
    expect(squawkImportProblem(`${ENTRY}/runtime`, true)).toBeUndefined();
    expect(squawkImportProblem('@hearsay-tools/squawk', true)).toContain('private');
  });

  it.each([
    ['node:fs', false, undefined],
    ['./index.js', false, undefined],
    [`${ENTRY}/cli`, false, undefined],
    ['react', true, undefined],
    ['./gone.js', false, 'imports the missing file ./gone.js'],
    ['../src/index.ts', false, 'imports the missing file ../src/index.ts'],
    ['zod', false, 'imports zod, which an install does not have'],
    ['react-dom', true, 'imports react-dom, which the cockpit does not supply'],
  ])('judges the import of %s in a shipped file (screen: %s)', (specifier, screen, problem) => {
    const root = pluginProject({ 'dist/index.js': '' });
    expect(shippedImportProblem(specifier, { root, file: 'dist/index.js', screen, missing: new Set(['zod', `${ENTRY}/cli`]) })).toBe(problem);
  });
});

describe('hsq plugins check: the package', () => {
  it('accepts a server with folders, and a screen that shares constants', async () => {
    expect(await problems({})).toEqual([]);
    expect(await problems({
      source: { ...SCREEN_SOURCES, 'src/screen/index.tsx': "import { LIMIT } from '../constants.ts';\nexport default () => LIMIT;\n", 'src/constants.ts': 'export const LIMIT = 3;\n' },
      packed: { 'dist/screen.mjs': 'import{jsx}from"react/jsx-runtime";export default jsx;' },
    })).toEqual([]);
  });

  it('accepts a runtime dependency that ships in node_modules, and names one that does not', async () => {
    const zod = { 'node_modules/zod/package.json': '{"name":"zod","version":"4.0.0","exports":"./index.js"}', 'node_modules/zod/index.js': '' };
    const { source, packed } = manifest({ dependencies: { zod: '4.0.0' } });
    const index = { 'dist/index.js': "import 'zod';\n" };
    expect(await problems({ source, packed: { ...packed, ...zod, ...index } })).toEqual([]);
    expect(await problems({ packed: index })).toEqual(['dist/index.js: imports zod, which an install does not have (shipped-import)']);
  });

  it('refuses what an install refuses: a missing or other version range, a missing entry, Squawk as a dependency or in the package', async () => {
    expect(await problems(manifest({ dependencies: { '@hearsay-tools/squawk': '1.0.0' } }))).toEqual([expect.stringMatching(/^package\.json: dependencies lists @hearsay-tools\/squawk; .*\(manifest\)$/)]);
    expect(await problems({ packed: { 'package.json': '{"name":"x","version":"1.0.0"}' } })).toEqual(['package.json: engines.squawk missing is not a semver range (manifest)']);
    expect(await problems({ ...manifest({ engines: { squawk: '^9.0.0' } }), squawkVersion: '0.19.0' })).toEqual([expect.stringMatching(/requires Squawk \^9\.0\.0, but this host runs Squawk 0\.19\.0 \(manifest\)$/)]);
    expect(await problems({ packed: { 'dist/index.js': undefined } })).toEqual(['package.json: entry dist/index.js is not a regular file in the package (manifest)']);
    expect(await problems({ packed: { 'dist/node_modules/@hearsay-tools/squawk/package.json': '{}' } })).toEqual([expect.stringMatching(/bundles a copy of Squawk.*\(manifest\)$/)]);
  });

  it('refuses a peer dependency and a lifecycle script', async () => {
    expect(await problems(manifest({ peerDependencies: { react: '^19.0.0' }, scripts: { prepare: 'x', test: 'x' } }))).toEqual([
      'package.json: has the peer dependencies react, which no install supplies (peer-dependency)',
      'package.json: has the lifecycle script prepare, which Squawk does not run (lifecycle-script)',
    ]);
  });

  describe('the versions of the cockpit libraries', () => {
    const cockpitLibraries = { react: '19.2.7', 'react-dom': '19.2.7', 'react-router': '7.18.1', '@tanstack/react-query': '5.101.2' };
    const screen = { source: { 'src/screen/index.tsx': 'export default () => null;\n' }, packed: { 'dist/screen.mjs': '' } };
    const installs = (versions: Record<string, string>) => problems({
      source: { ...screen.source, ...Object.fromEntries(Object.entries(versions).map(([name, version]) => [`node_modules/${name}/package.json`, JSON.stringify({ name, version })])) },
      packed: screen.packed, cockpitLibraries, squawkVersion: '0.20.0',
    });

    it.each([
      ['the same version', '7.18.1'],
      ['another patch version', '7.18.9'],
      ['an older minor version', '7.2.0'],
    ])('accepts %s', async (_case, version) => {
      expect(await installs({ 'react-router': version })).toEqual([]);
    });

    it.each([
      ['a newer minor version', '7.19.0'],
      ['a newer major version', '8.5.5'],
      ['an older major version', '6.30.0'],
    ])('refuses %s and prints the command that installs the correct one', async (_case, version) => {
      expect(await installs({ 'react-router': version, react: '19.2.7' })).toEqual([
        `package.json: installs react-router ${version}, but the cockpit of Squawk 0.20.0 has react-router 7.18.1. Run: npm install --save-dev --save-exact react-router@7.18.1 (cockpit-version)`,
      ]);
    });

    it('names all wrong libraries in one command', async () => {
      expect(await installs({ react: '19.3.1', 'react-dom': '19.3.1', 'react-router': '7.18.1', '@tanstack/react-query': '5.108.9' })).toEqual([
        'package.json: installs react 19.3.1, react-dom 19.3.1, @tanstack/react-query 5.108.9, but the cockpit of Squawk 0.20.0 has react 19.2.7, react-dom 19.2.7, @tanstack/react-query 5.101.2. '
        + 'Run: npm install --save-dev --save-exact react@19.2.7 react-dom@19.2.7 @tanstack/react-query@5.101.2 (cockpit-version)',
      ]);
    });

    it.each([
      ['a package.json that is not JSON', '{'],
      ['a package.json that is not an object', 'null'],
      ['a package.json without a version', '{"name":"react"}'],
      ['no package.json', undefined],
    ])('names a library with %s', async (_case, manifest) => {
      const source = { ...screen.source, 'node_modules/react/index.js': '', 'node_modules/react/package.json': manifest };
      expect(await problems({ source, packed: screen.packed, cockpitLibraries, squawkVersion: '0.20.0' })).toEqual([
        'package.json: installs react (unknown version), but the cockpit of Squawk 0.20.0 has react 19.2.7. Run: npm install --save-dev --save-exact react@19.2.7 (cockpit-version)',
      ]);
    });

    it('does not look at a plugin without a screen', async () => {
      expect(await problems({ source: { 'node_modules/react/package.json': '{"name":"react","version":"18.0.0"}' }, cockpitLibraries })).toEqual([]);
    });

    it('reads the versions beside the built module, and a source checkout says how to get them', () => {
      const root = pluginProject({ 'dist/plugin/cockpit-libraries.json': JSON.stringify(cockpitLibraries), 'src/plugin/x.ts': '' });
      const at = (path: string) => pathToFileURL(join(root, path)).href;
      expect(runningCockpitLibraries(at('dist/plugin/plugin-project.js'))).toEqual(cockpitLibraries);
      expect(() => runningCockpitLibraries(at('src/plugin/plugin-project.ts'))).toThrow('A source checkout has no list of cockpit libraries');
      expect(() => runningCockpitLibraries(at('dist/plugin-project.js'))).toThrow('Install it again');
    });

    it('has a version for each library in the build of this checkout', () => {
      const versions = builtLibraries();
      expect(Object.keys(versions)).toEqual(COCKPIT_LIBRARIES);
      for (const [name, version] of Object.entries(versions)) expect(parseSemVer(version), name).toBeDefined();
    });
  });

  it('refuses a file outside the known set, and names a file that is not in the package', async () => {
    expect(await problems({
      source: { ...SCREEN_SOURCES, 'dist/style.css': 'p{}' },
      packed: { 'src/index.ts': '', LICENSE: undefined, 'CHANGELOG.md': '' },
    })).toEqual([
      'src/index.ts: is in the package, which ships only dist/, node_modules/, package.json, README, LICENSE and CHANGELOG (package-files)',
      'LICENSE: is not in the package (package-files)',
      'dist/screen.mjs: is not in the package (package-files)',
      'dist/style.css: is not in the package (package-files)',
    ]);
  });

  it('names the source or test file and the line of a private or unstable entry, and a computed import', async () => {
    const source = {
      'src/index.ts': `import type { Run } from '${ENTRY}/runtime';\nexport const run = (name: string): Promise<Run> => import(name);\n`,
      'test/index.test.ts': "import squawk from '@hearsay-tools/squawk';\nsquawk();\n",
    };
    const unstable = `src/index.ts:1: uses the unstable Squawk entry ${ENTRY}/runtime, which any release can change (--allow-unstable accepts it) (squawk-entry)`;
    const others = [
      'src/index.ts: has a computed import, which no check can read (computed-import)',
      'test/index.test.ts: uses the private Squawk entry @hearsay-tools/squawk (squawk-entry)',
    ];
    expect(await problems({ source })).toEqual([unstable, ...others]);
    expect(await problems({ source, allowUnstable: true })).toEqual(others);
  });

  it('refuses a module in a screen that the cockpit does not supply, and a private entry in a shipped file', async () => {
    expect(await problems({
      source: SCREEN_SOURCES,
      packed: { 'dist/screen.mjs': 'import"react-dom";import"./index.js";', 'dist/index.js': `import '${ENTRY}/gone';\n` },
    })).toEqual([
      `dist/index.js: uses the private Squawk entry ${ENTRY}/gone (squawk-entry)`,
      'dist/screen.mjs: imports react-dom, which the cockpit does not supply (shipped-import)',
      'dist/screen.mjs: imports ./index.js, which the cockpit does not supply (shipped-import)',
    ]);
  });

  it('refuses server code in the browser module of a screen', async () => {
    expect(await problems({
      source: { 'src/screen/components.tsx': "import { note } from '../store/notes.ts';\nexport default () => note;\n" },
      packed: { 'dist/components.mjs': '' },
    })).toEqual(['dist/components.mjs: contains the server file src/store/notes.ts; a screen can share only src/constants.ts with the server (bundle-source)']);
  });

  it('names the file, the line and the rule when a screen imports a package that is not installed', async () => {
    expect(await problems({
      source: { 'src/screen/index.tsx': "import { note } from './part.ts';\nexport default () => note;\n", 'src/screen/part.ts': "\nimport zod from 'zod';\nexport const note = zod;\n" },
      packed: { 'dist/screen.mjs': '' },
    })).toEqual(['src/screen/part.ts:2: Could not resolve "zod" (bundle-source)']);
  });

  it('names the screen folder when it has no entry, or two of the same', async () => {
    expect(await problems({ source: { 'src/screen/other.tsx': '' } })).toEqual([expect.stringMatching(/^src\/screen: .* requires an index or components entry \(package-files\)$/)]);
    expect(await problems({ source: { 'src/screen/index.tsx': '', 'src/screen/index.ts': '' } })).toEqual([expect.stringMatching(/^src\/screen: .* has two index entries \(package-files\)$/)]);
  });

  it('names a source, a test and a shipped file that has a syntax error', async () => {
    const broken = 'const a = ;\n';
    expect(await problems({ source: { 'src/index.ts': broken, 'test/index.test.ts': broken }, packed: { 'dist/index.js': broken } })).toEqual(
      ['src/index.ts', 'test/index.test.ts', 'dist/index.js'].map(file => `${file}:1: Unexpected ";" (syntax)`));
  });

  it.each([
    ['src/screen/parts/list.tsx', undefined],
    ['src/constants.ts', undefined],
    ['node_modules/@hearsay-tools/squawk/dist/contract/pure/attention-constants.js', undefined],
    ['node_modules/clsx/dist/clsx.mjs', undefined],
    ['node_modules/@hearsay-tools/squawk/dist/contract/index.js', 'contains the Squawk file node_modules/@hearsay-tools/squawk/dist/contract/index.js'],
    ['../../node_modules/react-dom/index.js', 'contains a second copy of react-dom (../../node_modules/react-dom/index.js)'],
    ['node_modules/a/node_modules/@tanstack/react-query/index.js', 'contains a second copy of @tanstack/react-query (node_modules/a/node_modules/@tanstack/react-query/index.js)'],
  ])('judges %s in a browser module', (input, problem) => {
    expect(bundleInputProblem(input)).toBe(problem);
  });
});

describe('hsq plugins check on the command line', () => {
  const console = () => ({ log: vi.fn(), error: vi.fn() }) as unknown as Console & { log: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
  /** A Squawk task must be able to build and check a plugin. */
  const task = { HSQ_TASK_ID: 'task-123' };

  it('packs the plugin with npm, prints each problem or JSON, and works inside a Squawk task', async () => {
    const root = pluginProject({ ...PLUGIN_SOURCES, 'dist/index.js': "import './store/notes.js';\n", 'dist/store/notes.js': '' }, ['esbuild']);
    const good = console();
    expect(await runPluginsCommand(['check', root], task, good)).toBe(0);
    expect(good.log.mock.calls).toEqual([['The package has no problem.']]);

    writeFileSync(join(root, 'dist/index.js'), "import 'zod';\n");
    const bad = console();
    expect(await runPluginsCommand(['check', root], task, bad)).toBe(1);
    expect(bad.error.mock.calls).toEqual([['dist/index.js: imports zod, which an install does not have (shipped-import)']]);
    const json = console();
    expect(await runPluginsCommand(['check', root, '--json'], task, json)).toBe(1);
    expect(JSON.parse(json.log.mock.calls[0]![0] as string)).toEqual({ problems: [{ file: 'dist/index.js', rule: 'shipped-import', message: 'imports zod, which an install does not have' }] });
  });

  it('accepts a plugin whose folder is a link, with files that npm leaves out', async () => {
    const root = pluginProject({
      ...PLUGIN_SOURCES, 'src/screen/index.tsx': 'export default () => null;\n', 'dist/index.js': '', 'dist/screen.mjs': '', 'AGENTS.md': '',
    }, ['esbuild']);
    symlinkSync('AGENTS.md', join(root, 'CLAUDE.md'));
    const link = join(tempFolder('link'), 'plugin');
    symlinkSync(root, link);
    const out = console();
    expect(await runPluginsCommand(['check', link], task, out)).toBe(0);
    expect(out.error.mock.calls).toEqual([]);
  });

  it.each([
    ['package.json is missing', {}, /^package\.json: .*is missing or not JSON \(ENOENT\) \(manifest\)$/],
    ['package.json is not JSON', { 'package.json': '{' }, /^package\.json: .*is missing or not JSON \(parse error\) \(manifest\)$/],
    ['engines.squawk is missing', { 'package.json': '{"name":"x","version":"1.0.0"}' }, /^package\.json: .*has no engines\.squawk.* \(manifest\)$/],
  ])('reports a problem when %s', async (_case, files, line) => {
    const out = console();
    expect(await runPluginsCommand(['check', pluginProject(files, ['esbuild'])], task, out)).toBe(1);
    expect(out.error.mock.calls).toEqual([[expect.stringMatching(line)]]);
  });

  it('accepts a file with the name of a source folder', async () => {
    const root = pluginProject({ ...PLUGIN_SOURCES, 'dist/index.js': '', test: '#!/bin/sh\n' }, ['esbuild']);
    const out = console();
    expect(await runPluginsCommand(['check', root], task, out)).toBe(0);
    expect(out.error.mock.calls).toEqual([]);
  });

  it('fails without a rule when it has no esbuild', async () => {
    const out = console();
    expect(await runPluginsCommand(['check', pluginProject({ ...PLUGIN_SOURCES, 'dist/index.js': '' })], task, out)).toBe(1);
    expect(out.error.mock.calls).toEqual([['hsq plugins needs esbuild, which @fixture/notes does not install. Run: npm install --save-dev esbuild']]);
  });

  it('names the field when npm cannot pack the plugin, and prints the usage for a wrong argument', async () => {
    const root = pluginProject({ ...PLUGIN_SOURCES, 'package.json': '{"engines":{"squawk":"*"}}' }, ['esbuild']);
    const unnamed = console();
    expect(await runPluginsCommand(['check', root], task, unnamed)).toBe(1);
    expect(unnamed.error.mock.calls).toEqual([['package.json: name missing is not a valid npm package name (manifest)']]);
    for (const argv of [['check', root, 'extra'], ['check', '--yes'], ['build', '--json']]) {
      const wrong = console();
      expect(await runPluginsCommand(argv, task, wrong), argv.join(' ')).toBe(1);
      expect(wrong.error.mock.calls[0]![0], argv.join(' ')).toMatch(/\n\nusage: hsq plugins/);
    }
  });
});
