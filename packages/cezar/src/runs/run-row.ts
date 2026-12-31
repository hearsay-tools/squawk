import { ownsDirectory } from '@open-mercato/cezar-contract/delegation';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';

import { pendingUrlsOf } from './run-references.ts';
import { encodeStoredRunRecord } from './task-wait-codec.ts';
import type { RunRowInput } from './run-database.ts';
// Type-only: the store imports this module, so a value import back would be a cycle.
import type { RunRecord } from './store.ts';
import { conversationOf, isFamilyRecord } from './task-rights.ts';

import { isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';
export { isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';

/**
 * Persisted live predicate used for loading and recovery. The store separately adds pinned runs
 * and their families. Any change that alters stored answers requires a migration to recompute
 * the live column.
 */
export function isLiveRecord(run: RunRecord): boolean {
  if (isLiveStatus(run.status)) return true;
  // Any resume time, not `isUsageLimitHold`: an older row can keep one on a finished status, and
  // the store's open must load that row to correct it.
  if (run.autoResumeAt !== undefined || run.waits?.some((wait) => wait.phase === 'open' || wait.phase === 'resolved')) return true;
  // A worker wait, Squawk's completion wait included, is a list entry, covered above: store schema 7
  // reads every wait stored in the delegation state into the list on open, so none is left to ask about
  // (hearsay-tools/cezarion#1301), and every row the older predicate called live for one is read up
  // and rewritten by that open.
  if (run.delegation?.role === 'worker' && run.delegation.destroy !== undefined && run.delegation.destroy.phase !== 'complete') return true;
  if (isFamilyRecord(run) && run.delegation.finishRequestedAt !== undefined) return true;
  return run.stopping !== undefined;
}

/** Where a run lists: by `createdAt`, then by `seq`, its row's insertion order (see the `runs`
 *  schema). A `RunRow` is one. */
export interface ListOrder {
  createdAt: string;
  seq: number;
}

/** Newest first, runs created in the same millisecond in insertion order: the order `runs.db`
 *  lists in, and the order every list had while it was a stable sort of the in-memory map. */
export function newestFirst(a: ListOrder, b: ListOrder): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
}

/** The family a run belongs to, by its root's id. A worker a worker started is filed under the root too. */
export function familyRootOf(run: Pick<RunRecord, 'id' | 'delegation'>): string | undefined {
  if (isFamilyRecord(run)) return run.id;
  if (run.delegation?.role === 'worker') return run.delegation.parentRunId;
  return undefined;
}

/** A worker family's root once the family may end (hearsay-tools/squawk#911): archived, settled
 *  (done, failed or cancelled) and not live. A user may archive a running root; that is no end. */
export function isEndedRoot(run: RunRecord): boolean {
  return endedRootState(run, isLiveRecord(run));
}

/** The live column stores isLiveRecord, including holds not present in the summary. */
export function endedRootState(run: { archived: boolean; status: string }, live: boolean): boolean {
  return run.archived && (run.status === 'done' || run.status === 'failed' || run.status === 'cancelled') && !live;
}

/** The worktree directory a run may still have on disk: its path, unless retention reclaimed it or
 *  a complete worker destroy removed it. Both keep the path on the record. */
export function materializedWorktreePath(run: RunRecord): string | undefined {
  if (run.worktreeReclaimedAt !== undefined) return undefined;
  if (run.delegation?.role === 'worker' && run.delegation.destroy?.phase === 'complete') return undefined;
  return run.worktreePath;
}

/** What `conversation_members` holds for a run: for a root with a conversation, the marker `''`
 *  and every distinct sender and recipient of its messages; null for any other run. */
export function conversationMembersOf(run: RunRecord): string[] | null {
  const conversation = conversationOf(run);
  if (!conversation) return null;
  return [...new Set(['', ...conversation.messages.flatMap(message => [message.senderRunId, message.recipientRunId])])];
}

/** What `automation_runs` holds for a run: `[automation_id, receipt_id]` for the automation that
 *  launched it and the one that triggered it; null for neither. */
export function automationRunsOf(run: RunRecord): Array<[string, string | null]> | null {
  const rows = [run.automation, run.automationTrigger].flatMap(origin => origin ? [[origin.automationId, origin.receiptId ?? null] as [string, string | null]] : []);
  return rows.length > 0 ? rows : null;
}

/**
 * Encode a record, its summary and all query columns for one upsert. data may include preserved
 * raw fields. Live process usage is attached by readers and is never persisted here.
 */
export function encodeRunRow(run: RunRecord, data: string = JSON.stringify(encodeStoredRunRecord(run))): RunRowInput {
  const worker = run.delegation?.role === 'worker' ? run.delegation : undefined;
  return {
    id: run.id,
    squawkCode: run.squawkCode,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt ?? null,
    status: run.status,
    archived: run.archived,
    live: isLiveRecord(run),
    parentRunId: worker ? worker.parentRunId : null,
    clientRequestId: run.clientRequestId ?? null,
    groupId: run.groupId ?? null,
    worktreePath: materializedWorktreePath(run) ?? null,
    branch: ownedBranch(run, worker && ownsDirectory(worker.workspace) ? worker.workspace.branch : undefined),
    baseBranch: run.baseBranch ?? null,
    data,
    summary: storedSummary(run),
    conversationMembers: conversationMembersOf(run),
    automationRuns: automationRunsOf(run),
  };
}

/** The list row, and the pending links that find this row again once a name proves one
 *  (`pendingReferenceUrls`): every parse of a summary drops them. */
function storedSummary(run: RunRecord): string {
  const pending = pendingUrlsOf(run);
  return JSON.stringify({ ...toRunSummary(run), ...(pending.length > 0 ? { pendingReferences: pending } : {}) });
}

/** The branch a run owns: its own, else the one an owned worker was planned with, else the task
 *  branch its worktree implies (`branchFor` in git-worktree.ts, which this module must not import:
 *  tests replace that module wholesale). */
function ownedBranch(run: RunRecord, plannedWorkerBranch: string | undefined): string | null {
  return run.branch ?? plannedWorkerBranch ?? (run.worktreePath !== undefined ? `cez/${run.id.slice(0, 8)}` : null);
}
