/**
 * The archive topic of the run store (hearsay-tools/squawk#4041): the archive flag and its cascade
 * over a family, archive on merge, the completion actions that archive a finished task, and the
 * compression of archived transcripts. `RunStore` keeps one of these as `store.archive`; the
 * family collection it asks is `runs/archive-family.ts`. It owns the compressor, which it builds
 * after the transcript facts it adopts archives into.
 */
import type { ArchiveFinishedRequest, ArchiveFinishedResponse, ArchiveFinishedScope, ArchivePullRequestIdentity, MergedPullRequest, RunRecord } from '@open-mercato/cezar-contract';
import { hasCardArchiveBlocker, openCardsOf } from '@open-mercato/cezar-contract/cards';
import { automationIdOf, mergedPullRequestSchema } from '@open-mercato/cezar-contract/runs';
import type { CockpitTaskSummary } from '../core/cockpit-places/primitives.ts';
import { pullRequestWebUrl } from '../core/forge-registry.ts';
import { isUnread, SWEEPABLE_RUN_RULE } from '@open-mercato/cezar-contract/run-predicates';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { archiveStoreFamily, type ArchiveFamilyState } from './archive-family.ts';
import { guardedJsonSql } from './guarded-json-sql.ts';
import { HistoryCompressor } from './history-compressor.ts';
import { hasPlainHistory, historyPaths, restoreHistory } from './history-file.ts';
import { snapshotRun } from './lifecycle.ts';
import { assertArchiveReceipt, assertObservedResult, staleResultReason } from './observed-result.ts';
import type { RunArchive, RunCompletionActions } from './ports.ts';
import { archivePullRequests, parsePullRequestUrl, pullRequestKey } from './pull-requests.ts';
import { stageArchiveFields, type ArchiveReceiptIds } from './record-write-rules.ts';
import type { RunExitId } from './run-exits.ts';
import { familyKey, type ClaimOwner } from './run-claims.ts';
import { RunWriteRefusedError } from './run-claims-topic.ts';
import { RunConflictError, type RunDatabase, type RunRow } from './run-database.ts';
import { isLiveStatus, type ListOrder } from './run-row.ts';
import { parseStoredSummary } from './run-summary-page.ts';
import { stampOf } from './transcript-facts.ts';
import type { RunTranscriptFacts } from './transcript-facts-topic.ts';
import type { WorkerExecution } from './worker-execution.ts';

export interface ArchiveOnMergeSnapshot {
  rootId: string;
  fingerprint: string;
  pullRequests: ArchivePullRequestIdentity[];
  token: string;
}
function archiveDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function archiveFields(run: RunRecord, archived: boolean, now: string, receipt?: ArchiveReceiptIds): RunExitId | undefined {
  return stageArchiveFields(run, archived, now, receipt);
}

/** The result each listed task was seen with. `ambiguous` holds a task listed with two different
 *  ones: neither says what the user saw, so nothing is written for it. */
function namedResults(results: ArchiveFinishedRequest['results']): { expected: Map<string, string> | undefined; ambiguous: ReadonlySet<string> } {
  const expected = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { id, expectedResult } of results ?? []) {
    if ((expected.get(id) ?? expectedResult) !== expectedResult) ambiguous.add(id);
    else expected.set(id, expectedResult);
  }
  return { expected: results && expected, ambiguous };
}

