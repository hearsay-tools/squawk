import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * Where Session meets the run header (hearsay-tools/squawk#4695). The task layout renders the
 * header above the split, but two of its parts belong to Session: the Activity trigger needs
 * Session's thread state, and "Mark unread" must stop Session's auto-mark-read. So the header
 * renders empty status slots and Session portals its triggers into them; React context and state
 * follow the portal's React parent. Where Session is not mounted, the header shows the static
 * status chip.
 */
export interface SessionHeaderSlots {
  desktop: HTMLElement | null
  mobile: HTMLElement | null
  /** Session's handler for "Mark unread", set while Session is mounted. */
  markedUnread: { current: (() => void) | null }
}

/** The callback refs the header puts on its two status slots. */
export interface SessionHeaderRegister {
  desktop: (element: HTMLElement | null) => void
  mobile: (element: HTMLElement | null) => void
}

const NO_SLOTS: SessionHeaderSlots = { desktop: null, mobile: null, markedUnread: { current: null } }

export const SessionHeaderContext = createContext<SessionHeaderSlots>(NO_SLOTS)

/** The layout's half: the slots the header registers, and the value Session reads. */
export function useSessionHeaderSlots(): { register: SessionHeaderRegister; value: SessionHeaderSlots } {
  const [desktop, setDesktop] = useState<HTMLElement | null>(null)
  const [mobile, setMobile] = useState<HTMLElement | null>(null)
  const markedUnread = useRef<(() => void) | null>(null)
  const register = useMemo(() => ({ desktop: setDesktop, mobile: setMobile }), [])
  const value = useMemo(() => ({ desktop, mobile, markedUnread }), [desktop, mobile])
  return { register, value }
}

/** Session's half: its triggers, rendered into whichever header slot exists, and its handler for
 *  "Mark unread". */
export function SessionHeaderPortal({ desktop, mobile, onMarkedUnread }: { desktop: ReactNode; mobile: ReactNode; onMarkedUnread: () => void }) {
  const slots = useContext(SessionHeaderContext)
  const handler = useRef(onMarkedUnread)
  handler.current = onMarkedUnread
  const { markedUnread } = slots
  useEffect(() => {
    const call = () => handler.current()
    markedUnread.current = call
    return () => {
      if (markedUnread.current === call) markedUnread.current = null
    }
  }, [markedUnread])
  return (
    <>
      {slots.desktop ? createPortal(desktop, slots.desktop) : null}
      {slots.mobile ? createPortal(mobile, slots.mobile) : null}
    </>
  )
}
