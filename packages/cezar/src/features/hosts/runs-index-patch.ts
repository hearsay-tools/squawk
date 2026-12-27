/**
 * Pure in-memory host task index store, stream overlay fence, and incremental SSE parser
 * (`packages/cezar/src/features/hosts/runs-index-patch.ts`, hearsay-tools/squawk#4541).
 *
 * Keeps O(1) row updates on `run-summary` / `run-deleted` frames and O(live runs) `usage` ticks
 * even when a host holds tens of thousands of rows, while applying the same root-only membership,
 * truncated-window, and generation/seq fencing rules as `packages/web/src/api/runs-index-cache.ts`.
 */
import type { HostRunIndexEntry } from '@hearsay-tools/squawk/plugin/contract/hosts';
import {
  changeProjectSignal,
  inFlightDelta,
  type ProjectSignal,
} from '@hearsay-tools/squawk/plugin/contract/project-signal';
import {
  runIndexEntrySchema,
  type ProcessUsage,
  type RunSummary,
} from '@hearsay-tools/squawk/plugin/contract/runs';
import {
  runsIndexResponseSchema,
  workspaceReadyEventSchema,
  workspaceRunDeletedEventSchema,
  workspaceRunSummaryEventSchema,
  workspaceUsageEventSchema,
  type RunsIndexResponse,
} from '@hearsay-tools/squawk/plugin/contract/workspace-events';

/** One run frame from a host's `/api/v1/workspace/events?runs=summary` stream. */
export type HostIndexChange =
  | { type: 'run'; project: string; seq: number; run: RunSummary }
  | { type: 'deleted'; project: string; seq: number; id: string };

export interface HostIndexApplyResult {
  changed: boolean;
  reconcile: boolean;
}

/** Key a row uniquely within one host (`id` is unique only within a project). */
export function hostRowKey(projectId: string, runId: string): string {
  return `${projectId}\0${runId}`;
}

/**
 * Newest-first comparator on ISO-8601 UTC `createdAt`.
 * `RunStore.createRun` (`packages/cezar/src/runs/store.ts:441`) is the sole producer
 * (`new Date().toISOString()`), matching `run-row.ts:40` and `run-summary-page.ts:33`.
 */
export function compareCreatedAtDesc(a: { createdAt: string }, b: { createdAt: string }): number {
  return a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0;
}

/** Already-validated, host-stamped snapshot ready to install into `HostIndexStore`. */
export interface PreparedHostSnapshot {
  readonly projectsDigest?: string | undefined;
  readonly runs: HostRunIndexEntry[];
  readonly referenceStatuses: RunsIndexResponse['referenceStatuses'];
  readonly perProjectLimit: number;
  readonly truncated: readonly string[];
  readonly generation: string;
  readonly eventSeq: number;
}

/** Shallow-fast deep equality for JSON-shaped run summaries and process usage samples. */
export function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!deepEqualJson(objA[key], objB[key])) return false;
  }
  return true;
}

/**
 * Mutable in-memory task index for one remote host.
 * Stores rows already stamped with `hostId` so `GET /api/v1/hosts/runs-index` never copies
 * every row on read, and caches the newest-first sorted view lazily.
 */
export class HostIndexStore {
  readonly hostId: string;
  private readonly rowsByKey = new Map<string, HostRunIndexEntry>();
  private readonly keysByProject = new Map<string, Set<string>>();
  private readonly archivedCountByProject = new Map<string, number>();
  private readonly liveUsageKeysByProject = new Map<string, Set<string>>();
  private readonly inFlightByProject = new Map<string, number>();
  private readonly signalsByProject = new Map<string, ProjectSignal>();
  private readonly truncatedSet = new Set<string>();
  private referenceStatusesMap: RunsIndexResponse['referenceStatuses'] = {};
  private perProjectLimitValue: number | undefined;
  private generationValue: string | undefined;
  private eventSeqValue = 0;
  private sortedRunsCache: HostRunIndexEntry[] = [];
  private sortedIndexByKey = new Map<string, number>();
  private sortedDirty = false;

  constructor(hostId: string) {
    this.hostId = hostId;
  }

  get size(): number {
    return this.rowsByKey.size;
  }

  get generation(): string | undefined {
    return this.generationValue;
  }

  get eventSeq(): number {
    return this.eventSeqValue;
  }

  get perProjectLimit(): number | undefined {
    return this.perProjectLimitValue;
  }

