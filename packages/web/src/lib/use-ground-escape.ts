import * as React from 'react'

import { isOverlayOpen } from '@/lib/bare-keys'
import { useNavigate } from '@/lib/project-router'
import { STATION_IDS, type BarPlace, type StationId } from '@/lib/station-model'
import { isEditableTarget } from '@/lib/use-command-shortcut'
import { unsavedInputBlocksKey } from '@/lib/unsaved-input'

/** A place in the bar: which project (null for All projects), and which part is current. */
export interface BarLocation {
  scope: string | null
  place: BarPlace
}

/** The last station of this visit. */
interface LastStation {
  scope: string | null
  id: StationId
}

const isStationPlace = (place: BarPlace): place is StationId => (STATION_IDS as readonly (string | null)[]).includes(place)

/**
 * Where Escape goes from a Ground page: the station the user came from, else Tower
 * (`.ai/specs/2026-12-18-four-stations-shell.md` §5). A page of All projects goes back to the
 * station of the project it was opened from. A page of another project keeps that project, and
 * goes to Tower when the project does not have the station.
 */
export function escapeTarget(last: LastStation | null, scope: string | null, stations: readonly StationId[]): string {
  if (last && (scope === null || last.scope === scope)) return stationPath(last.scope, last.id)
  return stationPath(scope, last && stations.includes(last.id) ? last.id : 'needs-you')
}

const stationPath = (scope: string | null, id: StationId) => scope === null ? `/${id}` : `/p/${encodeURIComponent(scope)}/${id}`

/**
 * Leaves a Ground page with Escape. It never takes an Escape that something else used: a menu, a
 * panel or a dialog that it closes, or a field with focus. With unsaved input the page stays, and a
 * notice says why.
 */
export function useGroundEscape({ scope, place }: BarLocation, stations: readonly StationId[]): void {
  const navigate = useNavigate()
  const last = React.useRef<LastStation | null>(null)
  React.useEffect(() => {
    if (isStationPlace(place)) last.current = { scope, id: place }
  }, [scope, place])

  const leave = React.useRef<(() => void) | null>(null)
  React.useLayoutEffect(() => {
    leave.current = place === 'ground' ? () => void navigate(escapeTarget(last.current, scope, stations)) : null
  })
  React.useEffect(() => {
    // Before any other listener: one that closes an overlay does not always prevent the default, and
    // the overlay can be gone when the event arrives here.
    let overlay = false
    const before = (event: KeyboardEvent) => {
      if (event.key === 'Escape') overlay = isOverlayOpen()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.repeat || event.isComposing) return
      if (event.defaultPrevented || overlay || isEditableTarget(event.target)) return
      if (leave.current && !unsavedInputBlocksKey()) leave.current()
    }
    window.addEventListener('keydown', before, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', before, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
}
