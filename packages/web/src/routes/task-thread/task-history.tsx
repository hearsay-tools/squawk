import { createContext, useContext, type ReactNode } from 'react'

import { useRunHistory, type RunHistoryState } from '@/api/run-history'

type SharedTaskHistory = { runId: string; history: RunHistoryState }

const TaskHistoryContext = createContext<SharedTaskHistory | null>(null)

/**
 * The open task's one history (hearsay-tools/squawk#4794). The task layout renders it, so Session,
 * the side tab, the whole-page tabs, the header's Activity control and the preview hooks share one
 * history state and one run-event subscription. A side-tab switch remounts the tab, not this
 * provider, so it opens no new subscription. Its own component: a live frame re-renders the
 * readers, not the layout around them. No `runId` (the file reader) reads nothing.
 */
export function TaskHistoryProvider({ runId, children }: { runId: string | undefined; children: ReactNode }) {
  const history = useRunHistory(runId)
  const value = runId === undefined ? null : { runId, history }
  return <TaskHistoryContext.Provider value={value}>{children}</TaskHistoryContext.Provider>
}

/** The task's history: the layout's shared one when it holds this task, else a history of its own
 *  (a supervised task's transcript inside Activity, or a view outside the task layout). */
export function useTaskHistory(runId: string | undefined): RunHistoryState {
  const shared = useContext(TaskHistoryContext)
  const sharedHere = runId !== undefined && shared?.runId === runId
  const own = useRunHistory(sharedHere ? undefined : runId)
  return sharedHere ? shared.history : own
}