  get truncated(): string[] {
    return [...this.truncatedSet];
  }

  get referenceStatuses(): RunsIndexResponse['referenceStatuses'] {
    return this.referenceStatusesMap;
  }

  get inFlight(): number {
    let total = 0;
    for (const count of this.inFlightByProject.values()) total += count;
    return total;
  }

  /** Non-zero per-project signals maintained incrementally on row mutations (O(projects)). */
  getProjectSignals(): Record<string, ProjectSignal> {
    const result: Record<string, ProjectSignal> = {};
    for (const [projectId, signal] of this.signalsByProject) {
      result[projectId] = { ...signal };
    }
    return result;
  }

  /** Newest-first rows stamped with `hostId`; lazily sorted and cached until order changes. */
  getSortedRuns(): readonly HostRunIndexEntry[] {
    if (this.sortedDirty) {
      this.sortedRunsCache = [...this.rowsByKey.values()].sort(compareCreatedAtDesc);
      this.rebuildSortedIndex();
      this.sortedDirty = false;
    }
    return this.sortedRunsCache;
  }

  /** Replace all rows and metadata from a fresh `GET /api/v1/workspace/runs-index` snapshot. */
  replaceFromSnapshot(snapshot: RunsIndexResponse): boolean {
    const stamped: HostRunIndexEntry[] = [];
    for (const run of snapshot.runs) {
      if (run.delegation?.role === 'worker') continue;
      stamped.push({ ...run, hostId: this.hostId });
    }
    return this.replaceFromPrepared({
      runs: stamped,
      referenceStatuses: snapshot.referenceStatuses,
      perProjectLimit: snapshot.perProjectLimit,
      truncated: snapshot.truncated,
      generation: snapshot.generation,
      eventSeq: snapshot.eventSeq,
    });
  }

  /**
   * Replace all rows and metadata from an already-validated, host-stamped snapshot.
   * Returns `true` when rows or metadata actually differed from the previous store state.
   */
  replaceFromPrepared(prepared: PreparedHostSnapshot): boolean {
    const changed = this.differsFromPrepared(prepared);

    this.rowsByKey.clear();
    this.keysByProject.clear();
    this.archivedCountByProject.clear();
    this.liveUsageKeysByProject.clear();
    this.inFlightByProject.clear();
    this.signalsByProject.clear();
    this.truncatedSet.clear();

    for (const projectId of prepared.truncated) {
      this.truncatedSet.add(projectId);
    }
    this.referenceStatusesMap = { ...prepared.referenceStatuses };
    this.perProjectLimitValue = prepared.perProjectLimit;
    this.generationValue = prepared.generation;
    this.eventSeqValue = prepared.eventSeq;

    const sorted: HostRunIndexEntry[] = [];
    for (const stamped of prepared.runs) {
      if (stamped.delegation?.role === 'worker') continue;
      this.insertRowInternal(stamped);
      sorted.push(stamped);
    }
    // Snapshots arrive newest-first; sort defensively if a host returned out-of-order entries.
    sorted.sort(compareCreatedAtDesc);
    this.sortedRunsCache = sorted;
    this.rebuildSortedIndex();
    this.sortedDirty = false;
    return changed;
  }

  clear(): void {
    this.rowsByKey.clear();
    this.keysByProject.clear();
    this.archivedCountByProject.clear();
    this.liveUsageKeysByProject.clear();
    this.inFlightByProject.clear();
    this.signalsByProject.clear();
    this.truncatedSet.clear();
    this.referenceStatusesMap = {};
    this.perProjectLimitValue = undefined;
    this.generationValue = undefined;
    this.eventSeqValue = 0;
    this.sortedRunsCache = [];
    this.sortedIndexByKey.clear();
    this.sortedDirty = false;
  }

  private rebuildSortedIndex(): void {
    this.sortedIndexByKey.clear();
    for (let i = 0; i < this.sortedRunsCache.length; i += 1) {
      const row = this.sortedRunsCache[i]!;
      this.sortedIndexByKey.set(hostRowKey(row.projectId, row.id), i);
    }
  }

