import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  defaultPluginId,
  isPackageName,
  normalizePluginEntry,
  packageTreeFiles,
  PluginManifestError,
  readPluginManifest,
  readSquawkEngine,
  validatePluginManifest,
} from './manifest.ts';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'hsq-plugin-manifest-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function file(relative: string, text = ''): void {
  const path = join(root, ...relative.split('/'));
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

const valid = { name: '@hearsay-tools/squawk-plugin-reports', version: '0.19.0', type: 'module', main: './dist/index.js', engines: { squawk: '^0.19.0' } };

function problem(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(PluginManifestError);
    return (error as PluginManifestError).problem;
  }
}

describe('validatePluginManifest', () => {
  it('returns name, version, the declared engine range and the normalized entry', () => {
    file('dist/index.js');
    expect(validatePluginManifest(valid, root)).toEqual({
      name: '@hearsay-tools/squawk-plugin-reports', version: '0.19.0', squawkEngine: '^0.19.0', entry: 'dist/index.js',
    });
  });

  it('reads package.json from disk', () => {
    file('dist/index.js');
    file('package.json', JSON.stringify(valid));
    expect(readPluginManifest(root).entry).toBe('dist/index.js');
    rmSync(join(root, 'package.json'));
    expect(problem(() => readPluginManifest(root))).toBe('package-json');
  });

  it.each([
    ['name', { name: 'Upper' }], ['name', { name: '' }], ['name', { name: 'a'.repeat(215) }], ['name', { name: 7 }],
    ['version', { version: '1.0' }], ['version', { version: 1 }], ['version', { version: ' 1.0.0' }],
    ['engine', { engines: undefined }], ['engine', { engines: {} }], ['engine', { engines: { squawk: true } }],
    ['engine', { engines: { squawk: 1 } }], ['engine', { engines: { squawk: '' } }], ['engine', { engines: { squawk: 'latest' } }],
    ['squawk-copy', { dependencies: { '@hearsay-tools/squawk': '^0.19.0' } }],
    ['squawk-copy', { optionalDependencies: { '@wjarka/cezarion': '*' } }],
    ['squawk-copy', { bundledDependencies: ['@hearsay-tools/squawk'] }],
  ] as const)('refuses %s: %j', (expected, patch) => {
    file('dist/index.js');
    expect(problem(() => validatePluginManifest({ ...valid, ...patch }, root))).toBe(expected);
  });

  it('accepts Squawk as a devDependency for build-time types', () => {
    file('dist/index.js');
    expect(validatePluginManifest({ ...valid, devDependencies: { '@hearsay-tools/squawk': '^0.19.0' } }, root).name).toBe(valid.name);
  });

  it('resolves squawk.entry, then exports["."], then main, then index.mjs or index.js', () => {
    for (const path of ['a.mjs', 'b.js', 'c.js', 'd.js', 'index.mjs', 'index.js']) file(path);
    const base = { name: 'p', version: '1.0.0', engines: { squawk: '*' } };
    expect(validatePluginManifest({ ...base, squawk: { entry: 'a.mjs' }, exports: './b.js', main: 'c.js' }, root).entry).toBe('a.mjs');
    expect(validatePluginManifest({ ...base, exports: { '.': { import: './b.js', default: './c.js' } }, main: 'd.js' }, root).entry).toBe('b.js');
    expect(validatePluginManifest({ ...base, exports: { '.': { default: './c.js' } } }, root).entry).toBe('c.js');
    expect(validatePluginManifest({ ...base, exports: './b.js' }, root).entry).toBe('b.js');
    expect(validatePluginManifest({ ...base, main: './d.js' }, root).entry).toBe('d.js');
    expect(validatePluginManifest(base, root).entry).toBe('index.mjs');
    rmSync(join(root, 'index.mjs'));
    expect(validatePluginManifest(base, root).entry).toBe('index.js');
    rmSync(join(root, 'index.js'));
    expect(problem(() => validatePluginManifest(base, root))).toBe('entry');
  });

  it.each(['src/index.ts', 'index.tsx', '/abs/index.js', '../index.js', 'dist/../../index.js', 'C:/index.js', 'dist\\index.js', 'missing.js'])(
    'refuses the entry %j',
    entry => {
      file('index.js');
      expect(problem(() => validatePluginManifest({ ...valid, main: entry }, root))).toBe('entry');
    },
  );

  it('refuses an entry that is a symlink', () => {
    file('real.js');
    symlinkSync(join(root, 'real.js'), join(root, 'linked.js'));
    expect(problem(() => validatePluginManifest({ ...valid, main: 'linked.js' }, root))).toBe('entry');
  });
});

