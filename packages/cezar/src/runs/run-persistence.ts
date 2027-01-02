/**
 * How the store's writes reach `runs.db` (hearsay-tools/squawk#4043): the durable commit, the
 * debounced save and its timer, the fenced transaction, conflict handling and the pending
 * deletions. `RunStore` keeps one of these as `store.persistence`; `close` stays on the store.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assertProjectWritable, projectWriteRefused } from '../server/cockpit-ownership.ts';
import { storedRow, type ColdReadCache, type StoredRow } from './cold-reads.ts';
import type { ConversationArchiveWrite } from './conversation-archive.ts';
import { publishRunWrite, snapshotRun, type RunLifecycle } from './lifecycle.ts';
import type { LiveItemSnapshots } from './live-item-snapshots.ts';
import { reconcileLoadedRun } from './loaded-run-exits.ts';
import type { RunPersistence } from './ports.ts';
import { encodeRawRecord, type RawExtras } from './raw-record.ts';
import { stageChange, type StagePr } from './task-stage.ts';
import { stageCommit } from './record-write-rules.ts';
import type { RunArchiveTopic } from './run-archive.ts';
import { familyKey, type ClaimOwner } from './run-claims.ts';
import { RunWriteRefusedError, type RunClaimsTopic } from './run-claims-topic.ts';
import {
  RUNS_DB_FILE, RunConflictError,
  type RunConflictEvidence, type RunDatabase, type RunDatabaseChanges, type RunDatabaseCommit, type RunFenceClaim, type RunRowInput, type RunWriteFence,
} from './run-database.ts';
import type { RunExitId } from './run-exits.ts';
import { isOriginatingIssueCurrent, isPrReferenceCurrent, rescopeRun } from './run-references.ts';
import type { RunRetentionTopic } from './run-retention.ts';
import { encodeRunRow } from './run-row.ts';
import { encodeStoredRunRecord } from './task-wait-codec.ts';
import type { RunStoreOpenError } from './store-open-error.ts';
import type { DecodedRun, RepoHandle, RunRecord } from './store.ts';

/** Per-store persistence adapter; the second argument is the normal fenced transaction. */
export type RunStorePersistence = (changes: RunDatabaseChanges, transaction: RunDatabase['transaction']) => RunDatabaseCommit;

/** Why a `run` event fired, when a delegation checkpoint caused it or nothing durable changed
 *  (`republish`) (in-process only). */
export type CommitSource = 'delegation-checkpoint' | 'delegation-destroy-progress' | 'live-release';

export type RunAdmissionOrder = { acceptance: string; sequence: number; boundary?: string; priorLive: boolean; rowRevision: number };
export type RunAdmissionCommit = { id: string; acceptance: string; expectedAcceptance?: string; boundary?: string; priorLive: boolean };
const ADMISSION_SEQUENCE_KEY = 'maintenance-admission-sequence';
const admissionKey = (id: string) => `maintenance-admission:${id}`;

function readAdmission(db: RunDatabase, id: string): RunAdmissionOrder | undefined {
  const raw = db.getMeta(admissionKey(id));
  if (raw === undefined) return undefined;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('Invalid run admission metadata'); }
  if (!value || typeof value !== 'object' || typeof (value as RunAdmissionOrder).acceptance !== 'string' || !(value as RunAdmissionOrder).acceptance ||
    !Number.isSafeInteger((value as RunAdmissionOrder).sequence) || (value as RunAdmissionOrder).sequence < 1 || typeof (value as RunAdmissionOrder).priorLive !== 'boolean' ||
    !Number.isSafeInteger((value as RunAdmissionOrder).rowRevision) || (value as RunAdmissionOrder).rowRevision < 1 ||
    ((value as RunAdmissionOrder).boundary !== undefined && typeof (value as RunAdmissionOrder).boundary !== 'string')) {
    throw new Error('Invalid run admission metadata');
  }
  return value as RunAdmissionOrder;
}

