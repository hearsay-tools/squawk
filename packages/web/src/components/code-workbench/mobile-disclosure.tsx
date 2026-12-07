import { useId, type ReactNode } from 'react'

import { DisclosureButton } from '@/components/ui/disclosure'
import { cn } from '@/lib/utils'

/**
 * A selector that folds into one bar below `md` (hearsay-tools/squawk#4852), so the open file,
 * diff or editor starts high on a phone. The bar names the selector and, under it, the open item.
 * From `md` up the bar is not shown and the body always shows, so desktop layouts do not change.
 * The caller owns `open`: it opens the body when nothing is chosen and closes it after a pick.
 */
export function MobileDisclosure({
  slot,
  open,
  onOpenChange,
  title,
  detail,
  mono = true,
  className,
  openClassName = 'border-t border-border px-3.5 py-3 md:border-t-0 md:p-0',
  children,
}: {
  /** The bar's `data-slot`; the body is `${slot}-body`. */
  slot: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** What the selector holds, such as "Changed files" with its count. */
  title: ReactNode
  /** The open item, shown under the title. */
  detail?: ReactNode
  /** Set the detail in the code font, for a path or file name. */
  mono?: boolean
  /** Extra classes for the bar. */
  className?: string
  /** Classes for the body while it is open below `md`. */
  openClassName?: string
  children: ReactNode
}) {
  const bodyId = useId()
  return (
    <>
      <DisclosureButton
        data-slot={slot}
        open={open}
        controls={bodyId}
        onClick={() => onOpenChange(!open)}
        className={cn('min-h-tap w-full px-3.5 py-2 text-xs font-semibold text-foreground md:hidden', className)}
      >
        <span className="flex min-w-0 flex-col">
          <span>{title}</span>
          {detail ? (
            <span data-slot={`${slot}-detail`} className={cn('truncate font-normal text-muted-foreground', mono && 'font-mono')}>
              {detail}
            </span>
          ) : null}
        </span>
      </DisclosureButton>
      <div id={bodyId} data-slot={`${slot}-body`} data-state={open ? 'open' : 'closed'} className={open ? openClassName : 'hidden md:block'}>
        {children}
      </div>
    </>
  )
}

/** The count after a selector's name, in the muted tone. */
export function DisclosureCount({ count }: { count: number }) {
  return <span className="font-normal text-muted-foreground">({count})</span>
}
