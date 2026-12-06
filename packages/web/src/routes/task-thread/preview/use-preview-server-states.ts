import { useMemo } from 'react'

import { reduceThreadOnce } from '../shared-thread'
import { useTaskHistory } from '../task-history'
import type { ThreadPreviewServer } from '../thread-state'

/**
 * Where each registered server stands now, as the task's own events say (`preview.server-state`),
 * reduced by the same reducer the transcript's cards use so the two can never disagree. Reads the
 * task layout's shared history and its shared reduction (`reduceThreadOnce`), so beside an idle
 * Session this costs nothing extra.
 *
 * A server no loaded event mentions is simply absent: callers fall back to its registration.
 */
export function usePreviewServerStates(runId: string): ReadonlyMap<number, ThreadPreviewServer> {
  const { visibleEvents } = useTaskHistory(runId)
  return useMemo(() => {
    const states = new Map<number, ThreadPreviewServer>()
    for (const turn of reduceThreadOnce(visibleEvents, false).turns) {
      for (const item of turn.items) {
        if (item.kind === 'preview-server') states.set(item.server.port, item)
      }
    }
    return states
  }, [visibleEvents])
}
