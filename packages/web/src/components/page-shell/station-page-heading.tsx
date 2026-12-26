import { useContext, type ReactNode } from 'react'

import { StationPageContext } from '@/components/shell-contexts'
import type { PageShellHeaderProps } from './page-shell'
import { oldestDecisionSince, STATION_NAMES, type StationId } from '@/lib/station-model'
import { shortAge } from '@/lib/format'
import { useNow } from '@/lib/use-now'
import type { StationPageContextValue } from '@/components/shell-contexts'

export interface StationPageHeadingOptions {
  station: StationId
  scope?: ReactNode
  subtitle?: ReactNode
  /** Intake keeps its filter name in the page heading. */
  intakeFilter?: ReactNode
  /** Existing header status and actions stay in the shared action area. */
  status?: ReactNode
  primaryAction?: ReactNode
  secondaryActions?: ReactNode
}

/** Build the common heading used by all station pages from the shell's bar counts. */
export function stationPageHeading(context: StationPageContextValue, { station, scope, subtitle, intakeFilter, ...actions }: StationPageHeadingOptions, now = Date.now()): PageShellHeaderProps {
  const title = stationTitle(station, context)
  const line = stationSubtitle(station, context, subtitle, intakeFilter, now)
  const scopeName = scope ?? context.scopeName
  return {
    eyebrow: scopeName ? `${STATION_NAMES[station].name} · ${scopeName}` : STATION_NAMES[station].name,
    title,
    subtitle: line,
    ...actions,
  }
}

export function useStationPageHeading(options: StationPageHeadingOptions): PageShellHeaderProps {
  const context = useContext(StationPageContext)
  const now = useNow(30_000)
  return stationPageHeading(context, options, now)
}

function stationTitle(station: StationId, context: StationPageContextValue): ReactNode {
  if (station === 'github') return 'Issues and pull requests'
  if (context.unread) return `${STATION_NAMES[station].name} is not complete`
  const count = stationCount(station, context)
  if (count === undefined) return STATION_NAMES[station].name
  if (station === 'needs-you') return count === 0 ? 'Nothing needs you' : `${count} ${count === 1 ? 'decision needs' : 'decisions need'} you`
  if (station === 'working') return count === 0 ? 'Nothing in flight' : `${count} ${count === 1 ? 'task' : 'tasks'} in flight`
  return count === 0 ? 'No unread results' : `${count} ${count === 1 ? 'unread result' : 'unread results'}`
}

function stationCount(station: StationId, context: StationPageContextValue): number | undefined {
  if (!context.data) return undefined
  if (station === 'needs-you') return context.data.decisions.length
  if (station === 'working') return context.data.counts.inMotion
  if (station === 'finished') return context.data.counts.failedUnread > 0 ? context.data.counts.failedUnread : context.data.counts.finishedUnread
  return undefined
}

function stationSubtitle(station: StationId, context: StationPageContextValue, existing: ReactNode, intakeFilter: ReactNode, now: number): ReactNode {
  if (station === 'github') {
    if (!existing) return intakeFilter
    return <>{intakeFilter}<span className="ml-2">{existing}</span></>
  }
  if (context.unread) return undefined
  if (station === 'needs-you') {
    const count = stationCount(station, context)
    if (count === undefined) return undefined
    if (count > 0) {
      const age = oldestDecisionSince(context.data?.decisions ?? [])
      if (age) return count === 1 ? `It waits ${shortAge(age, now)}.` : `The oldest waits ${shortAge(age, now)}.`
    }
    return count > 0 ? undefined : context.data && context.data.counts.inMotion > 0
      ? `${context.data.counts.inMotion} ${context.data.counts.inMotion === 1 ? 'task is' : 'tasks are'} in flight. You get a notification when one needs you.`
      : 'You get a notification when a task needs you.'
  }
  return existing
}
