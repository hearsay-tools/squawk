import type { RemovalCleanup } from '../runs/removal-slots.ts';
import { registeredTaskFileKinds } from './kind.ts';
import { removeTaskFiles } from './store.ts';

/** Removes every registered task file kind's folder for a run when its history goes. */
export const taskFilesRemovalCleanup: RemovalCleanup = {
  name: 'task-files',
  removed(runId, dataDir) {
    const failures: unknown[] = [];
    for (const kind of registeredTaskFileKinds()) {
      try { removeTaskFiles(kind, dataDir, runId); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
  },
};
