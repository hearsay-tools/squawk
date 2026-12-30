import { projectAddress, runAddress, type ProjectAddress } from '@/api/run-address'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import * as React from 'react'

import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { archiveRun, formatApiError } from '@/api/client'
import { toast } from '@/components/ui/toaster'
import { settleAll } from '@/lib/settle-all'
import { isStaleResult, skippedLines } from '@/lib/stale-result'
import { runTitle } from '@/lib/task-groups'

/**
 * Archiving from the sidebar (#780): the row button and the mobile swipe both
 * land here, so the toast copy and the Undo rule exist once.
 */

const TOAST_TITLE_MAX = 60

/** `Archived "<title>"` for one row, `Archived N tasks` for several. A long title is cut so the
 *  toast stays a line or two; the row's own title tooltip carries the rest. */
export function archivedToastMessage(input: { title: string } | { count: number }): string {
  if ('title' in input) {
    const title = input.title.length > TOAST_TITLE_MAX ? `${input.title.slice(0, TOAST_TITLE_MAX - 1)}…` : input.title
    return `Archived "${title}"`
  }
  return `Archived ${input.count} ${input.count === 1 ? 'task' : 'tasks'}`
}

/** One archive that Undo can take back. The receipt names it, and restores the pin that it cleared. */
export interface ArchivedTask {
  id: string
  title: string
  receipt: string
}

/**
 * Undo: take back exactly these archives. The server restores a task and its pin in one write, and
 * refuses a task that was archived again later. Every call settles; ONE danger toast names each
 * refused task, and the first other failure. `address` is the one captured when the archive
 * happened: the user may be in another project by the time they press Undo. `again` puts an Undo on
 * that toast when a new press can still bring a task back.
 * Resolves whether every task is back.
 */
export async function undoArchive(
  address: ProjectAddress,
  tasks: readonly ArchivedTask[],
  again?: (missing: ArchivedTask[]) => void,
): Promise<boolean> {
  const results = await settleAll(tasks, ({ id, receipt }) => archiveRun(runAddress(id, address), false, { receipt }))
  const refused = results.flatMap((result, index) => {
    const task = tasks[index]
    return result.status === 'rejected' && task ? [{ task, error: result.reason as unknown }] : []
  })
  if (refused.length === 0) return true
  const missing = refused.filter(({ error }) => !isStaleResult(error))
  const said = [...refused.filter(({ error }) => isStaleResult(error)), ...missing.slice(0, 1)]
  toast(skippedLines(said.map(({ task, error }) => ({ title: task.title, reason: formatApiError(error) }))).join('\n'), {
    tone: 'danger',
    ...(again && missing.length > 0 ? { action: { label: 'Undo', onAction: () => again(missing.map(({ task }) => task)) } } : {}),
  })
  return false
}

/** True when focus has nowhere useful to be: nothing, <body>, or a node that left the page. */
function focusIsLost(): boolean {
  const active = document.activeElement
  return !active || active === document.body || !active.isConnected
}

/** Both the optimistic patch and its rollback can render after the request settles. */
function afterRowChange(ready: () => boolean, then: () => void) {
  if (ready()) {
    then()
    return () => {}
  }
  const stop = () => {
    observer.disconnect()
    clearTimeout(giveUp)
  }
  const observer = new MutationObserver(() => {
    if (!ready()) return
    stop()
    then()
  })
  const giveUp = setTimeout(stop, 5000)
  observer.observe(document.body, { childList: true, subtree: true })
  return stop
}

function focusTarget(el: Element | null | undefined, fallback?: Element | null) {
  if (!focusIsLost()) return
  const target = el?.isConnected ? el : fallback?.isConnected ? fallback : null
  if (!(target instanceof HTMLElement)) return
  if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.tabIndex = -1
  target.focus({ preventScroll: true })
  return target
}

/**
 * Keyboard focus survives an archive: remember the next row, else the previous one, else the
 * list container. For optimistic writes, park focus there as soon as the row leaves. On refusal,
 * follow the original control back only if the user did not move focus in the meantime.
 */