  private differsFromPrepared(prepared: PreparedHostSnapshot): boolean {
    if (this.perProjectLimitValue !== prepared.perProjectLimit) return true;
    if (this.truncatedSet.size !== prepared.truncated.length) return true;
    for (const id of prepared.truncated) {
      if (!this.truncatedSet.has(id)) return true;
    }
    if (!deepEqualJson(this.referenceStatusesMap, prepared.referenceStatuses)) return true;
    if (this.rowsByKey.size !== prepared.runs.length) return true;
    for (const row of prepared.runs) {
      const prev = this.rowsByKey.get(hostRowKey(row.projectId, row.id));
      if (!prev || !deepEqualJson(prev, row)) return true;
    }
    return false;
  }

  /** Fold one `run-summary` or `run-deleted` frame into the host's index. */
  applyChange(change: HostIndexChange): HostIndexApplyResult {
    const project = change.project;
    const key = hostRowKey(project, change.type === 'run' ? change.run.id : change.id);
    const previous = this.rowsByKey.get(key);
    const truncated = this.truncatedSet.has(project);

    if (change.type === 'deleted') {
      if (!previous) return { changed: false, reconcile: false };
      this.removeRowInternal(key, previous);
      this.sortedDirty = true;
      return { changed: true, reconcile: truncated && previous.archived };
    }

    if (change.run.delegation?.role === 'worker') {
      if (!previous) return { changed: false, reconcile: false };
      this.removeRowInternal(key, previous);
      this.sortedDirty = true;
      return { changed: true, reconcile: false };
    }

    const next: HostRunIndexEntry = { ...change.run, hostId: this.hostId, projectId: project };
    if (previous) {
      return this.applyExistingRowChange(key, previous, next, truncated);
    }
    return this.applyNewRowChange(next, truncated);
  }

  private applyExistingRowChange(
    key: string,
    previous: HostRunIndexEntry,
    next: HostRunIndexEntry,
    truncated: boolean,
  ): HostIndexApplyResult {
    if (deepEqualJson(previous, next)) return { changed: false, reconcile: false };
    this.replaceRowInternal(key, previous, next);
    if (!this.sortedDirty && previous.createdAt === next.createdAt) {
      const idx = this.sortedIndexByKey.get(key);
      if (idx !== undefined) this.sortedRunsCache[idx] = next;
      else this.sortedDirty = true;
    } else {
      this.sortedDirty = true;
    }
    const limit = this.perProjectLimitValue;
    const archivedCount = this.archivedCountByProject.get(next.projectId) ?? 0;
    const boundary = previous.archived !== next.archived
      && (truncated || (limit !== undefined && archivedCount > limit));
    return { changed: true, reconcile: boundary };
  }

  private applyNewRowChange(next: HostRunIndexEntry, truncated: boolean): HostIndexApplyResult {
    const project = next.projectId;
    const projectKnown = this.keysByProject.has(project)
      || truncated
      || Object.prototype.hasOwnProperty.call(this.referenceStatusesMap, project);
    if (truncated) {
      return this.applyToTruncatedWindow(next);
    }
    this.insertRowInternal(next);
    this.sortedDirty = true;
    const limit = this.perProjectLimitValue;
    const archivedCount = this.archivedCountByProject.get(project) ?? 0;
    const exceeded = next.archived && limit !== undefined && archivedCount > limit;
    return { changed: true, reconcile: exceeded || !projectKnown };
  }

  /** Apply one project's live usage tick in O(live runs) without invalidating sort order. */
  applyUsage(project: string, usage: Readonly<Record<string, ProcessUsage>>): boolean {
    const prevLive = this.liveUsageKeysByProject.get(project);
    const nextLive = new Set<string>();
    let changed = false;

    for (const [runId, sample] of Object.entries(usage)) {
      const key = hostRowKey(project, runId);
      const row = this.rowsByKey.get(key);
      if (!row) continue;
      nextLive.add(key);
      if (deepEqualJson(row.usage, sample)) continue;
      const updated: HostRunIndexEntry = { ...row, usage: sample };
      this.rowsByKey.set(key, updated);
      this.updateSortedSlotInPlace(key, updated);
      changed = true;
    }

    if (prevLive) {
      for (const key of prevLive) {
        if (nextLive.has(key)) continue;
        const row = this.rowsByKey.get(key);
        if (!row || row.usage === undefined) continue;
        const { usage: _dropped, ...rest } = row;
        this.rowsByKey.set(key, rest);
        this.updateSortedSlotInPlace(key, rest);
        changed = true;
      }
    }

    if (nextLive.size > 0) this.liveUsageKeysByProject.set(project, nextLive);
    else this.liveUsageKeysByProject.delete(project);

    return changed;
  }

