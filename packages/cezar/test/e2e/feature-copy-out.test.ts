import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { promisify } from 'node:util';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { reportsResponseSchema } from '@open-mercato/cezar-contract/reports';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import '../../src/core-registries.testkit.ts';
import { Home } from '../../src/home/home.ts';
import { projectPaths } from '../../src/project-paths.ts';
import { setRunStatus } from '../../src/runs/run-store.testkit.ts';
import { RunStore } from '../../src/runs/store.ts';
import { artifactDirectory, publishArtifact } from '../../src/task-files/artifact-kind.ts';
import { assertNoNodeModulesAncestor, cleanChildEnv, initFixtureRepo, installTarball, type PluginsJson } from './copy-out.ts';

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

async function publishFiles(repo: string) {
  await initFixtureRepo(repo, []);
  const data = projectPaths(repo).write;
  const store = RunStore.open(data);
  try {
    const { id } = store.createRun({ title: 'Release test', workflow: 'quick-task', task: 'Publish files', steps: [] });
    const publish = async (name: string, content: string) => {
      const source = join(repo, name);
      await writeFile(source, content);
      return publishArtifact(artifactDirectory(data, id), id, source, { key: 'release' });
    };
    const html = await publish('release.html', '<title>Release notes</title>');
    const text = await publish('changes.txt', 'New features');
    setRunStatus(store, id, RUN_STATUS.done);
    return { html, text, runId: id };
  } finally {
    store.close();
  }
}

interface Host {
  cli: string;
  cwd: string;
  home: string;
}

async function checkPlugins({ cli, cwd, home }: Host, expected: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'plugins', '--json'], {
    cwd, env: cleanChildEnv(home), timeout: 60_000,
  });
  const { loaded, failed } = JSON.parse(stdout) as PluginsJson;
  assert.deepEqual(failed, []);
  assert.deepEqual(loaded.filter(p => p.source === 'host').map(p => p.name).sort(), expected);
  assert.ok(!loaded.some(p => p.source === 'bundled' && p.name === 'reports'));
}

async function withServer<T>({ cli, cwd, home }: Host, check: (project: string) => Promise<T>) {
  const child = spawn(process.execPath, [cli, 'serve', '--port', '0', '--no-open'], {
    cwd, env: cleanChildEnv(home, { HSQ_DRY_RUN: '1', HSQ_REMOTE: '0' }),
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL',
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let diagnostics = '';
  child.on('error', error => { diagnostics += String(error); });
  child.stderr.on('data', chunk => { diagnostics += String(chunk); });
  const lines = createInterface({ input: child.stdout });
  try {
    for await (const line of lines) {
      const url = /cockpit → (http:\/\/\S+)/.exec(line)?.[1];
      if (url) return await check(`${url}/api/v1/p/default`);
      diagnostics += `${line}\n`;
    }
    assert.fail(`Installed cockpit did not start: ${diagnostics}`);
  } finally {
    lines.close();
    child.kill('SIGKILL');
    await closed;
  }
}

async function get(project: string, path: string, status = 200) {
  const response = await fetch(`${project}/${path}`, { signal: AbortSignal.timeout(10_000) });
  const body = await response.text();
  assert.equal(response.status, status, `${path}: ${body}`);
  return status === 200 ? JSON.parse(body) as unknown : undefined;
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