// A new acceptance advances the queue exactly once. Repeating an acceptance
// cannot change its cohort, even if its predecessor has since been replaced.
function isNewAdmission(current: RunAdmissionOrder | undefined, item: RunAdmissionCommit): boolean {
  if (current?.acceptance === item.acceptance) {
    if (current.boundary !== item.boundary || current.priorLive !== item.priorLive) throw new Error('Conflicting admission retry');
    return false;
  }
  if (current?.acceptance !== item.expectedAcceptance) throw new Error('Admission checkpoint was superseded');
  return true;
}

/** Migration changes paths, not acceptance. Validate against the source row before
 * advancing the marker inside the same transaction as the rewritten row. */
export function movedAdmissionMetadata(db: RunDatabase, prior: ReadonlyMap<string, { revision: number }>, upserts: readonly RunRowInput[]) {
  const meta: Record<string, string> = {};
  for (const { id } of upserts) {
    const current = readAdmission(db, id);
    if (!current) continue;
    if (current.rowRevision !== prior.get(id)?.revision) throw new Error('Stale run admission metadata');
    const rowRevision = db.revisionOf(id);
    if (rowRevision === undefined) throw new Error('Moved admission has no durable run row');
    meta[admissionKey(id)] = JSON.stringify({ ...current, rowRevision });
  }
  return meta;
}

/** Make `target` hold exactly `source`'s fields, keeping the object every holder references. */
export function replaceRecord(target: RunRecord, source: RunRecord): void {
  for (const key of Object.keys(target)) if (!(key in source)) delete (target as Record<string, unknown>)[key];
  Object.assign(target, source);
}

/** What the topic asks of the store; no import of `store.ts` values. */
export interface PersistenceState {
  /** The open database; null for an unavailable or closed store. */
  db(): RunDatabase | null;
  /** This store's identity in `run_claims`; undefined without a database. */
  owner(): ClaimOwner | undefined;
  /** Why `open` failed, in a `RunStore.unavailable` store. */
  openFailure(): RunStoreOpenError | undefined;
  /** The repository this project is, once `setRepoHandle` armed it. */
  repoHandle(): RepoHandle | null | undefined;
  /** The same, with the names no forge confirmed (`RunRepoScopeTopic.referenceScope`). */
  referenceScope(): RepoHandle | null | undefined;
  latestStagePr(fact: StagePr): StagePr;
  /** `open()`'s `keepLive`, used when decoding a cold row (`coldBase`) on a conflict. */
  keepLive(): boolean;
  readonly held: Map<string, RunRecord>;
  readonly committing: Set<string>;
  readonly dirty: Set<string>;
  readonly deleted: Set<string>;
  readonly historyOwed: Set<string>;
  readonly quarantined: Set<string>;
  readonly claimed: Map<string, number>;
  readonly pendingClaims: Map<string, { session: string; generation: number } | null>;
  readonly base: Map<string, StoredRow>;
  readonly coldBase: Map<string, StoredRow & { owned: boolean }>;
  readonly coldReads: Pick<ColdReadCache, 'forget'>;
  readonly liveItems: Pick<LiveItemSnapshots, 'forget'>;
  readonly published: RunLifecycle;
  readonly archive: Pick<RunArchiveTopic, 'completionArchiveBlocker' | 'stageArchive' | 'maybeEnqueueHistoryCompress' | 'compressor'>;
  readonly claims: Pick<RunClaimsTopic, 'claimFamilies' | 'runOwnership' | 'fallbackRefusal' | 'isFallbackRun'>;
  readonly retention: Pick<RunRetentionTopic, 'removeOwedHistory'>;
  decodeRunRow(data: string): DecodedRun | undefined;
  /** Read held legacy family members, or a detached cold record. */
  peek(id: string): RunRecord | undefined;
  /** Whether a held run anchors itself (and its family) in memory. */
  isAnchor(id: string, run: RunRecord): boolean;
  /** Drop every held run that is neither an anchor nor in an anchored family. */
  evictSettled(): void;
}

