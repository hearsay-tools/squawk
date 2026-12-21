// real-clock: trust records hold fixed ISO times as data; no check compares them with the clock.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Home } from '../home/home.ts';
import { childEnv, cleanStoreRoots, storeRoot } from '../home/store.testkit.ts';
import {
  acquirePluginLease,
  hasTrustRecord,
  installedReleasePath,
  livePluginReleases,
  pluginLeasesDir,
  pluginTreeDigest,
  pruneStalePluginLeases,
  readPluginLeases,
  readPluginsManifest,
  releaseDirForDigest,
} from './trust-store.ts';

afterEach(() => { cleanStoreRoots(); });

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const entry = {
  id: 'reports', packageName: '@hearsay-tools/squawk-plugin-reports', version: '0.19.0', entry: 'dist/index.js',
  squawkEngine: '^0.19.0', source: { kind: 'folder', spec: '/src/reports' }, releaseDir: 'releases/abababababababab',
  digest: DIGEST, installedAt: '2026-12-21T20:00:00.000Z', trustedAt: '2026-12-21T20:00:00.000Z',
};

function writeManifest(home: Home, value: unknown): void {
  mkdirSync(home.config, { recursive: true });
  writeFileSync(home.pluginsManifest, typeof value === 'string' ? value : JSON.stringify(value));
}

describe('readPluginsManifest', () => {
  it('reads absent without creating anything', () => {
    const home = Home.sandbox(storeRoot());
    const before = readdirSync(home.root, { recursive: true }).sort();
    expect(readPluginsManifest(home)).toEqual({ kind: 'absent' });
    expect(readdirSync(home.root, { recursive: true }).sort()).toEqual(before);
  });

  it('parses every source kind under the strict schema', () => {
    const home = Home.sandbox(storeRoot());
    const sources = [
      { kind: 'git', url: 'https://example.invalid/org/reports', ref: 'v0.19.0', commit: 'a'.repeat(40) },
      { kind: 'folder', spec: '/src/reports' },
      { kind: 'tarball', spec: '/src/reports.tgz', integrity: 'sha512-x' },
      { kind: 'npm', spec: '@scope/reports@^1', resolvedName: '@scope/reports', integrity: 'sha512-y' },
    ];
    const plugins = Object.fromEntries(sources.map((source, index) => [`p${index}`, { ...entry, id: `p${index}`, source }]));
    writeManifest(home, { schemaVersion: 1, plugins });
    const read = readPluginsManifest(home);
    expect(read.kind).toBe('ok');
    expect(read.kind === 'ok' && Object.keys(read.manifest.plugins)).toEqual(['p0', 'p1', 'p2', 'p3']);
  });

  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['a future schema version', { schemaVersion: 2, plugins: {} }],
    ['an unknown top-level field', { schemaVersion: 1, plugins: {}, extra: true }],
    ['a key that differs from its id', { schemaVersion: 1, plugins: { other: entry } }],
    ['an unknown entry field', { schemaVersion: 1, plugins: { reports: { ...entry, script: 'x' } } }],
    ['a traversing entry path', { schemaVersion: 1, plugins: { reports: { ...entry, entry: '../x.js' } } }],
    ['a traversing release dir', { schemaVersion: 1, plugins: { reports: { ...entry, releaseDir: '../../etc' } } }],
    ['a non-string trustedAt', { schemaVersion: 1, plugins: { reports: { ...entry, trustedAt: 1 } } }],
    ['a bad id', { schemaVersion: 1, plugins: { 'Bad/Id': { ...entry, id: 'Bad/Id' } } }],
  ])('reports %s as corrupt', (_label, value) => {
    const home = Home.sandbox(storeRoot());
    writeManifest(home, value);
    expect(readPluginsManifest(home).kind).toBe('corrupt');
  });

  it('keeps an entry without a trust record well formed, and hasTrustRecord refuses it', () => {
    const home = Home.sandbox(storeRoot());
    const { trustedAt: _trustedAt, digest: _digest, ...untrusted } = entry;
    writeManifest(home, { schemaVersion: 1, plugins: { reports: untrusted } });
    const read = readPluginsManifest(home);
    expect(read.kind).toBe('ok');
    expect(hasTrustRecord(untrusted)).toBe(false);
    expect(hasTrustRecord({ ...entry, trustedAt: 'yesterday' })).toBe(false);
    expect(hasTrustRecord({ ...entry, digest: 'sha256:short' })).toBe(false);
    expect(hasTrustRecord(entry)).toBe(true);
  });

  it('names the release path under <data>/plugins/<id>/', () => {
    const home = Home.sandbox(storeRoot());
    expect(installedReleasePath(home, entry)).toBe(join(home.data, 'plugins', 'reports', 'releases', 'abababababababab'));
    expect(releaseDirForDigest(DIGEST)).toBe('releases/abababababababab');
  });
});

