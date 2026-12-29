import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { getMainHealth } from './client-hosts'
import { resyncLive } from './live-coordinator'
import { pageIsActive, subscribePageActivity } from './live-visibility'

// The workspace sends a ping every 15 s. Finite HTTP refreshes health every 5 s.
// A silent transport (including a suspended remote host) needs a backstop, not
// another permanent poll alongside either working transport.
const SILENCE_MS = 20_000
const RETRY_MS = 3_000
const DEADLINE_MS = 5_000

/** Client time of the last confirmed loss, retained after recovery across page changes. */
export const ServerLostAtContext = createContext(0)
export const ServerOfflineContext = createContext(false)
export const useServerOffline = () => useContext(ServerOfflineContext)

type Signal = 'alive' | 'check'

/** Only a failed read of the main server confirms loss. In particular, a workspace
 * open can mean HTTP fallback, and a remote gateway failure isn't a local outage. */
export function useServerConnection() {
  const [offline, setOffline] = useState(false)
  const [lostAt, setLostAt] = useState(0)
  const report = useRef<(signal: Signal) => void>(() => {})
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let pending: AbortController | undefined
    let lost = false
    const active = () => pageIsActive() && navigator.onLine !== false
    const stop = () => {
      clearTimeout(timer)
      pending?.abort()
      pending = undefined
    }
    const schedule = () => {
      clearTimeout(timer)
      if (active()) timer = setTimeout(check, lost ? RETRY_MS : SILENCE_MS)
    }
    const finish = (failed: boolean) => {
      pending = undefined
      if (failed && !lost) setLostAt(Date.now())
      lost = failed
      setOffline(lost)
      schedule()
    }
    async function check() {
      if (pending || !active()) return
      const request = new AbortController()
      pending = request
      clearTimeout(timer)
      timer = setTimeout(() => {
        request.abort()
        finish(true)
      }, DEADLINE_MS)
      try {
        const health = await getMainHealth({ signal: request.signal })
        if (pending !== request) return
        clearTimeout(timer)
        if (lost && health?.version) await resyncLive()
        if (pending === request) finish(!health?.version)
      } catch {
        if (pending === request) finish(true)
      }
    }
    report.current = signal => {
      if (signal === 'check') {
        if (!lost) void check()
      } else if (!pending && !lost) schedule()
    }
    const resume = () => {
      stop()
      if (active()) void check()
    }
    const unsubscribe = subscribePageActivity(resume)
    window.addEventListener('online', resume)
    window.addEventListener('offline', stop)
    schedule()
    return () => {
      stop()
      report.current = () => {}
      unsubscribe()
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', stop)
    }
  }, [])
  return { offline, lostAt, report }
}
