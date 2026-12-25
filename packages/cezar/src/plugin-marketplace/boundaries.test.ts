import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { expect, it } from 'vitest';
import { githubRequestGate } from '../core/github-request-gate.ts';
import { importClosure } from '../lint/import-closure.testkit.ts';
import { PluginDiscovery } from './discovery/discovery.ts';
import { RegistryFixture } from './discovery/registry-fixture.testkit.ts';

/**
 * What the marketplace must not reach (spec 2026-12-25-plugin-marketplace § Structural checks): the
 * shared GitHub gate, whose pause would stop pull request waits, and the installer, whose archive
 * and digest work would block the server.
 */
const src = join(import.meta.dirname, '..');
const named = (path: string) => relative(src, path).split(sep).join('/');
const FORBIDDEN = ['core/github-request-gate.ts', 'plugin/installer.ts', 'plugin/sources.ts'];

const featureFiles = [
  ...globSync('**/*.ts', { cwd: import.meta.dirname }).filter(file => !/\.(?:test|testkit)\.ts$/.test(file)).map(file => join(import.meta.dirname, file)),
  join(src, 'server/plugin-marketplace-routes.ts'),
];

const forbiddenImports = (files: readonly string[]) =>
  [...new Set(files.flatMap(file => importClosure(file).map(named)))].filter(file => FORBIDDEN.includes(file)).sort();

it('the feature loads neither the shared GitHub gate nor the installer', () => {
  expect(featureFiles.map(named)).toContain('plugin-marketplace/discovery/discovery.ts');
  expect(forbiddenImports(featureFiles)).toEqual([]);
  // The reader follows imports to the gate. It throws on `plugin/installer.ts`, whose loader imports a computed path.
  expect(forbiddenImports([join(src, 'features/github/workflow-run-client.ts'), join(src, 'plugin/sources.ts')])).toEqual(['core/github-request-gate.ts', 'plugin/sources.ts']);
  expect(() => forbiddenImports([join(src, 'plugin/installer.ts')])).toThrow('names no literal module');
});

it('the feature computes no tree digest', () => {
  const digests = (file: string) => /\bpluginTreeDigest\b/.test(readFileSync(file, 'utf8'));
  expect(featureFiles.filter(digests).map(named)).toEqual([]);
  expect(digests(join(src, 'plugin/installer.ts'))).toBe(true);
});

it('a 429 from GitHub pauses the marketplace source and leaves the shared gate open', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'hsq-marketplace-gate-'));
  const registries = await new RegistryFixture().start();
  registries.replace('api', (_request, response) => { response.writeHead(429, { 'retry-after': '600' }).end('rate limit'); });
  const discovery = new PluginDiscovery({ home: { cache }, version: '0.19.0', endpoints: registries.endpoints });
  try {
    expect((await discovery.browse('', false)).sources.github.state).toBe('rate-limited');
    expect(githubRequestGate.pausedUntil()).toBeUndefined();
    expect(await githubRequestGate.run(async () => 'admitted', { whenPaused: 'throw' })).toBe('admitted');
  } finally {
    discovery.close();
    await registries.stop();
    rmSync(cache, { recursive: true, force: true });
  }
});
