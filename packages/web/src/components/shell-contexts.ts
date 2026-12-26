import type { NavCounts } from './nav-items'
import * as React from 'react'

/** The counts beside the workspace pages in the section list of global settings. */
export const WorkspaceNavCountsContext = React.createContext<NavCounts | undefined>(undefined)

/** Registers whether a mounted `TaskPreviewLayout` currently owns `<main>`'s scroll box: Session
 *  shows, alone or beside the side tab, or Preview takes the page. Keeping ownership explicit
 *  prevents locking `<main>` on recovery screens such as `UnknownProjectRoute` at
 *  `/p/missing/tasks/:id`, where `TaskPreviewLayout` never mounts. */
export const SessionLayoutOwnerContext = React.createContext<((active: boolean) => void) | undefined>(undefined)

export function useSessionLayoutOwner(active: boolean): void {
  const setOwner = React.useContext(SessionLayoutOwnerContext)
  React.useLayoutEffect(() => {
    if (!setOwner) return
    setOwner(active)
    return () => setOwner(false)
  }, [setOwner, active])
}
