import { z } from 'zod';
import { parseSquawkCode } from './run-limits.ts';
import {
  workerChangeReportSchema,
  workerResultFileSchema,
  type WorkerCollectedResult,
} from './delegation.ts';
import { runStatusSchema } from './run-status.ts';
import { runnerSchema } from './runner.ts';
import { commitShaSchema } from './task-workspace.ts';

/**
 * Task results (spec 2026-12-01-task-results, E2 hearsay-tools/squawk#4627):
 * - `taskResultSchema` is the public host-path-free wire shape (Decision 4 / D3).
 * - `storedTaskResultSchema` and `storedTaskResultFileSchema` represent the unified internal
 *   on-disk snapshot format under `runs/<runId>-results/<snapshotId>.json` (keeping host paths
 *   and workspace `resourceId` for internal validation, deletion verification, and project
 *   migration).
 * - `taskResultFileSchema` is the read union accepting both `storedTaskResultFileSchema` and
 *   legacy read-only `workerResultFileSchema` snapshots on disk.
 * - `taskResultReferenceSchema` is the pointer stored at `RunRecord.result`.
 * - `workerAcknowledgementSchema` is the supervisor acknowledgement entry stored at top-level
 *   `RunRecord.workerAcknowledgements` on the family root (D1).
 */

export const taskResultIdSchema = z.string().min(1).max(128)
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/)
  .refine(id => !id.includes('..'));

/** CLI and tool inputs only. Stored results and HTTP paths still use IDs. */
export const taskResultAddressSchema = taskResultIdSchema.or(z.string().refine(value => parseSquawkCode(value) !== undefined));

export const TASK_RESULT_DIFF_DEFAULT_MAX_CHARS = 32_000;
export const TASK_RESULT_DIFF_MAX_CHARS = 200_000;

// Project mounts also carry projectId, validated by the outer project middleware.
export const taskResultParamsSchema = z.object({
  id: taskResultIdSchema,
});
export type TaskResultParams = z.infer<typeof taskResultParamsSchema>;

export const taskResultQuerySchema = z.object({
  includeDiff: z.literal('1').optional(),
  maxChars: z.string().max(16).regex(/^\d+$/).transform(Number).pipe(
    z.number().int().min(1).max(TASK_RESULT_DIFF_MAX_CHARS),
  ).optional(),
}).strict();
export type TaskResultQuery = z.infer<typeof taskResultQuerySchema>;

const errorSchema = z.string().max(2_000);
const unavailableReasonSchema = z.enum(['no-assistant-output', 'missing', 'unreadable', 'unverified', 'unsupported']);
const unavailableEvidenceSchema = z.object({
  state: z.literal('unavailable'),
  reason: unavailableReasonSchema,
  detail: errorSchema.optional(),
}).strict();
const deletedEvidenceSchema = z.object({
  state: z.literal('deleted'),
  reason: z.literal('missing'),
}).strict();

export const taskExecutionOutcomeSchema = z.enum(['running', 'review-ready', 'completed', 'failed', 'cancelled']);
export type TaskExecutionOutcome = z.infer<typeof taskExecutionOutcomeSchema>;

export const taskOutcomeSchema = z.enum(['running', 'review-ready', 'completed', 'failed', 'cancelled', 'destroyed']);
export type TaskOutcome = z.infer<typeof taskOutcomeSchema>;

const workspaceStateSchema = z.enum(['available', 'unavailable', 'deleted']);
const cleanupPhaseSchema = z.enum(['retained', 'requested', 'terminating', 'cleaning', 'complete', 'incomplete']);

/** Pointer to the latest persisted task result snapshot, stored at `RunRecord.result`. */
export const taskResultReferenceSchema = z.object({
  revision: z.number().int().nonnegative(),
  snapshotId: z.uuid(),
  observedAt: z.iso.datetime(),
  lastExecutionOutcome: taskExecutionOutcomeSchema,
  previous: z.object({
    revision: z.number().int().nonnegative(),
    observedAt: z.iso.datetime(),
    lastExecutionOutcome: taskExecutionOutcomeSchema,
  }).strict().optional(),
}).strict();
export type TaskResultReference = z.infer<typeof taskResultReferenceSchema>;

/** Supervisor acknowledgement that it read a settled worker revision (or completed destroy). */
export const workerAcknowledgementSchema = z.object({
  workerId: z.uuid(),
  revision: z.number().int().nonnegative(),
  status: runStatusSchema,
  observedAt: z.iso.datetime(),
}).strict();
export type WorkerAcknowledgement = z.infer<typeof workerAcknowledgementSchema>;

