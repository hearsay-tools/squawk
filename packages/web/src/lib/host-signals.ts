import { inFlightDelta } from '@open-mercato/cezar-api-client/contract/project-signal'
import type { HostRunIndexEntry, HostsRunsIndexResponse, HostsSignalsResponse } from '@open-mercato/cezar-api-client'

import { changeProjectSignal, isZeroProjectSignal, projectSignalsEqual, type ProjectSignal } from './project-signal'

/**
 * Per-host project signal counts derived from the root remote-hosts runs index
 * (hearsay-tools/squawk#4541) or from `GET /api/v1/hosts/signals` under a host prefix.
 *
 * Keeps an incremental `WeakMap` keyed by `index.runs` so `host-usage` ticks carry counts forward
 * in O(1), row updates touch only the changed `(hostId, projectId)` in O(|changes|), and per-host
 * slice merges recompute only the refreshed host. Stale, unloaded, or non-connected hosts are
 * excluded when projecting into `HostSignalsSnapshot`.
 */
export interface HostSignalsSnapshot {
  /** Indexed roots in flight, independent of the exclusive project counts. */
  inFlight?: ReadonlyMap<string, number>
  /** Per-host, per-project signals for connected, loaded, non-stale hosts (only non-zero projects). */
  byHost: ReadonlyMap<string, ReadonlyMap<string, ProjectSignal>>
  /** Host ids that are connected, loaded, and not stale (activity known). */
  knownHosts: ReadonlySet<string>
  /** Main server ("This server") per-project signals when viewing a remote host (`/h/<hostId>/…`). */
  local?: {
    known: boolean
    inFlight?: number | undefined
    byProject: ReadonlyMap<string, ProjectSignal>
  } | undefined
}

export interface HostSignalRowDelta {
  hostId: string
  projectId: string
  previous?: HostRunIndexEntry | undefined
  next?: HostRunIndexEntry | undefined
}

type RawHostSignals = Map<string, Map<string, ProjectSignal>>

const rawSignalsByRuns = new WeakMap<readonly HostRunIndexEntry[], { projects: RawHostSignals; counts: Map<string, number> }>()

/** Apply one run's change to its project's entry. `projectRuns` are the project's runs after it. */
function changeProject(
  projects: Map<string, ProjectSignal>,
  projectId: string,
  previous: HostRunIndexEntry | undefined,
  next: HostRunIndexEntry | undefined,
  projectRuns: () => Iterable<HostRunIndexEntry>,
): void {
  const signal = changeProjectSignal(projects.get(projectId), previous, next, projectRuns)
  if (signal) projects.set(projectId, signal)
  else projects.delete(projectId)
}

const noRuns = (): HostRunIndexEntry[] => []

function buildHostProjectMap(runs: readonly HostRunIndexEntry[]): Map<string, ProjectSignal> {
  const projects = new Map<string, ProjectSignal>()
  for (const run of runs) changeProject(projects, run.projectId, undefined, run, noRuns)
  return projects
}

function buildRawSignals(runs: readonly HostRunIndexEntry[]) {
  const counts = new Map<string, number>()
  const raw: RawHostSignals = new Map()
  for (const run of runs) {
    counts.set(run.hostId, (counts.get(run.hostId) ?? 0) + inFlightDelta(undefined, run))
    const projects = raw.get(run.hostId) ?? new Map<string, ProjectSignal>()
    changeProject(projects, run.projectId, undefined, run, noRuns)
    if (projects.size > 0) raw.set(run.hostId, projects)
  }
  return { projects: raw, counts }
}

/** Carry cached raw host signals forward in O(1) when a batch only mutated non-signal fields (e.g. `usage`). */
export function carryHostSignals(
  previousRuns: readonly HostRunIndexEntry[],
  nextRuns: readonly HostRunIndexEntry[],
): void {
  if (previousRuns === nextRuns) return
  const existing = rawSignalsByRuns.get(previousRuns)
  if (existing) rawSignalsByRuns.set(nextRuns, existing)
}

/** Apply row-level signal deltas, copying only touched host maps and project signals. O(|deltas|),
 *  except that a run leaving with a project's oldest time recounts that project from `nextRuns`. */
export function updateHostSignalsForDeltas(
  previousRuns: readonly HostRunIndexEntry[],
  nextRuns: readonly HostRunIndexEntry[],
  deltas: readonly HostSignalRowDelta[],
): void {
  if (previousRuns === nextRuns) return
  const existing = rawSignalsByRuns.get(previousRuns)
  if (!existing) return
  if (deltas.length === 0) {
    rawSignalsByRuns.set(nextRuns, existing)
    return
  }

  const counts = new Map(existing.counts)
  let nextRaw: RawHostSignals | null = null
  const clonedHosts = new Set<string>()

  const mutableHostMap = (hostId: string): Map<string, ProjectSignal> => {
    if (!nextRaw) nextRaw = new Map(existing.projects)
    if (!clonedHosts.has(hostId)) {
      const prior = nextRaw.get(hostId)
      const cloned = prior ? new Map(prior) : new Map<string, ProjectSignal>()
      nextRaw.set(hostId, cloned)
      clonedHosts.add(hostId)
      return cloned
    }
    return nextRaw.get(hostId)!
  }

  // `nextRuns` holds the whole batch, so a recounted project already has its later deltas.
  const recounted = new Set<string>()
  for (const { hostId, projectId, previous, next } of deltas) {
    counts.set(hostId, (counts.get(hostId) ?? 0) + inFlightDelta(previous, next))
    const scope = `${hostId}\u0000${projectId}`
    if (recounted.has(scope)) continue
    const current = ((nextRaw as RawHostSignals | null) ?? existing.projects).get(hostId)?.get(projectId)
    const signal = changeProjectSignal(current, previous, next, () => {
      recounted.add(scope)
      return nextRuns.filter((run) => run.hostId === hostId && run.projectId === projectId)
    })
    if (signal === current) continue
    if (signal) mutableHostMap(hostId).set(projectId, signal)
    else mutableHostMap(hostId).delete(projectId)
  }

  const nextRawFinal = nextRaw as RawHostSignals | null
  if (nextRawFinal) {
    for (const hostId of clonedHosts) {
      if (nextRawFinal.get(hostId)?.size === 0) nextRawFinal.delete(hostId)
    }
  }

  rawSignalsByRuns.set(nextRuns, { projects: nextRawFinal ?? existing.projects, counts })
}