export class RunPersistenceTopic implements RunPersistence {
  private saveTimer: NodeJS.Timeout | null = null;
  private readonly pendingAdmissions = new Map<string, RunAdmissionCommit>();
  /** The family of each pending deletion, whose claim the deleting write is fenced against. */
  private readonly deletedFamilies = new Map<string, string>();
  constructor(private readonly dataDir: string, private readonly persistence: RunStorePersistence | undefined,
    private readonly state: PersistenceState) {}
  private get db(): RunDatabase | null { return this.state.db(); }
  private get owner(): ClaimOwner | undefined { return this.state.owner(); }
  private get openFailure(): RunStoreOpenError | undefined { return this.state.openFailure(); }
  private get repoHandle(): RepoHandle | null | undefined { return this.state.repoHandle(); }
  private get referenceScope(): RepoHandle | null | undefined { return this.state.referenceScope(); }
  private get held(): Map<string, RunRecord> { return this.state.held; }
  private get committing(): Set<string> { return this.state.committing; }
  private get dirty(): Set<string> { return this.state.dirty; }
  private get deleted(): Set<string> { return this.state.deleted; }
  private get historyOwed(): Set<string> { return this.state.historyOwed; }
  private get quarantined(): Set<string> { return this.state.quarantined; }
  private get claimed(): Map<string, number> { return this.state.claimed; }
  private get pendingClaims(): Map<string, { session: string; generation: number } | null> { return this.state.pendingClaims; }
  private get base(): Map<string, StoredRow> { return this.state.base; }
  private get coldBase(): Map<string, StoredRow & { owned: boolean }> { return this.state.coldBase; }
  private get coldReads(): PersistenceState['coldReads'] { return this.state.coldReads; }
  private get liveItems(): PersistenceState['liveItems'] { return this.state.liveItems; }
  private get published(): RunLifecycle { return this.state.published; }
  private get archive(): PersistenceState['archive'] { return this.state.archive; }
  private get claims(): PersistenceState['claims'] { return this.state.claims; }
  private get retention(): PersistenceState['retention'] { return this.state.retention; }
  private peek(id: string): RunRecord | undefined { return this.state.peek(id); }
  private isAnchor(id: string, run: RunRecord): boolean { return this.state.isAnchor(id, run); }
  private evictSettled(): void { this.state.evictSettled(); }

  /** Persistence source for consumers that build the artifact index. No index is created here. */
  artifactSource() { return { db: this.db, dataDir: this.dataDir, openFailure: this.openFailure }; }

  /**
   * Durably replace or delete staged rows together with pending dirty rows. Persist before
   * changing held objects or notifying subscribers. On failure retain all pending state; flush()
   * remains best-effort.
   */
  commitIndex(input: ReadonlyMap<string, RunRecord | null>, source?: CommitSource,
    write: { before?: ReadonlyMap<string, Readonly<RunRecord>>; exits?: ReadonlyMap<string, RunExitId | undefined>; archive?: ConversationArchiveWrite; admission?: RunAdmissionCommit } = {}): void {
    const exits = new Map(write.exits);
    const staged = stageCommit(input, {
      peek: id => this.peek(id), held: id => this.held.get(id),
      completionArchiveBlocker: run => this.archive.completionArchiveBlocker(run),
      stageArchive: (staged, run, archived) => this.archive.stageArchive(staged, run, archived, exits),
    });
    const before = new Map([...staged].map(([id, next]) => [id, next ? write.before?.get(id) ?? snapshotRun(this.peek(id)) : undefined]));
    if (!this.db) throw this.openFailure ?? new Error('runs database unavailable: nothing can be saved');
    this.assertWritable(staged);
    for (const [id, run] of staged) {
      const stageHistory = run && stageChange(run, before.get(id), this.repoHandle, this.state.latestStagePr);
      if (run && stageHistory) staged.set(id, { ...run, stageHistory });
    }
    this.persist(staged, write.archive, write.admission);
    const committed = new Map([...staged].map(([id, next]) => [id, snapshotRun(next ?? undefined)]));
    // Preserve existing record references, but expose the entire transaction before its first event, which
    // carries the record this commit wrote (`committed`). A finished run is held until the next sweep.
    for (const [id, next] of staged) {
      this.coldReads.forget(id);
      if (!next) { this.held.delete(id); continue; }
      this.committing.add(id);
      const current = this.held.get(id);
      if (current) replaceRecord(current, next);
      else this.held.set(id, next);
    }
    try {
      for (const id of staged.keys()) {
        const run = this.held.get(id);
        if (run) publishRunWrite(this.published, committed.get(id) ?? run, before.get(id), source, exits.get(id));
        else this.published.publish('run.deleted', { runId: id });
      }
    } finally {
      for (const id of staged.keys()) this.committing.delete(id);
      this.sweepIfSettled(staged.keys());
    }
    for (const [id, next] of staged) if (next?.archived) this.archive.compressor.enqueue(id);
  }