/** Public host-path-free workspace descriptor on `TaskResult`. */
export const taskResultWorkspaceSchema = z.object({
  kind: z.enum(['owned', 'shared', 'project']),
  state: workspaceStateSchema,
  branch: z.string().min(1).optional(),
  baselineSha: commitShaSchema.optional(),
  hostRunId: z.uuid().optional(),
}).strict();
export type TaskResultWorkspace = z.infer<typeof taskResultWorkspaceSchema>;

function evidenceUnion<T extends z.ZodRawShape>(available: T) {
  return z.discriminatedUnion('state', [
    z.object({ state: z.literal('available'), ...available }).strict(),
    unavailableEvidenceSchema,
    deletedEvidenceSchema,
  ]);
}

const summaryAvailableBase = {
  text: z.string().min(1).max(4000),
  source: z.enum(['assistant', 'failure']),
  seq: z.number().int().nonnegative(),
  truncated: z.boolean(),
};

export const taskResultSummarySchema = evidenceUnion({
  ...summaryAvailableBase,
  totalLines: z.number().int().positive(),
});
export type TaskResultSummary = z.infer<typeof taskResultSummarySchema>;

export const taskResultHeadSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('available'), sha: commitShaSchema }).strict(),
  unavailableEvidenceSchema.extend({ sha: commitShaSchema.optional() }),
  deletedEvidenceSchema.extend({ sha: commitShaSchema.optional() }),
]);
export type TaskResultHead = z.infer<typeof taskResultHeadSchema>;

export const taskResultDiffSchema = evidenceUnion({
  truncated: z.boolean(),
  bytes: z.number().int().nonnegative(),
  patch: z.string().max(400_000).optional(),
  patchTruncated: z.boolean().optional(),
});
export type TaskResultDiff = z.infer<typeof taskResultDiffSchema>;

const publicArtifactItemBase = {
  id: z.string().max(255),
  kind: z.enum(['published', 'attachment']),
  name: z.string().max(255).optional(),
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
};

export const taskResultArtifactItemSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('available'), ...publicArtifactItemBase }).strict(),
  unavailableEvidenceSchema.extend(publicArtifactItemBase),
  deletedEvidenceSchema.extend(publicArtifactItemBase),
]);
export type TaskResultArtifactItem = z.infer<typeof taskResultArtifactItemSchema>;

export const taskResultArtifactsSchema = evidenceUnion({
  items: z.array(taskResultArtifactItemSchema).max(32),
  truncated: z.boolean(),
});
export type TaskResultArtifacts = z.infer<typeof taskResultArtifactsSchema>;

const taskResultCoreFields = {
  taskId: taskResultIdSchema,
  revision: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  status: runStatusSchema,
  outcome: taskOutcomeSchema,
  lastExecutionOutcome: taskExecutionOutcomeSchema,
  settled: z.boolean(),
  partial: z.boolean(),
  error: errorSchema.optional(),
  runner: runnerSchema.optional(),
  model: z.string().max(512).optional(),
  baselineSha: commitShaSchema.optional(),
  head: taskResultHeadSchema,
  changes: workerChangeReportSchema.optional(),
  parentRunId: z.uuid().optional(),
  cleanup: cleanupPhaseSchema.optional(),
};

/** Public host-path-free wire shape for the operator task-result read (`GET /runs/:id/result` and MCP `task_result` in S3). */
export const taskResultSchema = z.object({
  ...taskResultCoreFields,
  source: z.enum(['live', 'stored']),
  workspace: taskResultWorkspaceSchema,
  summary: taskResultSummarySchema,
  diff: taskResultDiffSchema,
  artifacts: taskResultArtifactsSchema,
}).strict();
export type TaskResult = z.infer<typeof taskResultSchema>;

/** `POST /runs/:id/result/acknowledge` response (task-actor-only, idempotent; E6 Decision 1). */
export const taskResultAcknowledgeResponseSchema = z.object({
  taskId: taskResultIdSchema,
  revision: z.number().int().nonnegative(),
  acknowledged: z.boolean(),
  observedAt: z.iso.datetime(),
  result: taskResultSchema,
}).strict();
export type TaskResultAcknowledgeResponse = z.infer<typeof taskResultAcknowledgeResponseSchema>;

/** `GET /runs/:id/summary` query parameters (`runs/task-summary.ts`). */
export const taskSummaryQuerySchema = z.object({
  offset: z.string().max(16).regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1)).optional(),
  limit: z.string().max(16).regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(2_000)).optional(),
}).strict();
export type TaskSummaryQuery = z.infer<typeof taskSummaryQuerySchema>;

