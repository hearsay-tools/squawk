import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { markActivityLost } from './activity-live'
import { getMainHealth } from './client-hosts'
import { reportMainServerAnswer } from './host-connection'
import { liveRestoreMark, recoverLive } from './live-coordinator'
import { pageIsActive, subscribePageActivity } from './live-visibility'

// The workspace sends a ping every 15 s. Finite HTTP refreshes health every 5 s.
// A silent transport (including a suspended remote host) needs a backstop, not
// another permanent poll alongside either working transport.
const SILENCE_MS = 20_000
const RETRY_MS = 3_000
const DEADLINE_MS = 5_000

export const ServerOfflineContext = createContext(false)
export const useServerOffline = () => useContext(ServerOfflineContext)

type Signal = 'alive' | 'check'

/** Only a failed read of the main server confirms loss. In particular, a workspace
 * open can mean HTTP fallback, and a remote gateway failure isn't a local outage.
 * An offline browser can still reach a server on the same computer, so it only asks for a read. */
export function useServerConnection() {
  const [offline, setOffline] = useState(false)
  const client = useQueryClient()
  const report = useRef<(signal: Signal) => void>(() => {})
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let pending: AbortController | undefined
    let lost = false
    let mark = 0
    let online = navigator.onLine !== false
    const stop = () => {
      clearTimeout(timer)
      pending?.abort()
      pending = undefined
      reportMainServerAnswer(false)
    }
    const schedule = () => {
      clearTimeout(timer)
      if (pageIsActive()) timer = setTimeout(check, lost ? RETRY_MS : SILENCE_MS)
    }
    const finish = (failed: boolean) => {
      pending = undefined
      reportMainServerAnswer(!failed)
      if (failed && !lost) markActivityLost(client)
      lost = failed
      if (failed) mark = liveRestoreMark()
      setOffline(lost)
      schedule()
    }
    async function check() {
      if (pending || !pageIsActive()) return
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
        // Before the recovery: its reads would otherwise wait for the browser to be online.
        if (health?.version) reportMainServerAnswer(true)
        if (lost && health?.version) await recoverLive(mark, request.signal)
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
      void check()
    }
    // A read from before the network changed proves nothing about now. A repeated event changes nothing.
    const onNetwork = ({ type }: Event) => {
      const next = type === 'online'
      if (next !== online) stop()
      online = next
      void check()
    }
    const unsubscribe = subscribePageActivity(resume)
    window.addEventListener('online', onNetwork)
    window.addEventListener('offline', onNetwork)
    if (online) schedule()
    else void check()
    return () => {
      stop()
      report.current = () => {}
      unsubscribe()
      window.removeEventListener('online', onNetwork)
      window.removeEventListener('offline', onNetwork)
    }
  }, [client])
  return { offline, report }
}
