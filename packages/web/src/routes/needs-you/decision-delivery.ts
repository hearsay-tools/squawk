import type { ApiRun } from '@open-mercato/cezar-api-client'
import { useDecisionBusy, useStartDecisionWrite } from '@/lib/decision-write'
import { useAskAnswer, type AskAnswerDelivery } from '@/routes/task-thread/ask-answer'

/** Keep one lock across both the live delivery and its possible continuation. */
export function useDecisionDelivery(run: ApiRun, projectId: string, hostId?: string): AskAnswerDelivery {
  const delivery = useAskAnswer(run, projectId, hostId)
  const start = useStartDecisionWrite()
  const busy = useDecisionBusy()
  return {
    ...delivery,
    isPending: busy || delivery.isPending,
    async send(...args) {
      const release = start()
      if (!release) return 'An answer is already being sent.'
      let error: string | undefined
      try {
        error = await delivery.send(...args)
        return error
      } finally {
        release(error)
      }
    },
  }
}