  private updateSortedSlotInPlace(key: string, row: HostRunIndexEntry): void {
    if (this.sortedDirty) return;
    const idx = this.sortedIndexByKey.get(key);
    if (idx !== undefined) {
      this.sortedRunsCache[idx] = row;
    }
  }

  /** Remove all rows, truncated flags, and reference statuses for a removed project. */
  dropProject(project: string): boolean {
    const keys = this.keysByProject.get(project);
    const hadRows = keys !== undefined && keys.size > 0;
    if (keys) {
      for (const key of keys) this.rowsByKey.delete(key);
      this.keysByProject.delete(project);
    }
    this.archivedCountByProject.delete(project);
    this.liveUsageKeysByProject.delete(project);
    this.inFlightByProject.delete(project);
    this.signalsByProject.delete(project);
    const hadTruncated = this.truncatedSet.delete(project);
    const hadStatuses = Object.prototype.hasOwnProperty.call(this.referenceStatusesMap, project);
    if (hadStatuses) {
      const next = { ...this.referenceStatusesMap };
      delete next[project];
      this.referenceStatusesMap = next;
    }
    if (hadRows) this.sortedDirty = true;
    return hadRows || hadTruncated || hadStatuses;
  }

  private applyToTruncatedWindow(row: HostRunIndexEntry): HostIndexApplyResult {
    const edge = this.windowEdge(row.projectId);
    const insideWindow = edge !== undefined && row.createdAt > edge;
    if (row.archived && !insideWindow) {
      return { changed: false, reconcile: edge !== undefined && row.createdAt === edge };
    }
    this.insertRowInternal(row);
    this.sortedDirty = true;
    return {
      changed: true,
      reconcile: row.archived || edge === undefined || row.createdAt < edge,
    };
  }

  private windowEdge(project: string): string | undefined {
    const keys = this.keysByProject.get(project);
    if (!keys) return undefined;
    let edge: string | undefined;
    for (const key of keys) {
      const row = this.rowsByKey.get(key);
      if (row && row.archived && (edge === undefined || row.createdAt < edge)) {
        edge = row.createdAt;
      }
    }
    return edge;
  }

  private insertRowInternal(row: HostRunIndexEntry): void {
    const key = hostRowKey(row.projectId, row.id);
    this.rowsByKey.set(key, row);
    let projectKeys = this.keysByProject.get(row.projectId);
    if (!projectKeys) {
      projectKeys = new Set();
      this.keysByProject.set(row.projectId, projectKeys);
    }
    projectKeys.add(key);
    if (row.archived) {
      this.archivedCountByProject.set(row.projectId, (this.archivedCountByProject.get(row.projectId) ?? 0) + 1);
    }
    if (row.usage !== undefined) {
      let liveKeys = this.liveUsageKeysByProject.get(row.projectId);
      if (!liveKeys) {
        liveKeys = new Set();
        this.liveUsageKeysByProject.set(row.projectId, liveKeys);
      }
      liveKeys.add(key);
    }
    this.changeSignal(row.projectId, undefined, row);
  }

  private replaceRowInternal(key: string, previous: HostRunIndexEntry, next: HostRunIndexEntry): void {
    this.rowsByKey.set(key, next);
    if (previous.archived !== next.archived) {
      const prevCount = this.archivedCountByProject.get(next.projectId) ?? 0;
      const nextCount = next.archived ? prevCount + 1 : Math.max(0, prevCount - 1);
      if (nextCount > 0) this.archivedCountByProject.set(next.projectId, nextCount);
      else this.archivedCountByProject.delete(next.projectId);
    }
    if (next.usage !== undefined) {
      let liveKeys = this.liveUsageKeysByProject.get(next.projectId);
      if (!liveKeys) {
        liveKeys = new Set();
        this.liveUsageKeysByProject.set(next.projectId, liveKeys);
      }
      liveKeys.add(key);
    } else if (previous.usage !== undefined) {
      const liveKeys = this.liveUsageKeysByProject.get(next.projectId);
      if (liveKeys) {
        liveKeys.delete(key);
        if (liveKeys.size === 0) this.liveUsageKeysByProject.delete(next.projectId);
      }
    }
    this.changeSignal(next.projectId, previous, next);
  }

