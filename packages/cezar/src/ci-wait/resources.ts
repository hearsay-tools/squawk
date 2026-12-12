import { prLifecycle } from '../workflows/run/wait-kind-registry.ts';
import { acquirePooledCiResources, type CiResources } from './resource-pool.ts';
import type { CiWatchPort } from './watch-port.ts';
export type { CiResources, CiSupervisorLike } from './resource-pool.ts';

/** Without a watcher the shared controller still serves the other tools. No wait can arm this port. */
function noWatcher(): CiWatchPort {
  const unavailable = () => { throw new Error('No CI watcher is registered.'); };
  return { resolve: unavailable, watch: unavailable, close() {} };
}

export function acquireCiResources(workspace: object): CiResources {
  return acquirePooledCiResources(workspace, prLifecycle()?.createSupervisor ?? noWatcher);
}