describe('manifest helpers', () => {
  it('derives the default id from the unscoped package name', () => {
    expect(defaultPluginId('@hearsay-tools/squawk-plugin-reports')).toBe('squawk-plugin-reports');
    expect(defaultPluginId('reports')).toBe('reports');
    expect(defaultPluginId('9lives')).toBeUndefined();
    expect(defaultPluginId(`x${'a'.repeat(80)}`)).toBeUndefined();
  });

  it('checks npm package names', () => {
    expect(isPackageName('@scope/name.x_y-z~')).toBe(true);
    expect(isPackageName('.hidden')).toBe(false);
    expect(isPackageName('a b')).toBe(false);
  });

  it('normalizes entries inside the root only', () => {
    expect(normalizePluginEntry('./dist/./index.js')).toBe('dist/index.js');
    expect(normalizePluginEntry('dist/x/../index.mjs')).toBe('dist/index.mjs');
    expect(normalizePluginEntry('..')).toBeUndefined();
  });

  it('reads engines.squawk and names the refused value', () => {
    expect(readSquawkEngine({ engines: { squawk: '^0.19.0' } })).toEqual({ ok: true, range: '^0.19.0' });
    expect(readSquawkEngine({})).toEqual({ ok: false, declared: 'missing' });
    expect(readSquawkEngine({ engines: { squawk: true } })).toEqual({ ok: false, declared: 'true' });
    expect(readSquawkEngine({ engines: { squawk: 'nope' } })).toEqual({ ok: false, declared: '"nope"' });
  });
});

describe('packageTreeFiles', () => {
  it('lists regular files in code-point order of POSIX path and ignores empty directories', () => {
    for (const path of ['b.js', 'B.js', 'a/z.js', 'a/A.js', '_.js', 'Ä.js']) file(path);
    mkdirSync(join(root, 'empty'));
    expect(packageTreeFiles(root)).toEqual(['B.js', '_.js', 'a/A.js', 'a/z.js', 'b.js', 'Ä.js']);
  });

  it('refuses any symlink, even one that stays inside the package', () => {
    file('index.js');
    symlinkSync(join(root, 'index.js'), join(root, 'alias.js'));
    expect(problem(() => packageTreeFiles(root))).toBe('tree');
  });

  it('refuses a symlinked directory that escapes the package', () => {
    const outside = mkdtempSync(join(tmpdir(), 'hsq-plugin-outside-'));
    try {
      file('index.js');
      symlinkSync(outside, join(root, 'escape'), 'dir');
      expect(problem(() => packageTreeFiles(root))).toBe('tree');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')('refuses a FIFO', async () => {
    const { execFileSync } = await import('node:child_process');
    file('index.js');
    execFileSync('mkfifo', [join(root, 'pipe')]);
    expect(problem(() => packageTreeFiles(root))).toBe('tree');
  });

  it.each(['node_modules/@hearsay-tools/squawk/package.json', 'node_modules/dep/node_modules/@wjarka/cezarion/index.js'])(
    'refuses a bundled copy of Squawk at %s',
    path => {
      file('index.js');
      file(path, '{}');
      expect(problem(() => packageTreeFiles(root))).toBe('squawk-copy');
    },
  );

  it('accepts other dependencies under node_modules', () => {
    file('index.js');
    file('node_modules/@hearsay-tools/other/index.js');
    expect(packageTreeFiles(root)).toEqual(['index.js', 'node_modules/@hearsay-tools/other/index.js']);
  });
});
