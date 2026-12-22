import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { reportsResponseSchema } from '@open-mercato/cezar-contract/reports';
import { Home } from '../../src/home/home.ts';
import { projectPaths } from '../../src/project-paths.ts';
import { artifactDirectory } from '../../src/task-files/artifact-kind.ts';
import { assertNoNodeModulesAncestor, cleanChildEnv, type PluginsJson } from './copy-out.ts';
import { get, publishFiles, withServer, type Host } from './installed-host.ts';
import { npmCi, npmInstall, packRelease, pinLockfileTarball, readManifest, repo, runNpm, together } from './npm.ts';

const SQUAWK = 'node_modules/@hearsay-tools/squawk';
const source = join(repo, 'plugins/reports');

let root: string;
let plugin: string;
const inPlugin = (...args: string[]) => runNpm(args, plugin, cleanChildEnv(join(root, 'plugin-home')));

/** `hsq <args>` with no terminal. */
function hsq({ cli, cwd, home }: Host, ...args: string[]): Promise<{ code: unknown; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [cli, ...args], { cwd, env: cleanChildEnv(home), timeout: 60_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin?.end();
  });
}

async function reportsPlugins(host: Host) {
  const { loaded, failed } = JSON.parse((await hsq(host, 'plugins', '--json')).stdout) as PluginsJson;
  assert.deepEqual(failed, []);
  return loaded.filter(entry => entry.name === 'reports');
}

const reportsNavigation = async (project: string) => {
  const { navigation, plugins } = healthResponseSchema.parse(await get(new URL('/api/v1', project).href, 'health'));
  return { items: navigation?.filter(item => item.target.path === '/reports').map(item => item.label), sources: plugins?.loaded.filter(entry => entry.name === 'reports').map(entry => entry.source) };
};

const filesIn = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(file => file.isFile())
  .map(file => join(file.parentPath, file.name)).sort().map(path => [path, readFileSync(path, 'base64')]);

// One tarball and one build serve both cases. Neither case changes them.
describe('the Reports package outside the repository', { concurrency: true, timeout: 600_000 }, () => {
  let consumer: string;

  before(async () => {
    root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hsq-plugin-install-reports-'));
    assertNoNodeModulesAncestor(root);
    const tarball = await packRelease(root);
    plugin = join(root, 'plugin');
    consumer = join(root, 'consumer');
    await mkdir(consumer);
    await writeFile(join(consumer, 'package.json'), '{"private":true}');
    await cp(source, plugin, { recursive: true, filter: path => ![join(source, 'dist'), join(source, 'node_modules')].includes(path) });
    // Keep every devDependency pinned to package-lock.json while swapping only @hearsay-tools/squawk to the packed tarball.
    const { version: squawkVersion } = await readManifest(join(repo, 'packages/cezar'));
    await pinLockfileTarball(plugin, '@hearsay-tools/squawk', tarball, squawkVersion);
    await together([npmCi(plugin), npmInstall(consumer, [tarball])]);
    await inPlugin('run', 'build');
  });
  after(() => rm(root, { recursive: true, force: true }));

  it('typechecks and passes its server and screen tests', () => together([inPlugin('run', 'typecheck'), inPlugin('test')]));

  it('installs after trust, serves Reports after a restart, and leaves the saved reports when removed', async () => {
    const dist = join(consumer, SQUAWK, 'dist');
    await rename(join(dist, 'features/reports'), join(root, 'bundled-reports'));
    const host = { cli: join(dist, 'hsq.js'), cwd: join(root, 'project'), home: join(root, 'home') };
    const home = Home.sandbox(host.home);
    const { html, runId } = await publishFiles(host.cwd);
    const saved = artifactDirectory(projectPaths(host.cwd).write, runId);
    const savedFiles = filesIn(saved);
    assert.ok(savedFiles.length > 0);

    // The built package, with a marker that its first import writes.
    const marker = join(root, 'plugin-code-ran');
    const marked = join(root, 'marked');
    await cp(join(plugin, 'dist'), join(marked, 'dist'), { recursive: true });
    await cp(join(source, 'package.json'), join(marked, 'package.json'));
    await appendFile(join(marked, 'dist/index.js'), `\nimport { writeFileSync as writeMarker } from 'node:fs';\nwriteMarker(${JSON.stringify(marker)}, '');\n`);

    const install = ['plugins', 'install', marked, '--name', 'reports'];
    const refused = await hsq(host, ...install);
    assert.equal(refused.code, 2, refused.stderr);
    assert.match(refused.stderr, /trusting it needs a terminal answer/);
    assert.equal(existsSync(home.pluginsManifest), false);
    const installed = await hsq(host, ...install, '--yes');
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(existsSync(marker), false, 'no plugin code runs during an install');

    const { version } = await readManifest(source);
    assert.deepEqual((await reportsPlugins(host)).map(entry => [entry.source, entry.version]), [['installed', version]]);
    assert.ok(existsSync(marker), 'the marker shows when the plugin code runs');
    await withServer(host, async project => {
      const { reports } = reportsResponseSchema.parse(await get(project, 'reports'));
      assert.deepEqual(reports.map(report => report.id), [html.id]);
      assert.deepEqual(await reportsNavigation(project), { items: ['Reports'], sources: ['installed'] });
    });

    const removed = await hsq(host, 'plugins', 'remove', 'reports');
    assert.equal(removed.code, 0, removed.stderr);
    assert.deepEqual(await reportsPlugins(host), []);
    await withServer(host, async project => {
      await get(project, 'reports', 404);
      assert.deepEqual(await reportsNavigation(project), { items: [], sources: [] });
    });
    assert.deepEqual(filesIn(saved), savedFiles);
  });
});