/** `GET /runs/:id/summary` paginated final-message response (`runs/task-summary.ts`). */
export const taskSummaryPageSchema = z.object({
  taskId: taskResultIdSchema,
  revision: z.number().int().nonnegative(),
  source: z.enum(['assistant', 'failure']),
  seq: z.number().int().nonnegative(),
  totalLines: z.number().int().positive(),
  offset: z.number().int().positive(),
  lineCount: z.number().int().nonnegative(),
  text: z.string(),
  nextOffset: z.number().int().positive().nullable(),
}).strict();
export type TaskSummaryPage = z.infer<typeof taskSummaryPageSchema>;

const storedArtifactItemBase = {
  ...publicArtifactItemBase,
  path: z.string().max(8192).optional(),
};

export const storedTaskResultArtifactItemSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('available'), ...storedArtifactItemBase }).strict(),
  unavailableEvidenceSchema.extend(storedArtifactItemBase),
  deletedEvidenceSchema.extend(storedArtifactItemBase),
]);
export type StoredTaskResultArtifactItem = z.infer<typeof storedTaskResultArtifactItemSchema>;

const storedTaskResultSummarySchema = evidenceUnion({
  ...summaryAvailableBase,
  totalLines: z.number().int().positive().optional(),
});

const storedTaskResultDiffSchema = evidenceUnion({
  snapshotId: z.uuid(),
  path: z.string().min(1).max(8192).optional(),
  truncated: z.boolean(),
  bytes: z.number().int().nonnegative().optional(),
});

const storedTaskResultArtifactsSchema = evidenceUnion({
  items: z.array(storedTaskResultArtifactItemSchema).max(32),
  truncated: z.boolean(),
});

/** Internal stored task snapshot (may retain host paths and workspace `resourceId` for rebinding, deletion checks, and project migration). */
export const storedTaskResultSchema = z.object({
  ...taskResultCoreFields,
  workspace: taskResultWorkspaceSchema.extend({
    path: z.string().min(1).max(8192).optional(),
    resourceId: z.uuid().optional(),
  }).strict(),
  summary: storedTaskResultSummarySchema,
  diff: storedTaskResultDiffSchema,
  artifacts: storedTaskResultArtifactsSchema,
}).strict();
export type StoredTaskResult = z.infer<typeof storedTaskResultSchema>;

/** Canonical on-disk snapshot document written under `runs/<runId>-results/<snapshotId>.json`. */
export const storedTaskResultFileSchema = z.object({
  result: storedTaskResultSchema,
  diffSnapshot: z.string().max(400_000).optional(),
}).strict();
export type StoredTaskResultFile = z.infer<typeof storedTaskResultFileSchema>;

/**
 * On-disk snapshot read union under `runs/<runId>-results/<snapshotId>.json`.
 * Accepts both canonical `storedTaskResultFileSchema` and read-only legacy `workerResultFileSchema`.
 */
export const taskResultFileSchema = z.union([
  storedTaskResultFileSchema,
  workerResultFileSchema,
]);
export type TaskResultFile = z.infer<typeof taskResultFileSchema>;

/** Pure ES2022 UTF-8 byte length (contract stays Node- and DOM-free). */
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
      else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function lineCount(text: string): number {
  return Math.max(1, text.split('\n').length);
}

