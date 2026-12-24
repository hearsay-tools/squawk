import { useMutation, useQueryClient, type QueryKey, type UseQueryResult } from '@tanstack/react-query'
import { useCallback, useMemo, useState } from 'react'

import { toast } from '@/components/ui/toaster'
import type { SetWorkspaceUiStateInput, WorkspaceUiState } from '@open-mercato/cezar-api-client'

/**
 * Save-on-change for one preference in a workspace `ui-state.json`.
 *
 * The caller draws the query's value with `pending` on top, so it keeps no copy of the stored
 * value: a change shows at once, and a failed write shows the stored value again.
 *
 * `PUT /workspace/ui-state` replaces a top-level key whole, so `toBody` gets the stored state to
 * build the key from. A change made before the first read waits for that read. Writes to one file
 * run in order, and a read still in flight when a write lands is older than its answer, so it is
 * cancelled.
 */
export function useUiStateSave<Change>({
  uiState,
  queryKey,
  put,
  toBody,
}: {
  uiState: UseQueryResult<WorkspaceUiState>
  queryKey: QueryKey
  put: (body: SetWorkspaceUiStateInput) => Promise<WorkspaceUiState>
  toBody: (stored: WorkspaceUiState, change: Change) => SetWorkspaceUiStateInput
}): {
  /** Changes whose write has not ended yet, oldest first. */
  pending: readonly Change[]
  /** Resolves `true` once the file holds the change, and `false` after a failure. */
  save: (change: Change) => Promise<boolean>
} {
  const queryClient = useQueryClient()
  const [entries, setEntries] = useState<ReadonlyArray<{ change: Change }>>([])

  const { mutateAsync } = useMutation({
    scope: { id: queryKey.join('/') },
    networkMode: 'always',
    mutationFn: async (change: Change) => {
      const stored =
        queryClient.getQueryData<WorkspaceUiState>(queryKey) ??
        (await uiState.refetch({ cancelRefetch: false, throwOnError: true })).data
      if (stored === undefined) throw new Error('The saved settings did not load')
      return put(toBody(stored, change))
    },
    onSuccess: async (merged) => {
      await queryClient.cancelQueries({ queryKey, exact: true })
      queryClient.setQueryData(queryKey, merged)
    },
    onError: (error) => {
      toast(error.message, { tone: 'danger' })
      void queryClient.invalidateQueries({ queryKey, exact: true })
    },
  })

  const save = useCallback(
    async (change: Change) => {
      const entry = { change }
      setEntries((current) => [...current, entry])
      try {
        await mutateAsync(change)
        return true
      } catch {
        return false
      } finally {
        setEntries((current) => current.filter((other) => other !== entry))
      }
    },
    [mutateAsync],
  )

  const pending = useMemo(() => entries.map((entry) => entry.change), [entries])
  return { pending, save }
}
