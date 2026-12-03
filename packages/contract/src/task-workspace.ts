import { z } from 'zod';

/**
 * Task workspace kinds and removal intent (E4, spec `.ai/specs/2026-12-03-task-workspaces.md` Decision 1).
 *
 * Every task works in one of three workspace kinds:
 * - `owned`: the task's own worktree and branch (with a UUID `resourceId` receipt).
 * - `shared`: another task's working directory (`hostRunId`), with no owned worktree or branch.
 * - `project`: the repository root itself (`--no-worktree` or non-Git directory).
 *
 * Stored as additive optional top-level fields on `runRecordSchema` (`workspace` and
 * `workspaceRemoval`) with no `RUN_DATABASE_SCHEMA_VERSION` bump.
 */

export const commitShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

export const taskWorkspaceKindSchema = z.enum(['owned', 'shared', 'project']);
export type TaskWorkspaceKind = z.infer<typeof taskWorkspaceKindSchema>;

export const ownedTaskWorkspaceSchema = z.object({
  kind: z.literal('owned'),
  resourceId: z.uuid(),
  path: z.string().min(1),
  branch: z.string().min(1),
  baselineSha: commitShaSchema.optional(),
}).strict();
export type OwnedTaskWorkspace = z.infer<typeof ownedTaskWorkspaceSchema>;

export const sharedTaskWorkspaceSchema = z.object({
  kind: z.literal('shared'),
  resourceId: z.uuid(),
  path: z.string().min(1),
  hostRunId: z.uuid(),
  baselineSha: commitShaSchema,
}).strict();
export type SharedTaskWorkspace = z.infer<typeof sharedTaskWorkspaceSchema>;

export const projectTaskWorkspaceSchema = z.object({
  kind: z.literal('project'),
  path: z.string().min(1).optional(),
  baselineSha: commitShaSchema.optional(),
}).strict();
export type ProjectTaskWorkspace = z.infer<typeof projectTaskWorkspaceSchema>;

export const taskWorkspaceSchema = z.discriminatedUnion('kind', [
  ownedTaskWorkspaceSchema,
  sharedTaskWorkspaceSchema,
  projectTaskWorkspaceSchema,
]);
export type TaskWorkspace = z.infer<typeof taskWorkspaceSchema>;

/** Durable workspace removal intent for non-worker tasks (E4 Decision 3).
 *  `remove` is terminal (delete/remove-worktree); `reclaim` is reversible (directory-only reclaim). */
export const taskWorkspaceRemovalModeSchema = z.enum(['remove', 'reclaim']);
export type TaskWorkspaceRemovalMode = z.infer<typeof taskWorkspaceRemovalModeSchema>;

export const taskWorkspaceRemovalSchema = z.object({
  mode: taskWorkspaceRemovalModeSchema,
  requestedAt: z.iso.datetime().optional(),
}).strict();
export type TaskWorkspaceRemoval = z.infer<typeof taskWorkspaceRemovalSchema>;
