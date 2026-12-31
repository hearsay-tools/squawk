import * as React from 'react'

import { isCockpitE2e } from './e2e-mode'

/**
 * Re-render on a slow tick so relative ages stay true between data updates.
 *
 * 30s is the callers' interval: finer than the coarsest unit an age can show ('1m'), and cheap
 * enough that a screen of rows costs nothing between SSE updates. Shared by the sidebar
 * quick-list and the Tasks table so the two never disagree about what time it is.
 *
 * E2e mode (#415) pins the first sample and never starts the interval, so a 25 s wait cannot
 * span a tick that re-renders every row it is watching.
 */
export function useNow(intervalMs: number): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (isCockpitE2e()) return
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

/**
 * The current time for one visible `shortAge` of `since`. It re-renders when that text can change:
 * each second in the first minute, then each minute. The ticks align to `since`, so every place
 * that shows the same age changes together. E2e mode keeps the first sample, as `useNow` does.
 */
export function useAgeNow(since: string | undefined): number {
  const [sample, setSample] = React.useState(() => ({ since, now: Date.now() }))
  if (sample.since !== since) setSample({ since, now: isCockpitE2e() ? sample.now : Date.now() })
  React.useEffect(() => {
    const start = Date.parse(sample.since ?? '')
    if (isCockpitE2e() || Number.isNaN(start)) return
    let timer: ReturnType<typeof setTimeout>
    // Count from the time on screen: a change that passed before this effect ran is due at once.
    const schedule = (shown: number) => {
      const age = Math.max(0, shown - start)
      const unit = age < 60_000 ? 1_000 : 60_000
      timer = setTimeout(() => {
        const now = Date.now()
        setSample({ since: sample.since, now })
        schedule(now)
      }, Math.max(0, shown + unit - age % unit - Date.now()))
    }
    schedule(sample.now)
    return () => clearTimeout(timer)
  }, [sample])
  return sample.now
}
