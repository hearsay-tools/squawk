import { beginRegisteredArrival, confirmArrival } from '../core/maintenance-admission.ts';
import { isLiveRecord } from './run-row.ts';
import { initialRunOptions, type RegisteredNewTaskOptionEntry } from '../core/cockpit-places/run-options.ts';
import type { RegisteredTranscriptEventEntry } from '../core/cockpit-places/transcript.ts';
import { RunCodesTopic } from './run-codes.ts';
import { assertProjectAdmitted, assertProjectWritable } from '../project-fence.ts';
import { decodeRunRow, parseRunRecords, type RunRecord, type StepState } from './run-decode.ts';
import { registeredWaitRecord, registeredReceiptRecord } from './wait-registration-write.ts';
import { stageDurableUpdate, stageDebouncedUpdate, stageConversation, stageStepUpdate, stepTotals, redactPatch, type RecordPatch } from './record-write-rules.ts';
import { StagePullRequests } from './stage-pull-requests.ts';
import { StageFiles } from './stage-files.ts';
import { RunProgress } from './run-progress.ts';
import { RunLifecycle, snapshotRun, type RunLifecycleHandlers, type RunLifecycleSource } from './lifecycle.ts';
import { attachRunLifecycleListeners } from './lifecycle-registry.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import {
  delegationStateSchema,
  workerDestroyRetrySchema,
} from '@open-mercato/cezar-contract/delegation';
import { agentInputSchema, inboxClaimSchema } from '@open-mercato/cezar-contract/agent-input';
import { executionPolicySchema } from '@open-mercato/cezar-contract/execution-policy';
import { queuedMessageSchema } from '@open-mercato/cezar-contract/queued-messages';
import type { WaitRegistrationReceipt } from '@open-mercato/cezar-contract/waits';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import type { ConversationState, AgentInput, InboxClaim, DelegationState, TaskWorkspace, Wait, WorkerDestroyRetry } from '@open-mercato/cezar-contract';
import { LiveItemSnapshots } from './live-item-snapshots.ts';
import { RunTranscriptFacts } from './transcript-facts-topic.ts';
import { restoreHistory } from './history-file.ts';
import { conversationOf, isFamilyRecord } from './task-rights.ts';
// Type-only module (zod + nothing else), so this cannot cycle back into the store.
import { workflowDefSchema } from '../workflows/types.ts';
import { applyOutcomes, type OutcomeDependencies, type OutcomeReceipt, type RunOutcome } from './outcome-commit.ts';
import { trackReferencedIssues, trackReferencedPrs } from './run-references.ts';
import { applyExit, doneCommits, exitDurability, RUN_EXITS, type ExitCall, type ExitDurability, type RunExitId, type RunExitSpec, type RunPatch } from './run-exits.ts';
import { assertConversationIdFree, type ConversationIdentity } from './conversation-identity.ts';
export { ConversationIdInUseError } from './conversation-identity.ts';
import { StoredConversationLedger, type ConversationLedger } from './conversation-ledger.ts';
import { compactConversation } from './conversation-compaction.ts';

import {
  RUNS_DB_FILE, RUNS_IMPORT_COMPLETE_KEY, RunDatabase, RunDatabaseBusyError,
} from './run-database.ts';
export { ciWaitEntry, holdsWorkerWait, upgradeLegacyWaits, workerWaitEntry } from './legacy-waits.ts';
import { ExitEvents } from './exit-events.ts';
import { RunRetentionTopic } from './run-retention.ts';
import type { StoredRow } from './cold-reads.ts';
import { LegacyWriterError } from './legacy-index.ts';
import { RunStoreOpenError, toRunStoreOpenError } from './store-open-error.ts';
import { importLegacyIndex, OPEN_RETRY_DELAYS_MS, sleepSync } from './store-open.ts';
import { RunClaimsTopic, RunWriteRefusedError } from './run-claims-topic.ts';
import { RunPinsTopic, type RunPinHolder } from './run-pins.ts';
import { createStoreOwnedRun, type SpawnCapacityRefusal } from './owned-run-create.ts';
import { TaskExecutionsTopic } from './task-executions.ts';
import { TaskResultsTopic } from './task-results.ts';
import { RunEventLogTopic } from './event-log.ts';
import { RunRedaction } from './run-redaction.ts';
import { RunArchiveTopic } from './run-archive.ts';
import { RunReadFlagsTopic } from './run-read-flags.ts';
import { replaceRecord, RunPersistenceTopic, type RunAdmissionCommit, type RunStorePersistence } from './run-persistence.ts';
import { closeClaimSession, openClaimSession, type ClaimOwner } from './run-claims.ts';
import { RunColdReadsTopic } from './run-cold-reads.ts';
import { RunQueriesTopic, sortNewestFirst } from './run-queries.ts';
import { RunRepoScopeTopic } from './run-repo-scope.ts';
import type { RepoScope } from './task-refs.ts';

export type RunStatus = 'queued' | 'running' | 'waiting' | 'review' | 'done' | 'failed' | 'cancelled';
export type StepStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'review'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'skipped';

export { LEGACY_INDEX_BACKUP_FILE, LEGACY_INDEX_FILE } from './legacy-index.ts';
export { decodeRunRecord, decodeRunRow, parseRunRecords, runRecordSchema, type DecodedRun, type RunRecord, type StepState } from './run-decode.ts';
export { ARCHIVED_WINDOW } from './run-index.ts';

export type QueuedMessage = z.infer<typeof queuedMessageSchema>;

/** One persisted event line; `type` mirrors AgentEvent plus engine lifecycle. */
export type RunEvent = import('@open-mercato/cezar-contract').RunEvent;

/** The repository a project IS, as `resolveRepoHandle` reports it. `null`/absent means "unknown",
 *  which is a real and common state (no `gh`, no remote, a non-git root) — never an error. */
/** The project's repository, by each name it is known to have (`RepoScope`). */
export type RepoHandle = RepoScope;

/**
 * A worker's destroy moving between two unfinished phases, and nothing else changing: nothing the
 * family reconcile reads changed, so it may skip that pass (#880). The first request and the
 * `complete` phase still reconcile: one changes delivery eligibility, the other settles requests.
 */
function isDestroyProgress(before: RunRecord['delegation'], after: DelegationState): boolean {
  if (before?.role !== 'worker' || after.role !== 'worker' || !before.destroy || !after.destroy) return false;
  if (before.destroy.phase === 'complete' || after.destroy.phase === 'complete') return false;
  return isDeepStrictEqual({ ...before, destroy: undefined }, { ...after, destroy: undefined });
}

/** What replaces the process-wide registrations for one store, as the plugin test kit does with one plugin's. */
interface RunStoreRegistrations {
  readonly listeners?: readonly RunLifecycleHandlers[] | undefined;
  readonly transcriptEvents?: readonly RegisteredTranscriptEventEntry[] | undefined;
  readonly newTaskOptions?: readonly Pick<RegisteredNewTaskOptionEntry, 'id'>[] | undefined;
}

/**
 * Run rows in runs.db plus append-only NDJSON events and an in-process event bus. Hold live,
 * pinned, related and unsettled records only. Optimistic writes debounce; durable commits
 * publish after persistence. Family claims fence every write.
 */
