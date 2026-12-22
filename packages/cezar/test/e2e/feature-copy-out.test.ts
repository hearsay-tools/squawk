import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { reportsResponseSchema } from '@open-mercato/cezar-contract/reports';
import { Home } from '../../src/home/home.ts';
import { assertNoNodeModulesAncestor, cleanChildEnv, installTarball, type PluginsJson } from './copy-out.ts';
import { get, publishFiles, withServer, type Host } from './installed-host.ts';

const textPlugin = `import { artifactIndex, createProjectRoutes } from '@hearsay-tools/squawk/plugin/feature';
import { publishedArtifactSchema } from '@hearsay-tools/squawk/plugin/contract/artifacts';
const textFiles = publishedArtifactSchema.pick({ id: true, runId: true, name: true }).strip().array();

export default function setup(api) {
  api.registerHttpRoute({
    kind: 'bundle', id: 'text-files', scope: 'project',
    createRoutes: () => createProjectRoutes().get('/text-files', async c => {
      const files = await artifactIndex(c.get('project').store).list();
      return c.json(textFiles.parse(files.filter(file => file.name.endsWith('.txt'))));
    }),
  });
}
`;

async function checkPlugins({ cli, cwd, home }: Host, expected: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'plugins', '--json'], {
    cwd, env: cleanChildEnv(home), timeout: 60_000,
  });
  const { loaded, failed } = JSON.parse(stdout) as PluginsJson;
  assert.deepEqual(failed, []);
  assert.deepEqual(loaded.filter(p => p.source === 'host').map(p => p.name).sort(), expected);
  assert.ok(!loaded.some(p => p.source === 'bundled' && p.name === 'reports'));
}

test('installed features share the artifact index without bundled reports', { timeout: 360_000 }, async () => {
  const root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hsq-feature-copy-out-'));
  try {
    const dist = join(await installTarball(root), 'dist');
    const cli = join(dist, 'hsq.js');
    const host = { cli, cwd: join(root, 'external'), home: join(root, 'home') };
    const bundled = { cli, cwd: join(root, 'default'), home: join(root, 'default-home') };
    Home.sandbox(bundled.home);
    const { html, text, runId } = await publishFiles(host.cwd);
    // Boot the default install on a separate copy so it cannot warm the host's index.
    await cp(host.cwd, bundled.cwd, { recursive: true });
    const reports = async (project: string) => reportsResponseSchema.parse(await get(project, 'reports'));
    const reportsNav = async (project: string) => {
      const health = healthResponseSchema.parse(await get(new URL('/api/v1', project).href, 'health'));
      return health.navigation?.filter(item => item.target.path === '/reports') ?? [];
    };
    const expected = await withServer(bundled, async project => ({ items: await reportsNav(project), ...await reports(project) }));
    assert.deepEqual(expected.items.map(item => item.label), ['Reports']);
    assert.equal(expected.total, 1);
    assert.deepEqual(expected.reports.map(({ id, name, title, versionIds }) => ({ id, name, title, versionIds })), [
      { id: html.id, name: 'release.html', title: 'Release notes', versionIds: [html.id] },
    ]);

    const expectedText = [{ id: text.id, runId, name: 'changes.txt' }];
    const saved = join(root, 'saved-reports');
    await rename(join(dist, 'features/reports'), saved);
    const plugins = Home.sandbox(host.home).plugins;
    const reader = join(plugins, 'text-files');
    await mkdir(reader, { recursive: true });
    await writeFile(join(reader, 'index.mjs'), textPlugin);
    assertNoNodeModulesAncestor(reader);
    await checkPlugins(host, ['text-files']);
    await withServer(host, async project => {
      await get(project, 'reports', 404);
      assert.deepEqual(await reportsNav(project), []);
      assert.deepEqual(await get(project, 'text-files'), expectedText);
    });

    const copy = join(plugins, 'reports');
    await cp(saved, copy, { recursive: true });
    assertNoNodeModulesAncestor(copy);
    await checkPlugins(host, ['reports', 'text-files']);
    await withServer(host, async project => {
      assert.deepEqual({ items: await reportsNav(project), ...await reports(project) }, expected);
      assert.deepEqual(await get(project, 'text-files'), expectedText);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
