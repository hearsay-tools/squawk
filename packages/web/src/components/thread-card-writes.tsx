import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { CardViewHost } from './card-views'
import type { ThreadRight } from '@/routes/task-thread/preview/thread-right'
import { useOnHostRecover } from '@/api/host-connection'
import { getActiveHostId } from '@/lib/host-context'

export interface RefusalNotice {
  id: string
  message: string
}

export function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const { [key]: _removed, ...rest } = record
  return rest
}

function useWrites(key: string) {
  const [inFlight, setInFlight] = useState<Record<string, 'submit' | 'dismiss'>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(() => new Set())
  const [changed, setChanged] = useState<Record<string, true>>({})
  const [notices, setNotices] = useState<RefusalNotice[]>([])
  const noticePlace = useRef<ThreadRight['notice']>('toast')
  const [owner, setOwner] = useState(() => ({ key, connections: new Set<string>() }))
  if (owner.key !== key) {
    setOwner({ key, connections: new Set() })
    setInFlight({})
    setErrors({})
    setChanged({})
    setAccepted(new Set())
    setNotices([])
  }
  const current = useRef(owner)
  useLayoutEffect(() => { current.current = owner }, [owner])
  const active = () => current.current === owner
  const accept = (id: string, seq?: unknown) => setAccepted(prev => {
    const next = new Set(prev).add(id)
    if (typeof seq === 'number') next.add(`ask:${seq}`)
    return next
  })
  return { connections: owner.connections, accepted, accept, inFlight, setInFlight, errors, setErrors, changed, setChanged, notices, setNotices, noticePlace, active }
}

type Writes = ReturnType<typeof useWrites>
export const ThreadWrites = createContext<Writes | null>(null)

/** Session and the whole Needs you page have different stacks, but one outstanding request. */
export function ThreadCardWrites({ projectId, runId, children }: {
  projectId?: string | undefined; runId: string | undefined; children: ReactNode
}) {
  const writes = useWrites(JSON.stringify([getActiveHostId(), projectId, runId]))
  useOnHostRecover(() => {
    const cleared = [...writes.connections]
    writes.connections.clear()
    if (cleared.length) writes.setErrors(prev => cleared.reduce(withoutKey<string>, prev))
  })
  return <ThreadWrites.Provider value={writes}>{children}</ThreadWrites.Provider>
}

export function useCardWrites(runId: string, notice: ThreadRight['notice'], thread: boolean) {
  const own = useWrites(runId)
  const shared = useContext(ThreadWrites)
  const writes = thread && shared ? shared : own
  const { noticePlace } = writes
  useLayoutEffect(() => {
    noticePlace.current = notice
    return () => { noticePlace.current = 'toast' }
  }, [notice, noticePlace])
  return writes
}

/** Mirror the lifetime of the ask seam's promise, even after its originating view unmounts. */
export function useThreadReply(host: CardViewHost | undefined, id: string | undefined): CardViewHost | undefined {
  const writes = useContext(ThreadWrites)
  const delivery = host?.replyDelivery
  const origin = useRef(host)
  useLayoutEffect(() => {
    origin.current = host
    return () => { origin.current = undefined }
  }, [host])
  if (!writes || !delivery || !id) return host
  const { active, inFlight, setInFlight, errors, setErrors } = writes
  return {
    ...host,
    onAnswered: () => { if (active()) origin.current?.onAnswered?.() },
    replyDelivery: {
      ...delivery,
      isPending: delivery.isPending || Boolean(inFlight[id]),
      error: errors[id],
      async send(...args) {
        if (inFlight[id]) return 'An answer is already being sent.'
        writes.connections.delete(id)
        setInFlight(prev => ({ ...prev, [id]: 'submit' }))
        setErrors(prev => withoutKey(prev, id))
        try {
          const error = await delivery.send(...args)
          if (active()) {
            if (error === undefined) writes.accept(id, args[2])
            else {
              if (delivery.isConnectionFailure?.()) writes.connections.add(id)
              setErrors(prev => ({ ...prev, [id]: error }))
            }
          }
          return error
        } finally {
          if (active()) setInFlight(prev => withoutKey(prev, id))
        }
      },
    },
  }
}