/** What the topic asks of the store; no import of `store.ts` values. */
export interface ArchiveState {
  /** The open database; null for an unavailable or closed store. */
  db(): RunDatabase | null;
  readonly held: Map<string, RunRecord>;
  readonly deleted: ReadonlySet<string>;
  readonly quarantined: ReadonlySet<string>;
  readonly pins: ReadonlyMap<string, unknown>;
  readonly claimed: ReadonlyMap<string, number>;
  readonly base: ReadonlyMap<string, { revision: number }>;
  /** Read at call time: `open` and `close` replace it. */
  owner(): ClaimOwner | undefined;
  readonly transcriptFacts: RunTranscriptFacts;
  readonly decodeRunRow: ArchiveFamilyState['decodeRunRow'];
  sortNewestFirst<T>(entries: Iterable<readonly [T, ListOrder]>): T[];
  peek(id: string): RunRecord | undefined;
  record(id: string): RunRecord | undefined;
  listWorkersOf(parentId: string): RunRecord[];
  familyOf(id: string): string;
  claimFamilies(families: Iterable<string>, opts?: { allowLive?: boolean; wait?: boolean }): Set<string>;
  writeRefusal(id: string): string | undefined;
  assertWritable(staged: ReadonlyMap<string, RunRecord | null>): void;
  decodeCold(row: RunRow): RunRecord | undefined;
  listOrder(run: RunRecord): ListOrder;
  commitIndex(input: ReadonlyMap<string, RunRecord | null>, source?: undefined, write?: { before?: ReadonlyMap<string, Readonly<RunRecord>>; exits?: ReadonlyMap<string, RunExitId | undefined> }): void;
  touch(run: RunRecord, before: Readonly<RunRecord> | undefined, exit?: RunExitId): void;
  readTaskExecution(id: string): WorkerExecution | undefined;
}

export class RunArchiveTopic implements RunArchive, RunCompletionActions {
  /** Background one-at-a-time compressor for archived transcripts (#818). */
  readonly compressor: HistoryCompressor;

  constructor(private readonly dataDir: string, private readonly state: ArchiveState) {
    this.compressor = new HistoryCompressor(dataDir, (id) => this.isHistoryCompressEligible(id),
      (id, plain, archive) => this.state.transcriptFacts.index.adoptArchive(id, plain, stampOf(archive)));
  }

  completionArchiveBlocker(root: RunRecord): string | undefined {
    const family = [root, ...this.state.listWorkersOf(root.id)];
    for (const run of family) {
      const facts = this.state.transcriptFacts.factsFor(run.id).peek(run.id);
      if (!facts || !['done', 'review', 'failed', 'cancelled'].includes(run.status) || run.waits?.some(wait => wait.phase === 'open') ||
        run.hasPendingPermission || facts.pendingAsk !== undefined || hasCardArchiveBlocker(run))
        return 'Task or worker work still needs attention. Open the task or archive manually.';
      if (run.delegation?.role === 'invalid' || (run.delegation?.role === 'worker' && this.state.readTaskExecution(run.id)?.phase !== 'complete'))
        return 'Worker execution has not settled. Open the worker or archive manually.';
    }
    return undefined;
  }

  /** One archive write for manual actions, merge observations, completion, and sweeps.
   * Archiving files history away; it never stops a process or removes a worktree. With `undoes`,
   * it restores only the members that archive took, and their pins. */
  stageArchive(staged: Map<string, RunRecord | null>, root: RunRecord, archived: boolean, exits?: Map<string, RunExitId | undefined>, undoes?: string): void {
    const ids = root.delegation?.role === 'worker' ? [root.id] :
      [root.id, ...new Set([...(this.state.db()?.listIdsByParent(root.id) ?? []), ...this.state.listWorkersOf(root.id).map(run => run.id)])];
    const now = new Date().toISOString();
    const receipt = { id: randomUUID(), replaces: root.archived ? root.archiveReceipt?.id : undefined };
    for (const id of ids) {
      const member = staged.get(id) ?? this.state.peek(id);
      if (!member || (undoes !== undefined && !(member.archived && member.archiveReceipt?.id === undoes))) continue;
      if (!archived) { this.compressor.cancel(id); restoreHistory(this.dataDir, id); }
      const next = { ...member, archiveBlocker: undefined };
      const exit = archiveFields(next, archived, now, receipt);
      if (undoes !== undefined && member.archiveReceipt?.pinned) Object.assign(next, { pinned: true, pinnedAt: now });
      if (exit) exits?.set(id, exit);
      staged.set(id, next);
    }
  }

  /** A bounded persisted queue also covers projects without a live RunManager. */
  listCompletionCandidates(afterSeq = 0, limit = 32): Array<{ id: string; seq: number }> {
    return this.state.db()?.listCompletionCandidates(afterSeq, limit) ?? [];
  }

