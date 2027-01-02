import type { HostProjectsEntry, HostRunIndexEntry, HostsRunsIndexResponse, HostState, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { runSignalCategory } from '@open-mercato/cezar-api-client/contract/project-signal'

import { deriveHostSignals } from '@/lib/host-signals'
import { hostStatePresentation, orderHosts } from '@/lib/host-state'
import { sumSignals } from '@/lib/project-signal'
import type { StationData } from '@/lib/station-data'
import { towerDecisions } from '@/lib/station-model'

/**
 * The decisions, In flight and Hangar unread totals of the saved hosts in All hosts
 * (`.ai/specs/2026-12-30-one-cockpit-many-hosts.md`, First delivery). Pure: the caller supplies the
 * saved hosts and the hosts runs index, which the shell reads already.
 */

/**
 * How well the cockpit knows the decisions of a host now:
 * - `live`: connected, and its index is current. Only these decisions count.
 * - `unconfirmed`: connected, and its rows are from before, or the read of the index failed. An
 *   answer goes to the host, which refuses what no longer fits.
 * - `loading`: no rows yet, and they are on their way.
 * - `away`: not connected. Its rows are the last known ones and take no answer.
 */
export type TowerHostPhase = 'live' | 'unconfirmed' | 'loading' | 'away'

export interface TowerHost {
  id: string
  label: string
  state: HostState
  phase: TowerHostPhase
  /** Live roots in flight, including tasks with optional decisions. */
  inFlight: number
  /** Unread failed results on this host. */
  failedUnread: number
  /** Unread finished results on this host. */
  finishedUnread: number
  /** The tasks of the host that need the user, as the host last said. */
  runs: readonly HostRunIndexEntry[]
  /** Null while the host has not told its projects. */
  projects: readonly ProjectListEntry[] | null
}

function phaseOf(state: HostState, { previousState }: HostProjectsEntry, index: { loaded: boolean; stale: boolean } | undefined): TowerHostPhase {
  if (state === 'connected') return !index?.loaded ? 'loading' : index.stale ? 'unconfirmed' : 'live'
  // A host that connects for the first time has no earlier state. One that tries again is away.
  return state === 'connecting' && previousState === undefined && !index?.loaded ? 'loading' : 'away'
}

/** The saved hosts with what Tower knows of each, in the one order of every host list.
 *  `failed`: the index could not be read, so no rows are on their way. */
export function towerHosts(saved: readonly HostProjectsEntry[], index: HostsRunsIndexResponse | undefined, failed = false): TowerHost[] {
  const signals = index && deriveHostSignals(index)
  const runs = new Map<string, HostRunIndexEntry[]>()
  for (const run of index?.runs ?? []) {
    if (runSignalCategory(run) !== 'needsYou') continue
    const rows = runs.get(run.hostId)
    if (rows) rows.push(run)
    else runs.set(run.hostId, [run])
  }
  return orderHosts(saved).map((host) => {
    const entry = index?.hosts.find(({ id }) => id === host.id)
    const state = entry?.state ?? host.state
    const phase = phaseOf(state, host, entry)
    const unread = sumSignals([...(signals?.byHost.get(host.id)?.values() ?? [])])
    return {
      id: host.id, label: host.label, state,
      inFlight: signals?.inFlight?.get(host.id) ?? 0,
      failedUnread: unread.failedUnread,
      finishedUnread: unread.finishedUnread,
      phase: failed && phase === 'loading' ? 'unconfirmed' : phase,
      runs: runs.get(host.id) ?? [],
      projects: host.projects,
    }
  })
}

const sameItems = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((item, at) => item === b[at])

/** Keep the same array across events that change neither decisions, host details nor station counts. */
export function stableTowerHosts(saved: readonly HostProjectsEntry[]): (index: HostsRunsIndexResponse | undefined, failed?: boolean) => TowerHost[] {
  let previous: TowerHost[] | undefined
  return (index, failed) => {
    const next = towerHosts(saved, index, failed)
    const same = previous?.length === next.length && next.every(({ runs, ...host }, at) => {
      const { runs: before, ...last } = previous![at]!
      return sameItems(runs, before) && sameItems(Object.values(host), Object.values(last))
    })
    if (!same) previous = next
    return previous!
  }
}

/** Does the host still have to answer before Tower can say that nothing waits? One that is away does not. */
export const hostPending = ({ phase }: Pick<TowerHost, 'phase'>): boolean => phase === 'loading' || phase === 'unconfirmed'

/** The state of a host in Tower as it reads in a sentence. Null while its decisions count. */
export function hostFact({ phase, state }: Pick<TowerHost, 'phase' | 'state'>): string | null {
  if (phase === 'live') return null
  if (phase !== 'away') return phase === 'loading' ? 'loading' : 'not confirmed'
  const { label } = hostStatePresentation(state)
  return label.charAt(0).toLowerCase() + label.slice(1)
}

/**
 * The workspace data with the decisions of every live host: THE list that the heading, the bar,
 * the phone tab and the project switch count. In flight and Hangar count the same hosts.
 */
export function withTowerHosts(data: StationData | undefined, hosts: readonly TowerHost[]): StationData | undefined {
  if (!data || hosts.length === 0) return data
  const live = hosts.filter(({ phase }) => phase === 'live')
  const decisions = [...data.decisions, ...live.flatMap(({ runs, label }) => towerDecisions(runs).map((decision) => ({ ...decision, hostLabel: label })))]
  return {
    ...data, decisions,
    counts: {
      ...data.counts,
      needsYou: decisions.length,
      inMotion: live.reduce((sum, host) => sum + host.inFlight, data.counts.inMotion),
      failedUnread: live.reduce((sum, host) => sum + host.failedUnread, data.counts.failedUnread),
      finishedUnread: live.reduce((sum, host) => sum + host.finishedUnread, data.counts.finishedUnread),
    },
    hosts: { live: live.map(({ id }) => id), pending: hosts.some(hostPending) },
  }
}

/** The tasks behind some decisions. A task with two decisions is one task. */
export const waitingTasks = (decisions: StationData['decisions']): string[] => [...new Set(decisions.map(({ task }) => task))]
