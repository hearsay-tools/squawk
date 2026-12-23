import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { Home } from '../../src/home/home.ts';
import { startGitHttpServer, type GitHttpServer } from '../../src/plugin/git-http.testkit.ts';
import { tarballIntegrity } from '../../src/plugin/sources.ts';
import { readPluginsManifest, installedReleasePath } from '../../src/plugin/trust-store.ts';
import { assertNoNodeModulesAncestor, cleanChildEnv, initFixtureRepo } from './copy-out.ts';
import { get, withServer, type Host } from './installed-host.ts';
import { npmInstall, npmPack, packRelease, readManifest, repo } from './npm.ts';

const SQUAWK = 'node_modules/@hearsay-tools/squawk';
const PACKAGE_NAME = '@fixture/source-probe';

interface RegistryServer {
  readonly url: string;
  close(): Promise<void>;
}

/** A loopback HTTP npm registry serving one package packument and its tarball. */
async function startRegistry(packageName: string, version: string, tgzPath: string): Promise<RegistryServer> {
  const bytes = readFileSync(tgzPath);
  const integrity = tarballIntegrity(bytes);
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    let decoded = pathname;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      // Keep raw pathname if percent-encoding is malformed.
    }
    if (decoded === `/${packageName}`) {
      const { port } = server.address() as AddressInfo;
      const body = JSON.stringify({
        name: packageName,
        'dist-tags': { latest: version },
        versions: {
          [version]: {
            name: packageName,
            version,
            dist: {
              tarball: `http://127.0.0.1:${port}/tarballs/probe-${version}.tgz`,
              integrity,
            },
          },
        },
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    if (pathname === `/tarballs/probe-${version}.tgz`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(bytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolveClose => {
      server.closeAllConnections();
      server.close(() => resolveClose());
    }),
  };
}

/** `hsq <args>` with no terminal. */
function hsq({ cli, cwd, home }: Host, args: readonly string[], extraEnv: Record<string, string> = {}): Promise<{ code: unknown; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [cli, ...args], {
      cwd,
      env: cleanChildEnv(home, extraEnv),
      timeout: 60_000,
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin?.end();
  });
}

function runGit(cwd: string, args: readonly string[], home: string): string {
  const result = spawnSync('git', [...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(home, 'no-gitconfig'),
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

describe('packaged plugin installs from git, tarball and npm registry', { timeout: 600_000 }, () => {
  let root: string;
  let host: Host;
  let gitServer: GitHttpServer | undefined;
  let registry: RegistryServer | undefined;
  let gitUrl: string;
  let gitCommit: string;
  let tgzPath: string;
  let tgzIntegrity: string;
  let markerPath: string;

  before(async () => {
    root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hsq-plugin-sources-'));
    assertNoNodeModulesAncestor(root);

    const tarball = await packRelease(root);
    const consumer = join(root, 'consumer');
    await mkdir(consumer);
    await writeFile(join(consumer, 'package.json'), '{"private":true}');
    await npmInstall(consumer, [tarball]);

    const { version: squawkVersion } = await readManifest(join(repo, 'packages/cezar'));
    const project = join(root, 'project');
    await initFixtureRepo(project, []);
    host = { cli: join(consumer, SQUAWK, 'dist/hsq.js'), cwd: project, home: join(root, 'home') };

    markerPath = join(root, 'probe-ran');
    const pluginSrc = join(root, 'probe-src');
    await mkdir(pluginSrc);
    await writeFile(join(pluginSrc, 'package.json'), JSON.stringify({
      name: PACKAGE_NAME,
      version: '1.0.0',
      type: 'module',
      main: './index.mjs',
      engines: { squawk: `^${squawkVersion}` },
    }, null, 2));
    await writeFile(join(pluginSrc, 'index.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      `if (process.env.HSQ_PROBE_MARKER) writeFileSync(process.env.HSQ_PROBE_MARKER, 'ran');`,
      'export default function setup(api) {',
      "  api.registerHttpRoute({ id: 'source-probe', method: 'GET', path: '/api/v1/source-probe', handle: () => Response.json({ ok: true, from: 'source-probe' }) });",
      '}',
      '',
    ].join('\n'));

    // 1. Git repository served over smart HTTP.
    const gitRoot = join(root, 'git-root');
    const gitRepo = join(gitRoot, 'probe');
    await mkdir(gitRepo, { recursive: true });
    await writeFile(join(gitRepo, 'package.json'), readFileSync(join(pluginSrc, 'package.json')));
    await writeFile(join(gitRepo, 'index.mjs'), readFileSync(join(pluginSrc, 'index.mjs')));
    runGit(gitRepo, ['init', '-q', '-b', 'main'], root);
    runGit(gitRepo, ['add', '.'], root);
    runGit(gitRepo, ['commit', '-qm', 'initial'], root);
    gitCommit = runGit(gitRepo, ['rev-parse', 'HEAD'], root);
    runGit(gitRepo, ['tag', 'v1.0.0'], root);
    gitServer = await startGitHttpServer(gitRoot);
    gitUrl = gitServer.url(gitRepo);

    // 2. Local .tgz tarball.
    const tarballs = join(root, 'tarballs');
    await mkdir(tarballs);
    const packed = npmPack(pluginSrc, tarballs);
    tgzPath = join(tarballs, packed.filename);
    tgzIntegrity = tarballIntegrity(readFileSync(tgzPath));

    // 3. Local HTTP npm registry serving the tarball.
    registry = await startRegistry(PACKAGE_NAME, '1.0.0', tgzPath);
  });

  after(async () => {
    await gitServer?.close();
    await registry?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function verifyEndToEnd(
    id: string,
    sourceArg: string,
    expectedSource: Record<string, unknown>,
    extraEnv: Record<string, string> = {},
  ) {
    await rm(markerPath, { force: true });
    const markerEnv: Record<string, string> = { ...extraEnv, HSQ_PROBE_MARKER: markerPath };

    const refused = await hsq(host, ['plugins', 'install', sourceArg, '--name', id], markerEnv);
    assert.equal(refused.code, 2, refused.stderr);
    assert.equal(existsSync(markerPath), false, 'refused install must not execute plugin code');

    const installed = await hsq(host, ['plugins', 'install', sourceArg, '--name', id, '--yes'], markerEnv);
    assert.equal(installed.code, 0, installed.stderr);
    assert.equal(existsSync(markerPath), false, 'install must not execute plugin code');

    const listed = await hsq(host, ['plugins', '--json'], markerEnv);
    assert.equal(listed.code, 0, listed.stderr);
    const report = JSON.parse(listed.stdout) as {
      loaded: Array<{ name: string; source: string; version?: string; installed?: { source: Record<string, unknown>; trust: string } }>;
      failed: unknown[];
    };
    assert.deepEqual(report.failed, []);
    const entry = report.loaded.find(item => item.name === id);
    assert.ok(entry, `expected ${id} in loaded plugins`);
    assert.equal(entry.source, 'installed');
    assert.equal(entry.version, '1.0.0');
    assert.equal(entry.installed?.trust, 'trusted');
    for (const [key, value] of Object.entries(expectedSource)) {
      assert.equal(entry.installed?.source[key], value);
    }
    assert.equal(existsSync(markerPath), true, 'runtime load should execute plugin code');

    await withServer(host, async project => {
      const apiBase = new URL('/api/v1', project).href;
      const health = healthResponseSchema.parse(await get(apiBase, 'health'));
      assert.ok(health.plugins.loaded.some(plugin => plugin.name === id && plugin.source === 'installed'));
      assert.deepEqual(await get(apiBase, 'source-probe'), { ok: true, from: 'source-probe' });
    });

    const removed = await hsq(host, ['plugins', 'remove', id], extraEnv);
    assert.equal(removed.code, 0, removed.stderr);
  }

  it('installs, serves and removes a plugin from a remote git URL', async () => {
    await verifyEndToEnd('from-git', `${gitUrl}#v1.0.0`, { kind: 'git', url: gitUrl, ref: 'v1.0.0', commit: gitCommit });
  });

  it('installs, repairs on missing/changed release, serves and removes a plugin from a local tarball', async () => {
    const id = 'from-tarball';
    const installed = await hsq(host, ['plugins', 'install', tgzPath, '--name', id, '--yes']);
    assert.equal(installed.code, 0, installed.stderr);

    const home = Home.sandbox(host.home);
    const read = readPluginsManifest(home);
    assert.equal(read.kind, 'ok');
    const release = installedReleasePath(home, read.manifest.plugins[id]!);

    // 1. Missing release repair.
    await rm(release, { recursive: true, force: true });
    const missingRepair = await hsq(host, ['plugins', 'update', id, '--yes']);
    assert.equal(missingRepair.code, 0, missingRepair.stderr);
    assert.match(missingRepair.stdout, /Restored plugin "from-tarball"/);

    // 2. Tampered release repair.
    await writeFile(join(release, 'index.mjs'), 'export default () => "tampered";\n');
    const changedRepair = await hsq(host, ['plugins', 'update', id, '--yes']);
    assert.equal(changedRepair.code, 0, changedRepair.stderr);
    assert.match(changedRepair.stdout, /Restored plugin "from-tarball"/);

    // Verify the repaired tarball plugin loads and serves its route, then remove it.
    await withServer(host, async project => {
      const apiBase = new URL('/api/v1', project).href;
      assert.deepEqual(await get(apiBase, 'source-probe'), { ok: true, from: 'source-probe' });
    });
    const removed = await hsq(host, ['plugins', 'remove', id]);
    assert.equal(removed.code, 0, removed.stderr);

    // Full clean install + metadata check for tarball.
    await verifyEndToEnd(id, tgzPath, { kind: 'tarball', integrity: tgzIntegrity });
  });

  it('installs, serves and removes a plugin from an npm registry', async () => {
    const npmCache = join(root, 'npm-cache');
    await verifyEndToEnd(
      'from-npm',
      `${PACKAGE_NAME}@^1.0.0`,
      { kind: 'npm', spec: `${PACKAGE_NAME}@^1.0.0`, resolvedName: PACKAGE_NAME, integrity: tgzIntegrity },
      { npm_config_registry: registry!.url, npm_config_cache: npmCache },
    );
  });
});
