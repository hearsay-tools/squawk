import { createContext, useCallback, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { useNavigate } from '@/lib/project-router'

/**
 * The side pane's Question view (hearsay-tools/squawk#4711). The task layout renders the slot;
 * Session, mounted on the left, portals the view into it, so the view shares Session's reply
 * delivery and reveals the question's place in Session's own transcript.
 */
export const QuestionPaneContext = createContext<HTMLElement | null>(null)

/** The layout's half: the side pane's content while it shows the Question tab. Until Session's
 *  view arrives (its history loads), a loading line holds the place. */
export function QuestionPaneSlot({ register }: { register: (element: HTMLElement | null) => void }) {
  return (
    <div data-slot="side-pane" data-tab="question" className="group/question h-full min-h-0">
      <p role="status" className="p-6 text-sm text-muted-foreground group-has-[[data-slot=question-view]]/question:hidden">
        Loading the question…
      </p>
      <div ref={register} data-slot="question-pane-target" className="contents" />
    </div>
  )
}

/** Session's half: the view, rendered into the side pane while it shows the Question tab. */
export function QuestionPanePortal({ children }: { children: ReactNode }) {
  const slot = useContext(QuestionPaneContext)
  return slot ? createPortal(children, slot) : null
}

/** After an answer from the Question view: `/tasks/:id`, replacing the entry. With the side pane
 *  on, the side pane then shows the saved side tab. */
export function useLeaveQuestionTab(runId: string): () => void {
  const navigate = useNavigate()
  return useCallback(() => void navigate(`/tasks/${runId}`, { replace: true }), [navigate, runId])
}