  admissionOrder(id: string): RunAdmissionOrder | undefined {
    if (!this.db) throw this.openFailure ?? new Error('runs database unavailable: admission order is unknown');
    const value = readAdmission(this.db, id);
    if (!value) return undefined;
    if (this.db.get(id)?.revision !== value.rowRevision) throw new Error('Stale run admission metadata');
    return value;
  }

  bindAdmission(admission: Omit<RunAdmissionCommit, 'expectedAcceptance'>): RunAdmissionCommit {
    const current = this.admissionOrder(admission.id);
    const bound = { ...admission, ...(current ? { expectedAcceptance: current.acceptance } : {}) };
    this.pendingAdmissions.set(admission.id, bound);
    return bound;
  }

  discardAdmission(admission: RunAdmissionCommit): void {
    if (this.pendingAdmissions.get(admission.id)?.acceptance === admission.acceptance) this.pendingAdmissions.delete(admission.id);
  }

  private admissionBeforeCommit(admissions: readonly RunAdmissionCommit[], upserts: readonly RunRowInput[]): () => Readonly<Record<string, string>> | void {
    return () => {
      const meta: Record<string, string> = {};
      let sequence = Number(this.db!.getMeta(ADMISSION_SEQUENCE_KEY) ?? '0');
      const byId = new Map(admissions.map(item => [item.id, item]));
      for (const row of upserts) {
        const previousRevision = (this.base.get(row.id) ?? this.coldBase.get(row.id))?.revision ?? null;
        const result = this.admissionMetaForRow(row.id, byId.get(row.id), previousRevision, sequence);
        sequence = result.sequence;
        if (result.value) meta[admissionKey(row.id)] = result.value;
      }
      if (sequence !== Number(this.db!.getMeta(ADMISSION_SEQUENCE_KEY) ?? '0')) meta[ADMISSION_SEQUENCE_KEY] = String(sequence);
      if (Object.keys(meta).length === 0) return;
      return meta;
    };
  }

  private admissionMetaForRow(id: string, item: RunAdmissionCommit | undefined, previousRevision: number | null,
    sequence: number): { sequence: number; value?: string } {
    const current = readAdmission(this.db!, id);
    if (current && current.rowRevision !== previousRevision) throw new Error('Stale run admission metadata');
    const rowRevision = this.db!.get(id)?.revision;
    if (rowRevision === undefined) throw new Error('Admission checkpoint has no durable run row');
    if (!item || !isNewAdmission(current, item)) {
      return current ? { sequence, value: JSON.stringify({ ...current, rowRevision }) } : { sequence };
    }
    const next = sequence + 1;
    if (!Number.isSafeInteger(next) || next < 1) throw new Error('Invalid admission sequence');
    return { sequence: next, value: JSON.stringify({ acceptance: item.acceptance, sequence: next, boundary: item.boundary,
      priorLive: item.priorLive, rowRevision }) };
  }

  private assertAdmissionRows(admissions: readonly RunAdmissionCommit[], upserts: readonly RunRowInput[]): void {
    for (const admission of admissions) {
      if (!upserts.some(row => row.id === admission.id)) throw new Error('Admission checkpoint has no durable run row');
    }
  }