export function keepFocusAfterRemoval(
  from: Element | null, pickTarget: (from: Element) => Element | null, container: Element | null,
  returned?: () => HTMLElement | null,
): (accepted?: boolean) => void {
  if (!from) return () => {}
  const target = pickTarget(from)
  let parked: HTMLElement | undefined
  const watch = () => afterRowChange(() => !from.isConnected, () => { parked = focusTarget(target, container) })
  const cancel = returned && watch()
  return accepted => {
    cancel?.()
    if (!returned || accepted !== false) {
      if (!parked) watch()
      return
    }
    if (from.isConnected) return
    const moved = () => !focusIsLost() && document.activeElement !== parked
    afterRowChange(() => moved() || !!returned(), () => {
      if (!moved()) returned()?.focus({ preventScroll: true })
    })
  }
}

function rowElement(runId: string): Element | null {
  const active = document.activeElement?.closest('[data-slot="task-row"]')
  if (active?.getAttribute('data-run-id') === runId) return active
  return Array.from(document.querySelectorAll('[data-slot="task-row"]')).find((row) => row.getAttribute('data-run-id') === runId) ?? null
}

const linkOf = (row: Element | undefined) => row?.querySelector('a') ?? null

/**
 * The sidebar's archive actions for one project's list. The address is the same one
 * `usePinRun` takes: both the request and the invalidated cache belong to that project.
 */
export function useSidebarArchive(address: ProjectAddress | undefined) {
  const projectId = address?.projectId
  const writer = useRunCacheWriter()

  const refresh = (scope: string) => writer.invalidateAfter('runs', projectAddress({ projectId: scope }))
  // A second click before the first answers would send a second archive and a second toast.
  const inFlight = React.useRef(new Map<string, Promise<boolean>>())

  /** Resolves whether the run was archived, so a swiped row can snap back on a failure. A repeat
   *  while the first request is in flight gets that request's promise: it follows the real outcome. */
  const archiveOne = (run: RunSummary): Promise<boolean> => {
    const pending = inFlight.current.get(run.id)
    if (pending) return pending
    // Captured before the request: navigation during the round trip must not retarget either half.
    const scope = projectId ?? queryScope()
    const title = runTitle(run)
    const row = rowElement(run.id)
    const restoreFocus = keepFocusAfterRemoval(
      row,
      (el) => {
        const rows = Array.from(el.closest('[data-slot="quick-list-bucket"]')?.querySelectorAll('[data-slot="task-row"]') ?? [])
        const at = rows.indexOf(el)
        return linkOf(rows[at + 1] ?? rows[at - 1])
      },
      row?.closest('[data-slot="quick-list-bucket"]')?.parentElement ?? null,
    )
    const request = archiveRun(runAddress(run.id, { projectId }), true, { expectedResult: observedResult(run) })
      .then(
        ({ archiveReceipt }) => {
          void refresh(scope)
          const task = archiveReceipt && { id: run.id, title, receipt: archiveReceipt.id }
          toast(archivedToastMessage({ title }), task && {
            action: { label: 'Undo', onAction: () => void undoArchive(projectAddress({ projectId: scope }), [task]).finally(() => void refresh(scope)) },
          })
          restoreFocus()
          return true
        },
        (error: Error) => {
          toast(`${title}: ${error.message}`, { tone: 'danger' })
          if (isStaleResult(error)) void refresh(scope)
          return false
        },
      )
      .finally(() => inFlight.current.delete(run.id))
    inFlight.current.set(run.id, request)
    return request
  }

  return { archiveOne }
}

/** The sidebar row's archive (toast with Undo, one request per run), as one stable callback:
 *  the phone cards are memoised on their props. */
export function useStableArchiveOne(): (run: RunSummary) => Promise<boolean> {
  const { archiveOne } = useSidebarArchive(projectAddress())
  const latest = React.useRef(archiveOne)
  latest.current = archiveOne
  return React.useCallback((run: RunSummary) => latest.current(run), [])
}