/** Replace one host's cached raw signals after a per-host slice merge, leaving other hosts untouched. */
export function replaceHostSignalsForSlice(
  previousRuns: readonly HostRunIndexEntry[],
  nextRuns: readonly HostRunIndexEntry[],
  hostId: string,
  sliceRuns: readonly HostRunIndexEntry[],
): void {
  if (previousRuns === nextRuns) return
  const existing = rawSignalsByRuns.get(previousRuns)
  if (!existing) return
  const nextRaw = new Map(existing.projects)
  const hostMap = buildHostProjectMap(sliceRuns)
  if (hostMap.size === 0) nextRaw.delete(hostId)
  else nextRaw.set(hostId, hostMap)
  const counts = new Map(existing.counts)
  counts.set(hostId, sliceRuns.reduce((total, run) => total + inFlightDelta(undefined, run), 0))
  rawSignalsByRuns.set(nextRuns, { projects: nextRaw, counts })
}

/**
 * Project the cached raw host signals onto `index.hosts`, including only hosts that are
 * connected, loaded, and not stale.
 */
export function deriveHostSignals(index: HostsRunsIndexResponse): HostSignalsSnapshot {
  let raw = rawSignalsByRuns.get(index.runs)
  if (!raw) {
    raw = buildRawSignals(index.runs)
    rawSignalsByRuns.set(index.runs, raw)
  }

  const byHost = new Map<string, ReadonlyMap<string, ProjectSignal>>()
  const knownHosts = new Set<string>()
  const inFlight = new Map<string, number>()
  for (const host of index.hosts) {
    if (host.state !== 'connected' || !host.loaded || host.stale) continue
    knownHosts.add(host.id)
    inFlight.set(host.id, raw.counts.get(host.id) ?? 0)
    const projects = raw.projects.get(host.id)
    if (projects && projects.size > 0) byHost.set(host.id, projects)
  }
  return { byHost, knownHosts, inFlight }
}

function signalsMapFromRecord(record: Readonly<Record<string, ProjectSignal>>): Map<string, ProjectSignal> {
  const byProject = new Map<string, ProjectSignal>()
  for (const [projectId, signal] of Object.entries(record)) {
    if (!isZeroProjectSignal(signal)) byProject.set(projectId, signal)
  }
  return byProject
}

/** Build a `HostSignalsSnapshot` from the lightweight `GET /api/v1/hosts/signals` answer. */
export function hostSignalsFromResponse(response: HostsSignalsResponse): HostSignalsSnapshot {
  const byHost = new Map<string, ReadonlyMap<string, ProjectSignal>>()
  const knownHosts = new Set<string>()
  const inFlight = new Map<string, number>()
  for (const host of response.hosts) {
    if (host.state !== 'connected' || !host.known) continue
    knownHosts.add(host.id)
    if (host.inFlight !== undefined) inFlight.set(host.id, host.inFlight)
    const projects = signalsMapFromRecord(host.signals)
    if (projects.size > 0) byHost.set(host.id, projects)
  }
  return {
    byHost,
    knownHosts,
    inFlight,
    local: {
      known: response.local.known,
      inFlight: response.local.known ? response.local.inFlight : undefined,
      byProject: response.local.known ? signalsMapFromRecord(response.local.signals) : new Map(),
    },
  }
}

function projectSignalMapsEqual(
  a: ReadonlyMap<string, ProjectSignal>,
  b: ReadonlyMap<string, ProjectSignal>,
): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [projectId, sigA] of a) {
    if (!projectSignalsEqual(sigA, b.get(projectId))) return false
  }
  return true
}

/** Structural equality for `HostSignalsSnapshot` so `useWorkspaceSignals` stays quiet when counts do not change. */
export function hostSignalsEqual(
  a: HostSignalsSnapshot | undefined,
  b: HostSignalsSnapshot | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (Boolean(a.local) !== Boolean(b.local)) return false
  if (a.local && b.local) {
    if (a.local.known !== b.local.known || a.local.inFlight !== b.local.inFlight) return false
    if (!projectSignalMapsEqual(a.local.byProject, b.local.byProject)) return false
  }
  if (a.knownHosts.size !== b.knownHosts.size || a.byHost.size !== b.byHost.size) return false
  for (const hostId of a.knownHosts) {
    if (!b.knownHosts.has(hostId) || a.inFlight?.get(hostId) !== b.inFlight?.get(hostId)) return false
  }
  for (const [hostId, projectsA] of a.byHost) {
    const projectsB = b.byHost.get(hostId)
    if (!projectsB || !projectSignalMapsEqual(projectsA, projectsB)) return false
  }
  return true
}
