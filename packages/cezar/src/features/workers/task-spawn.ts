import { workersAllowed } from '@hearsay-tools/squawk/plugin/contract/task-options';
import type { CapabilityDefinition, TaskSpawnGateDefinition } from '@hearsay-tools/squawk/plugin';
import { WORKERS_OFF } from '../../core/task-actor-policy.ts';
import { workerContextTask } from './context.ts';
import { workerWorkspacePort, workspaceKinds } from './workspace-kinds.ts';

/**
 * Bundled workers task-spawn gate (`workers:spawn`).
 * Authorizes task-actor `POST /runs` spawns against the family's `allowWorkers` switch and
 * contributes the worker workspace planner, context preparer, and engine launch port.
 */
export const workersTaskSpawnGate: TaskSpawnGateDefinition = {
  id: 'workers:spawn',
  authorize: ({ family }) => (workersAllowed(family)
    ? undefined
    : { code: 'incompatible_state', message: WORKERS_OFF }),
  workspaces: {
    port: workerWorkspacePort,
    plan: (kind, request) => workspaceKinds[kind].plan(request),
    prepareContext: (kind, options) => workspaceKinds[kind].prepareContext(options),
    formatContextTask: workerContextTask,
  },
};

/** Published in `GET /api/v1/capabilities` so the cockpit gates worker controls on this feature. */
export const workersCapability: CapabilityDefinition = {
  name: 'workers',
  evaluate: () => true,
};
