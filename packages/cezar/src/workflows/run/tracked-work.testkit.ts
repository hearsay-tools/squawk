import type { TrackedWork } from './tracked-work.ts';

/**
 * Resolves once every operation `work` tracks has settled, including work a settling operation
 * started. The operations themselves are the signal: a run leaves the active registries inside its
 * owned work, after its terminal status write. A parked session never settles, so call this once
 * the runs are terminal; the test's own timeout is the hang guard.
 */
export async function trackedWorkSettled(work: TrackedWork): Promise<void> {
  while (work.pending.size > 0) await Promise.allSettled(work.pending.keys());
}
