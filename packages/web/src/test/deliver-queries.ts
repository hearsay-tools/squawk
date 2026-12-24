import { notifyManager } from '@tanstack/react-query'
import { act } from '@testing-library/react'

/**
 * Runs a query change and waits until mounted components have drawn its result. Query-core tells
 * its subscribers one notification turn after a refetch or an invalidation resolves, so an
 * assertion straight after `await act(() => client.refetchQueries(…))` still reads the old DOM.
 */
export async function deliverQueries(change: () => unknown): Promise<void> {
  await act(async () => {
    await change()
    await new Promise<void>((resolve) => notifyManager.schedule(resolve))
  })
}
