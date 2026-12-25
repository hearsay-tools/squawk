// real-clock: static ISO timestamps in corrupt-file fixtures are not compared to current time
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { Home } from '../../home/home.ts';
import { childEnv, cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import {
  HostsRegistryError,
  addHost,
  getHostById,
  readHostsRegistry,
  removeHost,
  saveHostProjects,
  updateHost,
} from './registry.ts';
import { SAMPLE_REMOTE_PROJECT } from './gateway.testkit.ts';
import { readSavedHostProjects, savedHostProjectsPath } from './saved-projects.ts';

const concurrentFixture = fileURLToPath(new URL('./registry-concurrent.fixture.testkit.ts', import.meta.url));

describe('hosts registry (<config>/hosts.json, hearsay-tools/squawk#4537)', () => {
  afterEach(cleanStoreRoots);

  it('returns an empty list with no warning when hosts.json is absent and writes nothing', () => {
    const home = Home.sandbox(storeRoot());
    const result = readHostsRegistry(home);
    expect(result).toEqual({ hosts: [], path: home.hosts });
    expect(result.warning).toBeUndefined();
    expect(existsSync(home.hosts)).toBe(false);
  });

  it('adds, updates, reads fresh and removes hosts with mode 0600 via HomeStore', () => {
    const home = Home.sandbox(storeRoot());
    const added = addHost(home, {
      sshAlias: 'Build.Box',
      label: 'Build Box',
      port: 4325,
    });
    expect(added).toMatchObject({
      id: 'build-box',
      label: 'Build Box',
      kind: 'ssh',
      sshAlias: 'Build.Box',
      port: 4325,
    });
    if (process.platform !== 'win32') {
      expect(statSync(home.hosts).mode & 0o777).toBe(0o600);
    }

    expect(getHostById(home, 'build-box').host).toEqual(added);

    const updated = updateHost(home, 'build-box', { label: 'Renamed Box', port: null });
    expect(updated.label).toBe('Renamed Box');
    expect(updated.port).toBeUndefined();
    expect(getHostById(home, 'build-box').host?.label).toBe('Renamed Box');

    const removed = removeHost(home, 'build-box');
    expect(removed.id).toBe('build-box');
    expect(readHostsRegistry(home).hosts).toEqual([]);
  });

  describe('saved project lists (<state>/host-projects.json, hearsay-tools/squawk#5912)', () => {
    const projects = [SAMPLE_REMOTE_PROJECT];
    const lists = (home: Home) => Object.fromEntries(readSavedHostProjects(home, readHostsRegistry(home).hosts));

    it('deletes the saved list of a removed host and keeps the others', () => {
      const home = Home.sandbox(storeRoot());
      const [a, b] = [addHost(home, { sshAlias: 'a' }), addHost(home, { sshAlias: 'b' })];
      saveHostProjects(home, [{ entry: a, projects }, { entry: b, projects }]);
      removeHost(home, 'a');
      expect(JSON.parse(readFileSync(savedHostProjectsPath(home), 'utf8'))).toEqual({ hosts: { b: { addedAt: b.addedAt, projects } } });
      removeHost(home, 'b');
      expect(existsSync(savedHostProjectsPath(home))).toBe(false);
    });

    it('saves nothing for a host removed, edited or added again while its list was read', () => {
      const home = Home.sandbox(storeRoot());
      const removed = addHost(home, { sshAlias: 'removed' });
      removeHost(home, 'removed');
      const edited = addHost(home, { sshAlias: 'edited' });
      updateHost(home, 'edited', { sshAlias: 'other-machine' });
      const again = addHost(home, { sshAlias: 'again', now: new Date('2026-12-20T09:00:00.000Z') });
      removeHost(home, 'again');
      addHost(home, { sshAlias: 'again', now: new Date('2026-12-20T10:00:00.000Z') });
      saveHostProjects(home, [removed, edited, again].map((entry) => ({ entry, projects })));
      expect(existsSync(savedHostProjectsPath(home))).toBe(false);
    });

    it('does not use the list of a host that was added again since', () => {
      const home = Home.sandbox(storeRoot());
      saveHostProjects(home, [{ entry: addHost(home, { sshAlias: 'a', now: new Date('2026-12-20T09:00:00.000Z') }), projects }]);
      const old = readFileSync(savedHostProjectsPath(home));
      removeHost(home, 'a');
      addHost(home, { sshAlias: 'a', now: new Date('2026-12-20T10:00:00.000Z') });
      writeFileSync(savedHostProjectsPath(home), old);
      expect(lists(home)).toEqual({});
    });

    it('keeps the list through a label or alias edit', () => {
      const home = Home.sandbox(storeRoot());
      saveHostProjects(home, [{ entry: addHost(home, { sshAlias: 'a' }), projects }]);
      updateHost(home, 'a', { label: 'Renamed', sshAlias: 'a.internal' });
      expect(lists(home)).toEqual({ a: projects });
    });

    it.each(['{not json', '{"hosts":{"a":{"addedAt":"2026-12-20T09:00:00.000Z"}}}'])('reads %s as no list and replaces it', (bytes) => {
      const home = Home.sandbox(storeRoot());
      const entry = addHost(home, { sshAlias: 'a' });
      saveHostProjects(home, [{ entry, projects: [] }]);
      writeFileSync(savedHostProjectsPath(home), bytes);
      expect(lists(home)).toEqual({});
      saveHostProjects(home, [{ entry, projects }]);
      expect(lists(home)).toEqual({ a: projects });
    });

    it('keeps working when the list cannot be written or deleted', () => {
      const home = Home.sandbox(storeRoot());
      const entry = addHost(home, { sshAlias: 'a' });
      // A directory in the file's place fails every read, write and delete, for root too.
      mkdirSync(savedHostProjectsPath(home), { recursive: true });
      expect(() => saveHostProjects(home, [{ entry, projects }])).not.toThrow();
      expect(lists(home)).toEqual({});
      expect(removeHost(home, 'a').id).toBe('a');
      expect(readHostsRegistry(home).hosts).toEqual([]);
    });

    it('does not rewrite an unchanged list', () => {
      const home = Home.sandbox(storeRoot());
      const entry = addHost(home, { sshAlias: 'a' });
      saveHostProjects(home, [{ entry, projects }]);
      const { ino } = statSync(savedHostProjectsPath(home));
      saveHostProjects(home, [{ entry, projects: [{ ...SAMPLE_REMOTE_PROJECT }] }]);
      expect(statSync(savedHostProjectsPath(home)).ino).toBe(ino);
    });
  });

  it('enforces the id grammar, refuses "local", and refuses duplicates', () => {
    const home = Home.sandbox(storeRoot());
    expect(() => addHost(home, { sshAlias: 'box', id: 'local' })).toThrow(HostsRegistryError);
    expect(() => addHost(home, { sshAlias: 'local' })).toThrow(HostsRegistryError);
    expect(() => addHost(home, { sshAlias: 'box', id: 'Bad_Id' })).toThrow(HostsRegistryError);

    addHost(home, { sshAlias: 'box-a' });
    expect(() => addHost(home, { sshAlias: 'box-a' })).toThrow(
      expect.objectContaining({ code: 'duplicate' }),
    );
  });

  it.each([
    { key: 'explicit projects', input: { sshAlias: 'box', id: 'projects' } },
    { key: 'derived projects', input: { sshAlias: 'projects' } },
    { key: 'explicit runs-index', input: { sshAlias: 'box', id: 'runs-index' } },
    { key: 'derived runs-index', input: { sshAlias: 'runs-index' } },
    { key: 'explicit runs-search', input: { sshAlias: 'box', id: 'runs-search' } },
    { key: 'derived runs-search', input: { sshAlias: 'runs-search' } },
  ])('refuses reserved route host id on add ($key) while keeping saved hosts.json readable', ({ input }) => {
    const home = Home.sandbox(storeRoot());
    expect(() => addHost(home, input)).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    const reservedId = input.id ?? input.sshAlias;
    writeFileSync(
      home.hosts,
      JSON.stringify({
        hosts: [{ id: reservedId, label: 'Legacy', kind: 'ssh', sshAlias: 'legacy.box', addedAt: '2026-11-30T00:00:00.000Z' }],
      }),
      'utf8',
    );
    const loaded = readHostsRegistry(home);
    expect(loaded.warning).toBeUndefined();
    expect(loaded.hosts.map((h) => h.id)).toEqual([reservedId]);
    expect(removeHost(home, reservedId).id).toBe(reservedId);
  });

  it.each([
    { name: 'invalid JSON', bytes: '{not-valid-json' },
    { name: 'non-object JSON', bytes: '[]' },
    { name: 'missing hosts array', bytes: '{}' },
    { name: 'reserved id local', bytes: JSON.stringify({ hosts: [{ id: 'local', label: 'L', kind: 'ssh', sshAlias: 'l', addedAt: '2026-11-30T00:00:00.000Z' }] }) },
    { name: 'duplicate ids', bytes: JSON.stringify({ hosts: [
      { id: 'dup', label: 'A', kind: 'ssh', sshAlias: 'a', addedAt: '2026-11-30T00:00:00.000Z' },
      { id: 'dup', label: 'B', kind: 'ssh', sshAlias: 'b', addedAt: '2026-11-30T00:00:00.000Z' },
    ] }) },
  ])('returns no hosts with a warning on corrupt hosts.json ($name) and refuses every write without overwriting it', ({ bytes }) => {
    const home = Home.sandbox(storeRoot());
    writeFileSync(home.hosts, bytes, 'utf8');

    const loaded = readHostsRegistry(home);
    expect(loaded.hosts).toEqual([]);
    expect(loaded.warning).toBeDefined();
    expect(loaded.httpWarning).toBeDefined();
    expect(loaded.httpWarning).not.toContain(home.config);

    expect(() => addHost(home, { sshAlias: 'new-box' })).toThrow(
      expect.objectContaining({ code: 'corrupt' }),
    );
    expect(() => updateHost(home, 'dup', { label: 'X' })).toThrow(
      expect.objectContaining({ code: 'corrupt' }),
    );
    expect(() => removeHost(home, 'dup')).toThrow(
      expect.objectContaining({ code: 'corrupt' }),
    );
    expect(readFileSync(home.hosts, 'utf8')).toBe(bytes);
  });

  it('serializes concurrent writers across processes without losing either host', async () => {
    const dir = storeRoot();
    const home = Home.sandbox(dir);
    const runChild = (prefix: string) => new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', concurrentFixture, dir, prefix, '6'],
        { env: childEnv({ VITEST: '1' }), stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr || `exit ${code}`))));
    });

    await Promise.all([runChild('alpha'), runChild('beta')]);
    const loaded = readHostsRegistry(home);
    expect(loaded.warning).toBeUndefined();
    expect(loaded.hosts.map((host) => host.id).sort()).toEqual([
      'alpha-0', 'alpha-1', 'alpha-2', 'alpha-3', 'alpha-4', 'alpha-5',
      'beta-0', 'beta-1', 'beta-2', 'beta-3', 'beta-4', 'beta-5',
    ]);
  });

  it('reflects changes from another reader of the same home without caching stale entries', () => {
    const dir = storeRoot();
    const homeA = Home.sandbox(dir);
    const homeB = Home.sandbox(dir);

    expect(readHostsRegistry(homeB).hosts).toEqual([]);
    addHost(homeA, { sshAlias: 'gpu-1', label: 'GPU 1' });
    expect(readHostsRegistry(homeB).hosts.map((host) => host.id)).toEqual(['gpu-1']);
    removeHost(homeA, 'gpu-1');
    expect(readHostsRegistry(homeB).hosts).toEqual([]);
  });
});
