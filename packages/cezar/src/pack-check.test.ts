import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findPackGaps as packGaps, type PackInput } from './pack-check.ts';
import { CONTRACT_ENTRIES } from './plugin/contract-modules.ts';
import { declarationFile, ENTRY_STABILITY, exportedFiles, markStability, type PackageExports } from './plugin/public-entries.ts';
import { PLUGIN_ENTRY_SUBPATHS } from './plugin/resolve-hook.ts';
import { copyRunnerAssets, listRunnerAssets } from '../scripts/copy-runner-assets.mjs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { bin: unknown; exports: PackageExports };

const ENTRY_FILES = [...Object.values(packageJson.exports).flatMap(exportedFiles), 'dist/cockpit-kit-shared.js', 'dist/plugin/cockpit-theme.css', 'dist/plugin/cockpit-libraries.json',
  ...Array.from(CONTRACT_ENTRIES.values(), name => `dist/contract/${name}.d.ts`)];
const RUNNERS = ['alpha', 'beta'];
const RUNNER_ENTRIES = RUNNERS.map(id => `dist/runners/${id}/index.js`);
/** `files` plus every plugin and runner entry, so a case about the UI sees only UI gaps. */
const pure = ['attention-constants', 'project-limits', 'automation-constants', 'automation-schedule-math', 'reports-constants', 'zoned-time'];
const withEntries = (files: readonly string[]) => [...files, 'dist/index.js', 'dist/hsq.js', ...ENTRY_FILES, ...RUNNER_ENTRIES];

/** What a correct build of the real exports gives `check:pack`; a case changes the part it is about. */
const BUILT = {
  exports: packageJson.exports,
  declarations: new Map(Object.entries(packageJson.exports).flatMap(([key, target]) => {
    const file = declarationFile(target);
    return file ? [[file, markStability('export {};\n', ENTRY_STABILITY.get(key)!)] as const] : [];
  })),
  kitImports: new Map(['dist/cockpit-kit.js', 'dist/cockpit-kit-test.js'].map(file => [file, ['react', './cockpit-kit-shared.js']])),
};
const findPackGaps = (packedFiles: readonly string[], bundledRunnerIds: readonly string[], runnerAssetFiles: readonly string[] = [],
  bundledFeatureIds: readonly string[] = [], screenFiles: readonly string[] = [], changes: Partial<PackInput> = {}) =>
  packGaps({ ...BUILT, packedFiles, bundledRunnerIds, runnerAssetFiles, bundledFeatureIds, screenFiles, ...changes });

