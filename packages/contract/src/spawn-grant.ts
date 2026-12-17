import { z } from 'zod';

/**
 * Spawn grant schemas and depth helpers. Workspace config reads `configuredSpawnGrantSchema`
 * without pulling in the rest of `delegation.ts`, which re-exports every binding below.
 */

/** Maximum nesting of a project-configured spawn grant chain: 3 grant levels = 3 delegation hops = 4 task layers (Root -> L1 -> L2 -> L3). */
export const SPAWN_GRANT_MAX_DEPTH = 3;

const spawnGrantKindsSchema = z.array(z.enum(['owned-isolated', 'shared'])).max(2).refine(kinds => new Set(kinds).size === kinds.length);
const spawnGrantLiveSchema = z.number().int().min(0).max(32);

/**
 * What a task may spawn: the workspace kinds it may start, how many outstanding workers it may
 * have itself, and the grant each worker it starts gets. No `children` means its workers may spawn
 * nothing. Absent on a stored record, the grant is the default of the record's role.
 */
export const spawnGrantSchema = z.strictObject({
  kinds: spawnGrantKindsSchema,
  live: spawnGrantLiveSchema,
  get children() { return spawnGrantSchema.optional(); },
});
export type SpawnGrant = z.infer<typeof spawnGrantSchema>;

/** Finite 3-hop (4 task-layer: Root -> L1 -> L2 -> L3) spawn grant schema for `.ai/squawk/config.json` and `/config` API. */
const spawnGrantHop3Schema = z.strictObject({ kinds: spawnGrantKindsSchema, live: spawnGrantLiveSchema });
const spawnGrantHop2Schema = z.strictObject({ kinds: spawnGrantKindsSchema, live: spawnGrantLiveSchema, children: spawnGrantHop3Schema.optional() });
export const configuredSpawnGrantSchema = z.strictObject({
  kinds: spawnGrantKindsSchema,
  live: spawnGrantLiveSchema,
  children: spawnGrantHop2Schema.optional(),
});
export type ConfiguredSpawnGrant = z.infer<typeof configuredSpawnGrantSchema>;

/** Built-in root spawn grant when a project config sets none: isolated/shared up to 32, children get 1 shared. */
export const DEFAULT_ROOT_SPAWN_GRANT: ConfiguredSpawnGrant = {
  kinds: ['owned-isolated', 'shared'],
  live: 32,
  children: { kinds: ['shared'], live: 1 },
};

/** Count the number of grant levels (delegation hops) in a spawn grant chain (1 = Root->L1, 2 = Root->L1->L2, 3 = Root->L1->L2->L3). */
export function spawnGrantDepth(grant: SpawnGrant): number {
  let depth = 1;
  let current = grant.children;
  while (current !== undefined) {
    depth += 1;
    current = current.children;
  }
  return depth;
}
