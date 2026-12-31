/**
 * The repository a project is, armed after the store opens, and the repair of the runs it rescopes
 * (hearsay-tools/squawk#4044). `RunStore` keeps one of these as `store.repoScope`.
 */
import { isDeepStrictEqual } from 'node:util';
import { REFERENCED_RUN_RULE } from '@open-mercato/cezar-contract/run-predicates';
import { projectWriteRefused } from '../server/cockpit-ownership.ts';
import { guardedJsonSql } from './guarded-json-sql.ts';
import { publishRunWrite, snapshotRun, type RunLifecycle } from './lifecycle.ts';
import type { RunRepoHandle } from './ports.ts';
import { familyKey, rowFamily } from './run-claims.ts';
import type { RunClaimsTopic } from './run-claims-topic.ts';
import type { RunColdReadsTopic } from './run-cold-reads.ts';
import type { RunDatabase, RunRow } from './run-database.ts';
import type { RunPersistenceTopic } from './run-persistence.ts';
import { isOriginatingIssueCurrent, isPrReferenceCurrent, mayRescopeRow, REPOSITORY_NOT_READ, repoScopeMetaKey, repoScopeStamp, rescopeRun, storedPendingReferences, visibleReferences } from './run-references.ts';
import { parseStoredSummary } from './run-summary-page.ts';
import { saveHealMeta } from './store-open.ts';
import type { RepoHandle, RunRecord } from './store.ts';
import { repoScopeKey } from './task-refs.ts';

/** Rows with a link or a declared pull request that a scope may move. */
const PENDING_RULE = "json_extract(summary, '$.pendingReferences') IS NOT NULL";
const RESCOPABLE_SQL = guardedJsonSql(`${REFERENCED_RUN_RULE.sql} OR json_extract(summary, '$.pullRequests') IS NOT NULL OR ${PENDING_RULE}`, 0);
/** Rows a project without a known repository may move: only a link that waited for that answer. */
const PENDING_SQL = guardedJsonSql(PENDING_RULE, 0);

/** The record as a reader got it while the project's remote was not read. */
function undecidedView(run: RunRecord): RunRecord {
  const view = { ...run };
  rescopeRun(view, REPOSITORY_NOT_READ);
  return view;
}

/** Whether both handles were read through the same configured remote. */
function sameRemote(a: RepoHandle, b: RepoHandle): boolean {
  const remoteOf = ({ host, owner, name, remote }: RepoHandle) => repoScopeKey({ ...(host ? { host } : {}), ...(remote ?? { owner, name }) });
  return remoteOf(a) === remoteOf(b);
}

/** What the topic asks of the store; no import of `store.ts` values. */
export interface RepoScopeState {
  readonly dataDir: string;
  /** The open database; null for an unavailable or closed store. */
  db(): RunDatabase | null;
  readonly held: Map<string, RunRecord>;
  readonly dirty: ReadonlySet<string>;
  readonly deleted: Set<string>;
  readonly claims: Pick<RunClaimsTopic, 'claimFamilies'>;
  readonly persistence: Pick<RunPersistenceTopic, 'touch' | 'save' | 'flush'>;
  readonly rows: Pick<RunColdReadsTopic, 'decodeCold' | 'holdDecoded' | 'loadCold' | 'undecided'>;
  readonly published: RunLifecycle;
}

export class RunRepoScopeTopic implements RunRepoHandle {
  /** The names that decide which discovered links show (#945), armed after `open()`. Undefined for
   *  a store no caller arms and `null` for a project without a repository: both mean "unscoped",
   *  which is the pre-#945 behavior. `unconfirmed` while the forge has not answered. */
  referenceScope: RepoHandle | null | undefined;
  private readAt = 0;
  constructor(private readonly state: RepoScopeState) {}
  /** The repository this project IS, confirmed by its forge. Undefined until it is known. */
  get repoHandle(): RepoHandle | null | undefined { return this.referenceScope?.unconfirmed ? undefined : this.referenceScope; }
  private get db(): RunDatabase | null { return this.state.db(); }
  private get held(): Map<string, RunRecord> { return this.state.held; }
  private get deleted(): Set<string> { return this.state.deleted; }
  private get claims(): RepoScopeState['claims'] { return this.state.claims; }
  private get persistence(): RepoScopeState['persistence'] { return this.state.persistence; }
  private decodeCold(row: RunRow, loaded?: (run: RunRecord) => void): RunRecord | undefined { return this.state.rows.decodeCold(row, loaded); }
  private holdDecoded(run: RunRecord): RunRecord { return this.state.rows.holdDecoded(run); }

