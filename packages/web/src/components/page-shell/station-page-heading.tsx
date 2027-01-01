import { useContext, type ReactNode } from 'react'

import { StationPageContext } from '@/components/shell-contexts'
import type { PageShellHeaderProps } from './page-shell'
import { oldestDecisionSince, STATION_NAMES, type StationId } from '@/lib/station-model'
import { shortAge } from '@/lib/format'
import { useAgeNow } from '@/lib/use-now'
import type { StationPageContextValue } from '@/components/shell-contexts'

export interface StationPageHeadingOptions {
  station: StationId
  /** The page read can fail independently of the shell counts. */
  loadFailed?: boolean
  scope?: ReactNode
  subtitle?: ReactNode
  titleScope?: ReactNode
  /** Existing header status and actions stay in the shared action area. */
  status?: ReactNode
  primaryAction?: ReactNode
  secondaryActions?: ReactNode
}

/** Build the common heading used by all station pages from the shell's bar counts. */
export function stationPageHeading(source: StationPageContextValue, { station, loadFailed, scope, subtitle, titleScope, ...actions }: StationPageHeadingOptions, now = Date.now()): PageShellHeaderProps {
  const context = loadFailed ? { ...source, incomplete: true } : source
  const title = stationTitle(station, context)
  const line = stationSubtitle(station, context, subtitle, now)
  const scopeName = scope ?? context.scopeName
  return {
    eyebrow: scopeName ? <>{STATION_NAMES[station].name} · {scopeName}</> : STATION_NAMES[station].name,
    ...(station === 'github' ? { headerSlot: 'gh-masthead', scopeSlot: 'gh-title-qualifier' } : {}),
    title,
    ...(titleScope !== undefined ? { scope: titleScope } : {}),
    ...(line !== undefined ? { subtitle: line } : {}),
    ...actions,
  }
}

export function useStationPageHeading(options: StationPageHeadingOptions): PageShellHeaderProps {
  const context = useContext(StationPageContext)
  // Only the Tower heading shows an age. The other station pages must not render on its ticks.
  const now = useAgeNow(options.station === 'needs-you' ? oldestDecisionSince(context.data?.decisions ?? []) : undefined)
  return stationPageHeading(context, options, now)
}

function stationTitle(station: StationId, context: StationPageContextValue): ReactNode {
  if (station === 'github') return 'Issues and pull requests'
  const count = stationCount(station, context)
  if (station === 'needs-you') return needsYouTitle(count, context)
  if (count === undefined || (context.incomplete && count === 0) || context.unread) return STATION_NAMES[station].plain
  return station === 'working' ? workingTitle(count) : finishedTitle(count, context)
}

function needsYouTitle(count: number | undefined, context: StationPageContextValue): string {
  if (context.incomplete && (count === undefined || count === 0)) return 'Tower is not complete'
  // A host that has not answered can still have a decision.
  if (count === undefined || (count === 0 && context.data?.hosts?.pending)) return STATION_NAMES['needs-you'].plain
  return count === 0 ? 'No action needed' : `${count} ${count === 1 ? 'decision needs' : 'decisions need'} you`
}

function workingTitle(count: number): string {
  return count === 0 ? 'Nothing in flight' : `${count} ${count === 1 ? 'task' : 'tasks'} in flight`
}

function finishedTitle(count: number, context: StationPageContextValue): string {
  if (context.data?.counts.failedUnread && context.data.counts.failedUnread > 0) return `${count} failed ${count === 1 ? 'result' : 'results'} to read`
  return count === 0 ? 'No unread results' : `${count} unread ${count === 1 ? 'result' : 'results'}`
}

function stationCount(station: StationId, context: StationPageContextValue): number | undefined {
  if (!context.data) return undefined
  if (station === 'needs-you') return context.data.decisions.length
  if (station === 'working') return context.data.counts.inMotion
  if (station === 'finished') return context.data.counts.failedUnread > 0 ? context.data.counts.failedUnread : context.data.counts.finishedUnread
  return undefined
}

function stationSubtitle(station: StationId, context: StationPageContextValue, existing: ReactNode, now: number): ReactNode {
  if (station === 'github') return existing
  const counts = context.data?.counts
  if (station === 'finished' && !context.unread && counts?.failedUnread && counts.finishedUnread > 0) {
    const n = counts.finishedUnread
    return withOtherHostSubtitle(station, context, `${n} finished ${n === 1 ? 'result is' : 'results are'} unread too.`)
  }
  if (context.incomplete) {
    if (station === 'needs-you') return undefined
    return withOtherHostSubtitle(station, context, existing)
  }
  if (station === 'needs-you') return towerSubtitle(context, now)
  return withOtherHostSubtitle(station, context, existing)
}

function towerSubtitle(context: StationPageContextValue, now: number): ReactNode {
  const count = stationCount('needs-you', context)
  if (count === undefined) return undefined
  if (count > 0) {
    const age = oldestDecisionSince(context.data?.decisions ?? [])
    if (age) return count === 1 ? `It waits ${shortAge(age, now)}.` : `The oldest waits ${shortAge(age, now)}.`
    return undefined
  }
  if (context.data?.hosts?.pending) return undefined
  return 'We’ll notify you when a task needs your attention.'
}

function withOtherHostSubtitle(station: StationId, context: StationPageContextValue, existing: ReactNode): ReactNode {
  if (!context.otherHosts?.workspace || (station !== 'working' && station !== 'finished')) return existing
  if (station === 'working') {
    const count = context.otherHosts.inFlight
    if (count === undefined) return existing
    return appendOtherHostLine(existing, count, `${count} more ${count === 1 ? 'task' : 'tasks'} in flight on other hosts.`)
  }
  const count = context.otherHosts.failedUnread + context.otherHosts.finishedUnread
  return appendOtherHostLine(existing, count, `${count} more unread ${count === 1 ? 'result' : 'results'} on other hosts.`)
}

function appendOtherHostLine(existing: ReactNode, count: number, line: string): ReactNode {
  if (count === 0) return existing
  return existing ? <>{existing}<span className="ml-2">{line}</span></> : <span>{line}</span>
}
