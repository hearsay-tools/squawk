import * as React from 'react'
import { isServerTime } from '@/api/activity-live'
import { isCockpitE2e } from '@/lib/e2e-mode'
import type { Flight } from './flight-model'

const MINUTE = 60_000

/** Schedule the next change of any visible age. Under one minute this is also a sort boundary. */
function nextTick(flights: readonly Flight[], now: number): number {
  let delay = MINUTE
  for (const { live, offset = 0 } of flights) {
    if (!live?.lastOutputAt) continue
    const elapsed = Math.max(0, now + offset - Date.parse(live.lastOutputAt))
    delay = Math.min(delay, MINUTE - elapsed % MINUTE)
  }
  return delay
}

/** A client-built unavailable snapshot can reuse the last server time. Do not reset its offset. */
export function useServerNow(generatedAt: string | undefined, receivedAt: number, flights: readonly Flight[] = [],
  countdownTick?: (flights: readonly Flight[], now: number) => number): number {
  const [sample, setSample] = React.useState(() => Date.now())
  const [clock, setClock] = React.useState<{ generatedAt?: string; offset: number }>({ offset: 0 })
  if (isServerTime(generatedAt) && generatedAt !== clock.generatedAt && receivedAt !== 0) {
    setClock({ generatedAt, offset: Date.parse(generatedAt) - receivedAt })
    setSample(Math.max(sample, receivedAt))
  }
  const now = sample + clock.offset
  React.useEffect(() => {
    if (isCockpitE2e()) return
    let timer: ReturnType<typeof setTimeout>
    const schedule = (time: number) => {
      const serverTime = time + clock.offset
      const due = time + Math.min(nextTick(flights, serverTime), countdownTick?.(flights, serverTime) ?? Infinity)
      timer = setTimeout(() => {
        const tick = Date.now()
        setSample(tick)
        schedule(tick)
      }, Math.max(0, due - Date.now()))
    }
    schedule(sample)
    return () => clearTimeout(timer)
  }, [sample, clock.offset, flights, countdownTick])
  return now
}
