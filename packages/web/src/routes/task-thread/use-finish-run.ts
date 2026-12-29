import { useMutation } from '@tanstack/react-query'

import { runAddress } from '@/api/run-address'
import { finishRun } from '@/api/client'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { useMutationErrorToast } from '@/lib/decision-write'

/**
 * THE finish action (`POST /api/runs/:id/finish`) — one implementation for its two meanings
 * (run-actions.ts `finishTitle`): waiting → close the session; review → accept the changes
 * without a PR. The composer's Finish button and the review panel's ✓ Accept both sit on this
 * hook so the review-gate semantics can never fork between the two surfaces.
 */
export function useFinishRun(runId: string, options?: { projectId?: string | undefined; onSuccess?: (() => void) | undefined }) {
  const writer = useRunCacheWriter()
  const address = runAddress(runId, options)
  return useMutation({
    onMutate: () => ({ address, onSuccess: options?.onSuccess }),
    mutationFn: () => finishRun(address.runId, address.projectId),
    onSuccess: (_data, _variables, target) => {
      void writer.invalidateAfter('runs', target.address)
      target.onSuccess?.()
    },
    onError: useMutationErrorToast(),
  })
}
