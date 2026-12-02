import type { HostRunIndexEntry, HostsRunsIndexResponse, HostsSignalsResponse } from '@open-mercato/cezar-api-client'

import { projectSignalsEqual, runSignalCategory, type ProjectSignal, type SignalCategory } from './project-signal'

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
  /** Per-host, per-project signals for connected, loaded, non-stale hosts (only non-zero projects). */
  byHost: ReadonlyMap<string, ReadonlyMap<string, ProjectSignal>>
  /** Host ids that are connected, loaded, and not stale (activity known). */
  knownHosts: ReadonlySet<string>
  /** Main server ("This server") per-project signals when viewing a remote host (`/h/<hostId>/…`). */
  local?: {
    known: boolean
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

const rawSignalsByRuns = new WeakMap<readonly HostRunIndexEntry[], RawHostSignals>()

function emptySignal(): ProjectSignal {
  return { needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 0 }
}

function isZeroSignal(signal: ProjectSignal): boolean {
  return signal.needsYou === 0
    && signal.failedUnread === 0
    && signal.inMotion === 0
    && signal.finishedUnread === 0
}

function addCategory(projects: Map<string, ProjectSignal>, projectId: string, category: SignalCategory, delta: 1 | -1): void {
  const existing = projects.get(projectId)
  const next: ProjectSignal = existing ? { ...existing } : emptySignal()
  next[category] = Math.max(0, next[category] + delta)
  if (isZeroSignal(next)) projects.delete(projectId)
  else projects.set(projectId, next)
}

function buildHostProjectMap(runs: readonly HostRunIndexEntry[]): Map<string, ProjectSignal> {
  const projects = new Map<string, ProjectSignal>()
  for (const run of runs) {
    const category = runSignalCategory(run)
    if (!category) continue
    let signal = projects.get(run.projectId)
    if (!signal) {
      signal = emptySignal()
      projects.set(run.projectId, signal)
    }
    signal[category] += 1
  }
  return projects
}

function buildRawSignals(runs: readonly HostRunIndexEntry[]): RawHostSignals {
  const raw: RawHostSignals = new Map()
  for (const run of runs) {
    const category = runSignalCategory(run)
    if (!category) continue
    let projects = raw.get(run.hostId)
    if (!projects) {
      projects = new Map<string, ProjectSignal>()
      raw.set(run.hostId, projects)
    }
    let signal = projects.get(run.projectId)
    if (!signal) {
      signal = emptySignal()
      projects.set(run.projectId, signal)
    }
    signal[category] += 1
  }
  return raw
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

/** Apply row-level signal deltas in O(|deltas|), copying only touched host maps and project signals. */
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

  let nextRaw: RawHostSignals | null = null
  const clonedHosts = new Set<string>()

  const mutableHostMap = (hostId: string): Map<string, ProjectSignal> => {
    if (!nextRaw) nextRaw = new Map(existing)
    if (!clonedHosts.has(hostId)) {
      const prior = nextRaw.get(hostId)
      const cloned = prior ? new Map(prior) : new Map<string, ProjectSignal>()
      nextRaw.set(hostId, cloned)
      clonedHosts.add(hostId)
      return cloned
    }
    return nextRaw.get(hostId)!
  }

  for (const delta of deltas) {
    const prevCat = delta.previous ? runSignalCategory(delta.previous) : null
    const nextCat = delta.next ? runSignalCategory(delta.next) : null
    if (prevCat === nextCat) continue
    const hostMap = mutableHostMap(delta.hostId)
    if (prevCat) addCategory(hostMap, delta.projectId, prevCat, -1)
    if (nextCat) addCategory(hostMap, delta.projectId, nextCat, 1)
  }

  const nextRawFinal = nextRaw as RawHostSignals | null
  if (nextRawFinal) {
    for (const hostId of clonedHosts) {
      if (nextRawFinal.get(hostId)?.size === 0) nextRawFinal.delete(hostId)
    }
  }

  rawSignalsByRuns.set(nextRuns, nextRawFinal ?? existing)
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
  const nextRaw = new Map(existing)
  const hostMap = buildHostProjectMap(sliceRuns)
  if (hostMap.size === 0) nextRaw.delete(hostId)
  else nextRaw.set(hostId, hostMap)
  rawSignalsByRuns.set(nextRuns, nextRaw)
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
  for (const host of index.hosts) {
    if (host.state !== 'connected' || !host.loaded || host.stale) continue
    knownHosts.add(host.id)
    const projects = raw.get(host.id)
    if (projects && projects.size > 0) byHost.set(host.id, projects)
  }
  return { byHost, knownHosts }
}

function signalsMapFromRecord(record: Readonly<Record<string, ProjectSignal>>): Map<string, ProjectSignal> {
  const byProject = new Map<string, ProjectSignal>()
  for (const [projectId, signal] of Object.entries(record)) {
    if (!isZeroSignal(signal)) byProject.set(projectId, signal)
  }
  return byProject
}

/** Build a `HostSignalsSnapshot` from the lightweight `GET /api/v1/hosts/signals` answer. */
export function hostSignalsFromResponse(response: HostsSignalsResponse): HostSignalsSnapshot {
  const byHost = new Map<string, ReadonlyMap<string, ProjectSignal>>()
  const knownHosts = new Set<string>()
  for (const host of response.hosts) {
    if (host.state !== 'connected' || !host.known) continue
    knownHosts.add(host.id)
    const projects = signalsMapFromRecord(host.signals)
    if (projects.size > 0) byHost.set(host.id, projects)
  }
  return {
    byHost,
    knownHosts,
    local: {
      known: response.local.known,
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
    if (a.local.known !== b.local.known) return false
    if (!projectSignalMapsEqual(a.local.byProject, b.local.byProject)) return false
  }
  if (a.knownHosts.size !== b.knownHosts.size || a.byHost.size !== b.byHost.size) return false
  for (const hostId of a.knownHosts) if (!b.knownHosts.has(hostId)) return false
  for (const [hostId, projectsA] of a.byHost) {
    const projectsB = b.byHost.get(hostId)
    if (!projectsB || !projectSignalMapsEqual(projectsA, projectsB)) return false
  }
  return true
}
