import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { bundledFeatureFolders, bundledFeaturesDir } from './bundled-features.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hsq-features-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

it('resolves the shipped folder beside the plugin folder', () => {
  expect(bundledFeaturesDir()).toBe(join(import.meta.dirname, '..', 'features/'));
});

it('accepts absent and empty folders', () => {
  expect(bundledFeatureFolders(dir)).toEqual([]);
  expect(bundledFeatureFolders(join(dir, 'absent'))).toEqual([]);
});

it('propagates read failures other than absence', () => {
  const file = join(dir, 'file');
  writeFileSync(file, '');
  expect(() => bundledFeatureFolders(file)).toThrow();
});

it('ignores folders without entries and sorts entries in code-point order', () => {
  for (const id of ['b', 'B', '_z', 'a', 'Ä', 'empty']) {
    mkdirSync(join(dir, id));
    if (id !== 'empty') writeFileSync(join(dir, id, 'index.ts'), '');
  }
  writeFileSync(join(dir, 'notes'), '');
  expect(bundledFeatureFolders(dir).map(folder => folder.id)).toEqual(['B', '_z', 'a', 'b', 'Ä']);
});

it('prefers mjs, then js, then ts', () => {
  mkdirSync(join(dir, 'one'));
  for (const file of ['index.ts', 'index.js', 'index.mjs']) {
    writeFileSync(join(dir, 'one', file), '');
    expect(bundledFeatureFolders(dir)).toEqual([{ id: 'one', path: join(dir, 'one'), entry: join(dir, 'one', file) }]);
  }
});

it('finds Reports in its own package from a source checkout, in the same order as the other features', () => {
  const path = join(import.meta.dirname, '../../../../plugins/reports/src');
  const folders = bundledFeatureFolders();
  expect(folders.find(folder => folder.id === 'reports')).toEqual({ id: 'reports', path, entry: join(path, 'index.ts') });
  expect(folders.filter(folder => folder.id !== 'reports')).toEqual(bundledFeatureFolders(bundledFeaturesDir()));
  expect(folders.map(folder => folder.id)).toEqual(folders.map(folder => folder.id).sort());
});

it('scans only its own features folder in a build, also beside a plugins folder', async () => {
  const built = join(dir, 'packages/cezar/dist/plugin');
  for (const folder of [built, join(dir, 'packages/cezar/dist/features/own'), join(dir, 'plugins/other/src')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(dir, 'packages/cezar/dist/features/own/index.js'), '');
  writeFileSync(join(dir, 'plugins/other/src/index.ts'), '');
  const source = readFileSync(join(import.meta.dirname, 'bundled-features.ts'), 'utf8');
  for (const [file, ids] of [['bundled-features.mjs', ['own']], ['bundled-features.ts', ['other', 'own']]] as const) {
    writeFileSync(join(built, file), stripTypeScriptTypes(source));
    const copy = await import(pathToFileURL(join(built, file)).href) as typeof import('./bundled-features.ts');
    expect(copy.bundledFeatureFolders().map(folder => folder.id)).toEqual(ids);
  }
});
