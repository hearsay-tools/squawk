import type { ReactNode } from 'react'
import { SlidersHorizontalIcon } from '@/components/design-icons'
import { DisclosureSummary } from '@/components/ui/disclosure'
import { cn } from '@/lib/utils'

/**
 * The one fold for the controls of a card that an operator seldom edits: a native `<details>`
 * whose summary names the fold and, truncated on one line, what its controls hold now. `open`
 * is its state at mount only.
 */
export function CardOptions({
  slot,
  summarySlot,
  label,
  summary,
  open,
  className,
  bodyClassName,
  children,
}: {
  slot: string
  summarySlot: string
  label: string
  summary: string
  open?: boolean | undefined
  className?: string | undefined
  bodyClassName?: string | undefined
  children: ReactNode
}) {
  return (
    <details data-slot={slot} open={open} className={cn('group rounded-lg border border-border bg-background', className)}>
      <DisclosureSummary className="min-h-9 gap-2 px-2.5 py-1 text-xs text-muted-foreground max-md:min-h-tap pointer-hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-link-foreground">
        <SlidersHorizontalIcon aria-hidden="true" className="size-4 shrink-0 text-accent-text" />
        <span className="shrink-0 font-medium text-foreground">{label}</span>
        {summary ? <span data-slot={summarySlot} className="min-w-0 flex-1 truncate">{summary}</span> : null}
      </DisclosureSummary>
      <div className={cn('border-t border-border px-2.5 py-2', bodyClassName)}>{children}</div>
    </details>
  )
}