  private removeRowInternal(key: string, previous: HostRunIndexEntry): void {
    this.rowsByKey.delete(key);
    const projectKeys = this.keysByProject.get(previous.projectId);
    if (projectKeys) {
      projectKeys.delete(key);
      if (projectKeys.size === 0) this.keysByProject.delete(previous.projectId);
    }
    if (previous.archived) {
      const nextCount = Math.max(0, (this.archivedCountByProject.get(previous.projectId) ?? 0) - 1);
      if (nextCount > 0) this.archivedCountByProject.set(previous.projectId, nextCount);
      else this.archivedCountByProject.delete(previous.projectId);
    }
    if (previous.usage !== undefined) {
      const liveKeys = this.liveUsageKeysByProject.get(previous.projectId);
      if (liveKeys) {
        liveKeys.delete(key);
        if (liveKeys.size === 0) this.liveUsageKeysByProject.delete(previous.projectId);
      }
    }
    this.changeSignal(previous.projectId, previous, undefined);
  }

  /** Call it after the row maps changed: a recount reads the project's current rows. */
  private changeSignal(projectId: string, previous: HostRunIndexEntry | undefined, next: HostRunIndexEntry | undefined): void {
    const count = (this.inFlightByProject.get(projectId) ?? 0) + inFlightDelta(previous, next);
    if (count) this.inFlightByProject.set(projectId, count);
    else this.inFlightByProject.delete(projectId);
    const signal = changeProjectSignal(this.signalsByProject.get(projectId), previous, next, () => this.projectRows(projectId));
    if (signal) this.signalsByProject.set(projectId, signal);
    else this.signalsByProject.delete(projectId);
  }

  private *projectRows(projectId: string): Iterable<HostRunIndexEntry> {
    for (const key of this.keysByProject.get(projectId) ?? []) {
      const row = this.rowsByKey.get(key);
      if (row) yield row;
    }
  }
}

/**
 * Per-stream overlay fencing concurrent SSE frames against an in-flight `/workspace/runs-index`
 * snapshot, mirroring `IndexOverlay` in `packages/web/src/api/runs-index-cache.ts`.
 */
export class HostStreamOverlay {
  generation: string | undefined;
  floor: number | undefined;
  lastSeq: number | undefined;
  private readonly changes = new Map<string, HostIndexChange>();

  private projectsDigest: string | symbol | undefined;

  recordProjectEvent(event: ParsedWorkspaceSseEvent): boolean {
    if (event.type !== 'project-updated' && event.type !== 'project-added' && event.type !== 'project-removed') return false;
    // A CLI edit may undo this push before the next snapshot, restoring the old digest.
    // A unique marker also fences any snapshot that started before this event.
    this.projectsDigest = Symbol();
    return true;
  }

  /** The first snapshot establishes the baseline. A concurrent push wins over a late read. */
  beginProjectSnapshot(): (digest: string | undefined) => boolean {
    const previous = this.projectsDigest;
    return (digest) => {
      if (digest === undefined || previous !== this.projectsDigest) return false;
      this.projectsDigest = digest;
      return previous !== undefined && previous !== digest;
    };
  }

  get pendingChangeCount(): number {
    return this.changes.size;
  }

  onReady(generation: string, seq: number): { generationChanged: boolean; missedFrames: boolean } {
    const generationChanged = this.generation !== undefined && this.generation !== generation;
    const missedFrames = !generationChanged && this.lastSeq !== undefined && seq > this.lastSeq;
    if (this.generation !== generation) {
      this.changes.clear();
      this.generation = generation;
      this.floor = seq;
    } else {
      this.floor = Math.max(this.floor ?? seq, seq);
    }
    this.lastSeq = seq;
    return { generationChanged, missedFrames };
  }

  /**
   * Record one stream change in sequence order. Set `retain: false` once the store is loaded and
   * no snapshot refresh is in flight so applied frames are not retained for the connection lifetime
   * (overlay entries are kept only while a refresh is pending/in-flight or on a gap).
   */
  record(change: HostIndexChange, options: { retain?: boolean } = {}): { accepted: boolean; gap: boolean } {
    if (this.generation === undefined) return { accepted: false, gap: false };
    if (this.lastSeq !== undefined && change.seq <= this.lastSeq) {
      return { accepted: false, gap: false };
    }
    const gap = this.lastSeq !== undefined && change.seq > this.lastSeq + 1;
    if (this.floor === undefined || gap) {
      this.floor = change.seq - 1;
    }
    this.lastSeq = change.seq;
    const retain = (options.retain ?? true) || gap;
    if (retain) {
      const id = change.type === 'run' ? change.run.id : change.id;
      const key = hostRowKey(change.project, id);
      const isWorker = change.type === 'run' && change.run.delegation?.role === 'worker';
      const held = this.changes.get(key);
      if (!isWorker || held !== undefined) {
        if (!held || held.seq < change.seq) {
          this.changes.set(key, change);
        }
      }
    }
    return { accepted: true, gap };
  }