  /** Hide every link the prompt does not prove until the remote is read. Nothing is saved for it:
   *  the row keeps the link, and a write in between saves it as undecided. */
  expectRepoHandle(): void {
    if (this.referenceScope !== undefined) return;
    this.referenceScope = REPOSITORY_NOT_READ;
    for (const run of this.held.values()) if (rescopeRun(run, REPOSITORY_NOT_READ)) this.state.rows.undecided.add(run.id);
  }

  confirmRepoHandle(handle: RepoHandle, readAt: number): void {
    if (this.repoHandle && repoScopeKey(this.repoHandle) === repoScopeKey(handle)) this.readAt = Math.max(this.readAt, readAt);
    else this.setRepoHandle(handle, readAt);
  }

  /**
   * Set discovered repository identity without blocking boot. Recompute conclusions from retained
   * evidence, including cold records; null shows only the links that waited for the remote. The remote's name alone
   * never replaces the names a forge confirmed for that remote. Of two answers whose reads began
   * together the first stands, unless it was the remote's name alone.
   */
  setRepoHandle(handle: RepoHandle | null, readAt = Math.max(Date.now(), this.readAt + 1)): void {
    if (!this.db || readAt < this.readAt || (readAt === this.readAt && !this.referenceScope?.unconfirmed)) return;
    if (handle?.unconfirmed && this.repoHandle && sameRemote(handle, this.repoHandle)) return;
    this.readAt = readAt;
    const decides = this.referenceScope === REPOSITORY_NOT_READ;
    this.referenceScope = handle;
    const stored = this.rowsToRescope(this.db, handle);
    const verified: Record<string, string> = {};
    // `touch` per healed run: the cockpit is already live when the handle lands, so a corrected
    // chip has to reach the open page over SSE, not just the next `runs.json` write.
    const held = this.rescopeHeld(handle, verified);
    const cold = this.rescopeStored(this.db, stored, handle, { verified, decides });
    // Discovery may finish after headless shutdown's final flush. Persist repairs now: the
    // debounced save is unref'd, so it cannot keep the CLI alive once the lookup completes.
    if (!projectWriteRefused(this.state.dataDir)) saveHealMeta(this.db, verified);
    if (held || cold) this.persistence.flush();
    if (decides) this.showUndecided(new Set(stored.map(({ id }) => id)));
  }

  /** Tell open pages about the links they missed while the remote was not read. The rows are right. */
  private showUndecided(rescoped: ReadonlySet<string>): void {
    const { undecided } = this.state.rows;
    const ids = [...undecided];
    undecided.clear();
    for (const id of ids) {
      const run = this.held.has(id) || rescoped.has(id) ? undefined : this.state.rows.loadCold(id);
      if (run) this.publishView(run, undecidedView(run));
    }
  }

  private publishView(run: RunRecord, before: Readonly<RunRecord>): void {
    if (!isDeepStrictEqual(visibleReferences(before), visibleReferences(run))) publishRunWrite(this.state.published, run, before);
  }

  /** The rows of runs nobody holds that `handle` may rescope. */
  private rowsToRescope(db: RunDatabase, handle: RepoHandle | null): RunRow[] {
    const keys = db.listKeysWhere(handle ? RESCOPABLE_SQL : PENDING_SQL);
    const summaries = db.getSummaries(keys.filter(({ id }) => !this.held.has(id) && !this.deleted.has(id)).map(({ id }) => id));
    const needDecode = summaries.filter((row) => {
      const summary = parseStoredSummary(row.summary);
      return !summary || mayRescopeRow(row, summary, handle, () => handle ? db.getMeta(repoScopeMetaKey(handle, row.id)) : undefined);
    });
    return db.getMany(needDecode.map(({ id }) => id));
  }

