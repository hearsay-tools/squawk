import type { InstalledPlugin, PluginOperation, PluginOperationErrorCode, PluginOperationRequest, PluginOperationResult, PluginReview, PluginsInstalledResponse, PluginSource } from '@open-mercato/cezar-contract/plugin-management';
import type { PluginFailureReason } from '../../plugin/loader.ts';
import { pluginEntryRevision, type InstalledPluginSource, type PluginsManifestRead } from '../../plugin/trust-store.ts';
import { secureGithubRepository } from '../discovery/provenance.ts';
import type { CommandFailure, Inspection } from './command.ts';
import type { InstalledRow } from './installed-state.ts';
import type { ProofResult } from './official-proof.ts';

/**
 * The only place that builds the management answers, field by field (spec
 * 2026-12-25-plugin-marketplace § HTTP routes). Without `hostDetails`, an answer holds no host
 * path, no address of another git host and no message of a command.
 */
export interface View {
  /** The cockpit runs on the host of its user. */
  readonly hostDetails: boolean;
}

type StoredResult = Exclude<PluginOperationResult, { kind: 'review' }>
  | { readonly kind: 'review'; readonly inspection: Inspection; readonly proof: ProofResult };

interface Started {
  readonly id: string;
  readonly request: PluginOperationRequest;
  readonly startedAt: string;
}
export type StoredOperation =
  | Started & { readonly state: 'running' }
  | Started & { readonly state: 'succeeded'; readonly endedAt: string; readonly result: StoredResult }
  | Started & { readonly state: 'failed'; readonly endedAt: string; readonly failure: CommandFailure };

/** What a person reads for each code. The message of the command can name host paths. */
const FAILURE_TEXT: Readonly<Record<PluginOperationErrorCode, string>> = {
  usage: 'This Squawk and the installed `hsq` command do not match. Restart `hsq serve`.',
  'task-context': 'A Squawk task started this cockpit, so it cannot change plugins.',
  'legacy-home': 'The Squawk home has an old layout without installed plugins.',
  'source-invalid': 'The source is not an npm package or a git repository.',
  'fetch-failed': 'The host could not get the package. Check the source and the network of the host.',
  'package-refused': 'The package breaks a rule for plugins, or it is another package than the installed one.',
  'engine-mismatch': 'The plugin does not support the Squawk version on the host.',
  'id-required': 'The package name gives no valid plugin ID. Choose an ID.',
  'id-taken': 'Another plugin has this ID. Choose another ID.',
  'not-installed': 'The plugin is not installed.',
  'digest-mismatch': 'The package changed after your review. Review it again.',
  'trust-required': 'The host did not get your consent for this package. Review it again.',
  declined: 'The package was not accepted.',
  locked: 'Another plugin command runs on the host. Try again when it ends.',
  'manifest-invalid': '`plugins.json` on the host is damaged. No plugin change is possible until it is repaired.',
  'release-in-use': 'A running Squawk uses the files that must change. Stop it, or restart `hsq serve`, and try again.',
  failed: 'The plugin command failed. Run it on the host to see the reason.',
  timeout: 'The plugin command took too long and was stopped.',
};

export function operationAnswer(operation: StoredOperation, view: View): PluginOperation {
  const { id, request, startedAt } = operation;
  const started = { id, request, startedAt };
  switch (operation.state) {
    case 'running': return { state: 'running', ...started };
    case 'succeeded': return { state: 'succeeded', ...started, endedAt: operation.endedAt, result: resultAnswer(operation.result, view) };
    case 'failed': {
      const { code, message } = operation.failure;
      return {
        state: 'failed', ...started, endedAt: operation.endedAt,
        error: { code, text: FAILURE_TEXT[code], ...(view.hostDetails && message !== undefined ? { message } : {}) },
      };
    }
  }
}

function resultAnswer(result: StoredResult, view: View): PluginOperationResult {
  return result.kind === 'review' ? { kind: 'review', review: reviewAnswer(result.inspection, result.proof, view) } : result;
}

function reviewAnswer(inspection: Inspection, proof: ProofResult, view: View): PluginReview {
  const { id, packageName, version, squawkEngine, source, digest, previous, unchanged } = inspection;
  return {
    id, packageName, version, squawkEngine, digest,
    tier: proof === 'passed' ? 'official' : 'third-party',
    officialProof: proof === 'failed' || proof === 'unavailable' ? proof : null,
    source: sourceAnswer(source, view),
    previous: previous ? { version: previous.version, digest: previous.digest ?? null } : null,
    unchanged: unchanged ?? false,
  };
}

function sourceAnswer(source: InstalledPluginSource, { hostDetails }: View): PluginSource {
  switch (source.kind) {
    case 'npm': return { kind: 'npm', spec: source.spec, packageName: source.resolvedName, integrity: source.integrity };
    case 'git': {
      // Another transport to GitHub keeps its own address: a rebuilt one would look safer than it was.
      const repository = secureGithubRepository(source.url);
      const url = repository === null ? hostDetails ? source.url : null : `https://github.com/${repository}`;
      return { kind: 'git', url, ref: source.ref ?? null, commit: source.commit };
    }
    case 'folder':
    case 'tarball': return { kind: source.kind, ...(hostDetails ? { path: source.spec } : {}) };
  }
}

export function installedAnswer(rows: readonly InstalledRow[], manifest: PluginsManifestRead, failureText: Readonly<Record<PluginFailureReason, string>>, view: View): PluginsInstalledResponse {
  return {
    plugins: rows.map(row => rowAnswer(row, failureText, view)),
    ...(manifest.kind === 'corrupt' ? { manifestError: `${FAILURE_TEXT['manifest-invalid']}${view.hostDetails ? ` Cause: ${manifest.error}.` : ''}` } : {}),
  };
}

function rowAnswer({ id, origin, tier, state, loadedVersion, actions, entry, folder, skipReason }: InstalledRow, failureText: Readonly<Record<PluginFailureReason, string>>, view: View): InstalledPlugin {
  const source = folder === undefined ? entry?.source : { kind: 'folder' as const, spec: folder };
  return {
    id, origin, tier, state, loadedVersion, actions,
    ...(entry ? { entryRevision: pluginEntryRevision(entry) } : {}),
    packageName: entry?.packageName ?? null,
    version: entry?.version ?? loadedVersion,
    source: source ? sourceAnswer(source, view) : null,
    skipReason: skipReason === undefined ? null : failureText[skipReason],
  };
}
