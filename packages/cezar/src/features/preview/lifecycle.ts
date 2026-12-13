import { noticeLegacyProject, projectPaths } from '../../project-paths.ts';
import type { RunEventLog, RunLifecycleSource, RunLookup } from '../../runs/ports.ts';
import { ownedByAnotherCockpit, projectAdmissionRefusal, withProjectAdmission } from '../../server/cockpit-ownership.ts';
import { reconcileAgentMarkers } from './agent-marker.ts';
import { sweepPreviewLeftovers } from './dev-server.ts';
import type { PreviewHost } from './host.ts';
import { previewRuntimeClosing } from './runtime.ts';

/** What the store-driven exits need of the host. */
export type ArmedPreviewHost = Pick<PreviewHost, 'release' | 'releaseStore' | 'settle' | 'hasAgents' | 'ownsBrowser' | 'ownsServer'>;

/** Data dirs this process has swept: the sweep cleans up after a crashed Squawk, never this one. */
const sweptPreviewDirs = new Set<string>();

/** One data dir's crash leftovers, once per process; whatever the live host runs is spared. A
 *  project under a migration fence is swept after the fence ends. */
function sweepPreviewOnce(dataDir: string, host: ArmedPreviewHost | undefined): Promise<number> {
  if (sweptPreviewDirs.has(dataDir) || projectAdmissionRefusal(dataDir)) return Promise.resolve(0);
  sweptPreviewDirs.add(dataDir);
  const keep = host
    ? (runId: string, what: number | 'browser') => (what === 'browser' ? host.ownsBrowser(runId) : host.ownsServer(runId, what))
    : undefined;
  return withProjectAdmission(dataDir, function sweep() {
    return sweepPreviewLeftovers(dataDir, { keep }).catch(() => 0);
  }, () => 0);
}

/**
 * A project's preview exits that the store drives (#781, spec 2026-10-02-live-preview-v1),
 * attached when the store opens and before recovery. Dev servers and browsers a crashed Squawk left
 * behind are swept once per data dir per process (always, so turning Preview off after a crash
 * still cleans up; a project removed and re-added is not swept again, and what the live host runs
 * is spared either way). A settled execution end (Review, Done, Failed, Cancelled with
 * `settled: true`) stops the task's Preview for that execution revision only: a duplicate or older
 * end never touches an entry opened since; waiting, held or unsettled ends never do. A deleted
 * run's preview is released with its profile. Returns the unsubscribe; the store's close also ends it.
 */
export function armPreview(store: { readonly lifecycle: RunLifecycleSource } & RunLookup & { readonly eventLog: Pick<RunEventLog, 'appendEvent'> }, dataDir: string, host: ArmedPreviewHost | undefined): () => void {
  // Before the sweep's first await: a crash's agent state is reconciled before any agent can connect.
  reconcileAgentMarkers(dataDir, store, runId => host?.hasAgents(runId) ?? false);
  void sweepPreviewOnce(dataDir, host);
  if (!host) return () => {};
  const unsubscribe = store.lifecycle.subscribe({
    'run.execution-ended': ({ runId, settled, revision }) => {
      if (settled) void host.settle(runId, dataDir, revision).catch(() => undefined);
    },
    'run.deleted': ({ runId }) => void host.release(runId, { deleteProfile: true, dataDir, store }).catch(() => undefined),
    // A closed store is dead for Preview: its entries go, and its old contexts are never admitted
    // again. At shutdown the runtime's close owns every entry.
    'store.closed': () => {
      unsubscribe();
      if (!previewRuntimeClosing()) void host.releaseStore(store).catch(() => undefined);
    },
  });
  return unsubscribe;
}

/**
 * Boot: the crash leftovers of every registered project, not only the boot project's, so a dev
 * server left in a project nobody opens this session does not hold its port all session. A data
 * dir another live cockpit owns holds that cockpit's servers, not a crash's: it is skipped and
 * left unswept, so this process's own context build (which takes ownership first) sweeps it if
 * that cockpit goes. Resolves with how many processes were killed.
 */
export async function sweepRegisteredPreviewLeftovers(
  projects: ReadonlyArray<{ root: string; status?: string }>,
  host: ArmedPreviewHost | undefined,
): Promise<number> {
  let killed = 0;
  for (const project of projects) {
    if (project.status === 'missing') continue;
    noticeLegacyProject(project.root);
    const dataDir = projectPaths(project.root).write;
    if (sweptPreviewDirs.has(dataDir) || ownedByAnotherCockpit(dataDir)) continue;
    killed += await sweepPreviewOnce(dataDir, host);
  }
  return killed;
}
