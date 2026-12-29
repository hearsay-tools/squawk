import { createContext, useCallback, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { useNavigate } from '@/lib/project-router'
import { VisitContext } from './preview/decision-history'
import { usePageEntryKey } from '@/lib/new-task-panel'

/** Session keeps the strip and the form state. Only the selected panel moves into the pane. */
export const NeedsYouPaneContext = createContext<HTMLElement | null>(null)

export function NeedsYouPaneSlot({ register }: { register: (element: HTMLElement | null) => void }) {
  return (
    <div data-slot="side-pane" data-tab="needs-you" className="h-full min-h-0">
      <div ref={register} data-slot="needs-you-pane" className="flex h-full min-h-0 flex-col" />
    </div>
  )
}

export function NeedsYouPanePortal({ children }: { children: ReactNode }) {
  const slot = useContext(NeedsYouPaneContext)
  return slot ? createPortal(children, slot) : null
}

export function useNeedsYouLink(enabled: boolean) {
  const key = usePageEntryKey()
  const visit = useContext(VisitContext)
  const navigate = useNavigate()
  const [params, setParams] = useSearchParamsWriter()
  if (!enabled) return undefined
  return {
    key,
    cardId: params.get('card'),
    clear() {
      // This portal belongs to Session, outside the pane navigator. Keep the visit when
      // a selected card settles or the user selects another one.
      if (visit) {
        const next = new URLSearchParams(params)
        next.delete('card')
        return void navigate({ search: next.toString() }, { replace: true, state: { decisionVisit: visit.id } })
      }
      setParams(next => {
        next.delete('card')
        return next
      })
    },
  }
}

export function useLeaveNeedsYouTab(runId: string): () => void {
  const navigate = useNavigate()
  const visit = useContext(VisitContext)
  // During a visit, settlement (including later arrivals) decides when to leave.
  return useCallback(() => { if (!visit) void navigate(`/tasks/${runId}`, { replace: true }) }, [visit, navigate, runId])
}
