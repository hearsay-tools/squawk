import { useEffect, useRef, useState } from 'react'
import type { PluginOperationRequest } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { ApiError } from '@/api/client'
import { usePluginOperation, useRefreshPluginsInstalled, useStartPluginOperation } from '@/api/plugin-management'
import { toast } from '@/components/ui/toaster'
import { usePackageTarget } from '@/api/package-target'
import { loadChanges, reduceChanges, saveChanges, type ChangesEvent, type ChangesState } from './changes-state'
import { isReview, progressText, resultText, subjectOf } from './operation-text'
import { useLoadFailure } from './use-load-failure'

/** The plugin changes of the page. `admin`: whether this cockpit has `settingsAdmin`, undefined until the page knows. */
export function usePluginChanges(admin: boolean | undefined, refreshAdmin: () => void) {
  const target = usePackageTarget()
  const active = useRef(true)
  const submitting = useRef(false)
  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const refreshInstalled = useRefreshPluginsInstalled()
  const [state, setState] = useState<ChangesState>(() => target ? { operation: undefined, watched: null, lost: null, flow: null } : loadChanges())
  const latest = useRef(state)
  const apply = (event: ChangesEvent) => {
    const before = latest.current
    const next = reduceChanges(before, event)
    latest.current = next
    setState(next)
    if (!target) saveChanges(next)
    if (operationChanged(before, next)) refreshInstalled()
    if (!target) tellResult(before, next)
  }

  const refused = (error: Error) => {
    if (error instanceof ApiError && error.status === 409) void refreshAdmin()
  }
  const start = useStartPluginOperation({
    onStarted: operation => {
      submitting.current = false
      if (active.current) apply({ type: 'started', operation })
    },
    onRefused: error => {
      submitting.current = false
      if (!active.current) return
      if (target) return target.refused(error)
      const text = error instanceof ApiError ? error.message : `Squawk did not answer: ${error.message}`
      // Without an open review there is no other place for the reason.
      if (!(latest.current.flow?.open && latest.current.flow.id === null)) toast(text, { tone: 'danger' })
      apply({ type: 'refused', text })
      refused(error)
    },
  })
  const current = usePluginOperation(admin === true && !start.isPending)
  useEffect(() => { if (current.data !== undefined) apply({ type: 'answered', operation: current.data }) }, [current.data, current.dataUpdatedAt])
  // The review waits behind its button when the right comes back.
  useEffect(() => { if (admin === false) apply({ type: 'hidden' }) }, [admin])
  useEffect(() => {
    if (!current.error) return
    if (!target) return refused(current.error)
    // Never bring a confirmation back after a failed permission or status check.
    const empty = { operation: undefined, watched: null, lost: null, flow: null }
    latest.current = empty
    setState(empty)
    refreshAdmin()
  }, [current.error])

  const failure = useLoadFailure(current)
  const running = state.operation?.state === 'running' ? progressText(subjectOf(state.operation.request)) : null
  return {
    state,
    inaccessible: !!(target && current.error),
    /** Why the page does not know yet what the server runs. */
    failure,
    /** Whether the server would refuse a new operation, or the page does not know yet. */
    busy: !!(target && current.error) || start.isPending || running !== null || state.operation === undefined,
    /** What the server runs, without an end mark. */
    running,
    request: (request: PluginOperationRequest) => {
      if (start.isPending || submitting.current || !active.current) return
      submitting.current = true
      target?.submitted()
      apply({ type: 'requested', request })
      start.mutate(request)
    },
    open: () => apply({ type: 'opened' }),
    close: () => apply({ type: 'closed' }),
  }
}

export type PluginChanges = ReturnType<typeof usePluginChanges>

/** Whether the server's operation is another one, or in another state: one that changed the installed list can have ended. */
function operationChanged({ operation: before }: ChangesState, { operation }: ChangesState): boolean {
  return operation !== undefined && (before?.id !== operation?.id || before?.state !== operation?.state)
}

/** The notice after a change of this tab. The status line has the same text. */
function tellResult({ watched: before }: ChangesState, { operation, watched }: ChangesState): void {
  if (!operation || !watched?.mine || !watched.ended || operation.id !== watched.id || (before?.id === watched.id && before.ended)) return
  const subject = subjectOf(operation.request)
  if (operation.state === 'succeeded' && !isReview(subject)) toast(resultText(operation.result, subject).replaceAll('`', ''))
}
