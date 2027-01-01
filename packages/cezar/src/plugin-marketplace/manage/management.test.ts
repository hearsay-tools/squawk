import { proveCrossing } from '../../core/maintenance-admission.testkit.ts';
import { closeMaintenance, reopenMaintenance } from '../../core/maintenance-admission.ts';
// real-clock: compares fixed trust times with nothing but the start of the manager
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pluginOperationSchema, pluginsInstalledResponseSchema, type PluginOperationRequest } from '@open-mercato/cezar-contract/plugin-management';
import { Home } from '../../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import { PLUGIN_ERROR_CODES } from '../../plugin/command-error.ts';
import type { PluginLoadReport } from '../../plugin/loader.ts';
import type { InstalledPluginSource } from '../../plugin/trust-store.ts';
import type { CommandEnd } from './child-process.ts';
import { PluginManagement, type PluginManagementOptions } from './management.ts';
import type { ProofResult } from './official-proof.ts';

afterEach(cleanStoreRoots);

const LOCAL = { hostDetails: true };
const HOSTED = { hostDetails: false };
const DIGEST = `sha256:${'a'.repeat(64)}`;
const REVIEW: PluginOperationRequest = { action: 'review-install', source: 'notes' };
const REMOVE: PluginOperationRequest = { action: 'remove', id: 'notes' };
const NPM: InstalledPluginSource = { kind: 'npm', spec: 'notes', resolvedName: 'notes', integrity: 'sha512-AAAA' };
const inspection = (source: InstalledPluginSource = NPM) => ({ id: 'notes', packageName: 'notes', version: '1.0.0', squawkEngine: '>=0.19.0', source, digest: DIGEST });
const exited = (code: number, output: unknown): CommandEnd => ({ kind: 'exited', code, stdout: JSON.stringify(output) });
const failureText = new Proxy({}, { get: (_target, reason) => `text of ${String(reason)}` }) as PluginManagementOptions['failureText'];

// bound: a hang guard only; a settled promise is all that each caller waits for.
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });

/** A manager whose command ends when the test says so. */
function manager(options: { home?: Home; report?: PluginLoadReport; proof?: () => Promise<ProofResult> } = {}) {
  const ends: Array<(end: CommandEnd) => void> = [];
  const run = vi.fn((_args: readonly string[], _timeoutMs: number, _stop: AbortSignal) => new Promise<CommandEnd>(resolve => { ends.push(resolve); }));
  const proof = { check: vi.fn(options.proof ?? (async () => 'not-claimed' as const)), close: vi.fn() };
  const management = new PluginManagement({
    home: options.home ?? seedPlugins(NPM), loadReport: () => options.report ?? { folders: [], loaded: [], failed: [] }, failureText, proof, run,
  });
  const settled = async (end: CommandEnd, view = LOCAL) => {
    ends.shift()!(end);
    await until(() => { expect(management.current(view)?.state).not.toBe('running'); });
    return pluginOperationSchema.parse(management.current(view));
  };
  return { management, run, proof, ends, settled };
}

const seedPlugins = (source: InstalledPluginSource, home = Home.sandbox(storeRoot())) => {
  const entry = {
    id: 'notes', packageName: 'notes', version: '1.0.0', entry: 'index.mjs', squawkEngine: '>=0.19.0', source,
    releaseDir: `releases/${'a'.repeat(16)}`, digest: DIGEST, installedAt: '2026-12-24T10:00:00.000Z', trustedAt: '2026-12-24T10:00:00.000Z',
  };
  Home.seedBytes(home, home.pluginsManifest, Buffer.from(JSON.stringify({ schemaVersion: 1, plugins: { notes: entry } })));
  return home;
};