/** Project a stored worker snapshot into the unified `StoredTaskResult` shape. */
export function workerResultToStoredTaskResult(
  worker: WorkerCollectedResult,
  diffSnapshot?: string,
): StoredTaskResult {
  const workspace: StoredTaskResult['workspace'] = worker.workspace.kind === 'owned-isolated'
    ? {
        kind: 'owned',
        state: worker.workspace.state ?? (worker.head.state === 'available' ? 'available' : 'unavailable'),
        path: worker.workspace.path,
        resourceId: worker.workspace.resourceId,
        branch: worker.workspace.branch,
        baselineSha: worker.workspace.baselineSha,
      }
    : {
        kind: 'shared',
        state: worker.workspace.state ?? (worker.head.state === 'available' ? 'available' : 'unavailable'),
        path: worker.workspace.path,
        resourceId: worker.workspace.resourceId,
        baselineSha: worker.workspace.baselineSha,
        hostRunId: worker.workspace.hostRunId,
      };
  const summary: StoredTaskResult['summary'] = worker.summary.state === 'available'
    ? {
        state: 'available',
        text: worker.summary.text,
        source: worker.summary.source,
        seq: worker.summary.seq,
        truncated: worker.summary.truncated,
        ...(worker.summary.totalLines === undefined ? {} : { totalLines: worker.summary.totalLines }),
      }
    : worker.summary;
  const diff: StoredTaskResult['diff'] = worker.diff.state === 'available'
    ? {
        state: 'available',
        snapshotId: worker.diff.snapshotId,
        path: worker.diff.path,
        truncated: worker.diff.truncated,
        ...(diffSnapshot === undefined ? {} : { bytes: utf8Bytes(diffSnapshot) }),
      }
    : worker.diff;
  const artifacts: StoredTaskResult['artifacts'] = worker.artifacts.state === 'available'
    ? {
        state: 'available',
        truncated: worker.artifacts.truncated,
        items: worker.artifacts.items.map((item) => ({
          ...item,
          kind: item.id.startsWith('published:') ? 'published' as const : 'attachment' as const,
        })),
      }
    : worker.artifacts;
  return {
    taskId: worker.workerId,
    revision: worker.revision,
    observedAt: worker.observedAt,
    status: worker.status,
    outcome: worker.outcome,
    lastExecutionOutcome: worker.lastExecutionOutcome,
    settled: worker.settled,
    partial: worker.partial,
    ...(worker.error === undefined ? {} : { error: worker.error }),
    ...(worker.backend === undefined ? {} : { runner: worker.backend }),
    ...(worker.model === undefined ? {} : { model: worker.model }),
    baselineSha: worker.baselineSha,
    workspace,
    summary,
    head: worker.head,
    diff,
    ...(worker.changes === undefined ? {} : { changes: worker.changes }),
    artifacts,
    parentRunId: worker.parentRunId,
    cleanup: worker.cleanup,
  };
}

/** Project an internal `StoredTaskResult` into the host-path-free public `TaskResult` wire shape. */
export function toPublicTaskResult(
  stored: StoredTaskResult,
  opts: { source: 'live' | 'stored'; diffSnapshot?: string; includeDiff?: boolean; maxChars?: number },
): TaskResult {
  const { path: _workspacePath, resourceId: _workspaceResourceId, ...workspace } = stored.workspace;
  const summary: TaskResult['summary'] = stored.summary.state === 'available'
    ? {
        state: 'available',
        text: stored.summary.text,
        source: stored.summary.source,
        seq: stored.summary.seq,
        truncated: stored.summary.truncated,
        totalLines: stored.summary.totalLines ?? lineCount(stored.summary.text),
      }
    : stored.summary;
  const diff = projectPublicDiff(stored.diff, opts);
  const artifacts: TaskResult['artifacts'] = stored.artifacts.state === 'available'
    ? {
        state: 'available',
        truncated: stored.artifacts.truncated,
        items: stored.artifacts.items.map(({ path: _path, ...item }) => item),
      }
    : stored.artifacts;
  return {
    taskId: stored.taskId,
    revision: stored.revision,
    observedAt: stored.observedAt,
    source: opts.source,
    status: stored.status,
    outcome: stored.outcome,
    lastExecutionOutcome: stored.lastExecutionOutcome,
    settled: stored.settled,
    partial: stored.partial,
    ...(stored.error === undefined ? {} : { error: stored.error }),
    ...(stored.runner === undefined ? {} : { runner: stored.runner }),
    ...(stored.model === undefined ? {} : { model: stored.model }),
    ...(stored.baselineSha === undefined ? {} : { baselineSha: stored.baselineSha }),
    workspace,
    summary,
    head: stored.head,
    diff,
    ...(stored.changes === undefined ? {} : { changes: stored.changes }),
    artifacts,
    ...(stored.parentRunId === undefined ? {} : { parentRunId: stored.parentRunId }),
    ...(stored.cleanup === undefined ? {} : { cleanup: stored.cleanup }),
  };
}

function projectPublicDiff(
  diff: StoredTaskResult['diff'],
  opts: { diffSnapshot?: string; includeDiff?: boolean; maxChars?: number },
): TaskResult['diff'] {
  if (diff.state !== 'available') return diff;
  const bytes = diff.bytes ?? (opts.diffSnapshot === undefined ? 0 : utf8Bytes(opts.diffSnapshot));
  if (!opts.includeDiff || opts.diffSnapshot === undefined) {
    return { state: 'available', truncated: diff.truncated, bytes };
  }
  const limit = opts.maxChars ?? TASK_RESULT_DIFF_DEFAULT_MAX_CHARS;
  const patchTruncated = opts.diffSnapshot.length > limit;
  return {
    state: 'available',
    truncated: diff.truncated,
    bytes,
    patch: patchTruncated ? opts.diffSnapshot.slice(0, limit) : opts.diffSnapshot,
    patchTruncated,
  };
}
