import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { npmInstall, npmPack, readManifest } from '../e2e/npm.ts';

test('a packaged install ignores a version that npm lists before it can serve the archive', async t => {
  const root = mkdtempSync(join(tmpdir(), 'packaged-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = (name: string, manifest: object) => {
    const path = join(root, name);
    mkdirSync(path);
    writeFileSync(join(path, 'package.json'), JSON.stringify(manifest));
    return path;
  };
  const archive = readFileSync(join(root, npmPack(folder('dependency', { name: 'dependency', version: '1.0.0' }), root).filename));

  const registry = createServer((request, response) => {
    const origin = `http://${request.headers.host}`;
    const listed = (version: string) => ({ name: 'dependency', version, dist: { tarball: `${origin}/${version}.tgz` } });
    if (request.url === '/dependency') {
      response.setHeader('content-type', 'application/json');
      return void response.end(JSON.stringify({
        name: 'dependency', 'dist-tags': { latest: '1.0.1' },
        versions: { '1.0.0': listed('1.0.0'), '1.0.1': listed('1.0.1') },
        time: { '1.0.0': new Date(0).toISOString(), '1.0.1': new Date().toISOString() },
      }));
    }
    if (request.url === '/1.0.0.tgz') return void response.end(archive);
    response.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  await once(registry, 'listening');
  t.after(() => { registry.closeAllConnections(); registry.close(); });

  // The packed package under test is newer than each registry version, and it comes from a file.
  const packed = npmPack(folder('product', { name: 'product', version: '1.0.0', dependencies: { dependency: '^1.0.0' } }), root);
  const consumer = folder('consumer', { private: true });
  await npmInstall(consumer, [join(root, packed.filename)], {
    ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', npm_config_noproxy: '127.0.0.1',
    npm_config_cache: join(root, 'cache'), npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`,
  });
  assert.equal((await readManifest(join(consumer, 'node_modules/dependency'))).version, '1.0.0');
});
