import type { NavCounts } from './nav-items'
import type { StationData } from '@/lib/station-data'
import type { ProjectSignal } from '@/lib/project-signal'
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


/** All projects alone can supplement the index with live workers while In flight or the Tower scope is mounted. */
export const WorkspaceFlightCountContext = React.createContext<((count: number | undefined) => void) | undefined>(undefined)

export interface StationPageContextValue {
  data: StationData | undefined
  unread: boolean
  incomplete: boolean
  scopeName: string | null
  otherHosts: (ProjectSignal & { workspace: boolean; inFlight: number | undefined }) | null
}

/** The one count source shared by the station bar and station page headings. */
export const StationPageContext = React.createContext<StationPageContextValue>({
  data: undefined,
  unread: false,
  incomplete: false,
  scopeName: null,
  otherHosts: null,
})
