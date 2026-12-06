/**
 * Process-wide sealed task-spawn gate registry (spec 2026-12-03-task-actors Decision 1 & § 4).
 *
 * Task actors calling `POST /runs` require at least one registered task-spawn gate (registered by
 * `delegation/` in S1–S4 and by `features/workers/` from S5 on). When sealed with no gate,
 * task-actor spawn fails closed with `403 denied_scope`. Register first, seal at `boot.ts`, read.
 */
import type { DelegationErrorResponse } from '@open-mercato/cezar-contract';
import type { WorkerInputRecipe, WorkerSpawnRequest, WorkerWorkspace } from '@open-mercato/cezar-contract/delegation';
import type { RunRecord } from '../runs/store.ts';
import type { WorkerWorkspacePort } from '../workflows/run/worker-workspace-port.ts';
import { createKeyedRegistry } from './registry.ts';

export interface TaskSpawnGateContext {
  readonly projectId: string;
  readonly actor: RunRecord;
  readonly family: RunRecord;
  readonly kind: WorkerWorkspace['kind'];
}

export interface TaskSpawnGateRefusal {
  readonly code: DelegationErrorResponse['code'];
  readonly message: string;
}

export interface TaskSpawnWorkspacePlanRequest {
  readonly repoRoot: string;
  readonly workerId: string;
  readonly baselineSha: string;
  readonly hostRunId: string;
  readonly hostDirectory: string;
}

export interface TaskSpawnContextOptions {
  readonly repoRoot: string;
  readonly dataDir: string;
  readonly parentId: string;
  readonly workspace: WorkerWorkspace;
  readonly parentCwd: string;
  readonly context: NonNullable<WorkerSpawnRequest['context']>;
  readonly containsSecret: (text: string) => boolean;
}

export interface TaskSpawnPreparedContext {
  readonly recipe: WorkerInputRecipe;
  discard(): Promise<void>;
}

/** Narrow worker-workspace and context seam contributed by the workers feature on its spawn gate. */
export interface TaskSpawnWorkspaces {
  readonly port: WorkerWorkspacePort;
  plan(kind: WorkerWorkspace['kind'], request: TaskSpawnWorkspacePlanRequest): Promise<WorkerWorkspace>;
  prepareContext(kind: WorkerWorkspace['kind'], options: TaskSpawnContextOptions): Promise<TaskSpawnPreparedContext>;
  formatContextTask(task: string, recipe: WorkerInputRecipe): string;
}

export interface TaskSpawnGateDefinition {
  readonly id: string;
  /** Return a refusal to deny this new task-actor spawn, or `undefined` to allow it. */
  authorize(ctx: TaskSpawnGateContext): TaskSpawnGateRefusal | undefined;
  /** Optional workspace planner, context preparer and launch port contributed by the workers feature. */
  readonly workspaces?: TaskSpawnWorkspaces | undefined;
}

const gates = createKeyedRegistry<string, TaskSpawnGateDefinition>({
  name: 'Task spawn gates',
  bootHint: 'register every task spawn gate, then call sealTaskSpawnGates() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(definition: TaskSpawnGateDefinition): void {
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('Task spawn gates: a gate definition must be an object.');
  }
  if (typeof definition.id !== 'string' || definition.id.length === 0) {
    throw new Error(`Task spawn gates: invalid id ${JSON.stringify(definition.id)}.`);
  }
  if (typeof definition.authorize !== 'function') {
    throw new Error(`Task spawn gates: '${definition.id}' needs an authorize function.`);
  }
}

/** Throws what `registerTaskSpawnGate` would throw, without writing. */
export function checkTaskSpawnGateRegistration(definition: TaskSpawnGateDefinition): void {
  checkShape(definition);
  gates.check(definition.id, definition);
}

export function registerTaskSpawnGate(definition: TaskSpawnGateDefinition): void {
  checkShape(definition);
  gates.register(definition.id, definition);
}

export function sealTaskSpawnGates(): void { gates.seal(); }

/** Whether the registry is sealed. Never throws. */
export function taskSpawnGatesSealed(): boolean { return gates.isSealed(); }

/** Registered task-spawn gates in registration order. Throws until sealed. */
export function registeredTaskSpawnGates(): TaskSpawnGateDefinition[] {
  return gates.values();
}

/** Whether at least one task-spawn gate is registered (throws until sealed). */
export function hasTaskSpawnGate(): boolean {
  return gates.values().length > 0;
}

/** First registered `TaskSpawnWorkspaces` implementation, or `undefined` when no workers feature registered one. */
export function registeredTaskSpawnWorkspaces(): TaskSpawnWorkspaces | undefined {
  return gates.values().find(gate => gate.workspaces !== undefined)?.workspaces;
}

/**
 * Evaluate registered task-spawn gates in registration order for a new task-actor spawn.
 * Returns `denied_scope` when sealed with zero gates; returns the first gate refusal, or
 * `undefined` when every gate allows the spawn.
 */
export function evaluateTaskSpawnGate(ctx: TaskSpawnGateContext): TaskSpawnGateRefusal | undefined {
  const registered = gates.values();
  if (registered.length === 0) {
    return { code: 'denied_scope', message: 'Worker scope denied' };
  }
  for (const gate of registered) {
    const refusal = gate.authorize(ctx);
    if (refusal) return refusal;
  }
  return undefined;
}
