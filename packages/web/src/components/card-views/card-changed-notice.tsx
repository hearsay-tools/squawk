import { useEffect, useRef } from 'react'
import { CARD_CHANGED_NOTICE } from '@/lib/supervisor-cards'
import { cn } from '@/lib/utils'

/**
 * Says that the agent replaced a card's content after it was drawn. The status region is always
 * mounted, so a screen reader announces the text once when it appears, and nothing moves the focus.
 */
export function CardChangedNotice({ shown, className }: { shown: boolean; className?: string | undefined }) {
  return (
    <p role="status" data-slot="card-changed" className={shown ? cn('text-xs leading-snug break-words text-semantic-amber', className) : 'sr-only'}>
      {shown ? CARD_CHANGED_NOTICE : null}
    </p>
  )
}

/** Calls `onChanged` when a drawn card gets other content; never on the first draw. */
export function useCardContentChange(updatedAt: string, onChanged: () => void) {
  const drawn = useRef(updatedAt)
  useEffect(() => {
    if (drawn.current === updatedAt) return
    drawn.current = updatedAt
    onChanged()
  })
}