// The decision behind `npm run check:pack` (scripts/check-pack.mjs): would the
// npm tarball ship a working cockpit? Pins the R1 "npm pack shipped no UI" bug.
describe('findPackGaps', () => {
  const goodPack = withEntries([
    'README.md',
    'scripts/mock-claude.mjs',
    'web/dist/cezarion-mark-dark.svg',
    'web/dist/index.html',
    'web/dist/assets/index-Ck3fQ2ab.js',
    'web/dist/assets/index-B9dL0xyz.css',
  ]);

  it('ships only hsq and requires its launcher and implementation', () => {
    expect(packageJson.bin).toEqual({ hsq: 'dist/hsq.js' });
    for (const entry of ['dist/hsq.js', 'dist/index.js']) {
      expect(findPackGaps(goodPack.filter(file => file !== entry), RUNNERS)).toEqual([expect.stringContaining(entry)]);
    }
  });

  it('accepts a tarball with the built shell and at least one asset', () => {
    expect(findPackGaps(goodPack, RUNNERS)).toEqual([]);
  });

  it('requires the cockpit theme that plugins build with', () => {
    expect(findPackGaps(goodPack.filter(file => file !== 'dist/plugin/cockpit-theme.css'), RUNNERS)).toEqual([
      'dist/plugin/cockpit-theme.css is missing — `hsq plugins build` could not compile the styles of a plugin (run `npm run build`)',
    ]);
  });

  it('requires the library versions that the package check of a plugin compares', () => {
    expect(findPackGaps(goodPack.filter(file => file !== 'dist/plugin/cockpit-libraries.json'), RUNNERS)).toEqual([
      'dist/plugin/cockpit-libraries.json is missing — `hsq plugins check` could not check a plugin with a screen (run `npm run build`)',
    ]);
  });

  it('requires screen entries and generated styles', () => {
    const assets = ['dist/features/demo/screen.mjs', 'dist/features/demo/style.css', 'dist/features/demo/components.mjs', 'dist/features/demo/components.css'];
    expect(findPackGaps(goodPack, RUNNERS, [], [], assets)).toEqual(assets.map(path => expect.stringContaining(path)));
    expect(findPackGaps([...goodPack, ...assets], RUNNERS, [], [], assets)).toEqual([]);
  });

  it('requires the built entry of every bundled feature', () => {
    expect(findPackGaps([...goodPack, 'dist/features/jobs/index.js'], RUNNERS, [], ['jobs'])).toEqual([]);
    expect(findPackGaps(goodPack, RUNNERS, [], ['jobs'])).toEqual([
      'dist/features/jobs/index.js is missing — boot would not load the jobs feature (run `npm run build`)',
    ]);
  });

  it('rejects a tarball without web/dist/index.html', () => {
    const gaps = findPackGaps(goodPack.filter((f) => f !== 'web/dist/index.html'), RUNNERS);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain('web/dist/index.html');
  });

  it('rejects a tarball whose shell has no hashed bundles', () => {
    const gaps = findPackGaps(withEntries(['dist/index.js', 'web/dist/index.html']), RUNNERS);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain('web/dist/assets');
  });

  it('does not count a bare "web/dist/assets/" prefix as a bundle', () => {
    const gaps = findPackGaps(withEntries(['web/dist/index.html', 'web/dist/assets/']), RUNNERS);
    expect(gaps).toHaveLength(1);
  });

  it('reports both gaps for the pre-redesign file list (the R1 bug)', () => {
    // What `files` shipped before the packaging flip: sources, no Vite build.
    const legacy = ['README.md', 'dist/index.js', 'web/index.html', 'web/app.js', 'web/style.css'];
    expect(findPackGaps(withEntries(legacy), RUNNERS)).toHaveLength(2);
  });

  it('does not accept nested lookalikes for the shell (exact path match)', () => {
    const gaps = findPackGaps(withEntries(['web/dist/nested/index.html', 'web/dist/assets/a.js']), RUNNERS);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain('web/dist/index.html');
  });

  it('names each missing plugin entry and bundled runner entry', () => {
    const files = withEntries(['web/dist/index.html', 'web/dist/assets/a.js'])
      .filter(f => f !== 'dist/plugin/pi-rpc.js' && f !== 'dist/runners/beta/index.js');
    expect(findPackGaps(files, RUNNERS)).toEqual([
      expect.stringContaining('dist/plugin/pi-rpc.js is missing'),
      expect.stringContaining('dist/runners/beta/index.js is missing — boot would not load the beta runner'),
    ]);
  });

  it.each([...pure.flatMap(name => [`dist/contract/pure/${name}.js`, `dist/contract/pure/${name}.d.ts`]),
    'dist/cockpit-kit.js', 'dist/cockpit-kit.d.ts', 'dist/cockpit-kit-test.js', 'dist/cockpit-kit-test.d.ts', 'dist/cockpit-kit-shared.js',
    'dist/plugin/test-kit.js', 'dist/plugin/test-kit.d.ts', 'dist/contract/index.js', 'dist/contract/index.d.ts', 'dist/contract/activity.d.ts'])(
    'requires %s in the tarball', file => {
      expect(findPackGaps(goodPack.filter(path => path !== file), RUNNERS)).toEqual([expect.stringContaining(`${file} is missing`)]);
    },
  );

  it('refuses a tarball checked against no bundled runner', () => {
    expect(findPackGaps(withEntries(['web/dist/index.html', 'web/dist/assets/a.js']), [])).toEqual([expect.stringContaining('no bundled runner')]);
  });

  it('checks every plugin subpath that package.json exports and the resolve hook maps', () => {
    const exported = Object.fromEntries(Object.entries(packageJson.exports).filter(([key]) => key.startsWith('./plugin')));
    const expected = new Map<string, unknown>();
    const key = (specifier: string) => specifier.replace('@hearsay-tools/squawk', '.');
    for (const [specifier, stem] of Object.entries(PLUGIN_ENTRY_SUBPATHS)) expected.set(key(specifier), `./dist/plugin/${stem}.js`);
    for (const [specifier, name] of CONTRACT_ENTRIES) {
      expected.set(key(specifier), pure.includes(name)
        ? { types: `./dist/contract/pure/${name}.d.ts`, default: `./dist/contract/pure/${name}.js` }
        : { types: `./dist/contract/${name}.d.ts`, default: './dist/contract/index.js' });
    }
    expect(exported).toEqual(Object.fromEntries(expected));
    const required = findPackGaps([], RUNNERS).join('\n');
    for (const name of CONTRACT_ENTRIES.values()) expect(required).toContain(`dist/contract/${name}.d.ts is missing`);
    for (const stem of Object.values(PLUGIN_ENTRY_SUBPATHS)) expect(required).toContain(`dist/plugin/${stem}.js is missing`);
  });

  it('exports the cockpit kit and its test kit as declarations and one Node runtime', () => {
    const { './cockpit-kit': kit, './cockpit-kit/test': test } = packageJson.exports;
    expect({ kit, test }).toEqual({
      kit: { types: './dist/cockpit-kit.d.ts', default: './dist/cockpit-kit.js' },
      test: { types: './dist/cockpit-kit-test.d.ts', default: './dist/cockpit-kit-test.js' },
    });
    const split = new Map([...BUILT.kitImports, ['dist/cockpit-kit-test.js', ['react']]]);
    expect(findPackGaps(goodPack, RUNNERS, [], [], [], { kitImports: split }))
      .toEqual([expect.stringContaining('dist/cockpit-kit-test.js does not import cockpit-kit-shared.js')]);
  });

  it('requires one stability for every export and the same mark in its declarations', () => {
    const { './plugin': plugin, ...others } = packageJson.exports;
    const added: PackageExports = { ...packageJson.exports, './plugin/new': './dist/plugin/new.js' };
    const files = [...goodPack, 'dist/plugin/new.js', 'dist/plugin/new.d.ts'];
    expect(findPackGaps(files, RUNNERS, [], [], [], { exports: added })).toEqual([expect.stringContaining('exports "./plugin/new" with no stability')]);
    expect(findPackGaps(goodPack, RUNNERS, [], [], [], { exports: others })).toEqual([expect.stringContaining('"./plugin" has a stability')]);
    const index = declarationFile(plugin!)!;
    for (const [text, stated] of [['export {};\n', 'with no stability'], [markStability('export {};\n', 'unstable'), 'unstable']] as const) {
      expect(findPackGaps(goodPack, RUNNERS, [], [], [], { declarations: new Map([...BUILT.declarations, [index, text]]) }))
        .toEqual([`${index} is marked ${stated}, but "./plugin" is stable (run \`npm run build\`)`]);
    }
  });

  it('requires the built files of a standalone plugin beside the bundled features', () => {
    const demo = { id: 'demo', distFiles: ['index.js', 'screen.mjs', 'assets/style.css'] };
    const copies = demo.distFiles.map(file => `dist/features/demo/${file}`);
    const gaps = (files: readonly string[], plugin = demo) => findPackGaps(files, RUNNERS, [], [], [], { standalonePlugins: [plugin] });
    expect(gaps([...goodPack, ...copies])).toEqual([]);
    expect(gaps([...goodPack, copies[0]!])).toEqual(copies.slice(1).map(file => expect.stringContaining(`${file} is missing`)));
    expect(gaps(goodPack, { id: 'demo', distFiles: ['screen.mjs'] })).toEqual([
      expect.stringContaining('dist/features/demo/index.js is missing'), expect.stringContaining('dist/features/demo/screen.mjs is missing')]);
    expect(gaps(goodPack, { id: 'demo', distFiles: [] })).toEqual(['plugins/demo/dist is missing or empty — build the demo plugin']);
  });

  it('accepts present runner .mjs assets and fails when one is missing from the tarball', () => {
    const assets = ['dist/runners/alpha/extensions/a.mjs', 'dist/runners/beta/b.mjs'];
    expect(findPackGaps([...goodPack, ...assets], RUNNERS, assets)).toEqual([]);
    const gaps = findPackGaps([...goodPack, assets[0]!], RUNNERS, assets);
    expect(gaps).toEqual([expect.stringContaining('dist/runners/beta/b.mjs is missing')]);
  });
});

