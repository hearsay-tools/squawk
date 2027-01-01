import { parsePluginInstallSource, type InstalledPlugin } from '@open-mercato/cezar-contract/plugin-management';
import type { Home } from '../../home/home.ts';
import type { FailedPlugin, LoadedPlugin, PluginFailureReason, PluginLoadReport } from '../../plugin/loader.ts';
import { hasTrustRecord, installedReleasePath, type InstalledPluginEntry, type InstalledPluginSource, type PluginsManifestRead } from '../../plugin/trust-store.ts';
import { installedTier } from '../discovery/provenance.ts';

/** What this server runs, compared with `plugins.json` (spec 2026-12-25-plugin-marketplace § Installed state). It reads no plugin file. */

export interface InstalledRow extends Pick<InstalledPlugin, 'id' | 'origin' | 'tier' | 'state' | 'loadedVersion' | 'actions'> {
  /** What `plugins.json` names. */
  readonly entry?: InstalledPluginEntry;
  /** The folder of a manual plugin. */
  readonly folder?: string;
  readonly skipReason?: PluginFailureReason;
}

export interface InstalledStateInput {
  readonly home: Pick<Home, 'installedPlugins'>;
  readonly report: PluginLoadReport;
  readonly manifest: PluginsManifestRead;
  /** Epoch milliseconds after this server loaded its plugins. */
  readonly loadedAt: number;
}

/** Bundled plugins first, then the installed and the manual ones. */
export function installedPlugins(input: InstalledStateInput): InstalledRow[] {
  const { loaded, failed } = input.report;
  const fixed = [...loaded, ...failed].filter(plugin => plugin.source !== 'installed').map(fixedRow);
  return [
    ...fixed.filter(row => row.origin === 'bundled'),
    ...installedRows(input),
    ...fixed.filter(row => row.origin === 'manual'),
  ];
}

/** Whether the cockpit may fetch a recorded source again. A host folder, an archive or another git host needs the command line. */
export function cockpitUpdates(source: InstalledPluginSource): boolean {
  if (source.kind === 'npm') return parsePluginInstallSource(source.spec)?.kind === 'npm';
  return source.kind === 'git' && parsePluginInstallSource(source.ref === undefined ? source.url : `${source.url}#${source.ref}`)?.kind === 'github';
}

type ReportedPlugin = LoadedPlugin | FailedPlugin;
const skipReason = (plugin: ReportedPlugin) => 'reason' in plugin ? plugin.reason : undefined;

/** A bundled or manual plugin has no entry, so the cockpit cannot change it. */
function fixedRow(plugin: ReportedPlugin): InstalledRow {
  const reason = skipReason(plugin);
  return {
    id: plugin.name, loadedVersion: null, actions: [],
    ...(plugin.source === 'bundled' ? { origin: 'bundled', tier: 'bundled' } : { origin: 'manual', tier: 'local', folder: plugin.path }),
    ...(reason === undefined ? { state: 'active' } : { state: 'skipped', skipReason: reason }),
  };
}

function installedRows({ home, report, manifest, loadedAt }: InstalledStateInput): InstalledRow[] {
  const loaded = new Map(report.loaded.filter(plugin => plugin.source === 'installed').map(plugin => [plugin.name, plugin]));
  if (manifest.kind === 'corrupt') return [...loaded.values()].map(plugin => withoutEntry(plugin, 'active'));
  const entries = manifest.kind === 'ok' ? Object.values(manifest.manifest.plugins) : [];
  // `trust-corrupt` stands for the whole file, not for a plugin.
  const skipped = new Map(report.failed.filter(plugin => plugin.source === 'installed' && plugin.reason !== 'trust-corrupt').map(plugin => [plugin.name, plugin]));
  const removed = [...loaded.values()].filter(plugin => !entries.some(entry => entry.id === plugin.name));
  return [
    ...entries.map((entry): InstalledRow => {
      const plugin = loaded.get(entry.id) ?? skipped.get(entry.id);
      return {
        id: entry.id, origin: 'installed', tier: installedTier(entry.source), entry,
        loadedVersion: loaded.get(entry.id)?.version ?? null,
        actions: cockpitUpdates(entry.source) ? ['update', 'remove'] : ['remove'],
        ...entryState(entry, plugin, home, loadedAt),
      };
    }),
    ...removed.map(plugin => withoutEntry(plugin, 'pending-remove')),
  ].sort((one, other) => one.id < other.id ? -1 : 1);
}

const withoutEntry = (plugin: LoadedPlugin, state: InstalledRow['state']): InstalledRow =>
  ({ id: plugin.name, origin: 'installed', tier: null, loadedVersion: plugin.version ?? null, state, actions: [] });

function entryState(entry: InstalledPluginEntry, plugin: ReportedPlugin | undefined, home: InstalledStateInput['home'], loadedAt: number): Pick<InstalledRow, 'state' | 'skipReason'> {
  if (!plugin) return { state: 'pending-install' };
  if (installedReleasePath(home, entry) !== plugin.path) return { state: 'pending-update' };
  const reason = skipReason(plugin);
  if (reason === undefined) return { state: 'active' };
  // An update that repaired the files of a release keeps its folder and renews the trust record.
  if (hasTrustRecord(entry) && Date.parse(entry.trustedAt) > loadedAt) return { state: 'pending-update' };
  return { state: 'skipped', skipReason: reason };
}
