import { createContext, useCallback, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { useNavigate } from '@/lib/project-router'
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
  const [params, setParams] = useSearchParamsWriter()
  if (!enabled) return undefined
  return {
    key,
    cardId: params.get('card'),
    clear() {
      setParams(next => {
        next.delete('card')
        return next
      })
    },
  }
}

export function useLeaveNeedsYouTab(runId: string): () => void {
  const navigate = useNavigate()
  return useCallback(() => void navigate(`/tasks/${runId}`, { replace: true }), [navigate, runId])
}
