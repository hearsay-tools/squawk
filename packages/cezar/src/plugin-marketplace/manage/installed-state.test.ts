// real-clock: compares fixed trust times with a fixed load time only
import { describe, expect, it } from 'vitest';
import type { InstalledPlugin } from '@open-mercato/cezar-contract/plugin-management';
import type { FailedPlugin, LoadedPlugin, PluginLoadReport } from '../../plugin/loader.ts';
import { installedReleasePath, type InstalledPluginEntry, type InstalledPluginSource, type PluginsManifestRead } from '../../plugin/trust-store.ts';
import { cockpitUpdates, installedPlugins } from './installed-state.ts';

const home = { installedPlugins: '/srv/data/plugins' };
const LOADED_AT = Date.parse('2026-12-25T10:00:00.000Z');
const NEW = `releases/${'b'.repeat(16)}`;
const entry = (fields: Partial<InstalledPluginEntry> = {}): InstalledPluginEntry => ({
  id: 'notes', packageName: '@ann/notes', version: '1.0.0', entry: 'index.mjs', squawkEngine: '>=0.19.0',
  source: { kind: 'npm', spec: '@ann/notes', resolvedName: '@ann/notes', integrity: 'sha512-AAAA' },
  releaseDir: `releases/${'a'.repeat(16)}`, digest: `sha256:${'a'.repeat(64)}`, installedAt: '2026-12-24T10:00:00.000Z', trustedAt: '2026-12-24T10:00:00.000Z', ...fields,
});
const PATH = installedReleasePath(home, entry());
const loaded = (fields: Partial<LoadedPlugin> = {}) => ({ name: 'notes', source: 'installed', path: PATH, version: '1.0.0', contributions: {}, ...fields }) as LoadedPlugin;
const skipped = (fields: Partial<FailedPlugin> = {}): FailedPlugin => ({ name: 'notes', source: 'installed', path: PATH, version: '1.0.0', reason: 'trust-mismatch', error: 'detail', ...fields });
const report = (...plugins: Array<LoadedPlugin | FailedPlugin>): PluginLoadReport =>
  ({ folders: [], loaded: plugins.filter((plugin): plugin is LoadedPlugin => !('reason' in plugin)), failed: plugins.filter((plugin): plugin is FailedPlugin => 'reason' in plugin) });
const manifest = (...entries: InstalledPluginEntry[]): PluginsManifestRead => ({ kind: 'ok', manifest: { schemaVersion: 1, plugins: Object.fromEntries(entries.map(item => [item.id, item])) } });
const rows = (plugins: PluginLoadReport, read: PluginsManifestRead) => installedPlugins({ home, report: plugins, manifest: read, loadedAt: LOADED_AT });

