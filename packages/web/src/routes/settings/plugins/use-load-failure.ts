import { useState } from 'react'

/** Why a query has no data yet. A new read clears its error, so the last one stays until the answer. */
export function useLoadFailure({ data, error }: { data: unknown; error: Error | null }): Error | null {
  const [failure, setFailure] = useState(error)
  if (error && error !== failure) setFailure(error)
  return data === undefined ? failure : null
}
