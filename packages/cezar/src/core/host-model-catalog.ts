import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelDiscoveryRunner } from '@open-mercato/cezar-contract';
import { knownRunnerIds, runnerDefinition } from './runner-registry.ts';
import type { RunnerModelCatalogAdapter } from './runner-model-catalog.ts';

export interface HostModelCatalogOptions {
  /** The directory a probe without a project runs in. Defaults to one empty temp directory per process. */
  neutralCwd?: () => Promise<string>;
}

/**
 * Host model-discovery adapters, one per registered runner. Each adapter loads its runner's
 * catalog through the registered definition's `loadModelCatalog` when it first discovers.
 * A probe runs in the project root the caller names, else in a neutral empty directory: never in
 * the directory where the server started, whose project config would leak into every project's
 * catalog (hearsay-tools/squawk#5668).
 */
export function hostModelCatalogAdapters(options: HostModelCatalogOptions = {}): Record<ModelDiscoveryRunner, RunnerModelCatalogAdapter> {
  const neutralCwd = options.neutralCwd ?? neutralProbeDir;
  return Object.fromEntries(knownRunnerIds().map(id => [id, {
    discover: async ({ cwd, ...rest } = {}) => (await runnerDefinition(id).loadModelCatalog())({ cwd: cwd ?? await neutralCwd(), ...rest }),
    ...(runnerDefinition(id).loadModelCatalogKey ? { cacheKey: async (options) => (await runnerDefinition(id).loadModelCatalogKey!())(options) } : {}),
  }])) as Record<ModelDiscoveryRunner, RunnerModelCatalogAdapter>;
}

let neutralDir: Promise<string> | undefined;

/**
 * One empty directory per process, created on first use. A failed create fails the probe, so the
 * catalog reads unavailable, and the next probe tries again: the temp root itself is not empty
 * and can hold runner config.
 */
function neutralProbeDir(): Promise<string> {
  neutralDir ??= mkdtemp(join(tmpdir(), 'hsq-model-probe-')).catch((error: unknown) => {
    neutralDir = undefined;
    throw error;
  });
  return neutralDir;
}