describe('an installed plugin', () => {
  const later = { trustedAt: '2026-12-25T10:00:01.000Z' };
  it.each<[string, PluginLoadReport, PluginsManifestRead, Partial<InstalledPlugin> | undefined]>([
    ['loaded, same release', report(loaded()), manifest(entry()), { state: 'active', loadedVersion: '1.0.0' }],
    ['loaded, same release, trusted again', report(loaded()), manifest(entry(later)), { state: 'active' }],
    ['absent, in the file', report(), manifest(entry()), { state: 'pending-install', loadedVersion: null }],
    ['loaded, other release', report(loaded()), manifest(entry({ version: '1.1.0', releaseDir: NEW })), { state: 'pending-update', loadedVersion: '1.0.0' }],
    ['skipped, other release', report(skipped()), manifest(entry({ releaseDir: NEW })), { state: 'pending-update', loadedVersion: null }],
    ['loaded, not in the file', report(loaded()), manifest(), { state: 'pending-remove', loadedVersion: '1.0.0', tier: null, actions: [] }],
    ['loaded, no file', report(loaded()), { kind: 'absent' }, { state: 'pending-remove' }],
    ['skipped, same release', report(skipped()), manifest(entry()), { state: 'skipped', loadedVersion: null }],
    ['skipped, same release, without a trust record', report(skipped({ reason: 'not-trusted' })), manifest(entry({ trustedAt: undefined, digest: undefined })), { state: 'skipped' }],
    ['skipped, same release, repaired by an update', report(skipped()), manifest(entry(later)), { state: 'pending-update' }],
    ['skipped, not in the file', report(skipped()), manifest(), undefined],
    ['loaded, damaged file', report(loaded()), { kind: 'corrupt', error: 'it is not valid JSON' }, { state: 'active', tier: null, actions: [] }],
    ['skipped, damaged file', report(skipped()), { kind: 'corrupt', error: 'it is not valid JSON' }, undefined],
    ['the damaged file itself, repaired since', report(skipped({ name: 'plugins.json', reason: 'trust-corrupt' })), manifest(entry()), { state: 'pending-install' }],
  ])('%s', (_name, plugins, read, expected) => {
    expect(rows(plugins, read)).toEqual(expected === undefined ? [] : [expect.objectContaining({ id: 'notes', origin: 'installed', ...expected })]);
  });

  it('keeps the reason of a skipped one only while it is skipped', () => {
    expect(rows(report(skipped()), manifest(entry()))[0]!.skipReason).toBe('trust-mismatch');
    expect(rows(report(skipped()), manifest(entry(later)))[0]).not.toHaveProperty('skipReason');
  });
});

it('lists bundled and manual plugins without a comparison or an action, around the installed ones', () => {
  const plugins = report(
    loaded({ name: 'zebra', source: 'host', path: '/srv/config/plugins/zebra' }), loaded({ name: 'claude', source: 'bundled' }), loaded(),
    skipped({ name: 'broken', source: 'host', path: '/srv/config/plugins/broken', reason: 'import' }),
  );
  expect(rows(plugins, manifest(entry(), entry({ id: 'claude' }), entry({ id: 'alarm' }))).map(({ id, origin, tier, state, actions, skipReason }) => [id, origin, tier, state, actions.length, skipReason])).toEqual([
    ['claude', 'bundled', 'bundled', 'active', 0, undefined],
    ['alarm', 'installed', 'third-party', 'pending-install', 2, undefined],
    ['claude', 'installed', 'third-party', 'pending-install', 2, undefined],
    ['notes', 'installed', 'third-party', 'active', 2, undefined],
    ['zebra', 'manual', 'local', 'active', 0, undefined],
    ['broken', 'manual', 'local', 'skipped', 0, 'import'],
  ]);
});

const npm = (spec: string): InstalledPluginSource => ({ kind: 'npm', spec, resolvedName: 'notes', integrity: 'sha512-AAAA' });
const git = (url: string, ref?: string): InstalledPluginSource => ({ kind: 'git', url, ...(ref === undefined ? {} : { ref }), commit: 'a'.repeat(40) });
it.each<[InstalledPluginSource, boolean]>([
  [npm('notes'), true], [npm('notes@^1.0.0'), true], [npm('notes@..'), false], [npm('notes@x.tgz'), false],
  [git('https://github.com/ann/notes'), true], [git('https://github.com/ann/notes.git', 'main'), true], [git('ssh://git@github.com/ann/notes.git'), false], [git('git@github.com:ann/notes.git'), false],
  [git('https://git.example/ann/notes'), false], [git('https://github.com/ann/notes', 'a/../b'), false],
  [{ kind: 'folder', spec: '/srv/notes' }, false], [{ kind: 'tarball', spec: '/srv/notes.tgz', integrity: 'sha512-AAAA' }, false],
])('of %j the cockpit offers an update: %s', (source, updates) => {
  expect(cockpitUpdates(source)).toBe(updates);
  expect(rows(report(), manifest(entry({ source })))[0]!.actions).toEqual(updates ? ['update', 'remove'] : ['remove']);
});