  canCompleteAction(id: string, token: string): boolean {
    const run = this.state.record(id);
    return Boolean(run && run.status === 'done' && !run.archived && (run.autoMergePr || run.archiveWhenDone) &&
      run.completionAction?.id === token && run.completionAction.phase !== 'complete' && !this.state.writeRefusal(id));
  }

  claimCompletionAction(id: string, token: string): boolean {
    if (!this.canCompleteAction(id, token)) return false;
    const run = this.state.record(id)!;
    this.state.assertWritable(new Map([[id, run]]));
    // A normal write may defer its claim until the transaction. A remote mutation
    // needs the committed claim now, and must not act on a stale row read before it.
    const claim = this.state.db()?.getClaim(familyKey(run));
    return Boolean(claim && claim.session === this.state.owner()?.session &&
      claim.generation === this.state.claimed.get(familyKey(run)) &&
      this.state.db()?.get(id)?.revision === this.state.base.get(id)?.revision);
  }

  completeAction(id: string, token: string, phase: 'blocked' | 'complete', message?: string): boolean {
    const run = this.state.record(id);
    if (!run || !this.canCompleteAction(id, token)) return false;
    if (run.completionAction?.phase === phase && run.completionAction.message === message) return true;
    const next: RunRecord = { ...run, completionAction: { id: token, phase, ...(message ? { message } : {}) } };
    const staged = new Map<string, RunRecord | null>([[id, next]]);
    if (phase === 'complete' && next.archiveWhenDone) {
      const blocker = this.completionArchiveBlocker(next);
      if (blocker) next.completionAction = { id: token, phase: 'blocked', message: blocker };
      else this.stageArchive(staged, next, true);
    }
    this.state.commitIndex(staged);
    return true;
  }

  listArchiveOnMergeCandidates(afterSeq = 0, limit = 32): Array<{ id: string; seq: number }> {
    return this.state.db()?.listArchiveOnMergeCandidates(afterSeq, limit) ?? [];
  }

  /** Use unnormalized persisted evidence: cold reads must not turn interrupted work into safety. */
  private archiveFamily(id: string, isActive: (id: string) => boolean): RunRecord[] | undefined {
    return archiveStoreFamily({
      db: this.state.db(),
      held: this.state.held,
      deleted: this.state.deleted,
      quarantined: this.state.quarantined,
      pins: this.state.pins,
      listWorkersOf: (parentId) => this.state.listWorkersOf(parentId),
      setArchiveBlocker: (runId, blocker) => this.setArchiveBlocker(runId, blocker),
      decodeRunRow: this.state.decodeRunRow,
      decodeCold: (row) => this.state.decodeCold(row),
      writeRefusal: (memberId) => this.state.writeRefusal(memberId),
      factsPeek: (memberId) => this.state.transcriptFacts.factsFor(memberId).peek(memberId),
      readTaskExecution: (memberId) => this.state.readTaskExecution(memberId),
    }, id, isActive);
  }

  /** Blockers are feedback, never archive authority or cleanup permission. */
  setArchiveBlocker(id: string, blocker: RunRecord['archiveBlocker']): void {
    const run = this.state.record(id);
    if (!run || run.archived || isDeepStrictEqual(run.archiveBlocker, blocker)) return;
    this.state.commitIndex(new Map([[id, { ...run, archiveBlocker: blocker }]]));
  }

  archiveMergeBlocker(snapshot: ArchiveOnMergeSnapshot, missing: ArchivePullRequestIdentity, repoBase?: string): void {
    const family = [snapshot.rootId, ...(this.state.db()?.listIdsByParent(snapshot.rootId) ?? [])].flatMap(id => {
      const run = this.state.peek(id); return run ? [run] : [];
    });
    const member = family.find(run => archivePullRequests([run], repoBase)?.some(pr => pullRequestKey(pr) === pullRequestKey(missing)));
    // The link comes from the forge of the PR's own host; else the URL the task stored for it.
    const url = pullRequestWebUrl(missing, member && storedPullRequestUrl(member, missing));
    this.setArchiveBlocker(snapshot.rootId, { message: `PR ${pullRequestKey(missing)} is not confirmed merged. Check the PR association or archive manually.`,
      runId: member?.id ?? snapshot.rootId, ...(url ? { pullRequestUrl: url } : {}) });
  }

