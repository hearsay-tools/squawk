import { replaceEqualDeep } from '@tanstack/react-query'
import type {
  HostRunIndexEntry,
  HostsRunsIndexResponse,
  ProcessUsage,
  RunIndexEntry,
  RunsIndexResponse,
  RunSummary,
} from '@open-mercato/cezar-api-client'

import { isOpenWorkerStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'
import type { OpenWorkersByProject } from '@open-mercato/cezar-api-client/contract/workspace-events'

import {
  carryHostSignals,
  replaceHostSignalsForSlice,
  updateHostSignalsForDeltas,
  type HostSignalRowDelta,
} from '@/lib/host-signals'

/**
 * The workspace and remote-host runs indexes as caches that stream frames patch
 * (hearsay-tools/cezarion#2729, hearsay-tools/squawk#4541).
 *
 * Pure: every function takes the cached index answer and returns the next one, or the same
 * object when nothing changed. `runs-index-sync.ts` wires both caches to the query cache.
 *
 * Local rows are keyed by `(projectId, id)`; remote host rows are keyed by `(hostId, projectId, id)`.
 * Both share one row-batching, truncated-window, usage-patching, and generation/seq overlay engine.
 */

/** One run frame from the workspace stream, reduced to what the index needs. */
export type IndexChange =
  | { type: 'run'; project: string; seq: number; run: RunSummary }
  | { type: 'deleted'; project: string; seq: number; id: string }

/** One remote-host run frame from the workspace stream, keyed by `(hostId, project, id)`. */
export type HostIndexChange =
  | { type: 'run'; hostId: string; project: string; seq: number; run: RunSummary }
  | { type: 'deleted'; hostId: string; project: string; seq: number; id: string }

/** A patched local index, and whether only a full snapshot can make it exact. */
export interface IndexPatch {
  index: RunsIndexResponse
  reconcile: boolean
}

/** A patched remote-hosts index, plus whether full/per-host reconciliation or projects refresh is needed. */
export interface HostsIndexPatch {
  index: HostsRunsIndexResponse
  reconcile: boolean
  reconcileHosts: string[]
  /** True when a row arrived for a host project not yet in `/api/v1/hosts/projects`. */
  refreshProjects?: boolean | undefined
}

/** The overlay key of a local row: `id` is unique only within one project. */
export function indexKey(project: string, id: string): string {
  return JSON.stringify([project, id])
}

/** The key of a remote-host row: `(hostId, projectId, id)`. */
export function hostIndexKey(hostId: string, project: string, id: string): string {
  return JSON.stringify([hostId, project, id])
}

function changeId(change: { type: 'run'; run: RunSummary } | { type: 'deleted'; id: string }): string {
  return change.type === 'run' ? change.run.id : change.id
}

function withRuns(index: RunsIndexResponse, runs: RunIndexEntry[]): RunsIndexResponse {
  return { ...index, runs }
}

function archivedCount<R extends RunIndexEntry>(
  runs: readonly R[],
  inScope: (row: R) => boolean,
): number {
  let count = 0
  for (const row of runs) if (inScope(row) && row.archived) count += 1
  return count
}

/** Cached two-level `(scope → (id → index))` lookup per runs array, reused in O(1) across replace-only flushes. */
const cachedPositions = new WeakMap<readonly RunIndexEntry[], Map<string, Map<string, number>>>()
/** Cached `(scope → Set<id>)` of rows currently carrying live `usage`, so usage ticks are O(|active|). */
const cachedLiveUsage = new WeakMap<readonly RunIndexEntry[], Map<string, Set<string>>>()

function buildIndexTables<R extends RunIndexEntry>(
  runs: readonly R[],
  scopeOf: (row: R) => string,
): { positions: Map<string, Map<string, number>>; liveUsage: Map<string, Set<string>> } {
  const positions = new Map<string, Map<string, number>>()
  const liveUsage = new Map<string, Set<string>>()
  for (let at = 0; at < runs.length; at += 1) {
    const row = runs[at]!
    const scope = scopeOf(row)
    let inner = positions.get(scope)
    if (!inner) {
      inner = new Map<string, number>()
      positions.set(scope, inner)
    }
    inner.set(row.id, at)
    if (row.usage !== undefined) {
      let live = liveUsage.get(scope)
      if (!live) {
        live = new Set<string>()
        liveUsage.set(scope, live)
      }
      live.add(row.id)
    }
  }
  cachedPositions.set(runs, positions)
  cachedLiveUsage.set(runs, liveUsage)
  return { positions, liveUsage }
}

/** One lazy array copy shared by every patch in a flush. Replace preserves positions in O(1). */
class IndexBatch<R extends RunIndexEntry> {
  runs: R[]
  private copied = false
  private positions: Map<string, Map<string, number>>
  private liveUsage: Map<string, Set<string>>
  private liveUsageCopied = false
  private readonly scopeOf: (row: R) => string

  constructor(runs: R[], scopeOf: (row: R) => string) {
    this.runs = runs
    this.scopeOf = scopeOf
    const existingPositions = cachedPositions.get(runs)
    const existingLive = cachedLiveUsage.get(runs)
    if (existingPositions && existingLive) {
      this.positions = existingPositions
      this.liveUsage = existingLive
    } else {
      const built = buildIndexTables(runs, scopeOf)
      this.positions = built.positions
      this.liveUsage = built.liveUsage
    }
  }

  private reindex(): void {
    const built = buildIndexTables(this.runs, this.scopeOf)
    this.positions = built.positions
    this.liveUsage = built.liveUsage
    this.liveUsageCopied = true
  }

  private mutableLiveUsage(): Map<string, Set<string>> {
    if (!this.liveUsageCopied) {
      const next = new Map<string, Set<string>>()
      for (const [scope, ids] of this.liveUsage) next.set(scope, new Set(ids))
      this.liveUsage = next
      this.liveUsageCopied = true
      if (this.copied) cachedLiveUsage.set(this.runs, this.liveUsage)
    }
    return this.liveUsage
  }

  at(scope: string, id: string): number {
    return this.positions.get(scope)?.get(id) ?? -1
  }

  liveUsageIds(scope: string): ReadonlySet<string> | undefined {
    return this.liveUsage.get(scope)
  }

  setLiveUsage(scope: string, id: string, present: boolean): void {
    const map = this.mutableLiveUsage()
    if (present) {
      let set = map.get(scope)
      if (!set) {
        set = new Set<string>()
        map.set(scope, set)
      }
      set.add(id)
    } else {
      const set = map.get(scope)
      if (!set) return
      set.delete(id)
      if (set.size === 0) map.delete(scope)
    }
  }

  private mutable(): R[] {
    if (!this.copied) {
      this.runs = [...this.runs]
      this.copied = true
      // Replace leaves every row's index unchanged, so the new array can reuse the position map in O(1).
      cachedPositions.set(this.runs, this.positions)
      cachedLiveUsage.set(this.runs, this.liveUsage)
    }
    return this.runs
  }

  replace(at: number, row: R): R[] {
    const prev = this.runs[at]
    this.mutable()[at] = row
    if ((prev?.usage !== undefined) !== (row.usage !== undefined)) {
      this.setLiveUsage(this.scopeOf(row), row.id, row.usage !== undefined)
    }
    return this.runs
  }

  remove(at: number): R[] {
    this.mutable().splice(at, 1)
    this.reindex()
    return this.runs
  }

  insert(row: R): R[] {
    const at = this.runs.findIndex((r) => (r.createdAt ?? '').localeCompare(row.createdAt) < 0)
    this.mutable().splice(at < 0 ? this.runs.length : at, 0, row)
    this.reindex()
    return this.runs
  }
}

export type IndexBatchPatch =
  | { type: 'change'; change: IndexChange }
  | { type: 'usage'; project: string; usage: Readonly<Record<string, ProcessUsage>> }

export type HostIndexBatchPatch =
  | { type: 'change'; change: HostIndexChange }
  | { type: 'usage'; hostId: string; project: string; usage: Readonly<Record<string, ProcessUsage>> }

/** Lookup whether `(hostId, project)` is known to the hosts/projects registry (`undefined` = fall back to index rows). */
export type HostProjectKnown = (hostId: string, project: string) => boolean | undefined

const localRowScope = (row: RunIndexEntry) => row.projectId
const hostScopeKey = (hostId: string, project: string) => `${hostId}\u0000${project}`
const hostRowScope = (row: HostRunIndexEntry) => hostScopeKey(row.hostId, row.projectId)

/** O(1) membership check for `(hostId, projectId, id)` against the cached host-index position table. */
export function hasHostIndexRow(
  runs: readonly HostRunIndexEntry[],
  hostId: string,
  projectId: string,
  id: string,
): boolean {
  if (runs.length === 0) return false
  const positions = cachedPositions.get(runs) ?? buildIndexTables(runs, hostRowScope).positions
  return positions.get(hostScopeKey(hostId, projectId))?.has(id) ?? false
}

/** Apply ordered frames with the same row sharing and reconciliation rules as single patches. */
export function applyIndexBatch(index: RunsIndexResponse, patches: readonly IndexBatchPatch[], registry?: ReadonlySet<string>): IndexPatch {
  const batch = new IndexBatch(index.runs, localRowScope)
  let next = index
  let reconcile = false
  for (const patch of patches) {
    if (patch.type === 'usage') next = applyLocalUsage(next, patch.project, patch.usage, batch)
    else {
      const result = applyLocalChange(next, patch.change, registry, batch)
      next = result.index
      reconcile ||= result.reconcile
    }
  }
  return { index: next, reconcile }
}

/** Apply ordered remote-host frames using the same row-sharing and window rules as the local index. */
export function applyHostsIndexBatch(
  index: HostsRunsIndexResponse,
  patches: readonly HostIndexBatchPatch[],
  isKnownHostProject?: HostProjectKnown,
): HostsIndexPatch {
  const batch = new IndexBatch(index.runs, hostRowScope)
  let runs = index.runs
  const reconcileHosts = new Set<string>()
  const signalDeltas: HostSignalRowDelta[] = []
  let refreshProjects = false
  for (const patch of patches) {
    if (patch.type === 'usage') {
      runs = applyScopedUsage(runs, hostScopeKey(patch.hostId, patch.project), patch.usage, batch)
      continue
    }
    const { hostId, project } = patch.change
    const hostState = index.hosts.find((host) => host.id === hostId)
    if (!hostState || !hostState.loaded) {
      reconcileHosts.add(hostId)
      continue
    }
    const known = isKnownHostProject?.(hostId, project)
    if (patch.change.type === 'run' && known === false) refreshProjects = true
    const result = applyScopedChange(
      runs,
      patch.change,
      {
        scope: hostScopeKey(hostId, project),
        id: changeId(patch.change),
        inScope: (row) => row.hostId === hostId && row.projectId === project,
        truncated: hostState.truncated.includes(project),
        perProjectLimit: hostState.perProjectLimit,
        // Keep new rows of a newly added host project instead of dropping them and looping `?hostId=`;
        // `refreshProjects` triggers a single exact `/hosts/projects` refresh for metadata.
        isKnownScope: () => true,
        buildRow: (run) => ({ hostId, projectId: project, ...run }),
        onDelta: (previous, next) => signalDeltas.push({ hostId, projectId: project, previous, next }),
      },
      batch,
    )
    runs = result.runs
    if (result.reconcile) reconcileHosts.add(hostId)
  }
  if (runs !== index.runs) {
    if (signalDeltas.length === 0) carryHostSignals(index.runs, runs)
    else updateHostSignalsForDeltas(index.runs, runs, signalDeltas)
  }
  const next = runs === index.runs ? index : { ...index, runs }
  return { index: next, reconcile: false, reconcileHosts: [...reconcileHosts], refreshProjects }
}

/**
 * Whether the index may take rows of `project` without a snapshot. `registry` is the id set of
 * the registered projects when the cockpit holds it. Without it, a project is known when the index
 * already holds one of its rows.
 */
function isKnownProject(index: RunsIndexResponse, project: string, registry: ReadonlySet<string> | undefined): boolean {
  if (registry) return registry.has(project)
  return index.runs.some((row) => row.projectId === project)
}

/**
 * Fold one run frame into the index.
 *
 * - Membership is root-only: a worker row never enters, and a row that turns into a worker leaves.
 * - Update replaces the row in place and keeps the old object when the rows are deep-equal.
 * - Create inserts at the row's `createdAt` position.
 * - Archive and unarchive are exact for a project that is not truncated. In a truncated project,
 *   they move the window boundary: the row is patched and the result asks for a reconciliation.
 *   A row a truncated index does not hold is placed by the window edge (`applyToTruncatedWindow`).
 * - Delete removes the row. Deleting an archived row of a truncated project asks for a
 *   reconciliation, because the next archived row enters the window. A delete of a row the index
 *   does not hold cannot be placed (it may be a worker) and changes nothing: a `truncated` it
 *   made stale heals at the next reconciliation or backstop read.
 * - A frame of a project the cockpit does not know is not applied and asks for a reconciliation.
 */
export function applyIndexChange(
  index: RunsIndexResponse,
  change: IndexChange,
  registry?: ReadonlySet<string>,
): IndexPatch {
  return applyLocalChange(index, change, registry, new IndexBatch(index.runs, localRowScope))
}

export function applyHostsIndexChange(
  index: HostsRunsIndexResponse,
  change: HostIndexChange,
  isKnownHostProject?: HostProjectKnown,
): HostsIndexPatch {
  return applyHostsIndexBatch(index, [{ type: 'change', change }], isKnownHostProject)
}

interface ScopedChangeRule<R extends RunIndexEntry> {
  scope: string
  id: string
  inScope: (row: R) => boolean
  truncated: boolean
  perProjectLimit: number | undefined
  isKnownScope: () => boolean
  buildRow: (run: RunSummary) => R
  onDelta?: (previous: R | undefined, next: R | undefined) => void
}

function removeScopedRow<R extends RunIndexEntry>(
  runs: R[],
  at: number,
  previous: R | undefined,
  reconcile: boolean,
  rule: ScopedChangeRule<R>,
  batch: IndexBatch<R>,
): { runs: R[]; reconcile: boolean } {
  if (!previous) return { runs, reconcile: false }
  rule.onDelta?.(previous, undefined)
  return { runs: batch.remove(at), reconcile }
}

function applyScopedChange<R extends RunIndexEntry>(
  runs: R[],
  change: { type: 'run'; run: RunSummary } | { type: 'deleted'; id: string },
  rule: ScopedChangeRule<R>,
  batch: IndexBatch<R>,
): { runs: R[]; reconcile: boolean } {
  const at = batch.at(rule.scope, rule.id)
  const previous = at >= 0 ? runs[at] : undefined

  if (change.type === 'deleted') {
    return removeScopedRow(runs, at, previous, Boolean(rule.truncated && previous?.archived), rule, batch)
  }

  const { run } = change
  if (run.delegation?.role === 'worker') {
    return removeScopedRow(runs, at, previous, false, rule, batch)
  }
  if (!previous && !rule.isKnownScope()) return { runs, reconcile: true }

  const row = replaceEqualDeep(previous, rule.buildRow(run)) as R
  if (previous) {
    if (row === previous) return { runs, reconcile: false }
    rule.onDelta?.(previous, row)
    const nextRuns = batch.replace(at, row)
    // Archive or unarchive: the window of a truncated project moves; a project that was complete
    // becomes truncated once it holds more archived rows than the window.
    const boundary = previous.archived !== row.archived
      && (rule.truncated || (rule.perProjectLimit !== undefined && archivedCount(nextRuns, rule.inScope) > rule.perProjectLimit))
    return { runs: nextRuns, reconcile: boundary }
  }
  if (rule.truncated) return applyToTruncatedWindow(runs, row, rule.inScope, batch, rule.onDelta)
  rule.onDelta?.(undefined, row)
  const nextRuns = batch.insert(row)
  return {
    runs: nextRuns,
    reconcile: row.archived && rule.perProjectLimit !== undefined && archivedCount(nextRuns, rule.inScope) > rule.perProjectLimit,
  }
}

function applyLocalChange(
  index: RunsIndexResponse,
  change: IndexChange,
  registry: ReadonlySet<string> | undefined,
  batch: IndexBatch<RunIndexEntry>,
): IndexPatch {
  const { project } = change
  const result = applyScopedChange(
    index.runs,
    change,
    {
      scope: project,
      id: changeId(change),
      inScope: (row) => row.projectId === project,
      truncated: index.truncated.includes(project),
      perProjectLimit: index.perProjectLimit,
      isKnownScope: () => isKnownProject(index, project, registry),
      buildRow: (run) => ({ projectId: project, ...run }),
    },
    batch,
  )
  return { index: result.runs === index.runs ? index : withRuns(index, result.runs), reconcile: result.reconcile }
}

/** The `createdAt` of the oldest archived row a truncated project still holds: the window edge. */
function windowEdge<R extends RunIndexEntry>(runs: readonly R[], inScope: (row: R) => boolean): string | undefined {
  let edge: string | undefined
  for (const row of runs) {
    if (inScope(row) && row.archived && (edge === undefined || row.createdAt < edge)) edge = row.createdAt
  }
  return edge
}

/**
 * A row the index does not hold, in a truncated project. The window edge tells where it was:
 *
 * - unarchived and older than the edge: it was unarchived from beyond the window, so the project
 *   may no longer be truncated. Insert it and reconcile.
 * - unarchived otherwise: a create. Insert it; the window is unchanged.
 * - archived and newer than the edge: it belongs in the window, and the window's oldest row leaves.
 *   Insert it and reconcile.
 * - archived otherwise: beyond the window. It stays out.
 *
 * With no held archived row there is no edge, so an unarchived row reconciles to stay honest.
 */
function applyToTruncatedWindow<R extends RunIndexEntry>(
  runs: R[],
  row: R,
  inScope: (candidate: R) => boolean,
  batch: IndexBatch<R>,
  onDelta?: (previous: R | undefined, next: R | undefined) => void,
): { runs: R[]; reconcile: boolean } {
  const edge = windowEdge(runs, inScope)
  const insideWindow = edge !== undefined && row.createdAt > edge
  if (row.archived && !insideWindow) return { runs, reconcile: false }
  onDelta?.(undefined, row)
  return { runs: batch.insert(row), reconcile: row.archived || edge === undefined || row.createdAt < edge }
}

/**
 * One project's live usage tick. It is the complete set of that project's samples: a row with a
 * sample takes it, and a row without one loses its old sample. An empty tick clears the project.
 */
export function applyIndexUsage(
  index: RunsIndexResponse,
  project: string,
  usage: Readonly<Record<string, ProcessUsage>>,
): RunsIndexResponse {
  return applyLocalUsage(index, project, usage, new IndexBatch(index.runs, localRowScope))
}

export function applyHostsIndexUsage(
  index: HostsRunsIndexResponse,
  hostId: string,
  project: string,
  usage: Readonly<Record<string, ProcessUsage>>,
): HostsRunsIndexResponse {
  return applyHostsIndexBatch(index, [{ type: 'usage', hostId, project, usage }]).index
}

function applyScopedUsage<R extends RunIndexEntry>(
  runs: R[],
  scope: string,
  usage: Readonly<Record<string, ProcessUsage>>,
  batch: IndexBatch<R>,
): R[] {
  let changed = false
  // 1. Update rows that have a sample in this tick (O(|usage|)).
  for (const [id, sample] of Object.entries(usage)) {
    const at = batch.at(scope, id)
    if (at < 0) continue
    const row = batch.runs[at]!
    const next = replaceEqualDeep(row.usage, sample) as ProcessUsage
    if (next === row.usage) continue
    batch.replace(at, { ...row, usage: next })
    changed = true
  }
  // 2. Clear rows in this scope that previously carried usage and are absent from this tick.
  const prevLive = batch.liveUsageIds(scope)
  if (prevLive) {
    for (const id of [...prevLive]) {
      if (Object.prototype.hasOwnProperty.call(usage, id)) continue
      const at = batch.at(scope, id)
      if (at < 0) continue
      const row = batch.runs[at]!
      if (row.usage === undefined) continue
      const { usage: _dropped, ...rest } = row
      batch.replace(at, rest as R)
      changed = true
    }
  }
  return changed ? batch.runs : runs
}

function applyLocalUsage(
  index: RunsIndexResponse,
  project: string,
  usage: Readonly<Record<string, ProcessUsage>>,
  batch: IndexBatch<RunIndexEntry>,
): RunsIndexResponse {
  const nextRuns = applyScopedUsage(index.runs, project, usage, batch)
  return nextRuns === index.runs ? index : withRuns(index, nextRuns)
}

/** The root of a frame's worker while the worker is open, else undefined. */
function openWorkerRoot(change: IndexChange): string | undefined {
  if (change.type === 'deleted' || change.run.archived || !isOpenWorkerStatus(change.run.status)) return undefined
  return change.run.delegation?.role === 'worker' ? change.run.delegation.parentRunId : undefined
}

/**
 * Fold one run frame into the open workers of the roots. The last worker that settles, is archived
 * or is deleted takes its root's entry with it. A project without a key is unknown, and stays so
 * until a snapshot confirms it: one frame does not say what its other tasks own.
 */
export function applyOpenWorkers(held: OpenWorkersByProject, change: IndexChange): OpenWorkersByProject {
  if (!Object.hasOwn(held, change.project)) return held
  const roots = held[change.project]!
  const id = changeId(change)
  const owner = openWorkerRoot(change)
  const next: Array<[string, string[]]> = []
  let changed = false
  for (const [root, workers] of Object.entries(roots)) {
    const kept = root === owner ? workers : workers.filter((worker) => worker !== id)
    const gone = kept.length === 0 || (change.type === 'deleted' && root === id)
    changed ||= gone || kept.length !== workers.length
    if (!gone) next.push([root, kept])
  }
  if (owner !== undefined) {
    const entry = next.find(([root]) => root === owner)
    if (!entry) next.push([owner, [id]])
    else if (!entry[1].includes(id)) entry[1] = [...entry[1], id].sort()
    else if (!changed) return held
    changed = true
  }
  return changed ? { ...held, [change.project]: Object.fromEntries(next) } : held
}

/**
 * The index as the cache holds it. `retainedOwners` names the projects whose open workers come from an
 * earlier snapshot, and places that snapshot in the stream. The snapshot of the index confirmed every
 * other project. The facts are in one object: a cancelled read that never enters the cache moves neither.
 */
export interface CachedRunsIndex extends RunsIndexResponse {
  retainedOwners?: Record<string, { generation: string; seq: number }> | undefined
}

/** The snapshot that confirmed the open workers of `project`. */
function confirmedAt({ retainedOwners = {}, generation, eventSeq }: CachedRunsIndex, project: string): { generation: string; seq: number } {
  return Object.hasOwn(retainedOwners, project) ? retainedOwners[project]! : { generation, seq: eventSeq }
}

/**
 * Apply frames of the index's generation to its open workers. `eventSeq` alone does not fence them: a
 * snapshot that could not read a project moves `eventSeq`, and leaves that project's frames out.
 */
export function applyOwnershipFrames(index: CachedRunsIndex, changes: readonly IndexChange[]): OpenWorkersByProject | undefined {
  if (!index.openWorkers) return undefined
  return changes.reduce((held, change) => {
    const confirmed = confirmedAt(index, change.project)
    const included = confirmed.generation === index.generation && change.seq <= confirmed.seq
    return included ? held : applyOpenWorkers(held, change)
  }, index.openWorkers)
}

/**
 * The snapshot with the last confirmed open workers of each project it could not read, and the
 * recorded frames on top. Call it before the merge, which drops the frames the snapshot covers. An
 * older server sends none at all, and none are then kept.
 */
export function retainOwnership(overlay: IndexOverlay<IndexChange>, previous: CachedRunsIndex | undefined, snapshot: RunsIndexResponse): CachedRunsIndex {
  const { openWorkers, generation } = snapshot
  if (!openWorkers) return snapshot
  const retained = previous ? Object.entries(previous.openWorkers ?? {}).filter(([project]) => !Object.hasOwn(openWorkers, project)) : []
  const index: CachedRunsIndex = retained.length === 0 ? snapshot : {
    ...snapshot,
    openWorkers: Object.fromEntries([...retained, ...Object.entries(openWorkers)]),
    retainedOwners: Object.fromEntries(retained.map(([project]) => [project, confirmedAt(previous!, project)])),
  }
  const frames = [...overlay.changes.values()].filter((entry) => entry.generation === generation).sort((a, b) => a.seq - b.seq)
  return { ...index, openWorkers: applyOwnershipFrames(index, frames) }
}

/** A removed project leaves the index whole: its rows, its read and truncation flags, its open workers and its statuses. */
export function dropIndexProject(index: RunsIndexResponse, project: string): RunsIndexResponse {
  const runs = index.runs.filter((row) => row.projectId !== project)
  const truncated = index.truncated.filter((id) => id !== project)
  const unread = index.unread?.filter((id) => id !== project)
  const hasStatuses = Object.prototype.hasOwnProperty.call(index.referenceStatuses, project)
  const { openWorkers } = index
  const hasOwnership = openWorkers !== undefined && Object.hasOwn(openWorkers, project)
  if (
    runs.length === index.runs.length
    && truncated.length === index.truncated.length
    && unread?.length === index.unread?.length
    && !hasStatuses
    && !hasOwnership
  ) return index
  const referenceStatuses = { ...index.referenceStatuses }
  delete referenceStatuses[project]
  const owned = hasOwnership
    ? { openWorkers: Object.fromEntries(Object.entries(openWorkers).filter(([id]) => id !== project)) }
    : {}
  return { ...index, runs, truncated, unread, referenceStatuses, ...owned }
}

/** A recorded frame and the generation of the stream that delivered it. */
export type OverlayEntry<C extends { seq: number } = IndexChange> = C & { generation: string }

/**
 * The frames this document heard, kept until a snapshot of their generation includes them.
 *
 * - `stream`: the generation of the stream delivering frames now, from its `ready`. Undefined
 *   from a new attachment (`overlayDetach`) until its `ready`: a frame then has no known
 *   generation and is not recorded.
 * - `lastStream`: the last generation a `ready` named. `floor` belongs to it.
 * - `floor`: within `lastStream`, every frame above it is in `changes`.
 * - `changes`: the newest frame per row key, deletes included (tombstones), each with its own
 *   generation. A merge uses only the entries of the snapshot's generation.
 */
export interface IndexOverlay<C extends { seq: number } = IndexChange> {
  stream: string | undefined
  lastStream: string | undefined
  /** The last snapshot generation that disagreed with the stream's. It asks for one
   *  reconciliation, not one per snapshot: the stream's next `ready` settles which is current. */
  mismatch: string | undefined
  floor: number | undefined
  changes: Map<string, OverlayEntry<C>>
}

export function createIndexOverlay<C extends { seq: number } = IndexChange>(): IndexOverlay<C> {
  return { stream: undefined, lastStream: undefined, mismatch: undefined, floor: undefined, changes: new Map() }
}

/** A stream `ready`. Another generation than the last one is a reset: frames of other
 *  generations leave. In the same generation, frames up to `seq` may have passed while
 *  detached, so the overlay covers only frames above it. When `seq` is omitted (the host index
 *  has its own seq sequence independent of local `ready.seq`), `floor` resets until the next
 *  host frame or snapshot establishes it. */
export function overlayReady<C extends { seq: number }>(
  overlay: IndexOverlay<C>,
  generation: string,
  seq?: number,
): void {
  if (overlay.lastStream === generation) {
    overlay.floor = seq === undefined ? undefined : Math.max(overlay.floor ?? seq, seq)
  } else {
    for (const [key, entry] of overlay.changes) if (entry.generation !== generation) overlay.changes.delete(key)
    overlay.floor = seq
  }
  overlay.stream = generation
  overlay.lastStream = generation
  overlay.mismatch = undefined
}

/** A new attachment: until its `ready`, the stream's generation is unknown. */
export function overlayDetach<C extends { seq: number }>(overlay: IndexOverlay<C>): void {
  overlay.stream = undefined
}

function overlayChangeKey(generation: string, change: IndexChange | HostIndexChange): string {
  return 'hostId' in change
    ? JSON.stringify([generation, change.hostId, change.project, changeId(change)])
    : JSON.stringify([generation, change.project, changeId(change)])
}

/**
 * Record one frame of the current stream generation. `gap` says frames before it were lost: the
 * overlay then covers only frames from this one on. Returns false, recording nothing, while the
 * stream's generation is unknown.
 */
export function overlayRecord<C extends IndexChange | HostIndexChange>(
  overlay: IndexOverlay<C>,
  change: C,
  gap = false,
): boolean {
  const generation = overlay.stream
  if (generation === undefined) return false
  if (overlay.floor === undefined || gap) overlay.floor = change.seq - 1
  const key = overlayChangeKey(generation, change)
  const held = overlay.changes.get(key)
  if (!held || held.seq < change.seq) overlay.changes.set(key, { ...change, generation })
  return true
}

/** Maximum overlay entries kept in memory without a snapshot; older entries evict and advance `floor`. */
export const OVERLAY_MAX_ENTRIES = 1_000

/**
 * Bound overlay memory for long-running sessions (such as the host index, which has no periodic
 * snapshot): evict the oldest entries above `maxEntries` and raise `overlay.floor` to the highest
 * evicted `seq` so the coverage invariant ("every frame above floor is in changes") still holds.
 */
export function pruneOverlay<C extends { seq: number }>(
  overlay: IndexOverlay<C>,
  maxEntries = OVERLAY_MAX_ENTRIES,
): void {
  if (overlay.changes.size <= maxEntries) return
  const entries = [...overlay.changes.entries()].sort((a, b) => a[1].seq - b[1].seq)
  const excess = entries.length - maxEntries
  let evictedSeq: number | undefined
  for (let i = 0; i < excess; i += 1) {
    const [key, entry] = entries[i]!
    overlay.changes.delete(key)
    if (entry.generation === overlay.lastStream) {
      evictedSeq = evictedSeq === undefined ? entry.seq : Math.max(evictedSeq, entry.seq)
    }
  }
  if (evictedSeq !== undefined) {
    overlay.floor = overlay.floor === undefined ? evictedSeq : Math.max(overlay.floor, evictedSeq)
  }
}

/** A removed project's frames must not bring its rows back at the next snapshot. */
export function overlayDropProject(overlay: IndexOverlay<IndexChange>, project: string): void {
  for (const [key, change] of overlay.changes) if (change.project === project) overlay.changes.delete(key)
}

function hasFence(snapshot: { generation?: unknown; eventSeq?: unknown }): snapshot is { generation: string; eventSeq: number } {
  return typeof snapshot.generation === 'string' && typeof snapshot.eventSeq === 'number'
}

/** Shared generation & floor check for full index snapshots. */
function fenceSnapshot<C extends { seq: number }>(
  overlay: IndexOverlay<C>,
  generation: string,
  eventSeq: number,
):
  | { mismatch: true; first: boolean }
  | { mismatch: false; covered: boolean; missed: boolean; own: Array<[string, OverlayEntry<C>]>; newer: OverlayEntry<C>[] } {
  if (overlay.stream !== undefined && overlay.stream !== generation) {
    const first = overlay.mismatch !== generation
    overlay.mismatch = generation
    return { mismatch: true, first }
  }
  const covered = overlay.lastStream === generation && overlay.floor !== undefined
  const missed = covered && eventSeq < overlay.floor!
  const own = [...overlay.changes.entries()].filter(([, entry]) => entry.generation === generation)
  const newer = own.map(([, entry]) => entry).filter((entry) => entry.seq > eventSeq).sort((a, b) => a.seq - b.seq)
  return { mismatch: false, covered, missed, own, newer }
}

/**
 * Fence a snapshot against the frames this document already applied. Every snapshot passes
 * here: the query function, the shared live read and each reconciliation.
 *
 * - Another generation than the stream's: the snapshot is from a process this stream does not
 *   hear. It is kept unpatched and asks for one reconciliation per such generation, so a stream
 *   that stays down cannot cause a read loop.
 * - Only frames of the snapshot's own generation touch it: one above `eventSeq` is newer and is
 *   laid over it; one at or below `eventSeq` is in the snapshot and leaves the overlay.
 * - A snapshot of the last stream generation older than the overlay's floor misses frames the
 *   overlay no longer holds: the result asks for one more reconciliation.
 */
export function mergeIndexSnapshot(
  overlay: IndexOverlay<IndexChange>,
  snapshot: RunsIndexResponse,
  registry?: ReadonlySet<string>,
): IndexPatch {
  if (!hasFence(snapshot)) return { index: snapshot, reconcile: false }
  const { generation, eventSeq } = snapshot
  const fenced = fenceSnapshot(overlay, generation, eventSeq)
  if (fenced.mismatch) return { index: snapshot, reconcile: fenced.first }
  const applied = applyIndexBatch(
    snapshot,
    fenced.newer.map((change) => ({ type: 'change', change })),
    registry,
  )
  for (const [key, entry] of fenced.own) if (entry.seq <= eventSeq) overlay.changes.delete(key)
  if (fenced.covered && !fenced.missed) overlay.floor = eventSeq
  return { index: applied.index, reconcile: fenced.missed || applied.reconcile }
}

/** Fence a full `GET /api/v1/hosts/runs-index` snapshot using the same overlay rules. */
export function mergeHostsIndexSnapshot(
  overlay: IndexOverlay<HostIndexChange>,
  snapshot: HostsRunsIndexResponse,
  isKnownHostProject?: HostProjectKnown,
): HostsIndexPatch {
  if (!hasFence(snapshot)) return { index: snapshot, reconcile: false, reconcileHosts: [] }
  const { generation, eventSeq } = snapshot
  const fenced = fenceSnapshot(overlay, generation, eventSeq)
  if (fenced.mismatch) return { index: snapshot, reconcile: fenced.first, reconcileHosts: [] }
  const applied = applyHostsIndexBatch(
    snapshot,
    fenced.newer.map((change) => ({ type: 'change', change })),
    isKnownHostProject,
  )
  for (const [key, entry] of fenced.own) if (entry.seq <= eventSeq) overlay.changes.delete(key)
  if (fenced.covered && !fenced.missed) overlay.floor = eventSeq
  else if (overlay.lastStream === generation && overlay.floor === undefined) overlay.floor = eventSeq
  return {
    index: applied.index,
    reconcile: fenced.missed,
    reconcileHosts: applied.reconcileHosts,
    refreshProjects: applied.refreshProjects,
  }
}

/**
 * Reuse unchanged row object references from `previous` when merging a fresh HTTP snapshot so
 * `structuralSharing: false` keeps WeakMap caches warm and avoids re-rendering unchanged rows.
 */
function reuseUnchangedRuns<R extends RunIndexEntry>(
  previous: readonly R[],
  incoming: R[],
  scopeOf: (row: R) => string,
): R[] {
  if (previous.length === 0) return incoming
  const positions = cachedPositions.get(previous) ?? buildIndexTables(previous, scopeOf).positions
  let sameArray = previous.length === incoming.length
  let reusedAny = false
  const out: R[] = []
  for (let i = 0; i < incoming.length; i += 1) {
    const row = incoming[i]!
    const prevAt = positions.get(scopeOf(row))?.get(row.id)
    const prevRow = prevAt !== undefined ? previous[prevAt] : undefined
    const shared = prevRow !== undefined ? (replaceEqualDeep(prevRow, row) as R) : row
    if (shared === prevRow) reusedAny = true
    if (sameArray && shared !== previous[i]) sameArray = false
    out.push(shared)
  }
  if (sameArray) return previous as R[]
  return reusedAny ? out : incoming
}

/** Preserve unchanged row and metadata references across local index HTTP polls. */
export function reuseSnapshotIdentity(
  previous: CachedRunsIndex | undefined,
  incoming: CachedRunsIndex,
): CachedRunsIndex {
  if (!previous || previous.generation !== incoming.generation) return incoming
  const runs = reuseUnchangedRuns(previous.runs, incoming.runs, localRowScope)
  const referenceStatuses = replaceEqualDeep(previous.referenceStatuses, incoming.referenceStatuses)
  const truncated = replaceEqualDeep(previous.truncated, incoming.truncated)
  const unread = replaceEqualDeep(previous.unread, incoming.unread)
  const openWorkers = replaceEqualDeep(previous.openWorkers, incoming.openWorkers)
  const retainedOwners = replaceEqualDeep(previous.retainedOwners, incoming.retainedOwners)
  if (
    runs === previous.runs
    && openWorkers === previous.openWorkers
    && retainedOwners === previous.retainedOwners
    && referenceStatuses === previous.referenceStatuses
    && truncated === previous.truncated
    && unread === previous.unread
    && incoming.projectsDigest === previous.projectsDigest
    && incoming.perProjectLimit === previous.perProjectLimit
    && incoming.eventSeq === previous.eventSeq
  ) {
    return previous
  }
  if (
    runs === incoming.runs
    && referenceStatuses === incoming.referenceStatuses
    && truncated === incoming.truncated
    && unread === incoming.unread
    && openWorkers === incoming.openWorkers
  ) {
    return incoming
  }
  return { ...incoming, runs, referenceStatuses, truncated, unread, ...(openWorkers ? { openWorkers } : {}) }
}

/** Preserve unchanged row and host-state references across remote-hosts index HTTP polls and slices. */
export function reuseHostsSnapshotIdentity(
  previous: HostsRunsIndexResponse | undefined,
  incoming: HostsRunsIndexResponse,
): HostsRunsIndexResponse {
  if (!previous || previous.generation !== incoming.generation) return incoming
  const runs = reuseUnchangedRuns(previous.runs, incoming.runs, hostRowScope)
  const hosts = replaceEqualDeep(previous.hosts, incoming.hosts)
  if (
    runs === previous.runs
    && hosts === previous.hosts
    && incoming.eventSeq === previous.eventSeq
    && incoming.warning === previous.warning
  ) {
    return previous
  }
  if (runs === incoming.runs && hosts === incoming.hosts) return incoming
  return { ...incoming, runs, hosts }
}

/** Merge two `createdAt`-descending lists in O(n + m), preserving existing row object references. */
function mergeSortedByCreatedAt(
  kept: readonly HostRunIndexEntry[],
  incoming: readonly HostRunIndexEntry[],
): HostRunIndexEntry[] {
  if (incoming.length === 0) return kept as HostRunIndexEntry[]
  if (kept.length === 0) return [...incoming]
  const out: HostRunIndexEntry[] = []
  let i = 0
  let j = 0
  while (i < kept.length && j < incoming.length) {
    if ((kept[i]!.createdAt ?? '') >= incoming[j]!.createdAt) out.push(kept[i++]!)
    else out.push(incoming[j++]!)
  }
  while (i < kept.length) out.push(kept[i++]!)
  while (j < incoming.length) out.push(incoming[j++]!)
  return out
}

/**
 * Merge a per-host `GET /api/v1/hosts/runs-index?hostId=<id>` answer into an existing full index.
 * A generation change escalates to a full reconciliation; otherwise only `hostId`'s state, rows,
 * and overlay entries are updated, leaving `current.eventSeq` (the full-snapshot watermark) and
 * every other host's rows untouched by reference.
 */
export function mergeHostIndexSlice(
  current: HostsRunsIndexResponse,
  slice: HostsRunsIndexResponse,
  hostId: string,
  overlay: IndexOverlay<HostIndexChange>,
  isKnownHostProject?: HostProjectKnown,
): { index: HostsRunsIndexResponse; fullReconcile: boolean; reconcileHosts: string[] } {
  if (slice.generation !== current.generation || (overlay.stream !== undefined && overlay.stream !== slice.generation)) {
    return { index: current, fullReconcile: true, reconcileHosts: [] }
  }
  const ownForHost = [...overlay.changes.entries()].filter(
    ([, entry]) => entry.generation === slice.generation && entry.hostId === hostId,
  )
  const newer = ownForHost
    .map(([, entry]) => entry)
    .filter((entry) => entry.seq > slice.eventSeq)
    .sort((a, b) => a.seq - b.seq)
  const patchedSlice = applyHostsIndexBatch(
    slice,
    newer.map((change) => ({ type: 'change', change })),
    isKnownHostProject,
  )
  for (const [key, entry] of ownForHost) if (entry.seq <= slice.eventSeq) overlay.changes.delete(key)

  const nextHost = patchedSlice.index.hosts.find((host) => host.id === hostId)
  const hadHost = current.hosts.some((host) => host.id === hostId)
  const hosts = nextHost
    ? hadHost
      ? current.hosts.map((host) => (host.id === hostId ? nextHost : host))
      : [...current.hosts, nextHost]
    : current.hosts.filter((host) => host.id !== hostId)

  const keptRuns = current.runs.filter((row) => row.hostId !== hostId)
  const sliceRuns = patchedSlice.index.runs.filter((row) => row.hostId === hostId)
  const runs = mergeSortedByCreatedAt(keptRuns, sliceRuns)
  replaceHostSignalsForSlice(current.runs, runs, hostId, sliceRuns)

  return {
    index: {
      runs,
      hosts,
      generation: current.generation,
      // Never raise the full-index watermark from a single-host slice: other hosts have not been
      // refreshed to `slice.eventSeq`, and raising it would cause an older full repair to be dropped.
      eventSeq: current.eventSeq,
      ...(slice.warning !== undefined ? { warning: slice.warning } : {}),
    },
    fullReconcile: false,
    reconcileHosts: patchedSlice.reconcileHosts,
  }
}
