import type { ReactNode } from 'react'
import { TriangleAlertIcon } from '@/components/design-icons'

/** One thing about a card that the person must know before they decide. */
export function CardNotice({ slot, children }: { slot: string; children: ReactNode }) {
  return (
    <p data-slot={slot} role="status" className="flex min-w-0 items-start gap-2 rounded-lg border border-pending-strong/40 bg-pending/10 px-3 py-2 text-[13px] text-foreground">
      <TriangleAlertIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-semantic-amber" />
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </p>
  )
}
