import { useEffect, useState } from 'react'

/** `value` as it stood once typing paused, so a request goes out once per pause, not per key. */
export function useSettled(value: string, delayMs = 250): string {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return settled
}
