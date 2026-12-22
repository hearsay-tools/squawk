import assert from 'node:assert/strict';
import test from 'node:test';
import { createPluginTestHost } from '@hearsay-tools/squawk/plugin/test';
import plugin from './plugin.ts';

const entry = (name: string) => import.meta.resolve(`@hearsay-tools/squawk/${name}`);

test('the server kit, the plugin api and the feature kit load from one folder of the installed package', async () => {
  assert.deepEqual(['plugin', 'plugin/feature'].map(entry), ['./index.js', './feature.js'].map(file => new URL(file, entry('plugin/test')).href));
  assert.deepEqual(Object.keys(await import('@hearsay-tools/squawk/plugin/test')), ['createPluginTestHost']);
});

test('the server kit serves the route a plugin registers', async () => {
  const host = await createPluginTestHost(plugin);
  try {
    const project = await host.createProject();
    const run = await host.seedRun({ title: 'Release' });
    const text = await host.publishArtifact(run.id, { name: 'notes.txt', content: 'New features' });
    await host.publishArtifact(run.id, { name: 'release.html', content: '<title>Release</title>' });
    const response = await host.request(`/api/v1/p/${project.id}/text-files`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ id: text.id, name: 'notes.txt' }]);
  } finally {
    await host.close();
  }
});
