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
  /** A subagent row outside Session asked for that agent's sheet (hearsay-tools/squawk#4726):
   *  Session's opener while it is mounted, else the task and agent it opens when it mounts. The
   *  layout outlives a task switch, so the request names its task. */
  openAgent: { current: ((agentId: string) => void) | null; pending: { runId: string; agentId: string } | undefined }
}

/** The callback refs the header puts on its two status slots. */
export interface SessionHeaderRegister {
  desktop: (element: HTMLElement | null) => void
  mobile: (element: HTMLElement | null) => void
}

const NO_SLOTS: SessionHeaderSlots = { desktop: null, mobile: null, markedUnread: { current: null }, openAgent: { current: null, pending: undefined } }

export const SessionHeaderContext = createContext<SessionHeaderSlots>(NO_SLOTS)

/** The layout's half: the slots the header registers, and the value Session reads. */
export function useSessionHeaderSlots(): { register: SessionHeaderRegister; value: SessionHeaderSlots } {
  const [desktop, setDesktop] = useState<HTMLElement | null>(null)
  const [mobile, setMobile] = useState<HTMLElement | null>(null)
  const markedUnread = useRef<(() => void) | null>(null)
  const openAgent = useRef<SessionHeaderSlots['openAgent']>({ current: null, pending: undefined }).current
  const register = useMemo(() => ({ desktop: setDesktop, mobile: setMobile }), [])
  const value = useMemo(() => ({ desktop, mobile, markedUnread, openAgent }), [desktop, mobile, openAgent])
  return { register, value }
}

/** Session's handler for "Mark unread", set while Session's route is mounted, from its first
 *  render: the header offers the item as soon as the run loads, before the history does. */
export function useSessionMarkedUnread(onMarkedUnread: () => void): void {
  const { markedUnread } = useContext(SessionHeaderContext)
  const handler = useRef(onMarkedUnread)
  handler.current = onMarkedUnread
  useEffect(() => {
    const call = () => handler.current()
    markedUnread.current = call
    return () => {
      if (markedUnread.current === call) markedUnread.current = null
    }
  }, [markedUnread])
}

/** Ask Session for a subagent's sheet: now while Session is mounted, else when it mounts. Until
 *  slice 8 (hearsay-tools/squawk#4712) Session owns the sheet, so the Activity tab's rows go
 *  to `/tasks/:id` and open it there, as a row in the Activity popover does. */
export function useRequestSessionAgent(runId: string | undefined): (agentId: string) => void {
  const { openAgent } = useContext(SessionHeaderContext)
  return useMemo(() => (agentId: string) => {
    if (openAgent.current) openAgent.current(agentId)
    else if (runId !== undefined) openAgent.pending = { runId, agentId }
  }, [openAgent, runId])
}

/** Session's opener for an agent sheet that a row outside Session asks for, from its mount: it
 *  takes the agent asked for before it mounted, when the request names this task. Session's
 *  mount ends any request, so another task's request never opens a sheet later. */
export function useSessionAgentRequests(runId: string, open: (agentId: string) => void): void {
  const { openAgent } = useContext(SessionHeaderContext)
  const handler = useRef(open)
  handler.current = open
  useEffect(() => {
    const call = (agentId: string) => handler.current(agentId)
    openAgent.current = call
    const pending = openAgent.pending
    openAgent.pending = undefined
    if (pending?.runId === runId) call(pending.agentId)
    return () => {
      if (openAgent.current === call) openAgent.current = null
    }
  }, [openAgent, runId])
}

/** Session's half: its triggers, rendered into whichever header slot exists. */
export function SessionHeaderPortal({ desktop, mobile }: { desktop: ReactNode; mobile: ReactNode }) {
  const slots = useContext(SessionHeaderContext)
  return (
    <>
      {slots.desktop ? createPortal(desktop, slots.desktop) : null}
      {slots.mobile ? createPortal(mobile, slots.mobile) : null}
    </>
  )
}