describe('pluginTreeDigest', () => {
  function tree(files: Record<string, string>): string {
    const root = storeRoot();
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }

  it('hashes F\\0<path>\\0<length>\\0<bytes>\\0 per file in code-point order of POSIX path', () => {
    const root = tree({ 'b.js': 'bee', 'a/index.js': 'export default () => {}' });
    const expected = createHash('sha256');
    for (const [path, text] of [['a/index.js', 'export default () => {}'], ['b.js', 'bee']] as const) {
      expected.update(`F\0${path}\0${Buffer.byteLength(text)}\0${text}\0`);
    }
    expect(pluginTreeDigest(root)).toBe(`sha256:${expected.digest('hex')}`);
  });

  it('changes when one file is changed, added or deleted, and not for an empty directory', () => {
    const root = tree({ 'index.js': 'a', 'lib/x.js': 'x' });
    const trusted = pluginTreeDigest(root);
    mkdirSync(join(root, 'empty'));
    expect(pluginTreeDigest(root)).toBe(trusted);
    writeFileSync(join(root, 'index.js'), 'b');
    expect(pluginTreeDigest(root)).not.toBe(trusted);
    writeFileSync(join(root, 'index.js'), 'a');
    writeFileSync(join(root, 'added.js'), '');
    expect(pluginTreeDigest(root)).not.toBe(trusted);
    rmSync(join(root, 'added.js'));
    expect(pluginTreeDigest(root)).toBe(trusted);
    rmSync(join(root, 'lib/x.js'));
    expect(pluginTreeDigest(root)).not.toBe(trusted);
  });

  it('throws for a missing release directory', () => {
    expect(() => pluginTreeDigest(join(storeRoot(), 'missing'))).toThrow();
  });
});

