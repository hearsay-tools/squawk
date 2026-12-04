import { useEffect, useRef } from 'react'

import { toast } from '@/components/ui/toaster'

/**
 * The notice for a report link that names a report the task does not have
 * (hearsay-tools/squawk#4800). The task page goes to `/tasks/:id` and replaces the history entry;
 * this notice says why. A link that knows the report's title carries it as router location state,
 * so the notice can name it. A typed, pasted or bookmarked URL carries none, and the notice
 * shows without the title.
 */
export const REPORT_MISSING = 'Report missing or deleted'

/** The router location state a report link carries. */
export interface ReportLinkState { reportTitle: string }

/** The location state for a link to a report's tab with this title. */
export function reportLinkState(title: string): ReportLinkState {
  return { reportTitle: title }
}

/** The title a report link carried. History state is whatever a page wrote, so any other value
 *  reads as no title. */
export function reportLinkTitle(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null || !('reportTitle' in state)) return undefined
  const title = state.reportTitle
  return typeof title === 'string' && title.trim() !== '' ? title.trim() : undefined
}

/** The notice's text, with the report's title when the link knew it. */
export function reportMissingMessage(title: string | undefined): string {
  return title === undefined ? REPORT_MISSING : `${REPORT_MISSING}: ${title}`
}

/**
 * Shows the notice once for each history entry that names a missing report. A re-render, a live
 * update, StrictMode's second effect or a later answer of the list on the same entry shows nothing
 * more. The redirect replaces the entry, so Back and Forward never reach it again.
 */
export function useReportMissingNotice(missing: boolean, location: { key: string; state: unknown }): void {
  const shown = useRef<string | null>(null)
  const { key, state } = location
  useEffect(() => {
    if (!missing || shown.current === key) return
    shown.current = key
    toast(reportMissingMessage(reportLinkTitle(state)))
  }, [missing, key, state])
}