  hasArchiveOnMergeAssociations(id: string): boolean {
    return this.state.db()?.archiveFamilyHasPullRequests(id) ?? false;
  }

  async prepareArchiveOnMerge(id: string): Promise<void> {
    const ids = [id, ...(this.state.db()?.listIdsByParent(id) ?? [])];
    if (ids.length > 1025) return;
    for (const memberId of ids) await this.state.transcriptFacts.factsFor(memberId).ready(memberId);
  }

  archiveOnMergeSnapshot(id: string, repoBase?: string, isActive: (id: string) => boolean = () => false): ArchiveOnMergeSnapshot | undefined {
    const family = this.archiveFamily(id, isActive);
    if (!family) return undefined;
    return this.archiveSnapshot(family, repoBase);
  }

  private archiveSnapshot(family: RunRecord[], repoBase?: string): ArchiveOnMergeSnapshot | undefined {
    const pullRequests = archivePullRequests(family, repoBase);
    if (!pullRequests) {
      this.setArchiveBlocker(family[0]!.id, { message: 'PR associations cannot be resolved. Check task and worker PRs, or archive manually.' });
      return undefined;
    }
    const unsettledCardMember = findUnsettledOpenCardMember(family, pullRequests);
    if (unsettledCardMember) {
      this.setArchiveBlocker(family[0]!.id, {
        message: 'Task has an open action card whose pull request is not settled by this merge pass. Open it to respond, or archive manually.',
        runId: unsettledCardMember.id,
      });
      return undefined;
    }
    const fingerprint = archiveDigest(pullRequests);
    if (family[0]!.autoArchive?.fingerprint === fingerprint) return undefined;
    return { rootId: family[0]!.id, fingerprint, pullRequests, token: archiveDigest(family.map(({ archiveBlocker: _blocker, ...run }) => run)) };
  }

  /** No await between final revalidation and the fenced, all-or-nothing cascade. */
  archiveAfterMerge(snapshot: ArchiveOnMergeSnapshot, observations: readonly MergedPullRequest[], repoBase?: string,
    isActive: (id: string) => boolean = () => false): boolean {
    const family = this.archiveFamily(snapshot.rootId, isActive);
    if (!family) return false;
    const current = this.archiveSnapshot(family, repoBase);
    if (!current || current.token !== snapshot.token || current.fingerprint !== snapshot.fingerprint) return false;
    const merged = this.parseMergeObservations(observations, current.pullRequests);
    if (!merged) return false;
    if (findUnsettledOpenCardMember(family, merged)) return false;
    const restoredAt = Math.max(0, ...family.map(run => run.manualUnarchivedAt ? Date.parse(run.manualUnarchivedAt) : 0));
    if (restoredAt && merged.every(pr => Date.parse(pr.mergedAt) <= restoredAt)) return false;
    const now = new Date().toISOString();
    if (merged.some(pr => Date.parse(pr.mergedAt) > Date.parse(now))) return false;
    const familyId = this.state.familyOf(snapshot.rootId);
    if (this.state.db() && !this.state.claimFamilies([familyId]).has(familyId)) return false;
    const currentWorkers = this.currentWorkerIds(snapshot.rootId);
    if (currentWorkers.size !== family.length - 1 || family.slice(1).some(worker => !currentWorkers.has(worker.id))) return false;
    const { staged, before, exits } = this.stageValidatedArchive(family, now, {
      reason: 'pull-requests-merged', archivedAt: now, fingerprint: current.fingerprint, pullRequests: merged,
    });
    try {
      this.state.commitIndex(staged, undefined, { before, exits });
    } catch (error) {
      if (error instanceof RunConflictError || error instanceof RunWriteRefusedError) return false;
      throw error;
    }
    for (const id of staged.keys()) this.compressor.enqueue(id);
    return true;
  }