  /** Drop a previously recorded frame once applied to a loaded store with no refresh in flight. */
  forget(change: HostIndexChange): void {
    const id = change.type === 'run' ? change.run.id : change.id;
    const key = hostRowKey(change.project, id);
    const held = this.changes.get(key);
    if (held && held.seq <= change.seq) {
      this.changes.delete(key);
    }
    this.floor = Math.max(this.floor ?? change.seq, change.seq);
  }

  dropProject(project: string): void {
    for (const [key, entry] of this.changes) {
      if (entry.project === project) this.changes.delete(key);
    }
  }

  /**
   * Replay overlay frames newer than `snapshot.eventSeq` onto `store` and prune covered frames.
   * Returns whether a follow-up snapshot refresh is needed (because the snapshot predates `floor`
   * or a replayed frame hit a truncated boundary), and whether store content changed.
   */
  reconcileSnapshot(store: HostIndexStore, snapshot: RunsIndexResponse | PreparedHostSnapshot): {
    generationMismatch: boolean;
    needsRefresh: boolean;
    changed: boolean;
  } {
    if (this.generation !== undefined && snapshot.generation !== this.generation) {
      return { generationMismatch: true, needsRefresh: true, changed: false };
    }
    const missed = this.floor !== undefined && snapshot.eventSeq < this.floor;
    let changed = isPreparedHostSnapshot(snapshot)
      ? store.replaceFromPrepared(snapshot)
      : store.replaceFromSnapshot(snapshot);
    const newer: HostIndexChange[] = [];
    for (const [key, entry] of this.changes) {
      if (entry.seq <= snapshot.eventSeq) {
        this.changes.delete(key);
      } else {
        newer.push(entry);
      }
    }
    newer.sort((a, b) => a.seq - b.seq);
    let reconcile = missed;
    let maxSeq = snapshot.eventSeq;
    for (const change of newer) {
      const applied = store.applyChange(change);
      if (applied.changed) changed = true;
      if (applied.reconcile) reconcile = true;
      if (change.seq > maxSeq) maxSeq = change.seq;
    }
    if (!reconcile) {
      this.changes.clear();
      this.floor = Math.max(this.floor ?? maxSeq, maxSeq);
    } else if (!missed) {
      this.floor = snapshot.eventSeq;
    }
    return { generationMismatch: false, needsRefresh: reconcile, changed };
  }
}

function isPreparedHostSnapshot(
  snapshot: RunsIndexResponse | PreparedHostSnapshot,
): snapshot is PreparedHostSnapshot {
  return snapshot.runs.length === 0 || 'hostId' in snapshot.runs[0]!;
}

export interface ParsedSseEvent {
  event: string;
  data: string;
}

export const DEFAULT_SSE_MAX_EVENT_BYTES = 16 * 1024 * 1024;

/**
 * Incremental WHATWG Server-Sent Events parser with bounded UTF-8 wire-byte buffering (`maxEventBytes` memory guard).
 * When a blank line ends with `\r` as the last byte of a chunk, that line ending is counted as 2 bytes (as `\r\n`) before dispatch so no frame over `maxEventBytes` is ever dispatched, CR-only delivery stays immediate, and a following `\n` adds zero bytes.
 * As a trade-off, a CR-only frame of exactly `maxEventBytes` bytes whose final `\r` ends a chunk is refused 1 byte early.
 */
export class SseEventParser {
  private readonly decoder = new TextDecoder('utf-8');
  private readonly maxEventBytes: number;
  private lineBuffer = '';
  private pendingCR = false;
  private eventType = '';
  private dataLines: string[] = [];
  private bufferedBytes = 0;

  constructor(maxEventBytes = DEFAULT_SSE_MAX_EVENT_BYTES) {
    this.maxEventBytes = maxEventBytes;
  }

