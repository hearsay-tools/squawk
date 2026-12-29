import { useMutation } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import type { RunAddress } from '@/api/run-address'
import { cancelRun } from '@/api/client'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { engineOwnsRun } from '@open-mercato/cezar-api-client/contract/run-predicates'

/** Stop acceptance is not termination. Hold the composer until the run record confirms it. */
export function useStopAction(run: ApiRun, address: RunAddress) {
  const writer = useRunCacheWriter()
  const [requestedRun, setRequestedRun] = useState<string>()
  const active = engineOwnsRun(run)
  useEffect(() => {
    if (!active || (requestedRun && requestedRun !== run.id)) setRequestedRun(undefined)
  }, [active, run.id, requestedRun])
  const mutation = useMutation({
    onMutate: () => address,
    mutationFn: async () => {
      setRequestedRun(run.id)
      try {
        const result = await cancelRun(address)
        if (!result.cancelled) throw new Error('The task changed before Stop was accepted. Check its status and retry.')
      } catch (error) {
        setRequestedRun(undefined)
        throw error
      }
    },
    onSettled: (_data, _error, _variables, target) => target && writer.invalidateAfter('runs', target),
  })
  return {
    stopping: !!run.stopping || mutation.isPending || (active && requestedRun === run.id),
    stop: () => mutation.mutateAsync(),
  }
}
