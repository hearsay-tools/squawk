import { useReducedMotion } from '@/routes/activity/use-reduced-motion'

/**
 * The amber line on the left edge while a decision waits, and the glow that plays once when one
 * arrives (spec §2). Not a control and no text: the Tower station has the words and the link.
 */
export function TowerEdge({ line, glowing }: { line: boolean; glowing: boolean }) {
  const reducedMotion = useReducedMotion()
  if (!line) return null
  return (
    <div aria-hidden="true" data-slot="tower-edge" className="pointer-events-none fixed inset-y-0 left-0 z-40 w-1 bg-pending max-md:hidden">
      {glowing && !reducedMotion ? (
        <div data-slot="tower-glow" className="absolute inset-y-0 left-0 w-[170px] arrival-glow bg-linear-to-r from-pending/42 to-transparent" />
      ) : null}
    </div>
  )
}