  push(chunk: Uint8Array): ParsedSseEvent[] {
    const text = this.decoder.decode(chunk, { stream: true });
    return this.pushText(text);
  }

  pushText(text: string): ParsedSseEvent[] {
    if (text.length === 0) return [];
    const events: ParsedSseEvent[] = [];
    let start = 0;
    let i = 0;

    if (this.pendingCR) {
      this.pendingCR = false;
      if (text.length > 0 && text.charCodeAt(0) === 0x0a) {
        if (this.bufferedBytes > 0) this.addWireBytes(1);
        start = 1;
        i = 1;
      }
    }

    for (; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 0x0a || code === 0x0d) {
        const segment = text.slice(start, i);
        let delimiterBytes = 1;
        if (code === 0x0d) {
          if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) {
            i += 1;
            delimiterBytes = 2;
          } else if (i + 1 === text.length) {
            this.pendingCR = true;
            if (segment.length === 0 && this.lineBuffer.length === 0) {
              delimiterBytes = 2;
            }
          }
        }
        this.appendToLine(segment, delimiterBytes);
        const line = this.lineBuffer;
        this.lineBuffer = '';
        const emitted = this.processLine(line);
        if (emitted) events.push(emitted);
        start = i + 1;
      }
    }

    if (start < text.length) {
      this.appendToLine(text.slice(start), 0);
    }
    return events;
  }

  private addWireBytes(bytes: number): void {
    if (bytes <= 0) return;
    this.bufferedBytes += bytes;
    if (this.bufferedBytes > this.maxEventBytes) {
      throw new Error(`SSE event exceeded ${this.maxEventBytes} byte limit.`);
    }
  }

  private appendToLine(segment: string, delimiterBytes: number): void {
    const wireBytes = (segment.length > 0 ? Buffer.byteLength(segment, 'utf8') : 0) + delimiterBytes;
    this.addWireBytes(wireBytes);
    if (segment.length > 0) this.lineBuffer += segment;
  }

  private processLine(line: string): ParsedSseEvent | undefined {
    if (line.length === 0) {
      const emitted = this.dataLines.length > 0
        ? { event: this.eventType || 'message', data: this.dataLines.join('\n') }
        : undefined;
      this.eventType = '';
      this.dataLines = [];
      this.bufferedBytes = 0;
      return emitted;
    }
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      this.eventType = value;
    } else if (field === 'data') {
      this.dataLines.push(value);
    }
    return undefined;
  }
}

const snapshotHeaderSchema = runsIndexResponseSchema.omit({ runs: true });

export function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function parseProjectIdField(rawData: string): string | undefined {
  const parsed = parseJsonSafe(rawData) as { id?: unknown } | null | undefined;
  return typeof parsed?.id === 'string' && parsed.id.length > 0 ? parsed.id : undefined;
}

export function createTimedAbort(parent: AbortSignal, timeoutMs: number): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parent.reason);
  };
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, cleanup: () => undefined };
  }
  parent.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Host index request timed out.', 'TimeoutError'));
  }, timeoutMs);
  timer.unref();
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
  };
}

/**
 * Parse and validate a host snapshot in bounded slices (`sliceSize` rows per turn), yielding with
 * `setImmediate` between slices so a 20,000-row snapshot never stalls the main server event loop.
 */