describe('the one operation', () => {
  it('goes from none to running to its end, and the next request replaces it', async () => {
    const { management, run, settled } = manager();
    expect(management.current(LOCAL)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    const first = management.start(REMOVE, LOCAL);
    expect(first).toEqual({ ok: true, operation: { state: 'running', id: expect.any(String), request: REMOVE, startedAt: expect.any(String) } });
    expect(first).toEqual({ ok: true, operation: management.current(LOCAL) });
    const revision = pluginsInstalledResponseSchema.parse(management.installed(HOSTED)).plugins[0]!.entryRevision;
    expect(revision).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(run.mock.calls[0]!.slice(0, 2)).toEqual([['plugins', 'remove', 'notes', '--expect-entry', revision, '--json'], 600_000]);
    const ended = await settled(exited(0, { id: 'notes', kept: [] }));
    expect(ended).toMatchObject({ state: 'succeeded', id: first.ok && first.operation.id, request: REMOVE, result: { kind: 'removed', id: 'notes' } });
    expect(management.start(REVIEW, LOCAL)).toMatchObject({ ok: true, operation: { state: 'running', request: REVIEW } });
    expect(await settled({ kind: 'timeout' })).toMatchObject({ state: 'failed', error: { code: 'timeout' } });
    expect(management.start(REVIEW, LOCAL).ok).toBe(true);
  });

  it('refuses a second one, also at the same moment, until no process of the first runs', async () => {
    const { management, run, settled } = manager();
    expect([management.start(REMOVE, LOCAL).ok, management.start(REVIEW, LOCAL)]).toEqual([true, { ok: false, error: 'Another plugin operation runs. Wait until it ends.' }]);
    expect(run).toHaveBeenCalledTimes(1);
    await settled({ kind: 'not-started' });
    expect(management.start(REVIEW, LOCAL).ok).toBe(true);
  });

  it('counts the proof of a review as part of it, and a proof without an answer does not fail it', async () => {
    let answer!: (result: ProofResult) => void;
    const { management, proof, ends } = manager({ proof: () => new Promise(resolve => { answer = resolve; }) });
    management.start(REVIEW, LOCAL);
    // The time limit of the command is over at its end: only the proof's own limit counts now.
    ends[0]!(exited(0, inspection()));
    await until(() => { expect(proof.check).toHaveBeenCalledWith(inspection()); });
    expect(management.current(LOCAL)?.state).toBe('running');
    expect(management.start(REMOVE, LOCAL).ok).toBe(false);
    answer('unavailable');
    await until(() => { expect(management.current(LOCAL)).toMatchObject({ state: 'succeeded', result: { review: { tier: 'third-party', officialProof: 'unavailable' } } }); });
  });

  it.each<[ProofResult, string, string | null]>([
    ['passed', 'official', null], ['failed', 'third-party', 'failed'], ['unavailable', 'third-party', 'unavailable'], ['not-claimed', 'third-party', null],
  ])('gives a review whose proof is %s the tier %s', async (result, tier, officialProof) => {
    const { management, settled } = manager({ proof: async () => result });
    management.start(REVIEW, LOCAL);
    expect(await settled(exited(0, inspection()))).toMatchObject({ result: { review: { tier, officialProof, digest: DIGEST, previous: null, unchanged: false } } });
  });

  it('an unexpected error ends it as failed', async () => {
    const { management, run } = manager();
    run.mockRejectedValueOnce(new Error('/srv/secret'));
    management.start(REMOVE, LOCAL);
    await until(() => { expect(management.current(LOCAL)).toMatchObject({ state: 'failed', error: { code: 'failed' } }); });
  });
});

describe('a server stop', () => {
  it('stops the command, waits for its end, loses the operation and refuses the next one', async () => {
    const { management, run, proof, ends } = manager();
    management.start(REMOVE, LOCAL);
    const closed = vi.fn();
    const closing = Promise.all([management.close().then(closed), management.close()]);
    expect(run.mock.calls[0]![2].aborted).toBe(true);
    expect(proof.close).toHaveBeenCalled();
    expect(management.start(REVIEW, LOCAL)).toEqual({ ok: false, error: 'Squawk is stopping. Try again after the restart.' });
    await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    ends[0]!({ kind: 'stopped' });
    await closing;
    expect(management.current(LOCAL)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('ends at once without a running operation, and never rejects', async () => {
    const { management, run } = manager();
    run.mockRejectedValueOnce(new Error('broken'));
    management.start(REMOVE, LOCAL);
    await expect(management.close()).resolves.toBeUndefined();
    await expect(manager().management.close()).resolves.toBeUndefined();
  });
});

describe('an update of a source that the cockpit does not fetch', () => {
  it.each<InstalledPluginSource>([
    { ...NPM, spec: 'https://github.com/ann/notes' }, { kind: 'git', url: 'notes', commit: 'a'.repeat(40) },
    { kind: 'folder', spec: '/srv/notes' }, { kind: 'tarball', spec: '/srv/notes.tgz', integrity: 'sha512-AAAA' }, { ...NPM, spec: 'notes@..' } as InstalledPluginSource,
    { kind: 'git', url: 'https://git.example/notes', commit: 'a'.repeat(40) }, { kind: 'git', url: 'ssh://git@github.com/ann/notes', commit: 'a'.repeat(40) },
  ])('starts nothing for %j and names the command', source => {
    const { management, run } = manager({ home: seedPlugins(source) });
    const refused = { ok: false, error: 'The cockpit updates only plugins from npm and https://github.com. Run `hsq plugins update notes` on the host.' };
    expect(management.start({ action: 'review-update', id: 'notes' }, HOSTED)).toEqual(refused);
    expect(management.start({ action: 'update', id: 'notes', expectDigest: DIGEST }, HOSTED)).toEqual(refused);
    expect(run).not.toHaveBeenCalled();
    expect(management.installed(HOSTED).plugins[0]!.actions).toEqual(['remove']);
    expect(management.start(REMOVE, HOSTED).ok).toBe(true);
  });

  it('starts only for an installed id with an accepted source', () => {
    const github: InstalledPluginSource = { kind: 'git', url: 'https://github.com/ann/notes', ref: 'main', commit: 'a'.repeat(40) };
    for (const source of [NPM, github]) {
      const { management } = manager({ home: seedPlugins(source) });
      for (const id of ['other', 'constructor']) expect(management.start({ action: 'review-update', id }, LOCAL).ok).toBe(false);
      expect(management.start({ action: 'review-update', id: 'notes' }, LOCAL).ok).toBe(true);
    }
  });

  it('refuses a revised or damaged entry before starting an operation', () => {
    const home = seedPlugins(NPM);
    const { management, run } = manager({ home });
    const expectEntry = management.installed(HOSTED).plugins[0]!.entryRevision;
    seedPlugins({ ...NPM, spec: 'notes@latest' }, home);
    expect(management.start({ ...REMOVE, expectEntry }, HOSTED).ok).toBe(false);
    Home.seedBytes(home, home.pluginsManifest, Buffer.from('{'));
    expect(management.start(REMOVE, LOCAL).ok).toBe(false);
    expect(management.current(LOCAL)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('a hosted cockpit', () => {
  const MARK = 'host-secret';
  const sources: InstalledPluginSource[] = [
    { kind: 'folder', spec: `/srv/${MARK}` }, { kind: 'tarball', spec: `/srv/${MARK}.tgz`, integrity: 'sha512-AAAA' }, { kind: 'git', url: `https://git.example/${MARK}?token=${MARK}`, commit: 'a'.repeat(40) },
    { kind: 'git', url: `http://github.com/${MARK}/notes`, commit: 'a'.repeat(40) }, { kind: 'git', url: `git://github.com/${MARK}/notes`, commit: 'a'.repeat(40) },
  ];

  it.each(sources)('gets no path or host address of %j, and a local one does', async source => {
    const { management, settled } = manager({ home: seedPlugins(source) });
    management.start(REVIEW, LOCAL);
    await settled(exited(0, inspection(source)));
    for (const read of [() => management.current(HOSTED), () => management.installed(HOSTED)]) expect(JSON.stringify(read())).not.toContain(MARK);
    for (const read of [() => management.current(LOCAL), () => management.installed(LOCAL)]) expect(JSON.stringify(read())).toContain(MARK);
  });

  it('gets a fixed text for each code and for a damaged file, and a local one also gets the cause', async () => {
    const texts = new Set<string>();
    for (const code of PLUGIN_ERROR_CODES) {
      const { management, settled } = manager();
      management.start(REMOVE, HOSTED);
      const hosted = await settled(exited(1, { error: { code, message: `at /srv/${MARK}` } }), HOSTED);
      expect(hosted).toMatchObject({ state: 'failed', error: { code, text: expect.stringMatching(/\.$/) } });
      expect(JSON.stringify(hosted)).not.toContain(MARK);
      expect(management.current(LOCAL)).toMatchObject({ error: { message: `at /srv/${MARK}` } });
      texts.add(hosted.state === 'failed' ? hosted.error.text : '');
    }
    expect(texts.size).toBe(PLUGIN_ERROR_CODES.length);
    const home = Home.sandbox(storeRoot());
    Home.seedBytes(home, home.pluginsManifest, Buffer.from(JSON.stringify({ schemaVersion: 1, plugins: { [MARK]: {} } })));
    const { management } = manager({ home });
    expect(management.installed(HOSTED).manifestError).toBe('`plugins.json` on the host is damaged. No plugin change is possible until it is repaired.');
    expect(management.installed(LOCAL).manifestError).toContain(MARK);
  });

  it('gets no folder of a manual plugin and no message of a skipped one', () => {
    const report = {
      folders: [`/srv/${MARK}`], loaded: [{ name: 'tool', source: 'host', path: `/srv/${MARK}/tool`, contributions: {} }],
      failed: [{ name: 'broken', source: 'host', path: `/srv/${MARK}/broken`, reason: 'import', error: `at /srv/${MARK}` }],
    } as unknown as PluginLoadReport;
    const { management } = manager({ report, home: Home.sandbox(storeRoot()) });
    const hosted = pluginsInstalledResponseSchema.parse(management.installed(HOSTED));
    expect(JSON.stringify(hosted)).not.toContain(MARK);
    expect(hosted.plugins).toMatchObject([{ id: 'tool', source: { kind: 'folder' }, skipReason: null }, { id: 'broken', state: 'skipped', skipReason: 'text of import' }]);
    expect(management.installed(LOCAL).plugins[0]!.source).toEqual({ kind: 'folder', path: `/srv/${MARK}/tool` });
  });
});

it('rebuilds a GitHub address, so nothing around the repository name leaves the host', () => {
  const { management } = manager({ home: seedPlugins({ kind: 'git', url: 'ssh://git@github.com/ann/notes.git', ref: 'main', commit: 'a'.repeat(40) }) });
  expect(management.installed(HOSTED).plugins[0]!.source).toEqual({ kind: 'git', url: 'https://github.com/ann/notes', ref: 'main', commit: 'a'.repeat(40) });
});

it.each(['http://github.com/ann/notes', 'git://github.com/ann/notes'])('never shows %s as a safer address', url => {
  const { management } = manager({ home: seedPlugins({ kind: 'git', url, commit: 'a'.repeat(40) }) });
  expect(management.installed(LOCAL).plugins[0]!.source).toMatchObject({ url });
  expect(management.installed(HOSTED).plugins[0]!.source).toMatchObject({ url: null });
});

it('lists no installed plugin of a legacy home, whose file has another meaning', () => {
  const home = seedPlugins(NPM, Home.sandbox(storeRoot(), { layout: 'legacy' }));
  expect(manager({ home: seedPlugins(NPM) }).management.installed(LOCAL).plugins.map(plugin => plugin.id)).toEqual(['notes']);
  expect(manager({ home }).management.installed(LOCAL)).toEqual({ plugins: [] });
});

it('counts an inspection through child exit and refuses to publish a new operation during maintenance', async () => {
  const home = seedPlugins(NPM);
  const { management, settled, run } = manager({ home });
  expect(management.start(REVIEW, LOCAL).ok).toBe(true);
  proveCrossing(home, 'package');
  await settled(exited(1, {}));
  const gate = closeMaintenance(home, 4101, 'review');
  expect(management.start(REVIEW, LOCAL)).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(1);
  reopenMaintenance(home, gate);
});