  private parseMergeObservations(
    observations: readonly MergedPullRequest[],
    expected: readonly ArchivePullRequestIdentity[],
  ): MergedPullRequest[] | undefined {
    const parsed = observations.map(observation => mergedPullRequestSchema.safeParse(observation));
    if (parsed.some(result => !result.success)) return undefined;
    const merged = parsed.flatMap(result => result.success ? [result.data] : []);
    const byKey = new Map(merged.map(pr => [pullRequestKey(pr), pr]));
    if (byKey.size !== expected.length || expected.some(pr => !byKey.has(pullRequestKey(pr)))) return undefined;
    return merged;
  }

  private currentWorkerIds(rootId: string): Set<string> {
    const ids = new Set(this.state.db()?.listIdsByParent(rootId) ?? []);
    for (const run of this.state.held.values()) {
      if (run.delegation?.role === 'worker' && run.delegation.parentRunId === rootId) ids.add(run.id);
    }
    for (const id of this.state.deleted) ids.delete(id);
    return ids;
  }

  private stageValidatedArchive(
    family: readonly RunRecord[],
    now: string,
    autoArchive: NonNullable<RunRecord['autoArchive']>,
  ): {
    staged: Map<string, RunRecord | null>;
    before: Map<string, Readonly<RunRecord>>;
    exits: Map<string, RunExitId | undefined>;
  } {
    const staged = new Map<string, RunRecord | null>();
    const before = new Map<string, Readonly<RunRecord>>();
    const exits = new Map<string, RunExitId | undefined>();
    const receipt = { id: randomUUID() };
    for (const member of family) {
      before.set(member.id, snapshotRun(member)!);
      const next = { ...member, archiveBlocker: undefined };
      const exit = archiveFields(next, true, now, receipt);
      if (exit) exits.set(member.id, exit);
      staged.set(member.id, next);
    }
    staged.get(family[0]!.id)!.autoArchive = autoArchive;
    return { staged, before, exits };
  }

  setArchived(id: string, archived: boolean, seen: { expectedResult?: string | undefined; receipt?: string | undefined } = {}): RunRecord | undefined {
    const run = this.state.record(id);
    if (!run) return undefined;
    // The claimed record, before the cascade touches a transcript.
    assertObservedResult(run, seen.expectedResult);
    if (seen.receipt !== undefined) assertArchiveReceipt(run, seen.receipt);
    this.applyArchivedCascade(run, archived, seen.receipt);
    return run;
  }

  /** Parent + owned workers; returns how many records flipped `archived`. */
  private applyArchivedCascade(run: RunRecord, archived: boolean, undoes?: string): number {
    const staged = new Map<string, RunRecord | null>(), exits = new Map<string, RunExitId | undefined>();
    this.stageArchive(staged, run, archived, exits, undoes);
    let changed = 0;
    for (const [id, next] of staged) {
      if (next && this.state.peek(id)?.archived !== archived) changed++;
      if (next) next.completionAction = undefined; // an explicit filing/restoration retires pending work
    }
    this.state.commitIndex(staged, undefined, { exits });
    return changed;
  }

  applyArchived(run: RunRecord, archived: boolean, before = snapshotRun(run), exit?: RunExitId): boolean {
    const changed = run.archived !== archived;
    // Transcript first: a restore throw aborts with the record unchanged (#818 S3).
    this.syncTranscriptForm(run.id, archived);
    this.state.touch(run, before, archiveFields(run, archived, new Date().toISOString()) ?? exit);
    return changed;
  }

  /** Transcript form follows `archived`: enqueue compression, or restore the plain file now. */
  syncTranscriptForm(id: string, archived: boolean): void {
    if (archived) this.compressor.enqueue(id);
    else {
      this.compressor.cancel(id);
      restoreHistory(this.dataDir, id);
    }
  }

