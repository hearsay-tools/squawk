import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { RevealAskTarget } from './use-reveal-ask-origin'

/**
 * Where task views meet the run header (hearsay-tools/squawk#4695). The task layout renders the
 * header above the split, and two of its parts connect to thread state: the Activity status
 * control reads the reduced thread (portaled from Session while mounted, or from
 * `TaskHeaderActivity` on other tabs), and "Mark unread" stops Session's auto-mark-read. So the
 * header renders status slots and the active Activity producer portals its desktop and mobile
 * controls into them; React context and state follow the portal's React parent.
 */
export interface SessionHeaderSlots {
  desktop: HTMLElement | null
  mobile: HTMLElement | null
  /** Session's handler for "Mark unread", set while Session is mounted. */
  markedUnread: { current: (() => void) | null }
  /** The Question view's `Show where it was asked` (hearsay-tools/squawk#4711,
   *  hearsay-tools/squawk#5232): Session reveals the selected question's place in its transcript. */
  revealAsk: SessionRequest<RevealAskTarget | undefined>
}

/** A request to Session from outside it: Session's handler while it is mounted, else the task
 *  and value it takes when it mounts. The layout outlives a task switch, so the request names its
 *  task. */
export interface SessionRequest<T> {
  current: ((value: T) => void) | null
  pending: { runId: string; value: T } | undefined
}

/** The callback refs the header puts on its two status slots. */
export interface SessionHeaderRegister {
  desktop: (element: HTMLElement | null) => void
  mobile: (element: HTMLElement | null) => void
}

const NO_SLOTS: SessionHeaderSlots = {
  desktop: null, mobile: null, markedUnread: { current: null }, revealAsk: { current: null, pending: undefined },
}

export const SessionHeaderContext = createContext<SessionHeaderSlots>(NO_SLOTS)

/** The layout's half: the slots the header registers, and the value Session reads. */
export function useSessionHeaderSlots(): { register: SessionHeaderRegister; value: SessionHeaderSlots } {
  const [desktop, setDesktop] = useState<HTMLElement | null>(null)
  const [mobile, setMobile] = useState<HTMLElement | null>(null)
  const markedUnread = useRef<(() => void) | null>(null)
  const revealAsk = useRef<SessionHeaderSlots['revealAsk']>({ current: null, pending: undefined }).current
  const register = useMemo(() => ({ desktop: setDesktop, mobile: setMobile }), [])
  const value = useMemo(() => ({ desktop, mobile, markedUnread, revealAsk }), [desktop, mobile, revealAsk])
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

/** Send a request to Session: now while Session is mounted, else when it mounts. */
function useRequestSession<T>(request: SessionRequest<T>, runId: string | undefined): (value: T) => void {
  return useMemo(() => (value: T) => {
    if (request.current) request.current(value)
    else if (runId !== undefined) request.pending = { runId, value }
  }, [request, runId])
}

/** Session's handler for a request from outside it, from its mount: it takes the request sent
 *  before it mounted, when the request names this task. Session's mount ends any request, so
 *  another task's request never acts later. */
function useSessionRequests<T>(request: SessionRequest<T>, runId: string, handle: (value: T) => void): void {
  const handler = useRef(handle)
  handler.current = handle
  useEffect(() => {
    const call = (value: T) => handler.current(value)
    request.current = call
    const pending = request.pending
    request.pending = undefined
    if (pending?.runId === runId) call(pending.value)
    return () => {
      if (request.current === call) request.current = null
    }
  }, [request, runId])
}

/** Ask Session to reveal a question's place in its transcript: the Question view on the whole
 *  page goes to `/tasks/:id` and Session reveals that question once it mounts. */
export function useRequestSessionReveal(runId: string | undefined): (target?: RevealAskTarget) => void {
  const request = useRequestSession(useContext(SessionHeaderContext).revealAsk, runId)
  return useCallback((target?: RevealAskTarget) => request(target), [request])
}

/** Session's reveal of a question's place, for a request from outside it. */
export function useSessionRevealRequests(runId: string, reveal: (target?: RevealAskTarget) => void): void {
  useSessionRequests(useContext(SessionHeaderContext).revealAsk, runId, reveal)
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