  /**
   * Refuse (throwing, with nothing changed) a commit that stages a quarantined run, or a run whose
   * family this store does not claim and cannot take: another process owns it, or a dead process
   * left it live and it has not been adopted.
   */
  assertWritable(staged: ReadonlyMap<string, RunRecord | null>): void {
    const families = new Map<string, string>();
    const held = new Set<string>();
    for (const [id, next] of staged) {
      if (this.quarantined.has(id)) throw new RunWriteRefusedError(id, 'quarantined');
      const family = next ? familyKey(next) : this.familyOf(id);
      families.set(id, family);
      if (this.held.has(id)) held.add(family);
    }
    // A run this store holds may move to a new family; any other row is claimed as a plain write.
    const owned = new Set([...this.claims.claimFamilies(held, { allowLive: true }),
      ...this.claims.claimFamilies([...families.values()].filter((family) => !held.has(family)))]);
    for (const [id, family] of families) {
      if (!owned.has(family)) throw this.claims.runOwnership(id) === 'fallback' ? this.claims.fallbackRefusal(id) : new RunWriteRefusedError(id, this.claims.runOwnership(id) === 'orphaned' ? 'orphaned' : 'foreign');
    }
  }

  /** The family of a run this store knows: held, else its row; a run nowhere is its own. */
  familyOf(id: string): string {
    const held = this.held.get(id);
    return held ? familyKey(held) : this.deletedFamilies.get(id) ?? this.db?.familyOf(id) ?? id;
  }

  /** Schedule the sweep that lets any of `ids` leave memory, when one of them now can. */
  sweepIfSettled(ids: Iterable<string>): void {
    for (const id of ids) {
      const run = this.held.get(id);
      if (run && !this.isAnchor(id, run)) { this.scheduleSave(); return; }
    }
  }

