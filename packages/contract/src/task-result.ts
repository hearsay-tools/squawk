import { z } from 'zod';
import {
  workerChangeReportSchema,
  workerResultFileSchema,
  type WorkerCollectedResult,
} from './delegation.ts';
import { runStatusSchema } from './run-status.ts';
import { runnerSchema } from './runner.ts';

/**
 * Task results (spec 2026-12-01-task-results, E2 hearsay-tools/squawk#4627):
 * - `taskResultSchema` is the public host-path-free wire shape (Decision 4 / D3).
 * - `storedTaskResultSchema` and `taskResultFileSchema` represent internal on-disk snapshots
 *   under `runs/<runId>-results/<snapshotId>.json` (keeping host paths for internal validation
 *   and project migration, and accepting worker snapshots so `worker collect` and deleted-worker
 *   checks remain lossless until E6).
 * - `taskResultReferenceSchema` is the pointer stored at `RunRecord.result`.
 * - `workerAcknowledgementSchema` is the supervisor acknowledgement entry stored at top-level
 *   `RunRecord.workerAcknowledgements` on the family root (D1).
 */

export const taskResultIdSchema = z.string().min(1).max(128)
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/)
  .refine(id => !id.includes('..'));

const commitShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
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

export const taskResultSummarySchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('available'),
    text: z.string().min(1).max(4000),
    source: z.enum(['assistant', 'failure']),
    seq: z.number().int().nonnegative(),
    truncated: z.boolean(),
    totalLines: z.number().int().positive(),
  }).strict(),
  unavailableEvidenceSchema,
  deletedEvidenceSchema,
]);
export type TaskResultSummary = z.infer<typeof taskResultSummarySchema>;

export const taskResultHeadSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('available'), sha: commitShaSchema }).strict(),
  unavailableEvidenceSchema.extend({ sha: commitShaSchema.optional() }),
  deletedEvidenceSchema.extend({ sha: commitShaSchema.optional() }),
]);
export type TaskResultHead = z.infer<typeof taskResultHeadSchema>;

export const taskResultDiffSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('available'),
    truncated: z.boolean(),
    bytes: z.number().int().nonnegative(),
    patch: z.string().max(400_000).optional(),
    patchTruncated: z.boolean().optional(),
  }).strict(),
  unavailableEvidenceSchema,
  deletedEvidenceSchema,
]);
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

export const taskResultArtifactsSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('available'),
    items: z.array(taskResultArtifactItemSchema).max(32),
    truncated: z.boolean(),
  }).strict(),
  unavailableEvidenceSchema,
  deletedEvidenceSchema,
]);
export type TaskResultArtifacts = z.infer<typeof taskResultArtifactsSchema>;

/** Public host-path-free wire shape for `GET /runs/:id/result`, `hsq task result`, and MCP `task_result`. */
export const taskResultSchema = z.object({
  taskId: taskResultIdSchema,
  revision: z.number().int().nonnegative(),
  observedAt: z.iso.datetime(),
  source: z.enum(['live', 'stored']),
  status: runStatusSchema,
  outcome: taskOutcomeSchema,
  lastExecutionOutcome: taskExecutionOutcomeSchema,
  settled: z.boolean(),
  partial: z.boolean(),
  error: errorSchema.optional(),
  runner: runnerSchema.optional(),
  model: z.string().max(512).optional(),
  baselineSha: commitShaSchema.optional(),
  workspace: taskResultWorkspaceSchema,
  summary: taskResultSummarySchema,
  head: taskResultHeadSchema,
  diff: taskResultDiffSchema,
  changes: workerChangeReportSchema.optional(),
  artifacts: taskResultArtifactsSchema,
  parentRunId: z.uuid().optional(),
  cleanup: cleanupPhaseSchema.optional(),
}).strict();
export type TaskResult = z.infer<typeof taskResultSchema>;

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

/** Internal stored task snapshot (may retain host paths for rebinding and project migration). */
export const storedTaskResultSchema = z.object({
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
  workspace: taskResultWorkspaceSchema.extend({
    path: z.string().min(1).max(8192).optional(),
  }).strict(),
  summary: z.discriminatedUnion('state', [
    z.object({
      state: z.literal('available'),
      text: z.string().min(1).max(4000),
      source: z.enum(['assistant', 'failure']),
      seq: z.number().int().nonnegative(),
      truncated: z.boolean(),
      totalLines: z.number().int().positive().optional(),
    }).strict(),
    unavailableEvidenceSchema,
    deletedEvidenceSchema,
  ]),
  head: taskResultHeadSchema,
  diff: z.discriminatedUnion('state', [
    z.object({
      state: z.literal('available'),
      snapshotId: z.uuid(),
      path: z.string().min(1).max(8192).optional(),
      truncated: z.boolean(),
      bytes: z.number().int().nonnegative().optional(),
    }).strict(),
    unavailableEvidenceSchema,
    deletedEvidenceSchema,
  ]),
  changes: workerChangeReportSchema.optional(),
  artifacts: z.discriminatedUnion('state', [
    z.object({
      state: z.literal('available'),
      items: z.array(storedTaskResultArtifactItemSchema).max(32),
      truncated: z.boolean(),
    }).strict(),
    unavailableEvidenceSchema,
    deletedEvidenceSchema,
  ]),
  parentRunId: z.uuid().optional(),
  cleanup: cleanupPhaseSchema.optional(),
}).strict();
export type StoredTaskResult = z.infer<typeof storedTaskResultSchema>;

/**
 * On-disk snapshot document under `runs/<runId>-results/<snapshotId>.json`.
 * Accepts both generic task snapshots and worker snapshots (`workerResultFileSchema`).
 */
export const taskResultFileSchema = z.union([
  z.object({ result: storedTaskResultSchema, diffSnapshot: z.string().max(400_000).optional() }).strict(),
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
        branch: worker.workspace.branch,
        baselineSha: worker.workspace.baselineSha,
      }
    : {
        kind: 'shared',
        state: worker.workspace.state ?? (worker.head.state === 'available' ? 'available' : 'unavailable'),
        path: worker.workspace.path,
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
  const { path: _workspacePath, ...workspace } = stored.workspace;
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
  const limit = opts.maxChars ?? 32_000;
  const patchTruncated = opts.diffSnapshot.length > limit;
  return {
    state: 'available',
    truncated: diff.truncated,
    bytes,
    patch: patchTruncated ? opts.diffSnapshot.slice(0, limit) : opts.diffSnapshot,
    patchTruncated,
  };
}
