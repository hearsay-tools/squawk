import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fixedReleases, npmInstall, npmPack, readManifest, runNpm } from '../e2e/npm.ts';

const DEPENDENCY = '@fixture/dependency';

/** A registry that lists 1.0.0 and 1.0.1, older and newer than any commit, and serves the archives of `served`. */
async function setup(t: TestContext, range: string, served: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), 'packaged-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = (name: string, manifest: object) => {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, 'package.json'), JSON.stringify(manifest));
    return path;
  };
  const pack = (name: string, manifest: object) => join(root, npmPack(folder(name, manifest), root).filename);
  const archives = new Map(served.map(version => [`/${version}.tgz`, readFileSync(pack(version, { name: DEPENDENCY, version }))]));

  const registry = createServer((request, response) => {
    const listed = (version: string) => ({ name: DEPENDENCY, version, dist: { tarball: `http://${request.headers.host}/${version}.tgz` } });
    if (decodeURIComponent(request.url ?? '') === `/${DEPENDENCY}`) {
      response.setHeader('content-type', 'application/json');
      return void response.end(JSON.stringify({
        name: DEPENDENCY, 'dist-tags': { latest: '1.0.1' },
        versions: { '1.0.0': listed('1.0.0'), '1.0.1': listed('1.0.1') },
        time: { '1.0.0': new Date(0).toISOString(), '1.0.1': new Date(8.64e15).toISOString() },
      }));
    }
    const archive = archives.get(request.url ?? '');
    if (archive) return void response.end(archive);
    response.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(registry, 'listening');
  t.after(() => { registry.closeAllConnections(); registry.close(); });

  const consumer = folder('consumer', { private: true });
  return {
    root,
    consumer,
    // Newer than each registry version, but it comes from a file.
    packed: pack('product', { name: 'product', version: '1.0.0', dependencies: { [DEPENDENCY]: range } }),
    env: {
      ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', npm_config_noproxy: '127.0.0.1',
      npm_config_cache: join(root, 'cache'), npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`,
    },
    installed: async () => (await readManifest(join(consumer, 'node_modules', DEPENDENCY))).version,
  };
}

test('a packaged install ignores a version that npm lists before it can serve the archive', async t => {
  const { consumer, packed, env, installed } = await setup(t, '^1.0.0', ['1.0.0']);
  await npmInstall(consumer, [packed], env);
  assert.equal(await installed(), '1.0.0');
});

test('a packaged install takes a new version that pnpm locked for this commit', async t => {
  const { root, consumer, packed, env, installed } = await setup(t, '^1.0.1', ['1.0.0', '1.0.1']);
  const workspace = join(root, 'pnpm-workspace.yaml');
  writeFileSync(workspace, `minimumReleaseAgeExclude:\n  - other@2.0.0\n  - '${DEPENDENCY}@1.0.1'\n`);
  await runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', packed], consumer, fixedReleases(env, workspace));
  assert.equal(await installed(), '1.0.1');
});