export class RunStore {
  /** The held set: every record this store keeps in memory, by id. */
  private readonly held = new Map<string, RunRecord>();
  /** Who holds a run beyond its record, by holder, so one holder's unpin never releases another. */
  private readonly pins = new Map<string, Set<RunPinHolder>>();
  /** Staged ids while a durable commit installs and announces them: never evicted mid-commit. */
  private readonly committing = new Set<string>();
  /** `null` once the store is closed, and in a `RunStore.unavailable` store (nothing is written,
   *  nothing is evicted). */
  private db: RunDatabase | null = null;
  /** Why `open` failed, in a `RunStore.unavailable` store. */
  private openFailure: RunStoreOpenError | undefined;
  /** Runs whose held record is ahead of its row; the next save or commit writes them. */
  private readonly dirty = new Set<string>();
  /** The typed lifecycle events the store publishes after each write (lifecycle.ts). */
  private readonly published = new RunLifecycle();
  readonly lifecycle: RunLifecycleSource = this.published;
  /** Live only: an agent works without output. */
  readonly progress = new RunProgress();
  readonly stageFiles = new StageFiles(this);
  readonly stagePrs = new StagePullRequests(this);
  /** Unsubscribe handles of the process-wide listeners (lifecycle-registry.ts) or of `open()`'s own, attached before any write can publish. */
  private readonly listenerHandles: Array<() => void>;
  /** The lifecycle events run exits write (B12). */
  private readonly exitEvents = new ExitEvents((id, event) => this.eventLog.appendEvent(id, event));
  /** Runs gone from memory whose rows the next save or commit deletes. */
  private readonly deleted = new Set<string>();
  /** Deleted runs whose history files (events, notes, images, artifacts) go once the delete of
   *  their row commits: until then a conflict can undo the delete and bring the row back. */
  private readonly historyOwed = new Set<string>();
  /** `open()`'s `keepLive`, which a run read later from `runs.db` is reconciled with too. */
  private keepLive = false;
  /** This store's identity in `run_claims`; undefined without a database. */
  private owner: ClaimOwner | undefined;
  /** The families this store claims, with the generation each acquisition got. */
  private readonly claimed = new Map<string, number>();
  /** Families judged free whose claim a busy database kept this store from taking: the next write
   *  of their rows takes it in its own transaction, if it is still as judged (null: absent). */
  private readonly pendingClaims = new Map<string, { session: string; generation: number } | null>();
  /** The revision and `data` of each held row (and pending deletion) as this store last read or
   *  wrote it: what a write is fenced against, and a conflict's "original". No entry: this store
   *  created the row and has not written it yet. `extras` is what that `data` holds beyond the
   *  schema, which the next write of the row puts back (raw-record.ts). */
  private readonly base = new Map<string, StoredRow>();
  /** Rows a conflicting write excluded: this store refuses to write them until it is reopened. */
  private readonly quarantined = new Set<string>();
  /** The archive flag, archive on merge, completion actions and the transcript compressor (hearsay-tools/squawk#4041). */
  readonly archive: RunArchiveTopic;
  readonly codes: RunCodesTopic;
  /** The pinned and read flags (hearsay-tools/squawk#4041). */
  readonly readFlags: RunReadFlagsTopic;
  /** What the transcript says about a run (hearsay-tools/squawk#4036). */
  readonly transcriptFacts: RunTranscriptFacts;
  /** Whether a run may go, and its deletion; the count-based archive (hearsay-tools/squawk#4037). */
  readonly retention: RunRetentionTopic;
  /** The saved snapshot of a task's own result (E2, hearsay-tools/squawk#4628). */
  readonly taskResults: TaskResultsTopic;
  /** Core task execution, process and scope records (E4 S2, hearsay-tools/squawk#4762). */
  readonly taskExecutions: TaskExecutionsTopic;
  /** The event log and reference markers (hearsay-tools/squawk#4040). */
  readonly eventLog: RunEventLogTopic;
  /** The scrub of events and free text (hearsay-tools/squawk#4040). */
  readonly redaction: RunRedaction;
  /** Claims, ownership, sources and fallback (hearsay-tools/squawk#4042). */
  readonly claims: RunClaimsTopic;
  /** The holds that keep a run loaded (hearsay-tools/squawk#4042). */
  readonly runPins: RunPinsTopic;
  /** Flush, persist, the fence, conflicts and the save debounce (hearsay-tools/squawk#4043). */
  readonly persistence: RunPersistenceTopic;
  /** The held set's cold reads, holds and eviction (hearsay-tools/squawk#4044). */
  private readonly rows: RunColdReadsTopic;
  /** The list and find queries (hearsay-tools/squawk#4044). */
  readonly queries: RunQueriesTopic;
  /** The repository this project is, and the repair of the runs it rescopes (hearsay-tools/squawk#4044). */
  readonly repoScope: RunRepoScopeTopic;
  /** The family conversation ledgers, read by message and request ID (hearsay-tools/squawk#4192). */
  readonly conversations: ConversationLedger = new StoredConversationLedger((id) => this.getRun(id), () => this.db?.archive);
  private readonly liveItems = new LiveItemSnapshots();

  /** Capture both sources on the same synchronous sequence boundary before history IO. */
  liveReadSnapshot(runId: string) {
    return { events: this.liveItems.read(runId), throughSeq: this.seqs.get(runId) ?? Infinity };
  }

