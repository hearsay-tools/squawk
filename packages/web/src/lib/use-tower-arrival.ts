import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { arrivedDecision, type TowerDecision, type TowerSnapshot } from '@/lib/station-model'

export const NOTE_MS = 6_000
/** The length of the `arrival-glow` animation (styles/index.css). */
export const GLOW_MS = 2_000

/** One arrival. A new object for each, so a second one starts the note's time again. */
type Arrival = { decision: TowerDecision }

/**
 * Watches one scope for a new decision. `note` is the decision to announce, for about 6 s; `glowing`
 * is true for about 2 s from the first arrival. On Tower both stay empty, and leaving Tower does
 * not announce what the page already listed.
 */
export function useTowerArrival({ scope, decisions, onTower }: TowerSnapshot & { onTower: boolean }): {
  note: TowerDecision | null
  glowing: boolean
} {
  const seen = useRef<TowerSnapshot | null>(null)
  const [arrival, setArrival] = useState<Arrival | null>(null)
  const [glowing, setGlowing] = useState(false)

  // Before paint: a note of the scope or the page the user left never shows on the next one.
  useLayoutEffect(() => {
    const previous = seen.current
    const sameScope = previous?.scope === scope
    // Counts that load again in the same scope keep the last known ones to compare with.
    seen.current = { scope, decisions: decisions ?? (sameScope ? previous?.decisions : undefined) }
    if (onTower || !sameScope) {
      setArrival(null)
      setGlowing(false)
      return
    }
    const decision = arrivedDecision(previous, { scope, decisions })
    if (decision) {
      setArrival({ decision })
      setGlowing(true)
      return
    }
    if (decisions) setArrival((current) => current && decisions.some(({ key }) => key === current.decision.key) ? current : null)
  }, [scope, decisions, onTower])

  useEffect(() => {
    if (!arrival) return
    const timer = setTimeout(() => setArrival(null), NOTE_MS)
    return () => clearTimeout(timer)
  }, [arrival])

  // Keyed on the boolean: an arrival while the glow plays changes nothing, so it does not restart.
  useEffect(() => {
    if (!glowing) return
    const timer = setTimeout(() => setGlowing(false), GLOW_MS)
    return () => clearTimeout(timer)
  }, [glowing])

  return { note: arrival?.decision ?? null, glowing }
}