describe('copy-runner-assets', () => {
  const scriptPath = fileURLToPath(new URL('../scripts/copy-runner-assets.mjs', import.meta.url));

  it('copies non-test .mjs runner assets preserving paths and excludes fixtures, tests, and non-bundled folders', () => {
    const root = mkdtempSync(join(tmpdir(), 'hsq-copy-runner-assets-'));
    try {
      const srcRunners = join(root, 'src/runners');
      const distRunners = join(root, 'dist/runners');
      mkdirSync(join(srcRunners, 'alpha/extensions'), { recursive: true });
      mkdirSync(join(srcRunners, 'alpha/__fixtures__'), { recursive: true });
      mkdirSync(join(srcRunners, 'beta'), { recursive: true });
      mkdirSync(join(srcRunners, 'fixture'), { recursive: true });

      writeFileSync(join(srcRunners, 'alpha/index.ts'), 'export const displayOrder = 1;\n');
      writeFileSync(join(srcRunners, 'alpha/extensions/tool.mjs'), 'export const tool = 1;\n');
      writeFileSync(join(srcRunners, 'alpha/extensions/tool.test.mjs'), 'export {};\n');
      writeFileSync(join(srcRunners, 'alpha/extensions/helper.testkit.mjs'), 'export {};\n');
      writeFileSync(join(srcRunners, 'alpha/__fixtures__/stub.mjs'), 'export {};\n');
      writeFileSync(join(srcRunners, 'beta/index.ts'), 'export const displayOrder = 2;\n');
      writeFileSync(join(srcRunners, 'beta/scope.mjs'), 'export const scope = 2;\n');
      writeFileSync(join(srcRunners, 'beta/scope.d.mts'), 'export const scope: number;\n');
      // Non-bundled test-only runner (no index.* entry) must be ignored.
      writeFileSync(join(srcRunners, 'fixture/ignored.mjs'), 'export {};\n');

      const expected = ['alpha/extensions/tool.mjs', 'beta/scope.mjs'];
      expect(listRunnerAssets(srcRunners)).toEqual(expected);

      const copied = copyRunnerAssets(srcRunners, distRunners);
      expect(copied).toEqual(expected);
      expect(readFileSync(join(distRunners, 'alpha/extensions/tool.mjs'), 'utf8')).toBe('export const tool = 1;\n');
      expect(readFileSync(join(distRunners, 'beta/scope.mjs'), 'utf8')).toBe('export const scope = 2;\n');
      expect(existsSync(join(distRunners, 'alpha/extensions/tool.test.mjs'))).toBe(false);
      expect(existsSync(join(distRunners, 'alpha/extensions/helper.testkit.mjs'))).toBe(false);
      expect(existsSync(join(distRunners, 'alpha/__fixtures__/stub.mjs'))).toBe(false);
      expect(existsSync(join(distRunners, 'beta/scope.d.mts'))).toBe(false);
      expect(existsSync(join(distRunners, 'fixture/ignored.mjs'))).toBe(false);

      // CLI entrypoint copies into the target dist directory and findPackGaps enforces every listed asset.
      const cliDist = join(root, 'cli-dist/runners');
      const output = execFileSync(process.execPath, [scriptPath, srcRunners, cliDist], { encoding: 'utf8' });
      expect(output).toContain('copied 2 runner asset(s)');
      expect(readFileSync(join(cliDist, 'alpha/extensions/tool.mjs'), 'utf8')).toBe('export const tool = 1;\n');

      const expectedPackAssets = expected.map((rel) => `dist/runners/${rel}`);
      const basePack = withEntries(['web/dist/index.html', 'web/dist/assets/a.js']);
      expect(findPackGaps([...basePack, ...expectedPackAssets], RUNNERS, expectedPackAssets)).toEqual([]);
      expect(findPackGaps([...basePack, expectedPackAssets[0]!], RUNNERS, expectedPackAssets)).toEqual([
        expect.stringContaining('dist/runners/beta/scope.mjs is missing'),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
