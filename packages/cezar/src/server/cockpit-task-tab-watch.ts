import { createCockpitPlaces } from '../core/cockpit-places/index.ts';
import type { ServerPluginContext, ServerProjectHandle } from '../core/server-hook-registry.ts';
import type { RunStore } from '../runs/store.ts';

export interface TaskTabDemandTracker {
  /** Acquire streaming task-page watch demand for `project`; returns an idempotent release function. */
  acquire(project: ServerProjectHandle): () => void;
  /** Dispose active task-tab watches for a project context that is being torn down. */
  disposeProject(project: Pick<ServerProjectHandle, 'store'>): void;
  /** Dispose every active task-tab watch when the server stops. */
  disposeAll(): void;
}

interface WatchEntry {
  count: number;
  stop: () => void;
}

/**
 * Per-app reference counter for streaming task-page subscribers (`POST /workspace/run-events` and
 * `GET /runs/:id/events`). Transitions `0 → 1` start each registered task-tab provider's `watch`
 * hook for that project; transitions `1 → 0`, project disposal, and server stop dispose idempotently.
 */
export function createTaskTabDemandTracker(
  context: ServerPluginContext,
  env: () => NodeJS.ProcessEnv = () => process.env,
): TaskTabDemandTracker {
  const cockpit = createCockpitPlaces({ env });
  const entries = new Map<RunStore, WatchEntry>();
  let stopped = false;

  return {
    acquire(project: ServerProjectHandle): () => void {
      if (stopped || project.store.unavailable) return () => undefined;
      let entry = entries.get(project.store);
      if (!entry) {
        entry = { count: 1, stop: cockpit.watchTaskTabs(project, context) };
        entries.set(project.store, entry);
      } else {
        entry.count += 1;
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const current = entries.get(project.store);
        if (!current || current !== entry) return;
        current.count -= 1;
        if (current.count <= 0) {
          entries.delete(project.store);
          current.stop();
        }
      };
    },

    disposeProject(project: Pick<ServerProjectHandle, 'store'>): void {
      const entry = entries.get(project.store);
      if (!entry) return;
      entries.delete(project.store);
      entry.stop();
    },

    disposeAll(): void {
      stopped = true;
      const active = [...entries.values()];
      entries.clear();
      for (const entry of active) entry.stop();
    },
  };
}
