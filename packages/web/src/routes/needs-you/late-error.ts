import { useLayoutEffect, useRef } from 'react'
import { toast } from '@/components/ui/toaster'

/** An unmounted decision can no longer show an inline refusal. Never move the new selection. */
export function useLateError(title: string) {
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  return (message: string) => {
    if (!mounted.current) toast(`${title}: ${message}`, { tone: 'danger' })
  }
}