  /** Write the pending rows out now (used on shutdown). */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveNow();
  }

  /** `RunStore.close`'s final save: what is pending goes out, and nothing leaves memory. */
  closeSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.saveNow(false);
  }

  /** Save `run` debounced and publish it; `before` is the record at the write's entry (none: created). */
  touch(run: RunRecord, before: Readonly<RunRecord> | undefined, exit?: RunExitId): void {
    const history = stageChange(run, before, this.repoHandle, this.state.latestStagePr);
    if (history) run.stageHistory = history;
    this.save(run);
    publishRunWrite(this.published, run, before, undefined, exit);
    this.archive.maybeEnqueueHistoryCompress(run);
  }

  /** Save a change no reader can see. */
  save(run: RunRecord): void {
    this.dirty.add(run.id);
    this.scheduleSave();
  }

  /** The held record is gone; the next save or commit deletes its row, fenced by `family`'s claim
   *  and by the revision this store last saw (kept in `base` until the delete is written). */
  markDeleted(id: string, family: string): void {
    this.liveItems.forget(id);
    this.coldReads.forget(id);
    const read = this.coldBase.get(id);
    if (!this.base.has(id) && read) this.base.set(id, storedRow(read));
    this.dirty.delete(id);
    this.deleted.add(id);
    this.deletedFamilies.set(id, family);
    this.historyOwed.add(id);
  }

  /** Debounced so token-usage updates don't rewrite a row per event. Nothing to schedule without
   *  a database: a `RunStore.unavailable` store, or a closed one, writes nothing. */
  scheduleSave(): void {
    if (this.saveTimer || !this.db) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 300);
    this.saveTimer.unref?.();
  }

  /** The single database write, so a test can fail it the way a full disk would. */
  private writeIndex(changes: RunDatabaseChanges): RunDatabaseCommit {
    const transaction = (changes: RunDatabaseChanges) => { assertProjectWritable(this.dataDir); return this.db!.transaction(changes); };
    return this.persistence ? this.persistence(changes, transaction) : transaction(changes);
  }

  /**
   * Write `staged` plus everything still pending — dirty rows from memory, deletions — in one
   * transaction, then clear the pending marks. Throws with nothing cleared when it fails.
   * Never copies or sorts the whole store: the cost is the rows that changed.
   *
   * Fenced (#779, plan step 3): the transaction commits only if every family it writes still
   * carries this store's claim and every row is at the revision this store last saw. Otherwise
   * nothing is written and `handleConflicts` deals with the rows that changed under it.
   */
  private persist(staged: ReadonlyMap<string, RunRecord | null>, archive?: ConversationArchiveWrite, admission?: RunAdmissionCommit): void {
    const prepared = this.prepareRows(staged);
    const admissions = this.prepareAdmissions(prepared.upserts, admission);
    this.orderNewRows(prepared.upserts, staged);
    this.claimMovedFamilies(prepared.families);
    const commit = this.commitRows(prepared, admissions, archive, staged);
    this.finishRows(prepared, admissions, staged, commit);
  }

  private prepareRows(staged: ReadonlyMap<string, RunRecord | null>) {
    const upserts: RunRowInput[] = [];
    const deletes: string[] = [];
    const families = new Map<string, string>();
    const extras = new Map<string, RawExtras | undefined>();
    for (const [id, next] of staged) {
      if (next) this.stageUpsert(next, upserts, extras);
      else deletes.push(id);
      families.set(id, next ? familyKey(next) : this.familyOf(id));
    }
    for (const id of this.dirty) {
      const run = this.held.get(id);
      if (!run || staged.has(id)) continue;
      this.stageUpsert(run, upserts, extras);
      families.set(id, familyKey(run));
    }
    for (const id of this.deleted) {
      if (staged.has(id)) continue;
      deletes.push(id);
      families.set(id, this.familyOf(id));
    }
    return { upserts, deletes, families, extras };
  }

  private stageUpsert(run: RunRecord, upserts: RunRowInput[], extras: Map<string, RawExtras | undefined>): void {
    const encoded = encodeRawRecord(encodeStoredRunRecord(run), (this.base.get(run.id) ?? this.coldBase.get(run.id))?.extras);
    extras.set(run.id, encoded.extras);
    upserts.push({ ...encodeRunRow(run, encoded.data),
      issueAttributionCurrent: isOriginatingIssueCurrent(run, this.referenceScope),
      prReferenceCurrent: isPrReferenceCurrent(run, this.referenceScope) });
  }

  private prepareAdmissions(upserts: readonly RunRowInput[], admission?: RunAdmissionCommit): RunAdmissionCommit[] {
    const admissions = [...this.pendingAdmissions.values()].filter(item => upserts.some(row => row.id === item.id));
    if (admission) {
      const current = admissions.findIndex(item => item.id === admission.id);
      if (current < 0) admissions.push(admission);
      else if (admissions[current]!.acceptance !== admission.acceptance) throw new Error('Admission checkpoint was superseded');
    }
    this.assertAdmissionRows(admissions, upserts);
    return admissions;
  }

  private orderNewRows(upserts: RunRowInput[], staged: ReadonlyMap<string, RunRecord | null>): void {
    // A row's insertion order (`seq`) is the order this write inserts it in, and it is where the
    // run lists among runs created in the same millisecond. Insert new runs in creation order (the
    // held set's, then staged runs not held yet), whether staged or dirty brought them here.
    if (upserts.filter((row) => !this.base.has(row.id)).length > 1) {
      const created = new Map<string, number>();
      for (const id of [...this.held.keys(), ...staged.keys()]) if (!created.has(id)) created.set(id, created.size);
      upserts.sort((a, b) => created.get(a.id)! - created.get(b.id)!);
    }
  }

  private claimMovedFamilies(families: ReadonlyMap<string, string>): void {
    // A held run whose write moved it into a new family (a worker quarantined to `invalid`) takes
    // that family's claim first; one it cannot take fails the fence below as claim-lost.
    const moved = [...new Set(families.values())].filter((family) => !this.claimed.has(family) && !this.pendingClaims.has(family));
    if (moved.length > 0) this.claims.claimFamilies(moved, { allowLive: true });
  }

  private commitRows(prepared: ReturnType<RunPersistenceTopic['prepareRows']>, admissions: readonly RunAdmissionCommit[],
    archive: ConversationArchiveWrite | undefined, staged: ReadonlyMap<string, RunRecord | null>): RunDatabaseCommit {
    let commit: RunDatabaseCommit;
    try {
      const meta = Object.fromEntries(prepared.deletes.map(id => [admissionKey(id), null]));
      const admissionIds = new Set(admissions.map(item => item.id));
      const admissionRows = prepared.upserts.filter(row => admissionIds.has(row.id) || this.db!.getMeta(admissionKey(row.id)) !== undefined);
      commit = this.writeIndex({ upserts: prepared.upserts, deletes: prepared.deletes, ...archiveChange(archive), meta,
        ...(admissionRows.length ? { beforeCommit: this.admissionBeforeCommit(admissions, admissionRows) } : {}),
        ...(this.owner ? { fence: this.fence(prepared.families) } : {}) });
    } catch (error) {
      if (error instanceof RunConflictError) this.handleConflicts(error, staged);
      throw error;
    }
    return commit;
  }

  private finishRows(prepared: ReturnType<RunPersistenceTopic['prepareRows']>, admissions: readonly RunAdmissionCommit[],
    staged: ReadonlyMap<string, RunRecord | null>, commit: RunDatabaseCommit): void {
    for (const item of admissions) if (this.pendingAdmissions.get(item.id)?.acceptance === item.acceptance) this.pendingAdmissions.delete(item.id);
    for (const id of prepared.deletes) this.pendingAdmissions.delete(id);
    this.installCodes(staged, commit);
    for (const [family, generation] of commit.claims) {
      this.claimed.set(family, generation);
      this.pendingClaims.delete(family);
    }
    for (const row of prepared.upserts) {
      this.base.set(row.id, { revision: commit.revisions.get(row.id)!, seq: commit.seqs.get(row.id)!, data: row.data, extras: prepared.extras.get(row.id) });
    }
    for (const id of prepared.deletes) {
      this.liveItems.forget(id);
      this.base.delete(id);
      this.deletedFamilies.delete(id);
      this.retention.removeOwedHistory(id);
    }
    this.dirty.clear();
    this.deleted.clear();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  /** Publish new codes only after the row and (for workers) its receipt committed. */
  private installCodes(staged: ReadonlyMap<string, RunRecord | null>, commit: RunDatabaseCommit): void {
    for (const [id, code] of commit.codes ?? []) {
      this.coldReads.forget(id);
      const run = staged.get(id) ?? this.held.get(id);
      if (run && run.squawkCode !== code) run.squawkCode = code;
    }
  }

  /** What a write of these rows (id → family) must still find: this store's claims, at the
   *  generations it took them, and each row at the revision it last saw (none for a new row). */
  private fence(families: ReadonlyMap<string, string>): RunWriteFence {
    const claims = new Map<string, RunFenceClaim>();
    const rows = new Map<string, { revision: number | null; family: string }>();
    for (const [id, family] of families) {
      const pending = this.pendingClaims.get(family);
      // Generations start at 1, so an unclaimed family's 0 fails the fence as claim-lost.
      claims.set(family, pending !== undefined ? { take: pending } : { generation: this.claimed.get(family) ?? 0 });
      rows.set(id, { revision: (this.base.get(id) ?? this.coldBase.get(id))?.revision ?? null, family });
    }
    return { owner: this.owner!, claims, rows };
  }

  /**
   * Handle a fenced-write conflict. Save unexpected conflict evidence before clearing pending
   * state or quarantining the row. If evidence persistence fails, retain pending writes. Other
   * rows remain writable; stale unclaimed reads only fail their write.
   */
  private handleConflicts(error: RunConflictError, staged: ReadonlyMap<string, RunRecord | null>): void {
    const unexpected = error.conflicts.filter((conflict) =>
      this.held.has(conflict.id) || this.deleted.has(conflict.id) || this.coldBase.get(conflict.id)?.owned === true);
    if (unexpected.length === 0 || !this.db || !this.owner) return;
    const evidence: RunConflictEvidence[] = unexpected.map((conflict) => {
      const seen = this.base.get(conflict.id) ?? this.coldBase.get(conflict.id);
      const local = staged.has(conflict.id) ? staged.get(conflict.id)! : this.deleted.has(conflict.id) ? null : this.held.get(conflict.id) ?? null;
      return {
        runId: conflict.id, reason: conflict.reason,
        baseRevision: seen?.revision ?? null, baseData: seen?.data ?? null,
        localData: local === null ? null : JSON.stringify(local), localDeleted: local === null,
        currentRevision: conflict.current?.revision ?? null, currentData: conflict.current?.data ?? null,
      };
    });
    let seqs: number[];
    try {
      seqs = this.db.recordConflicts(this.owner.session, evidence);
    } catch (evidenceError) {
      const message = evidenceError instanceof Error ? evidenceError.message : String(evidenceError);
      console.error(`[hsq] ${RUNS_DB_FILE}: could not record the conflicting write on ${unexpected.map((c) => c.id).join(', ')}; it stays pending: ${message}`);
      return;
    }
    unexpected.forEach((conflict, index) => {
      const family = this.familyOf(conflict.id);
      const wasDeleted = this.deleted.has(conflict.id);
      this.liveItems.forget(conflict.id);
      this.quarantined.add(conflict.id);
      this.coldReads.forget(conflict.id);
      this.dirty.delete(conflict.id);
      this.deleted.delete(conflict.id);
      this.deletedFamilies.delete(conflict.id);
      // The delete did not happen, so the history stays with the row.
      this.historyOwed.delete(conflict.id);
      if (conflict.reason === 'claim-lost') {
        this.claimed.delete(family);
        this.pendingClaims.delete(family);
      }
      const decoded = conflict.current ? this.state.decodeRunRow(conflict.current.data) : undefined;
      const current = decoded?.run;
      const wasHeld = this.held.has(conflict.id);
      if (this.claims.isFallbackRun(conflict.id)) this.held.delete(conflict.id);
      const held = this.held.get(conflict.id);
      const before = snapshotRun(held ?? (wasDeleted || wasHeld ? undefined : this.decodeColdBase(conflict.id)));
      if (current && conflict.current) {
        // The other writer's record as it stands, normalized only as a live owner's run would be.
        reconcileLoadedRun(current, { keepLive: true, repoHandle: this.referenceScope });
        rescopeRun(current, this.referenceScope);
        if (held) replaceRecord(held, current);
        this.base.set(conflict.id, { revision: conflict.current.revision, seq: conflict.current.seq, data: conflict.current.data, extras: decoded!.extras });
        publishRunWrite(this.published, held ?? current, before ?? snapshotRun(current), 'conflict');
      } else {
        this.held.delete(conflict.id);
        this.base.delete(conflict.id);
        this.published.publish('run.deleted', { runId: conflict.id });
      }
      console.error(`[hsq] run ${conflict.id} was changed by another writer (${conflict.reason}); this process will not write it again until Squawk restarts. Evidence: ${join(this.dataDir, RUNS_DB_FILE)}, table run_conflicts, seq ${seqs[index]}.`);
    });
    this.scheduleSave();
  }

  /** Decode the last committed row this store read cold for `id`, normalized like `decodeCold`. */
  private decodeColdBase(id: string): RunRecord | undefined {
    const read = this.coldBase.get(id);
    const run = read ? this.state.decodeRunRow(read.data)?.run : undefined;
    if (!run) return undefined;
    reconcileLoadedRun(run, { keepLive: this.state.keepLive(), repoHandle: this.referenceScope });
    rescopeRun(run, this.referenceScope);
    return run;
  }

  /** Write what is pending, then (unless closing) let every run whose write settled leave memory. */
  private saveNow(evict = true): void {
    if (!this.db || projectWriteRefused(this.dataDir)) return;
    // A second attempt only after a conflict excluded its rows: the unrelated rest goes out at once.
    for (let attempt = 0; attempt < 2 && (this.dirty.size > 0 || this.deleted.size > 0); attempt++) {
      const quarantined = this.quarantined.size;
      try {
        this.persist(new Map());
      } catch (err) {
        if (err instanceof RunConflictError && this.quarantined.size > quarantined) continue;
        // A pending save may outlive its directory; never recreate it or hide live-directory
        // failures. The rows stay pending (and held), so the next save or commit retries them.
        if (existsSync(this.dataDir)) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`[hsq] failed to save ${RUNS_DB_FILE}: ${message}`);
        }
        break;
      }
    }
    if (evict) this.evictSettled();
  }
}

/** A ledger commit's archive write, joined to the transaction that writes its root's row. */
function archiveChange(archive: ConversationArchiveWrite | undefined): Pick<RunDatabaseChanges, 'conversationArchive'> {
  return archive ? { conversationArchive: [archive] } : {};
}