/** The pid of a process that has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  return child.pid!;
}

function writeLease(home: Home, name: string, body: string): string {
  mkdirSync(pluginLeasesDir(home), { recursive: true });
  const path = join(pluginLeasesDir(home), name);
  writeFileSync(path, body);
  return path;
}

const UUID = '01234567-89ab-cdef-0123-456789abcdef';

describe('plugin leases (state model: absent, live, stale, unreadable)', () => {
  it('Absent: no lease directory reads as no lease, and pruning creates nothing', () => {
    const home = Home.sandbox(storeRoot());
    const before = readdirSync(home.root, { recursive: true }).sort();
    expect(readPluginLeases(home)).toEqual([]);
    expect(livePluginReleases(home)).toEqual({ releases: new Set(), unreadable: false });
    expect(pruneStalePluginLeases(home)).toBe(0);
    expect(readdirSync(home.root, { recursive: true }).sort()).toEqual(before);
  });

  it('Absent -> Live -> Absent: acquire writes <pid>-<uuid>.json atomically, release removes it', () => {
    const home = Home.sandbox(storeRoot());
    const lease = acquirePluginLease(home, { pluginId: 'reports', releaseDir: 'releases/abababababababab' });
    expect(lease.path.startsWith(join(home.data, 'plugins', '.leases', `${process.pid}-`))).toBe(true);
    expect(readdirSync(pluginLeasesDir(home))).toEqual([lease.path.slice(pluginLeasesDir(home).length + 1)]);
    expect(JSON.parse(readFileSync(lease.path, 'utf8'))).toMatchObject({ pid: process.pid, pluginId: 'reports', releaseDir: 'releases/abababababababab' });
    expect(readPluginLeases(home)).toEqual([{ state: 'live', path: lease.path, lease: lease.record }]);
    expect(livePluginReleases(home).releases).toEqual(new Set(['reports/releases/abababababababab']));
    expect(pruneStalePluginLeases(home)).toBe(0);
    expect(existsSync(lease.path)).toBe(true);
    lease.release();
    lease.release();
    expect(existsSync(lease.path)).toBe(false);
    expect(readPluginLeases(home)).toEqual([]);
  });

  it('Stale -> Absent: a dead process lease is pruned under the data lock', () => {
    const home = Home.sandbox(storeRoot());
    const pid = deadPid();
    const path = writeLease(home, `${pid}-${UUID}.json`, JSON.stringify({ pid, pluginId: 'reports', releaseDir: 'releases/abababababababab' }));
    expect(readPluginLeases(home)).toMatchObject([{ state: 'stale', path }]);
    expect(livePluginReleases(home)).toEqual({ releases: new Set(), unreadable: false });
    expect(pruneStalePluginLeases(home)).toBe(1);
    expect(existsSync(path)).toBe(false);
  });

  it.runIf(process.platform === 'linux')('Stale: a live pid with another start token is a reused pid', () => {
    const home = Home.sandbox(storeRoot());
    const path = writeLease(home, `${process.pid}-${UUID}.json`,
      JSON.stringify({ pid: process.pid, startToken: '1', pluginId: 'reports', releaseDir: 'releases/abababababababab' }));
    expect(readPluginLeases(home)).toMatchObject([{ state: 'stale', path }]);
  });

  it.each([['not JSON', '{'], ['a schema failure', JSON.stringify({ pid: 'x', pluginId: 'reports', releaseDir: 'releases/abababababababab' })],
    ['an extra field', JSON.stringify({ pid: 1, pluginId: 'reports', releaseDir: 'releases/abababababababab', more: 1 })]])(
    'Unreadable (%s): never pruned, never stale, and release pruning must keep every release',
    (_label, body) => {
      const home = Home.sandbox(storeRoot());
      const path = writeLease(home, `1-${UUID}.json`, body);
      expect(readPluginLeases(home)).toEqual([{ state: 'unreadable', path }]);
      expect(livePluginReleases(home).unreadable).toBe(true);
      expect(pruneStalePluginLeases(home)).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(body);
    },
  );

  it('ignores files that are not named like a lease, such as an interrupted temp file', () => {
    const home = Home.sandbox(storeRoot());
    writeLease(home, `1-${UUID}.json.1.abcd.tmp`, '{');
    expect(readPluginLeases(home)).toEqual([]);
  });

  it.each([['normal exit', 'process.exit(0)', false], ['a crash', "process.kill(process.pid, 'SIGKILL')", true]])(
    'Live -> %s: the owner removes its lease on normal exit; a killed owner leaves it stale',
    (_label, end, remains) => {
      const home = Home.sandbox(storeRoot());
      const store = fileURLToPath(new URL('./trust-store.ts', import.meta.url));
      const homeModule = fileURLToPath(new URL('../home/home.ts', import.meta.url));
      const code = `const { acquirePluginLease } = await import(${JSON.stringify(store)});
const { kindHomePaths } = await import(${JSON.stringify(homeModule)});
const home = kindHomePaths(${JSON.stringify({ config: home.config, state: home.state, data: home.data, runtime: home.runtime, cache: home.cache })}, 'split', process.platform);
acquirePluginLease(home, { pluginId: 'reports', releaseDir: 'releases/abababababababab' });
${end};`;
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env: childEnv(), encoding: 'utf8' });
      expect(child.stderr).not.toMatch(/Error/);
      const leases = readPluginLeases(home);
      if (!remains) {
        expect(leases).toEqual([]);
        return;
      }
      expect(leases).toMatchObject([{ state: 'stale' }]);
      expect(pruneStalePluginLeases(home)).toBe(1);
      expect(readPluginLeases(home)).toEqual([]);
    },
  );
});
