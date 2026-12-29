import type { evidenceOrigin } from './decision-focus'
import { startTransition, useLayoutEffect, useState } from 'react'
import { useLocation } from 'react-router'
import { useProjectPath } from '@/lib/project-router'

export interface Evidence {
  to: string
  origin?: ReturnType<typeof evidenceOrigin>
  /** A request to reveal a file, not just to open Changes. */
  path?: string
  /** A review thread the reader can still open if the file read fails. */
  thread?: string
}

/** A path waits for the diff in memory. It never follows the user to another tab or task. */
export function useDecisionTarget() {
  const [request, setRequest] = useState<Evidence>()
  const { pathname, search, hash } = useLocation()
  const scoped = useProjectPath()
  const target = request && scoped(request.to) === pathname + search + hash ? request : undefined
  useLayoutEffect(() => { if (!target && request) setRequest(undefined) }, [target, request])
  function go(next: Evidence, navigate: () => void) {
    startTransition(() => {
      setRequest(next)
      navigate()
    })
  }
  return { target, go, revealed: () => setRequest(undefined) }
}
