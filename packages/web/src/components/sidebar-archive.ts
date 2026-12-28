import { projectAddress, runAddress, type ProjectAddress } from '@/api/run-address'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import * as React from 'react'

import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { ArchiveFinishedScope, RunSummary } from '@open-mercato/cezar-api-client'
import { archiveRun, archiveFinished, pinRun } from '@/api/client'
import { toast } from '@/components/ui/toaster'
import { settleAll } from '@/lib/settle-all'
import { runTitle } from '@/lib/task-groups'

/**
 * Archiving from the sidebar (#780): the row button, the group sweeps and the mobile swipe all
 * land here, so the toast copy and the Undo rule exist once.
 */

const TOAST_TITLE_MAX = 60

/** `Archived "<title>"` for one row, `Archived N tasks` for a sweep. A long title is cut so the
 *  toast stays a line or two; the row's own title tooltip carries the rest. */
export function archivedToastMessage(input: { title: string } | { count: number }): string {
  if ('title' in input) {
    const title = input.title.length > TOAST_TITLE_MAX ? `${input.title.slice(0, TOAST_TITLE_MAX - 1)}…` : input.title
    return `Archived "${title}"`
  }
  return `Archived ${input.count} ${input.count === 1 ? 'task' : 'tasks'}`
}

/**
 * Undo: unarchive every id, then re-pin each one that was pinned. The pin has to come after the
 * unarchive because the server refuses to pin an archived run. Ids run in parallel, the two calls
 * per id in sequence, and every call settles; failures show ONE danger toast with the server's
 * own message, after the `title` when it is for one named task. `address` is the one captured when
 * the archive happened: the user may be in another project by the time they press Undo.
 * `again` puts an Undo on that toast when a task is not back.
 * Resolves whether every task is back, also when its pin is not.
 */
export async function undoArchive(
  address: ProjectAddress,
  ids: readonly string[],
  pinnedIds: readonly string[],
  title?: string,
  again?: (missing: string[]) => void,
): Promise<boolean> {
  const pinned = new Set(pinnedIds)
  const missing = new Set(ids)
  const results = await settleAll(ids, async id => {
    await archiveRun(runAddress(id, address), false)
    missing.delete(id)
    if (pinned.has(id)) await pinRun(runAddress(id, address), true)
  })
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (!failed) return true
  const reason = failed.reason instanceof Error ? failed.reason.message : 'Could not undo the archive.'
  const allBack = missing.size === 0
  toast(title === undefined ? reason : `${title}: ${reason}`, {
    tone: 'danger', ...(again && !allBack ? { action: { label: 'Undo', onAction: () => again([...missing]) } } : {}),
  })
  return allBack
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
  const [sweeping, setSweeping] = React.useState<ArchiveFinishedScope | null>(null)

  const refresh = (scope: string) => writer.invalidateAfter('runs', projectAddress({ projectId: scope }))
  const offerUndo = (message: string, scope: string, ids: readonly string[], pinnedIds: readonly string[]) =>
    toast(message, {
      action: {
        label: 'Undo',
        onAction: () => void undoArchive(projectAddress({ projectId: scope }), ids, pinnedIds).finally(() => void refresh(scope)),
      },
    })

  // A second click before the first answers would send a second archive and a second toast.
  const inFlight = React.useRef(new Map<string, Promise<boolean>>())

  /** Resolves whether the run was archived, so a swiped row can snap back on a failure. A repeat
   *  while the first request is in flight gets that request's promise: it follows the real outcome. */
  const archiveOne = (run: RunSummary): Promise<boolean> => {
    const pending = inFlight.current.get(run.id)
    if (pending) return pending
    // Captured before the request: navigation during the round trip must not retarget either half.
    const scope = projectId ?? queryScope()
    const wasPinned = Boolean(run.pinned)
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
    const request = archiveRun(runAddress(run.id, { projectId }), true)
      .then(
        () => {
          void refresh(scope)
          offerUndo(archivedToastMessage({ title: runTitle(run) }), scope, [run.id], wasPinned ? [run.id] : [])
          restoreFocus()
          return true
        },
        (error: Error) => {
          toast(`${runTitle(run)}: ${error.message}`, { tone: 'danger' })
          return false
        },
      )
      .finally(() => inFlight.current.delete(run.id))
    inFlight.current.set(run.id, request)
    return request
  }

  /** `filter` narrows the sweep to the sidebar task filter it was pressed on (hearsay-tools/squawk#5459). */
  const sweep = (scopeOfSweep: ArchiveFinishedScope, filter?: string) => {
    const scope = projectId ?? queryScope()
    setSweeping(scopeOfSweep)
    const active = document.activeElement
    const button = active?.matches('[data-action="archive-group"]') ? active : null
    const restoreFocus = keepFocusAfterRemoval(
      button,
      (el) => linkOf(el.closest('[data-slot="quick-list-bucket"]')?.nextElementSibling?.querySelector('[data-slot="task-row"]') ?? undefined),
      button?.closest('[data-slot="quick-list-bucket"]')?.parentElement ?? null,
    )
    void archiveFinished(projectAddress({ projectId }), { scope: scopeOfSweep, filter })
      .then(
        ({ ids, pinnedIds }) => {
          void refresh(scope)
          // The count is what the server took, not what was on screen: a run that finished a
          // moment ago may be in it, and Undo restores it too.
          if (ids.length > 0) offerUndo(archivedToastMessage({ count: ids.length }), scope, ids, pinnedIds)
          restoreFocus()
        },
        (error: Error) => toast(error.message, { tone: 'danger' }),
      )
      .finally(() => setSweeping(null))
  }

  return { archiveOne, sweep, sweeping }
}

/** The sidebar row's archive (toast with Undo, one request per run), as one stable callback:
 *  the phone cards are memoised on their props. */
export function useStableArchiveOne(): (run: RunSummary) => Promise<boolean> {
  const { archiveOne } = useSidebarArchive(projectAddress())
  const latest = React.useRef(archiveOne)
  latest.current = archiveOne
  return React.useCallback((run: RunSummary) => latest.current(run), [])
}