  private constructor(private readonly dataDir: string, persist?: RunStorePersistence, private readonly registrations: RunStoreRegistrations = {}) {
    this.listenerHandles = attachRunLifecycleListeners(this.published, registrations.listeners);
    this.rows = new RunColdReadsTopic({
      db: () => this.db, keepLive: () => this.keepLive, referenceScope: () => this.repoScope.referenceScope, held: this.held, pins: this.pins,
      committing: this.committing, dirty: this.dirty, deleted: this.deleted, quarantined: this.quarantined, claimed: this.claimed,
      pendingClaims: this.pendingClaims, base: this.base, claims: () => this.claims, persistence: () => this.persistence, decodeRunRow,
    });
    this.codes = new RunCodesTopic(dataDir, () => this.db, this.held, this.rows);
    this.redaction = new RunRedaction();
    this.claims = new RunClaimsTopic(dataDir, {
      db: () => this.db, owner: () => this.owner, keepLive: () => this.keepLive, held: this.held, base: this.base, dirty: this.dirty,
      deleted: this.deleted, quarantined: this.quarantined, unreadable: this.rows.unreadable, claimed: this.claimed, pendingClaims: this.pendingClaims,
      exitEvents: this.exitEvents, coldReads: this.rows.coldReads, decodeRunRow, anchoredFamilies: () => this.rows.anchoredFamilies(), scheduleSave: () => this.persistence.scheduleSave(),
    });
    this.runPins = new RunPinsTopic({ pins: this.pins, published: this.published, record: (id) => this.rows.record(id), peek: (id) => this.rows.peek(id), sweepIfSettled: (ids) => this.persistence.sweepIfSettled(ids) });
    this.transcriptFacts = new RunTranscriptFacts(dataDir, {
      isFallbackRun: (id) => this.claims.isFallbackRun(id),
      sourceDataDir: (id) => this.claims.sourceDataDir(id),
      isOpen: () => this.db !== null,
      held: this.held,
      listFamilyRunIds: (rootId) => this.queries.listFamilyRunIds(rootId),
      listFamiliesRunIds: (rootIds) => this.queries.listFamiliesRunIds(rootIds),
      listConversationRootIds: () => this.queries.listConversationRootIds(),
      listRunIds: () => this.queries.listRunIds(),
    });
    this.taskResults = new TaskResultsTopic(dataDir, {
      peek: (id) => this.rows.peek(id), hasRun: (id) => this.rows.hasRun(id),
      writeDir: (id) => this.claims.writeDir(id), sourceDataDir: (id) => this.claims.sourceDataDir(id),
      redactTaskResult: (result) => this.redaction.redact({ type: 'task-result', seq: 0, ts: result.observedAt, result }).result,
      redactText: (text) => this.redaction.redactText(text),
      commitIndex: (input, source) => this.persistence.commitIndex(input, source),
    });
    this.taskExecutions = new TaskExecutionsTopic(dataDir, {
      peek: (id) => this.rows.peek(id), getRun: (id) => this.getRun(id), writeDir: (id) => this.claims.writeDir(id),
      sourceDataDir: (id) => this.claims.sourceDataDir(id), commitIndex: (input) => this.persistence.commitIndex(input),
      publishExecutionEnded: (id, opts) => this.publishExecutionEnded(id, opts),
      taskResults: this.taskResults,
    });
    this.eventLog = new RunEventLogTopic(dataDir, {
      seqs: this.seqs, published: this.published, liveItems: this.liveItems, transcriptFacts: this.transcriptFacts, redaction: this.redaction, transcriptEvents: this.registrations.transcriptEvents,
      record: (id) => this.rows.record(id), missingRunError: (runId) => this.claims.missingRunError(runId), sourceDataDir: (id) => this.claims.sourceDataDir(id),
      touch: (run, before) => this.persistence.touch(run, before), change: (id, apply) => this.change(id, apply), repoHandle: () => this.repoScope.repoHandle, referenceScope: () => this.repoScope.referenceScope,
      maybeEnqueueHistoryCompress: (run) => this.archive.maybeEnqueueHistoryCompress(run),
    });
    this.retention = new RunRetentionTopic(dataDir, {
      db: () => this.db, held: this.held, deleted: this.deleted, quarantined: this.quarantined,
      historyOwed: this.historyOwed, seqs: this.seqs, published: this.published, transcriptFacts: this.transcriptFacts,
      peek: (id) => this.rows.peek(id), hasRun: (id) => this.rows.hasRun(id), record: (id) => this.rows.record(id),
      listWorkersOf: (parentId) => this.queries.listWorkersOf(parentId), isFallbackRun: (id) => this.claims.isFallbackRun(id),
      hasFallbackRun: (id) => this.claims.hasFallbackRun(id), listOrder: (run) => this.queries.listOrder(run),
      claimFamilies: (families) => this.claims.claimFamilies(families), markDeleted: (id, family) => this.persistence.markDeleted(id, family),
      scheduleSave: () => this.persistence.scheduleSave(), commitIndex: (input) => this.persistence.commitIndex(input),
      commitDelegation: (patches) => this.commitDelegation(patches), applyArchived: (run, archived) => this.archive.applyArchived(run, archived),
      workerDeletionEvidence: (id) => this.taskExecutions.workerDeletionEvidence(id),
      taskResults: this.taskResults,
      readTaskExecution: (id) => this.taskExecutions.readTaskExecution(id),
      readTaskExecutionState: (id) => this.taskExecutions.readTaskExecutionState(id),
      readTaskProcesses: (id, generation) => this.taskExecutions.readTaskProcesses(id, generation),
      isTornStartProcesses: (id, executionGeneration) => this.taskExecutions.isTornStartProcesses(id, executionGeneration),
      taskScopeEmpty: (id) => this.taskExecutions.scopes.empty(id),
      taskScopeContained: () => this.taskExecutions.scopes.describe().guarantee === 'contained',
      identityPath: (id) => this.taskExecutions.identityPath(id),
      processesPath: (id) => this.taskExecutions.processesPath(id), scopePath: (id) => this.taskExecutions.scopePath(id),
      executionPath: (id) => this.taskExecutions.executionPath(id), sourceDataDir: (id) => this.claims.sourceDataDir(id),
    });
    this.archive = new RunArchiveTopic(dataDir, {
      db: () => this.db, held: this.held, deleted: this.deleted, quarantined: this.quarantined, pins: this.pins,
      claimed: this.claimed, base: this.base, owner: () => this.owner, transcriptFacts: this.transcriptFacts,
      decodeRunRow, sortNewestFirst, peek: (id) => this.rows.peek(id), record: (id) => this.rows.record(id),
      listWorkersOf: (parentId) => this.queries.listWorkersOf(parentId), familyOf: (id) => this.persistence.familyOf(id),
      claimFamilies: (families, opts) => this.claims.claimFamilies(families, opts), writeRefusal: (id) => this.claims.writeRefusal(id),
      assertWritable: (staged) => this.persistence.assertWritable(staged), decodeCold: (row) => this.rows.decodeCold(row),
      listOrder: (run) => this.queries.listOrder(run), commitIndex: (input, source, write) => this.persistence.commitIndex(input, source, write),
      touch: (run, before, exit) => this.persistence.touch(run, before, exit),
      readTaskExecution: (id) => this.taskExecutions.readTaskExecution(id),
    });
    this.readFlags = new RunReadFlagsTopic({
      db: () => this.db, held: this.held, deleted: this.deleted, record: (id) => this.rows.record(id),
      claimFamilies: (families) => this.claims.claimFamilies(families), touch: (run, before) => this.persistence.touch(run, before),
      change: (id, apply) => this.change(id, apply),
    });
    this.persistence = new RunPersistenceTopic(dataDir, persist, {
      latestStagePr: this.stagePrs.latest,
      db: () => this.db, owner: () => this.owner, openFailure: () => this.openFailure, repoHandle: () => this.repoScope.repoHandle, referenceScope: () => this.repoScope.referenceScope,
      keepLive: () => this.keepLive,
      held: this.held, committing: this.committing, dirty: this.dirty, deleted: this.deleted, historyOwed: this.historyOwed,
      quarantined: this.quarantined, claimed: this.claimed, pendingClaims: this.pendingClaims, base: this.base, coldBase: this.rows.coldBase,
      coldReads: this.rows.coldReads, liveItems: this.liveItems, published: this.published, archive: this.archive, claims: this.claims,
      retention: this.retention, decodeRunRow, peek: (id) => this.rows.peek(id), isAnchor: (id, run) => this.rows.isAnchor(id, run),
      evictSettled: () => this.rows.evictSettled(),
    });
    this.queries = new RunQueriesTopic({ dataDir, db: () => this.db, referenceScope: () => this.repoScope.referenceScope, held: this.held, pins: this.pins, deleted: this.deleted, unreadable: this.rows.unreadable,
      base: this.base, coldReads: this.rows.coldReads, rows: this.rows, getRun: (id) => this.getRun(id) });
    this.repoScope = new RunRepoScopeTopic({ dataDir, db: () => this.db, held: this.held, dirty: this.dirty, deleted: this.deleted, claims: this.claims, persistence: this.persistence, rows: this.rows, published: this.published });
  }
  /**
   * Open the project's run store. See `reconcileLoadedRun` for what `keepLive` (#367) decides
   * about live-looking rows.
   *
   * Reads `runs.db` once its import is complete. Before that, `runs.json` is imported into it in
   * one transaction (`importLegacyIndex`) and left exactly as it was, for older cezars to read.
   * Either way only the held set is decoded: the live rows (by the indexed `live` column), the
   * few finished rows a normalization still repairs, and the delegation families of the live
   * ones.
   *
   * A store that cannot be opened is never an empty one (#779, plan step 4): `open` throws a
   * `RunStoreOpenError` naming the cause, and nothing is reset, restored or deleted. `retryBusy`
   * waits out a busy database (and a cockpit that may still be importing) with growing pauses,
   * about 3.5 s in all, before it gives up. Open is synchronous, so the wait blocks this thread:
   * only a boot passes it, while nothing else runs yet. Without it a busy database fails after
   * one busy timeout.
   *
   * `listeners`, `transcriptEvents` and `newTaskOptions` replace the process-wide registrations for
   * this store; an empty list attaches or accepts none.
   */
  static open(dataDir: string, opts?: { keepLive?: boolean | undefined; retryBusy?: boolean; maintenance?: boolean; persist?: RunStorePersistence } & RunStoreRegistrations): RunStore {
    const path = join(dataDir, RUNS_DB_FILE);
    const delays = opts?.retryBusy ? OPEN_RETRY_DELAYS_MS : [];
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        return RunStore.openOnce(dataDir, path, opts?.keepLive === true, opts?.maintenance === true, opts?.persist, opts);
      } catch (error) {
        const transient = error instanceof RunDatabaseBusyError || (error instanceof LegacyWriterError && error.reason === 'cockpit');
        if (!transient || attempt >= delays.length) {
          throw toRunStoreOpenError(error, path, attempt > 0 ? { waitedMs: Date.now() - started } : {});
        }
        sleepSync(delays[attempt]!);
      }
    }
  }
  private static openOnce(dataDir: string, path: string, keepLive: boolean, maintenance: boolean, persist?: RunStorePersistence, registrations?: RunStoreRegistrations): RunStore {
    assertProjectAdmitted(dataDir);
    mkdirSync(join(dataDir, 'runs'), { recursive: true });
    const store = new RunStore(dataDir, persist, registrations);
    store.keepLive = keepLive;
    const db = RunDatabase.open(path);
    try {
      if (db.getMeta(RUNS_IMPORT_COMPLETE_KEY) === undefined) importLegacyIndex(db, dataDir, parseRunRecords);
      store.db = db;
      store.owner = openClaimSession();
      if (!maintenance) {
        store.claims.loadHeldRows();
        store.transcriptFacts.warmTranscriptFacts();
        store.exitEvents.writeLoaded();
      }
    } catch (error) {
      if (store.owner) {
        try { db.releaseClaims(store.owner.session); } catch { /* the session closes below: its claims are provably dead */ }
        closeClaimSession(store.owner.session);
      }
      store.owner = undefined;
      store.db = null;
      store.held.clear();
      store.dirty.clear();
      store.claimed.clear();
      store.base.clear();
      db.close();
      throw error;
    }
    return store;
  }

  /**
   * The store `serve` keeps for its boot project when `open` failed: no database, nothing held,
   * and every attempt to create or save a run refused with `failure`. The cockpit answers every
   * route of that project with `failure`'s message, and boot skips everything that would read
   * its empty run list as "no runs" (orphan pruning, retention, recovery, scratch sweeps). The
   * way out is a restart once the cause is gone.
   */
  static unavailable(dataDir: string, failure: RunStoreOpenError): RunStore {
    const store = new RunStore(dataDir);
    store.openFailure = failure;
    return store;
  }

  /** Why this store has no database, when it is `RunStore.unavailable`'s: its runs are unknown,
   *  not absent. */
  get unavailable(): RunStoreOpenError | undefined { return this.openFailure; }

  /** True from `close()` on: the store was disposed (project removal or shutdown). */
  get isClosed(): boolean { return this.closed; }
  private closed = false;

  /**
   * The run, or undefined. A held run is the held object (writes install into it). Any other run
   * is a fresh copy of its row each call, normalized like a loaded record — frozen under vitest —
   * so changing it means a store method, never an assignment.
   */
  getRun(id: string): RunRecord | undefined {
    const held = this.held.get(id);
    if (held) return held;
    const cached = this.deleted.has(id) || !this.db ? undefined : this.rows.coldReads.at(id, this.db.revisionOf(id));
    if (cached) return cached;
    const run = this.rows.loadCold(id);
    return run && this.rows.coldReads.keep(this.rows.answerCold(run, true), this.rows.coldBase.get(id), this.held.has(id));
  }

  /** Whether the run's row is in `runs.db` but its record could not be read here: what tells a
   *  run that cannot open from one that does not exist. Known once something tried to read it. */
  isUnreadable(id: string): boolean {
    return this.rows.unreadable.has(id) && !this.held.has(id) && !this.deleted.has(id);
  }

  /** Strict read port: unlike a page query this cannot omit cold or invalid rows. */
  readonly maintenance = {
    begin: () => beginRegisteredArrival(this),
    confirm: (id: string) => confirmArrival(this, id),
    admissionOrder: (id: string) => this.persistence.admissionOrder(id),
    bindAdmission: (admission: RunAdmissionCommit) => this.persistence.bindAdmission(admission),
    discardAdmission: (admission: RunAdmissionCommit) => this.persistence.discardAdmission(admission),
    records: () => {
      if (!this.db || this.dirty.size || this.deleted.size || this.quarantined.size || this.rows.unreadable.size) {
        throw new Error('Unknown or uncommitted maintenance inventory');
      }
      return this.db.listAll().map(row => {
        const run = decodeRunRow(row.data)?.run;
        if (!run || run.id !== row.id || run.status !== row.status || run.delegation?.role === 'invalid' || isLiveRecord(run) !== row.live) {
          throw new Error('Unreadable maintenance record');
        }
        const admission = this.persistence.admissionOrder(row.id);
        return { id: row.id, project: this.dataDir, revision: row.revision, live: row.live, ...(admission ? { admission } : {}) };
      });
    },
    leftQueue: (id: string) => {
      if (!this.db || this.dirty.has(id) || this.quarantined.has(id)) return false;
      const row = this.db.get(id);
      return !row || row.status !== 'queued';
    },
  };

  createRun(input: Pick<RunRecord, 'allowWorkers' | 'allowMessaging' | 'wakeLimit'> & {
    title: string;
    systemPrompt?: string | undefined;
    workflowDef?: z.infer<typeof workflowDefSchema>;
    workflow: string;
    task: string;
    model?: string | undefined;
    /** Reasoning-effort pin (#45). Absent = harness default. */
    effort?: string | undefined;
    runner?: string | undefined;
    /** Composer's per-task agent account (spec 2026-07-29-agent-profiles). */
    agentProfile?: string | undefined;
    autonomous?: boolean | undefined;
    archiveWhenDone?: boolean | undefined;
    autoMergePr?: boolean | undefined;
    pluginOptions?: Record<string, boolean> | undefined;
    /** Ignored by `createOwnedRun`: a worker takes its supervisor's (ADR 0090). */
    executionPolicy?: RunRecord['executionPolicy'];
    worktree?: false | undefined;
    workspace?: TaskWorkspace | undefined;
    groupId?: string;
    variant?: string;
    clientRequestId?: string | undefined;
    clientRequestHash?: string | undefined;
    /** Automation provenance, committed with the row that creates the run (hearsay-tools/cezarion#1465):
     *  a crash before a later write must still let reconciliation find the receipt's task. */
    automation?: RunRecord['automation'];
    automationTrigger?: RunRecord['automationTrigger'];
    /** Provenance when launched by an operator-approved `start_task` supervisor card. */
    proposedByRunId?: string | undefined;
    titleSummary?: string | undefined;
    titleOrigin?: RunRecord['titleOrigin'];
    steps: Array<Pick<StepState, 'id' | 'name' | 'kind' | 'pluginKind' | 'skillPath'>>;
  }, bindAdmission?: (id: string) => RunAdmissionCommit): RunRecord {
    if (this.openFailure) throw this.openFailure;
    const run = this.buildRun(input, randomUUID());
    // Bind before taking a family claim or reserving a permanent code. Neither a
    // failed bind nor a failed reservation may expose a partially accepted task.
    const admission = bindAdmission?.(run.id);
    try {
      if (this.db) {
        if (!this.claims.claimFamilies([run.id]).has(run.id)) throw new RunWriteRefusedError(run.id, 'foreign');
        assertProjectWritable(this.dataDir);
        run.squawkCode = this.db.reserveRootCode(run.id);
      }
    } catch (error) {
      if (admission) this.persistence.discardAdmission(admission);
      this.releaseUnpublishedClaim(run.id);
      throw error;
    }
    this.held.set(run.id, run);
    this.retention.pruneOldRuns();
    this.persistence.touch(run, undefined);
    return run;
  }

  // Unlike the general sweep, this can release just the new family even when
  // unrelated dirty rows still need their claims. Never mask the creation error.
  private releaseUnpublishedClaim(id: string): void {
    this.pendingClaims.delete(id);
    if (!this.db || !this.owner || !this.claimed.has(id)) return;
    try {
      this.db.releaseClaims(this.owner.session, [id]);
      this.claimed.delete(id);
    } catch { /* The scheduled claim sweep retries; close releases the session. */ }
  }

  /** Build without publishing: owned creation must commit its receipt and run together. */
  private buildRun(input: Parameters<RunStore['createRun']>[0], id: string): RunRecord {
    const pluginOptions = initialRunOptions(input.pluginOptions, this.registrations.newTaskOptions);
    const run: RunRecord = {
      id,
      // Scrubbed on the way in, exactly as `updateRun` scrubs it on the way
      // through (#456 review) — a token pasted into the prompt otherwise sat
      // verbatim in `runs.json` from creation. `task` is deliberately NOT
      // scrubbed: it is the user's own prompt and is replayed into `{{task}}`
      // when a queued run is revived after a restart (#367), so redacting it
      // would corrupt the revived run.
      title: this.redaction.redactText(input.title),
      ...(input.titleSummary !== undefined ? { titleSummary: this.redaction.redactText(input.titleSummary) } : {}),
      ...(input.titleOrigin !== undefined ? { titleOrigin: input.titleOrigin } : {}),
      workflow: input.workflow,
      task: input.task,
      model: input.model,
      systemPrompt: input.systemPrompt,
      workflowDef: input.workflowDef === undefined ? undefined : workflowDefSchema.parse(input.workflowDef),
      effort: input.effort,
      runner: input.runner,
      agentProfile: input.agentProfile,
      autonomous: input.autonomous,
      archiveWhenDone: input.archiveWhenDone,
      autoMergePr: input.autoMergePr, allowWorkers: input.allowWorkers, allowMessaging: input.allowMessaging,
      ...(input.wakeLimit === undefined ? {} : { wakeLimit: input.wakeLimit }),
      ...(pluginOptions ? { pluginOptions } : {}),
      ...(input.executionPolicy ? { executionPolicy: executionPolicySchema.parse(structuredClone(input.executionPolicy)) } : {}),
      worktree: input.worktree,
      workspace: input.workspace ?? this.defaultWorkspace(input.worktree, id),
      groupId: input.groupId,
      variant: input.variant,
      ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId, clientRequestHash: input.clientRequestHash }),
      ...(input.automation ? { automation: input.automation } : {}),
      ...(input.automationTrigger ? { automationTrigger: input.automationTrigger } : {}),
      ...(input.proposedByRunId !== undefined ? { proposedByRunId: input.proposedByRunId } : {}),
      status: 'queued',
      createdAt: new Date().toISOString(),
      tokensUsed: 0,
      archived: false,
      steps: input.steps.map((s) => ({
        ...s,
        status: 'pending',
        iterations: 0,
        tokensUsed: 0,
      })),
    };
    // A prompt that pastes a PR or issue URL is already about that item — seed
    // both referenced tiers so queued runs can expose the reference before the
    // first agent event (#407, #554).
    trackReferencedPrs(run, input.task, this.repoScope.referenceScope);
    trackReferencedIssues(run, input.task, this.repoScope.referenceScope);
    return run;
  }

  private defaultWorkspace(worktree: false | undefined, id: string): TaskWorkspace {
    if (worktree === false) return { kind: 'project' };
    return {
      kind: 'owned',
      resourceId: randomUUID(),
      path: this.plannedWorktreePath(id),
      branch: `cez/${id.slice(0, 8)}`,
    };
  }

  private plannedWorktreePath(id: string): string {
    let base = this.dataDir;
    try {
      base = realpathSync(this.dataDir);
    } catch {
      const parent = dirname(this.dataDir);
      if (basename(parent) === '.ai' && (basename(this.dataDir) === 'cezar' || basename(this.dataDir) === 'squawk')) {
        try { base = join(realpathSync(dirname(parent)), '.ai', basename(this.dataDir)); } catch { /* keep dataDir */ }
      }
    }
    return join(base, 'worktrees', id);
  }

  /** Accept the family ledger and its recipient queue in a single durable index replacement. A new
   *  message (`message`, or the delivered input) whose ID is in use writes nothing; `recipientDelegation`
   *  makes a peer recipient with no delegation record a root task in the same write. */
  commitConversation(rootId: string, conversation: ConversationState, delivery?: { recipientRunId: string; input: AgentInput; recipientDelegation?: DelegationState },
    message?: ConversationIdentity): void {
    const root = this.rows.peek(rootId);
    if (!isFamilyRecord(root)) throw new Error('missing conversation root');
    assertConversationIdFree(root, message ?? delivery?.input, this.conversations, id => this.rows.peek(id), (runId, id) => this.eventLog.hasProjection(runId, id));
    const staged = new Map<string, RunRecord>();
    const compacted = this.compactLedger(rootId, conversation);
    stageConversation(staged, root, compacted.state, delivery, id => this.rows.peek(id), text => this.redaction.redactText(text));
    this.persistence.commitIndex(staged, undefined, compacted.archive ? { archive: compacted.archive } : {});
  }

  /** Move root `rootId`'s settled ledger entries to the archive now, when any are eligible, so a row
   *  full of settled history compacts before a capacity check reads it. A root this store may not
   *  write stays as it is. */
  compactConversation(rootId: string): void {
    const root = this.rows.peek(rootId);
    const state = conversationOf(root);
    if (!root || !state) return;
    const compacted = this.compactLedger(rootId, state);
    if (!compacted.archive) return;
    const staged = new Map<string, RunRecord>();
    stageConversation(staged, root, compacted.state, undefined, id => this.rows.peek(id), text => this.redaction.redactText(text));
    try { this.persistence.commitIndex(staged, undefined, { archive: compacted.archive }); }
    catch (error) { if (!(error instanceof RunWriteRefusedError)) throw error; }
  }

  /** The settled entries a ledger commit moves to `conversation_archive` in its own transaction
   *  (`compactConversation`, hearsay-tools/squawk#4192), their text scrubbed as the row's is. */
  private compactLedger(rootId: string, state: ConversationState): ReturnType<typeof compactConversation> {
    const archive = this.db?.archive;
    if (!archive) return { state };
    const compacted = compactConversation(rootId, state, { now: Date.now(), peek: id => this.rows.peek(id),
      hasProjection: (runId, id) => this.eventLog.hasProjection(runId, id), archivedMessage: (root, id) => archive.find(root, id)?.message,
      routedAskOpen: (workerId, messageId) => this.transcriptFacts.transcriptFacts(workerId).pendingAsk?.routedMessageId === messageId });
    return compacted.archive ? { state: compacted.state, archive: { ...compacted.archive, entries: compacted.archive.entries.map(entry =>
      ({ ...entry, message: { ...entry.message, text: this.redaction.redactText(entry.message.text) } })) } } : compacted;
  }

  /** Crash recovery (#505): input a harness accepted but was never seen reading goes
   * back to the queue. Returns the requeued IDs. */
  requeueAwaitingReadInputs(id: string): string[] {
    const ids = (this.rows.peek(id)?.agentInputs ?? []).filter(input => input.awaitingRead && input.deliveredAt && !input.consumedAt).map(input => input.id);
    if (ids.length) this.commitOutcome(id, { kind: 'requeued', inputIds: ids });
    return ids;
  }

  /** Delivered, but the harness never confirmed reading it (#505): stop awaiting a read. */
  commitAgentInputsUnconfirmed(id: string, ids: readonly string[]): void {
    const run = this.rows.peek(id);
    if (!run?.agentInputs || !ids.length) return;
    this.commitAgentInputs(id, run.agentInputs.map(input => {
      if (!ids.includes(input.id) || !input.awaitingRead) return input;
      const { awaitingRead: _awaiting, ...unconfirmed } = input;
      return unconfirmed;
    }));
  }

  /** Observable atomic input checkpoint for the queue itself: enqueue, retire, reorder. Delivery
   *  and reads are outcomes (`commitOutcome`). */
  commitAgentInputs(id: string, inputs: readonly AgentInput[]): void {
    const run = this.rows.peek(id);
    if (!run) throw new Error('missing agent input target');
    const agentInputs = inputs.map(input => agentInputSchema.parse(input));
    // Receipts are outcomes (hearsay-tools/cezarion#1805): only `commitOutcome` writes them.
    const stored = new Map((run.agentInputs ?? []).map(input => [input.id, input]));
    if (agentInputs.some(input => input.deliveredAt !== stored.get(input.id)?.deliveredAt || input.consumedAt !== stored.get(input.id)?.consumedAt)) {
      throw new Error('agent input receipts change only through commitOutcome');
    }
    const now = new Date().toISOString();
    for (const input of run.agentInputs ?? []) {
      const claim = input.inboxClaim;
      if (!claim || claim.acknowledgedAt || claim.expiresAt <= now) continue;
      const matching = agentInputs.filter(next => next.id === input.id);
      if (matching.length !== 1 || !isDeepStrictEqual(matching[0]!.inboxClaim, claim)) {
        throw new Error('live inbox receipt changed');
      }
    }
    this.persistence.commitIndex(new Map([[id, { ...run, agentInputs }]]));
  }

  /** Reserve only unread conversation inputs in one durable index replacement. */
  claimInboxInputs(runId: string, ids: readonly string[], claim: InboxClaim): void {
    const run = this.rows.peek(runId);
    if (!run) throw new Error('missing inbox recipient');
    const selected = z.array(z.uuid()).min(1).max(32).refine(values => new Set(values).size === values.length).parse(ids);
    const receipt = inboxClaimSchema.parse({ ...claim, memberIds: selected });
    if (receipt.acknowledgedAt || receipt.expiresAt <= new Date().toISOString()) throw new Error('inbox claim is not live');
    const inputs = run.agentInputs ?? [];
    if (inputs.some(input => input.inboxClaim?.receiptId === receipt.receiptId)) throw new Error('inbox receipt already exists');
    for (const id of selected) {
      const matching = inputs.filter(input => input.id === id);
      if (matching.length !== 1 || matching[0]?.source !== 'agent' || !matching[0].conversation ||
        matching[0].deliveredAt || (matching[0].inboxClaim && matching[0].inboxClaim.expiresAt > new Date().toISOString())) {
        throw new Error('inbox input is not available');
      }
    }
    const selectedIds = new Set(selected);
    this.persistence.commitIndex(new Map([[runId, { ...run, agentInputs: inputs.map(input => selectedIds.has(input.id)
      ? agentInputSchema.parse({ ...input, inboxClaim: receipt }) : input) }]]));
  }

  /** A receipt owns every matching input or none; exact ACK retries preserve the first timestamp. */
  ackInboxInputs(runId: string, receiptId: string, generation: string, at: string): 'acknowledged' | 'already-acknowledged' {
    const run = this.rows.peek(runId);
    if (!run) throw new Error('missing inbox recipient');
    inboxClaimSchema.shape.receiptId.parse(receiptId);
    inboxClaimSchema.shape.generation.parse(generation);
    inboxClaimSchema.shape.expiresAt.parse(at);
    const matching = (run.agentInputs ?? []).filter(input => input.inboxClaim?.receiptId === receiptId);
    const receipt = matching[0]?.inboxClaim;
    const memberIds = receipt?.memberIds;
    if (!memberIds || matching.length !== memberIds.length ||
      !memberIds.every(id => matching.some(input => input.id === id)) ||
      matching.some(input => !isDeepStrictEqual(input.inboxClaim, receipt)) ||
      matching.some(input => input.inboxClaim?.generation !== generation ||
      input.source !== 'agent' || !input.conversation)) throw new Error('inbox receipt changed');
    if (matching.every(input => input.inboxClaim?.acknowledgedAt && input.deliveredAt === input.inboxClaim.acknowledgedAt)) {
      return 'already-acknowledged';
    }
    if (matching.some(input => input.deliveredAt || input.inboxClaim?.acknowledgedAt || input.inboxClaim!.expiresAt <= at)) {
      throw new Error('inbox receipt expired or displaced');
    }
    this.commitOutcome(runId, { kind: 'inbox-acknowledged', receiptId, at });
    return 'acknowledged';
  }

  releaseInboxInputs(runId: string, receiptId: string, generation: string): 'released' {
    const run = this.rows.peek(runId);
    if (!run) throw new Error('missing inbox recipient');
    inboxClaimSchema.shape.receiptId.parse(receiptId);
    inboxClaimSchema.shape.generation.parse(generation);
    const matching = (run.agentInputs ?? []).filter(input => input.inboxClaim?.receiptId === receiptId);
    if (!matching.length || matching.some(input => input.inboxClaim?.generation !== generation ||
      input.inboxClaim?.acknowledgedAt || input.deliveredAt)) throw new Error('inbox receipt changed');
    this.persistence.commitIndex(new Map([[runId, { ...run, agentInputs: run.agentInputs!.map(input => {
      if (input.inboxClaim?.receiptId !== receiptId) return input;
      const { inboxClaim: _claim, ...unclaimed } = input;
      return agentInputSchema.parse(unclaimed);
    }) }]]));
    return 'released';
  }

  clearExpiredInboxClaims(runId: string, now: string): void {
    const run = this.rows.peek(runId);
    if (!run) throw new Error('missing inbox recipient');
    inboxClaimSchema.shape.expiresAt.parse(now);
    if (!run.agentInputs?.some(input => input.inboxClaim && !input.inboxClaim.acknowledgedAt && input.inboxClaim.expiresAt <= now)) return;
    this.persistence.commitIndex(new Map([[runId, { ...run, agentInputs: run.agentInputs.map(input => {
      if (!input.inboxClaim || input.inboxClaim.acknowledgedAt || input.inboxClaim.expiresAt > now) return input;
      const { inboxClaim: _claim, ...unclaimed } = input;
      return agentInputSchema.parse(unclaimed);
    }) }]]));
  }

  /**
   * A wait and its wake input share one atomic index replacement (spec 2026-10-17-unified-waits).
   * Upserts `wait` by id into `waits` and clears `lastWaitsError`; `input` is appended once (an
   * input whose id is already queued stays as it is). Only an open or resolved wait is committed
   * here: settling is an outcome (`commitOutcome`). A new open wait
   * past `WAIT_LIMIT` open ones is refused, so the list stays bounded whatever the caller checked.
   */
  commitWait(id: string, wait: Wait, input?: AgentInput, registration?: WaitRegistrationReceipt): void {
    const run = this.rows.peek(id);
    if (!run) throw new Error('missing wait target');
    this.persistence.commitIndex(new Map([[id, registeredWaitRecord(run, wait, input, registration)]]));
  }

  /** Record a deduplicated registration without mutating its wait. */
  commitWaitRegistration(id: string, receipt: WaitRegistrationReceipt): void {
    const run = this.rows.peek(id);
    if (!run) throw new Error('missing wait target');
    this.persistence.commitIndex(new Map([[id, registeredReceiptRecord(run, receipt)]]));
  }

  /** A usage-limit appointment withdrawn, committed at once instead of on the debounced save
   *  (hearsay-tools/cezarion#1236): a crash right after the withdrawal must not find it on disk,
   *  or recovery re-arms work the user cancelled. A run held for its resume settles `failed` by
   *  the `withdraw-hold` exit; any other run only loses its resume fields. */
  commitAutoResumeWithdrawal(id: string): void {
    const run = this.rows.peek(id);
    if (!run || (run.autoResumeAt === undefined && run.autoResumeAttempts === undefined)) return;
    if (isUsageLimitHold(run)) this.move(id, 'withdraw-hold');
    else this.persistence.commitIndex(new Map([[id, { ...run, autoResumeAt: undefined, autoResumeAttempts: undefined, autoResumeReason: undefined }]]));
  }

  /** A human message beside a run's waits (hearsay-tools/cezarion#1235): accepted durably, and
   *  every wait stays. A lifecycle opening becomes
   *  the human's and keeps its wake text, so the message opens the continuation (and answers a
   *  pending question) and the owed results still reach the agent. */
  commitHumanMessageBesideWaits(id: string, acceptedHumanMessage: QueuedMessage): void {
    const run = this.rows.peek(id);
    if (!run) throw new Error('missing queued message target');
    this.persistence.commitIndex(new Map([[id, { ...run, queuedMessages: [...(run.queuedMessages ?? []), queuedMessageSchema.parse(acceptedHumanMessage)],
      ...(run.continuationMessage ? { continuationMessage: { ...run.continuationMessage, origin: 'human' as const } } : {}),
      ...(run.pendingFinish !== undefined ? { pendingFinish: undefined } : {}),
    }]]));
  }

  /**
   * The one write of a run outcome (hearsay-tools/cezarion#1805): an input or wait delivered, a wake
   * charged, a wait settled, a question answered, staged by `applyOutcomes` with what it depends on
   * (`deps`) and committed in one transaction, with every pending row. A crash keeps all of it or
   * none. Nothing changes: nothing is written. Needs no live session: it reads the stored record.
   *
   * A refused write throws with nothing changed. `bestEffort` is for a cleanup path, which must
   * never stop on it: it warns and applies the change in memory for the debounced save to retry.
   * A conversation request outcome is the other sanctioned write: `commitConversation`.
   */
  commitOutcome(id: string, outcomes: RunOutcome | readonly RunOutcome[], deps: OutcomeDependencies = {}, opts: { bestEffort?: boolean } = {}): OutcomeReceipt {
    const run = this.rows.peek(id);
    if (!run) return { committed: false, answered: [], settled: [] };
    const staged = applyOutcomes(run, Array.isArray(outcomes) ? outcomes : [outcomes as RunOutcome], deps);
    if (!staged.changed) return { committed: false, answered: [], settled: [] };
    try { this.persistence.commitIndex(new Map([[id, staged.next]]), undefined, { exits: new Map([[id, staged.exit]]) }); }
    catch (error) {
      if (!opts.bestEffort) throw error;
      console.warn(`[hsq] outcome checkpoint failed: ${error instanceof Error ? error.message : String(error)}`);
      const live = this.rows.record(id);
      if (!live) return { committed: false, answered: staged.answered, settled: staged.settled };
      const before = snapshotRun(live);
      replaceRecord(live, staged.next);
      this.persistence.touch(live, before, staged.exit);
      return { committed: false, answered: staged.answered, settled: staged.settled };
    }
    return {
      committed: true,
      answered: staged.answered,
      settled: staged.settled,
      ...(staged.clearedCards?.length ? { clearedCards: staged.clearedCards } : {}),
    };
  }

  /** An acknowledged inactive-root Finish must survive the async diff and restart. */
  commitRootFinishIntent(id: string): void {
    const run = this.rows.peek(id);
    if (run?.status !== 'waiting' || !isFamilyRecord(run)) throw new Error('root is not waiting');
    if (run.delegation.finishRequestedAt) return;
    this.commitDelegation([{ id, delegation: { ...run.delegation, finishRequestedAt: new Date().toISOString() } }]);
  }

  /** Persist all authority patches before exposing any of them to the engine or subscribers. */
  commitDelegation(patches: ReadonlyArray<{ id: string; delegation: DelegationState }>): void {
    if (patches.length === 0) return;
    const staged = new Map<string, RunRecord>();
    let destroyProgress = true;
    for (const patch of patches) {
      const run = this.rows.peek(patch.id);
      if (!run || staged.has(patch.id)) throw new Error('missing or duplicate delegation patch target');
      const delegation = delegationStateSchema.parse(patch.delegation);
      if (!isDestroyProgress(run.delegation, delegation)) destroyProgress = false;
      staged.set(patch.id, { ...run, delegation });
    }
    // In-process cause only: consumers can skip metadata replay when delegation
    // is disabled without dropping real status or termination-proof notifications.
    this.persistence.commitIndex(staged, destroyProgress ? 'delegation-destroy-progress' : 'delegation-checkpoint');
  }

  /** A pending destroy's automatic retry state, or its removal (hearsay-tools/cezarion#879). Kept on
   * the record beside the strict delegation, so an older Squawk strips it rather than quarantining the
   * worker. Destroy progress: nothing the family reconcile reads changes. */
  commitDestroyRetry(id: string, retry: WorkerDestroyRetry | undefined): void {
    const run = this.rows.peek(id);
    if (run?.delegation?.role !== 'worker' || !run.delegation.destroy) throw new Error('missing pending destroy');
    if (!retry && !run.destroyRetry) return;
    // An explicit `undefined`, not an omitted key: commitIndex assigns onto the live record.
    this.persistence.commitIndex(new Map([[id, { ...run, destroyRetry: retry ? workerDestroyRetrySchema.parse(retry) : undefined }]]), 'delegation-destroy-progress');
  }

  /** Accepted execution revision is public lifecycle identity, separate from process generations. */
  commitWorkerContinuation(id: string, exit: RunExitId, patch: Omit<RunPatch, 'delegation'> = {}, step?: Pick<StepState, 'id' | 'name' | 'kind' | 'synthetic' | 'continuesStepId'>,
    conversation?: { rootId: string; state: ConversationState; input: AgentInput }): void {
    const run = this.rows.peek(id);
    if (run?.delegation?.role !== 'worker') throw new Error('missing worker continuation target');
    const delegation = delegationStateSchema.parse({ ...run.delegation,
      executionRevision: (run.delegation.executionRevision ?? 0) + 1,
      executionStartSeq: this.transcriptFacts.transcriptFacts(id).lastSeq,
    });
    const staged = new Map<string, RunRecord>();
    this.exitEvents.started(id);
    const next: RunRecord = { ...run, ...applyExit(run, exit, this.redactPatch(patch) as RunPatch), delegation,
      ...(step ? { steps: [...run.steps, { ...step, status: 'pending' as const, iterations: 0, tokensUsed: 0 }] } : {}),
    };
    staged.set(id, next);
    if (Object.prototype.hasOwnProperty.call(patch, 'archived')) this.archive.syncTranscriptForm(id, next.archived);
    let compacted: ReturnType<typeof compactConversation> | undefined;
    if (conversation) {
      const root = this.rows.peek(conversation.rootId);
      if (!isFamilyRecord(root) || run.delegation.parentRunId !== root.id) throw new Error('missing conversation ownership');
      compacted = this.compactLedger(root.id, conversation.state);
      stageConversation(staged, root, compacted.state, { recipientRunId: id, input: conversation.input },
        runId => this.rows.peek(runId), text => this.redaction.redactText(text));
    }
    this.persistence.commitIndex(staged, undefined, { exits: new Map([[id, exit]]), ...(compacted?.archive ? { archive: compacted.archive } : {}) });
  }

  /** Create an owned worker run and its parent receipt; `createStoreOwnedRun` holds the checks. */
  createOwnedRun(
    input: Parameters<RunStore['createRun']>[0],
    parentId: string,
    requestId: string,
    worker: DelegationState,
    requestHash: string,
    spawnCapacityRefusal: SpawnCapacityRefusal,
    executionIdentity: unknown = { kind: 'internal' },
  ): RunRecord {
    return createStoreOwnedRun({
      peek: (id) => this.rows.peek(id),
      hasRun: (id) => this.rows.hasRun(id),
      held: this.held, deleted: this.deleted, db: this.db,
      buildRun: (ownedInput, id) => this.buildRun(ownedInput, id),
      writeWorkerIdentity: (id, identity) => this.taskExecutions.writeWorkerIdentity(id, identity),
      writeTaskExecution: (id, proof, fresh) => this.taskExecutions.writeTaskExecution(id, proof, fresh),
      commitIndex: (owned) => this.persistence.commitIndex(owned),
    }, input, parentId, requestId, worker, requestHash, spawnCapacityRefusal, executionIdentity);
  }

  /** Move run `id` by `exit` (ADR 0056): its status and `extras` in one write, checked against the
   *  record that write changes. A run this store cannot write is neither checked nor written. The
   *  exit decides how the write persists (`exitDurability`), never the extras. A guarded exit (one
   *  with a `guard` or a `settle`) commits at once, and writes nothing when its guard fails: undefined, or its
   *  `refused` error. `call` names the step the exit settles apart from the others, and the text
   *  of the lifecycle event it writes after the write (`exitEvent`). */
  move(id: string, exit: RunExitId, extras: RunPatch = {}, call: ExitCall = {}): RunRecord | undefined {
    const spec: RunExitSpec = RUN_EXITS[exit];
    const guarded = Boolean(spec.guard || spec.settle);
    const run = guarded ? this.rows.peek(id) : this.rows.record(id);
    if (!run || spec.guard?.(run) === false) {
      if (spec.refused) throw new Error(spec.refused);
      return undefined;
    }
    const event = this.exitEvents.owed(id, exit, run.status, call);
    // Redacted first: a step the exit settles takes the run's error.
    const redacted = this.redactPatch(extras) as RunPatch;
    let moved: RunRecord | undefined;
    if (!guarded) moved = this.writeRun(id, run, applyExit(run, exit, redacted, call), exitDurability(exit, run), exit);
    else {
      const input = { ...run, ...redacted };
      this.persistence.commitIndex(new Map([[id, { ...(spec.settle?.(input, { ...call, now: new Date().toISOString() }) ?? input), ...applyExit(run, exit, {}, call) }]]), undefined, { exits: new Map([[id, exit]]) });
      moved = this.rows.peek(id);
    }
    if (event) this.exitEvents.write(id, event);
    return moved;
  }

  /** A write that is not a run exit. It commits at once when it changes the report,
   *  the turn’s last output, a completion option or task access, else the next save writes it. A status in the patch, which only test
   *  fixtures still write, takes the exit's record rule (`doneCommits`). */
  updateRun(id: string, patch: RunPatch): RunRecord | undefined {
    const run = this.rows.record(id);
    if (!run) return undefined;
    const committed = (patch.status === 'done' && doneCommits(run)) ||
      patch.executionEnded !== undefined ||
      'workspace' in patch ||
      'workspaceRemoval' in patch ||
      'worktreeReclaimedAt' in patch ||
      'agentsLogin' in patch ||
      'cards' in patch ||
      'report' in patch ||
      'lastOutput' in patch ||
      [patch.archiveWhenDone, patch.autoMergePr, patch.allowWorkers, patch.allowMessaging, patch.wakeLimit].some(value => value !== undefined);
    return this.writeRun(id, run, patch, committed ? 'committed' : 'debounced');
  }

  /** One update of the held record `run`: committed at once, or written to the record for the next
   *  save. A debounced write is best-effort, so a locked database cannot stop cleanup. */
  private writeRun(id: string, run: RunRecord, patch: RecordPatch, durability: ExitDurability, exit?: RunExitId): RunRecord | undefined {
    const before = snapshotRun(run);
    const hooks = {
      redact: (text: string) => this.redaction.redactText(text),
      repoHandle: this.repoScope.repoHandle,
      referenceScope: this.repoScope.referenceScope,
      restore: () => restoreHistory(this.dataDir, id),
      archive: (record: RunRecord, archived: boolean) => this.archive.applyArchived(record, archived, before, exit),
      touch: (record: RunRecord) => this.persistence.touch(record, before, exit),
    };
    if (durability === 'committed') {
      const staged = stageDurableUpdate(run, patch, hooks, exit);
      this.persistence.commitIndex(new Map([[id, staged.run]]), undefined, { before: new Map([[id, before]]), exits: new Map([[id, staged.exit]]) });
      return this.rows.record(id);
    }
    stageDebouncedUpdate(run, patch, hooks);
    return run;
  }
  private redactPatch(patch: Partial<Omit<RunRecord, 'id' | 'steps'>>): Partial<Omit<RunRecord, 'id' | 'steps'>> {
    return redactPatch(patch, text => this.redaction.redactText(text));
  }

  /** Append a step to an existing run (used by "Continue" — spec 003). */
  addStep(runId: string, step: Pick<StepState, 'id' | 'name' | 'kind' | 'synthetic' | 'continuesStepId'>): void {
    const run = this.rows.record(runId);
    if (!run || run.steps.some((s) => s.id === step.id)) return;
    const before = snapshotRun(run);
    run.steps = [...run.steps, { ...step, status: 'pending', iterations: 0, tokensUsed: 0 }];
    this.persistence.touch(run, before);
  }
  updateStep(runId: string, stepId: string, patch: Partial<Omit<StepState, 'id'>>): void {
    const run = this.rows.record(runId);
    const step = run?.steps.find((s) => s.id === stepId);
    if (!run || !step) return;
    const before = snapshotRun(run), next = { ...step, ...stageStepUpdate(patch, text => this.redaction.redactText(text)) };
    // Replaced, never changed in place, so `before` keeps the steps as they were.
    run.steps = run.steps.map((candidate) => candidate === step ? next : candidate);
    Object.assign(run, stepTotals(run.steps));
    this.persistence.touch(run, before);
  }

  /** Publish `run.execution-ended` once on `store.lifecycle` (E3 S1). */
  publishExecutionEnded(runId: string, opts?: { generation?: string | undefined }): void {
    const run = this.rows.peek(runId);
    const status = run?.status;
    const revision = run?.delegation?.role === 'worker'
      ? run.delegation.executionRevision ?? 0
      : run?.executionRevision ?? 0;
    const settled = status === 'review' || status === 'done' || status === 'failed' || status === 'cancelled';
    this.published.publish('run.execution-ended', {
      runId,
      run: snapshotRun(run),
      revision,
      status,
      settled,
      ...(opts?.generation === undefined ? {} : { generation: opts.generation }),
    });
  }

  /** A debounced write of the held record `id`: `apply` changes it in place, then `touch` saves it. */
  private change(id: string, apply: (run: RunRecord) => void): RunRecord | undefined {
    const run = this.rows.record(id), before = snapshotRun(run);
    if (!run) return undefined;
    apply(run);
    this.persistence.touch(run, before);
    return run;
  }

  // ---- internals -----------------------------------------------------------

  private seqs = new Map<string, number>();

  /**
   * Write what is pending and release the database (store disposal, process shutdown).
   * Idempotent. A closed store keeps answering reads for what it holds — the final save evicts
   * nothing — but cannot read `runs.db` any more, so a run that had already left memory reads as
   * absent. It saves nothing more, and a durable commit on it throws.
   */
  close(): void {
    this.closed = true;
    this.liveItems.clear();
    // Demand-bound feeds stop before storage disappears during project removal/shutdown.
    this.published.publish('store.closed', {});
    for (const unsubscribe of this.listenerHandles.splice(0)) unsubscribe();
    this.archive.compressor.stop();
    this.transcriptFacts.stop();
    this.persistence.closeSave();
    this.claims.flushHealMeta();
    if (this.db && this.owner) {
      // Every claim goes with the store. Should the release fail, the claims stay until this
      // process exits; from then on they are provably dead and the next opener takes them.
      try { this.db.releaseClaims(this.owner.session); } catch { /* see above */ }
    }
    this.claimed.clear();
    this.pendingClaims.clear();
    if (this.owner) closeClaimSession(this.owner.session);
    this.db?.close();
    this.db = null;
  }
}