  /**
   * Whether this store may compress `id`'s transcript: the run exists, is archived, is not in a
   * live status (queued/running/waiting), and this process holds the family's claim in `claimed`
   * (not merely `pendingClaims`). Two processes never both write a run (#779, #818 B1).
   */
  private isHistoryCompressEligible(id: string): boolean {
    if (this.state.deleted.has(id)) return false;
    try {
      const run = this.state.held.get(id) ?? this.state.peek(id);
      if (!run || run.archived !== true || isLiveStatus(run.status)) return false;
      return this.holdsCompressClaim(id);
    } catch {
      return false;
    }
  }

  /** Take the family claim if free and require it to be in `this.state.claimed`, not only pending. */
  private holdsCompressClaim(id: string): boolean {
    const family = this.state.familyOf(id);
    return this.state.claimFamilies([family]).has(family) && this.state.claimed.has(family);
  }

  /** Startup sweep: enqueue every archived non-live run that still has a plain transcript. */
  compressArchivedHistory(): void {
    try {
      const ids = new Set<string>();
      for (const key of this.state.db()?.listKeysWhere('archived = 1 AND live = 0') ?? []) {
        if (!this.state.deleted.has(key.id)) ids.add(key.id);
      }
      for (const run of this.state.held.values()) {
        if (run.archived && !isLiveStatus(run.status) && !this.state.deleted.has(run.id)) ids.add(run.id);
      }
      for (const id of ids) {
        try {
          const { plain } = historyPaths(this.dataDir, id);
          // Claim only ids with work: a plain file to compress, including both-present leftovers.
          if (!existsSync(plain)) continue;
          if (!this.holdsCompressClaim(id)) continue;
          if (hasPlainHistory(this.dataDir, id)) this.compressor.enqueue(id);
        } catch {
          // Best effort: one id must not stop the sweep or boot (#818 S2).
        }
      }
    } catch {
      // listKeysWhere / open-time fs: never throw out of boot.
    }
  }

  /** Resolves when the transcript compressor is idle (tests, shutdown). */
  historyIdle(): Promise<void> {
    return this.compressor.idle();
  }

  /** Snapshot before a cascade changes the held set. Bound the database read to the page's ids
   *  when present. Both the held map and the SQL IN select a repeated id only once. */
  private sweepCandidates(
    scope: ArchiveFinishedScope | undefined,
    predicate: ((run: CockpitTaskSummary) => boolean) | undefined,
    matchRecord: ((run: RunRecord) => boolean) | undefined,
    readIds: readonly string[] | undefined,
  ) {
    const listed = readIds && new Set(readIds);
    const picked: [string, ListOrder][] = [];
    for (const run of this.state.held.values()) {
      if (listed && !listed.has(run.id)) continue;
      if (SWEEPABLE_RUN_RULE.matches(run, scope, matchRecord)) picked.push([run.id, this.state.listOrder(run)]);
    }
    const sweep = guardedJsonSql(SWEEPABLE_RUN_RULE.sql, 0);
    const where = listed ? `id IN (SELECT value FROM json_each(?)) AND ${sweep}` : sweep;
    for (const row of this.state.db()?.listWhere(where, listed ? [JSON.stringify(readIds)] : []) ?? []) {
      if (this.state.held.has(row.id) || this.state.deleted.has(row.id)) continue;
      const summary = parseStoredSummary(row.summary);
      if (summary && SWEEPABLE_RUN_RULE.matches(summary, scope, predicate)) picked.push([row.id, row]);
    }
    return picked;
  }