export async function parseHostSnapshotInSlices(
  hostId: string,
  text: string,
  sliceSize: number,
  isCancelled: () => boolean,
): Promise<PreparedHostSnapshot | undefined> {
  const decoded = parseJsonSafe(text);
  if (typeof decoded !== 'object' || decoded === null || !Array.isArray((decoded as { runs?: unknown }).runs)) {
    return undefined;
  }
  const header = snapshotHeaderSchema.safeParse(decoded);
  if (!header.success) return undefined;

  const rawRuns = (decoded as { runs: unknown[] }).runs;
  const stamped: HostRunIndexEntry[] = [];

  for (let offset = 0; offset < rawRuns.length; offset += sliceSize) {
    if (isCancelled()) return undefined;
    const end = Math.min(rawRuns.length, offset + sliceSize);
    for (let i = offset; i < end; i += 1) {
      const parsedRow = runIndexEntrySchema.safeParse(rawRuns[i]);
      if (!parsedRow.success) return undefined;
      if (parsedRow.data.delegation?.role === 'worker') continue;
      stamped.push({ ...parsedRow.data, hostId });
    }
    if (end < rawRuns.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  if (isCancelled()) return undefined;
  return {
    runs: stamped,
    referenceStatuses: header.data.referenceStatuses,
    perProjectLimit: header.data.perProjectLimit,
    truncated: header.data.truncated,
    generation: header.data.generation,
    eventSeq: header.data.eventSeq,
    projectsDigest: header.data.projectsDigest,
  };
}

/** Linear k-way merge of already newest-first host stores (no full re-sort). */
export function mergeSortedHostStores(stores: readonly HostIndexStore[]): HostRunIndexEntry[] {
  const lists: Array<readonly HostRunIndexEntry[]> = [];
  let total = 0;
  for (const store of stores) {
    const sorted = store.getSortedRuns();
    if (sorted.length > 0) {
      lists.push(sorted);
      total += sorted.length;
    }
  }
  if (lists.length === 0) return [];
  if (lists.length === 1) return [...lists[0]!];

  const merged: HostRunIndexEntry[] = [];
  const cursors = new Int32Array(lists.length);
  const kCount = lists.length;

  for (let out = 0; out < total; out += 1) {
    let bestIdx = -1;
    let bestCreatedAt = '';
    for (let k = 0; k < kCount; k += 1) {
      const list = lists[k]!;
      const pos = cursors[k]!;
      if (pos < list.length) {
        const ts = list[pos]!.createdAt;
        if (bestIdx === -1 || ts > bestCreatedAt) {
          bestIdx = k;
          bestCreatedAt = ts;
        }
      }
    }
    const winnerPos = cursors[bestIdx]!;
    merged.push(lists[bestIdx]![winnerPos]!);
    cursors[bestIdx] = winnerPos + 1;
  }
  return merged;
}

export function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): undefined {
  if (timer !== undefined) clearTimeout(timer);
  return undefined;
}

export type ParsedWorkspaceSseEvent =
  | { type: 'ready'; generation: string; seq: number }
  | { type: 'invalid-ready' }
  | { type: 'change'; change: HostIndexChange }
  | { type: 'usage'; project: string; usage: Readonly<Record<string, ProcessUsage>> }
  | { type: 'project-removed'; projectId: string }
  | { type: 'project-added' | 'project-updated' | 'project-refresh' }
  | { type: 'ignore' };

export function parseWorkspaceSseEvent(sse: ParsedSseEvent): ParsedWorkspaceSseEvent {
  switch (sse.event) {
    case 'ready': {
      const parsed = workspaceReadyEventSchema.safeParse(parseJsonSafe(sse.data));
      if (!parsed.success) return { type: 'invalid-ready' };
      return { type: 'ready', generation: parsed.data.generation, seq: parsed.data.seq };
    }
    case 'run-summary': {
      const parsed = workspaceRunSummaryEventSchema.safeParse(parseJsonSafe(sse.data));
      if (!parsed.success) return { type: 'ignore' };
      return {
        type: 'change',
        change: { type: 'run', project: parsed.data.project, seq: parsed.data.seq, run: parsed.data.run },
      };
    }
    case 'run-deleted': {
      const parsed = workspaceRunDeletedEventSchema.safeParse(parseJsonSafe(sse.data));
      if (!parsed.success) return { type: 'ignore' };
      return {
        type: 'change',
        change: { type: 'deleted', project: parsed.data.project, seq: parsed.data.seq, id: parsed.data.id },
      };
    }
    case 'usage': {
      const parsed = workspaceUsageEventSchema.safeParse(parseJsonSafe(sse.data));
      if (!parsed.success) return { type: 'ignore' };
      return { type: 'usage', project: parsed.data.project, usage: parsed.data.usage };
    }
    case 'project-removed': {
      const projectId = parseProjectIdField(sse.data);
      return projectId ? { type: 'project-removed', projectId } : { type: 'ignore' };
    }
    case 'project-updated':
      return parseProjectIdField(sse.data) ? { type: 'project-updated' } : { type: 'ignore' };
    case 'project-added': {
      const data = parseJsonSafe(sse.data) as { project?: { id?: unknown } } | null;
      const id = data?.project?.id;
      return typeof id === 'string' && id.length > 0 ? { type: 'project-added' } : { type: 'ignore' };
    }
    case 'project-ready':
    case 'cockpit-row-labels-changed':
      return { type: 'project-refresh' };
    default:
      return { type: 'ignore' };
  }
}