  private rescopeHeld(handle: RepoHandle | null, verified: Record<string, string>): boolean {
    let healed = false;
    for (const run of [...this.held.values()]) {
      if (!handle && !run.pendingReferences) continue;
      const before = snapshotRun(run);
      if (rescopeRun(run, handle) && this.saveRescoped(run, before)) healed = true;
      else if (handle && !handle.unconfirmed) this.stampHeldVerification(run, handle, verified);
    }
    return healed;
  }

  /** Save and publish a rescoped held run, each only when it changed. Reports whether it saves. */
  private saveRescoped(run: RunRecord, before: Readonly<RunRecord>, seen = before): boolean {
    const [row] = this.state.dirty.has(run.id) ? [] : this.db?.getSummaries([run.id]) ?? [];
    if (row && !this.storedScopeDiffers(row, run)) {
      this.publishView(run, seen);
      return false;
    }
    if (isDeepStrictEqual(visibleReferences(seen), visibleReferences(run))) this.persistence.save(run);
    else this.persistence.touch(run, before);
    return true;
  }

  private rescopeStored(db: RunDatabase, stored: readonly RunRow[], handle: RepoHandle | null, { verified, decides }: { verified: Record<string, string>; decides: boolean }): boolean {
    let healed = false;
    // Only rows this store may write: another process's runs heal when their owner arms its handle.
    const writable = this.claims.claimFamilies(stored.map(rowFamily));
    for (const row of stored) {
      if (!writable.has(rowFamily(row))) continue;
      let before: Readonly<RunRecord> | undefined;
      const run = this.decodeCold(row, (loaded) => { before = snapshotRun(loaded); });
      // `decodeCold` already scoped it with the handle just armed; write it when that changed it.
      if (!run) continue;
      if (!this.storedScopeDiffers(row, run)) {
        if (handle && !db.familyHasFallback(rowFamily(row))) verified[repoScopeMetaKey(handle, row.id)] = repoScopeStamp(handle, row.revision);
        continue;
      }
      this.holdDecoded(run);
      before ??= snapshotRun(run);
      if (this.saveRescoped(run, before, decides ? undecidedView(before) : before)) healed = true;
    }
    return healed;
  }

  /** Record scoped verification stamps for an already-clean held row written before the handle arrived. */
  private stampHeldVerification(run: RunRecord, handle: RepoHandle, verified: Record<string, string>): void {
    if (!this.db || this.state.dirty.has(run.id) || this.db.familyHasFallback(familyKey(run))) return;
    const revision = this.db.revisionOf(run.id);
    if (revision === undefined) return;
    const rev = String(revision);
    if (run.markerRefs?.pr !== undefined && isPrReferenceCurrent(run, handle) &&
      this.db.getMeta(`pr-reference-heal:${run.id}`) !== rev) {
      verified[`pr-reference-heal:${run.id}`] = rev;
    }
    if (run.markerRefs?.issue !== undefined && isOriginatingIssueCurrent(run, handle) &&
      this.db.getMeta(`issue-attribution:${run.id}`) !== rev) {
      verified[`issue-attribution:${run.id}`] = rev;
    }
  }

  /** Whether the stored summary still names a reference the scoped record no longer has. */
  private storedScopeDiffers(row: { summary: string }, run: RunRecord): boolean {
    const summary = parseStoredSummary(row.summary);
    return summary?.referencedPullRequestUrl !== run.referencedPullRequestUrl ||
      summary?.referencedIssueUrl !== run.referencedIssueUrl || summary?.issueNumber !== run.issueNumber || !isDeepStrictEqual(summary?.pullRequests, run.pullRequests) ||
      !isDeepStrictEqual(storedPendingReferences(row.summary), run.pendingReferences);
  }
}