  /** Bulk-archive finished runs (#780). `isSweepable` decides which; `archived` counts every
   *  record that flipped (cascaded workers included), `ids` lists the top-level runs picked and
   *  `pinnedIds` the subset that carried a pin before `clearPin` dropped it. `results` limits it to
   *  the read results the user saw; each one it leaves is in `skipped` with the reason. */
  archiveFinished(
    scope?: ArchiveFinishedScope,
    predicate?: (run: CockpitTaskSummary) => boolean,
    results?: ArchiveFinishedRequest['results'],
  ): ArchiveFinishedResponse {
    let archived = 0;
    const { expected, ambiguous } = namedResults(results);
    const matchRecord = predicate
      ? (run: RunRecord) => predicate({ id: run.id, status: run.status, archived: run.archived, automationId: automationIdOf(run) })
      : undefined;
    const picked = this.sweepCandidates(scope, predicate, matchRecord, expected && [...expected.keys()].filter((id) => !ambiguous.has(id)));
    // Another process's runs are not this store's to archive (#779, plan step 3): they stay out.
    // A sweepable run is never a worker (`isSweepable`), so each is its own family.
    const writable = this.state.claimFamilies(picked.map(([id]) => id));
    const mine = this.state.sortNewestFirst(picked.filter(([id]) => writable.has(id)));
    const ids: string[] = [];
    const pinnedIds: string[] = [];
    const receipts: Record<string, string> = {};
    for (const candidate of mine) {
      // Re-check after claiming: another process may have pinned, resumed or archived it,
      // or a prior cascade may already have archived this id.
      const run = this.state.record(candidate);
      if (!run || !SWEEPABLE_RUN_RULE.matches(run, scope, matchRecord)) continue;
      // A new finish or Mark unread can invalidate the receipt the page saw before this claim.
      if (expected && this.listedBlocker(run, expected.get(run.id))) continue;
      if (this.workerCardBlocks(run.id)) continue;
      ids.push(run.id);
      if (run.pinned) pinnedIds.push(run.id);
      archived += this.applyArchivedCascade(run, true);
      const receipt = this.state.peek(run.id)?.archiveReceipt?.id;
      if (receipt) receipts[run.id] = receipt;
    }
    const skipped = [...expected ?? []].flatMap(([id, result]) => ids.includes(id) ? [] : [{ id, reason: ambiguous.has(id) ? 'The request names two results of this task.' : this.skipReason(id, result) }]);
    return { archived, ids, pinnedIds, receipts, skipped };
  }

  private listedBlocker(run: RunRecord, expectedResult: string | undefined): string | undefined {
    return staleResultReason(run, expectedResult) ?? (isUnread(run) ? 'The result is unread again.' : undefined);
  }

  private workerCardBlocks(id: string): boolean {
    return this.state.listWorkersOf(id).some((worker) => hasCardArchiveBlocker(worker));
  }

  /** Why a listed result was not archived. Read after the sweep, which wrote nothing for it. */
  private skipReason(id: string, expectedResult: string | undefined): string {
    const run = this.state.deleted.has(id) ? undefined : this.state.peek(id);
    if (!run) return 'The task is not there any more.';
    if (run.archived) return 'The task is already archived.';
    const blocker = this.listedBlocker(run, expectedResult);
    if (blocker) return blocker;
    if (hasCardArchiveBlocker(run) || this.workerCardBlocks(id)) return 'The task has an open decision.';
    return this.state.writeRefusal(id) ?? 'The task cannot be archived now.';
  }

  /** Form follows archived: a terminal archived run with a plain transcript is queued again. */
  maybeEnqueueHistoryCompress(run: RunRecord): void {
    if (run.archived && !isLiveStatus(run.status) && hasPlainHistory(this.dataDir, run.id)) {
      this.compressor.enqueue(run.id);
    }
  }
}

function findUnsettledOpenCardMember(
  family: readonly RunRecord[],
  settledPullRequests: readonly ArchivePullRequestIdentity[],
): RunRecord | undefined {
  const settledKeys = new Set(settledPullRequests.map(pullRequestKey));
  return family.find((member) =>
    openCardsOf(member).some((card) => !card.pr || !settledKeys.has(pullRequestKey(card.pr))),
  );
}

function storedPullRequestUrl(run: RunRecord, identity: ArchivePullRequestIdentity): string | undefined {
  const key = pullRequestKey(identity);
  return [...(run.pullRequests ?? []).map(pr => pr.url), run.pullRequestUrl].find((url): url is string => {
    const parsed = url === undefined ? undefined : parsePullRequestUrl(url);
    return parsed !== undefined && pullRequestKey(parsed) === key;
  });
}
