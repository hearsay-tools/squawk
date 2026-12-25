import type { ComponentProps } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** The status line of the page, which says what runs. A button that is off refers to it. */
export const STATUS_LINE_ID = 'plugin-operation-status'

/** A button that starts a plugin change. While it is `off` it keeps the focus and names the reason. */
export function ChangeButton({ off, reasonId = STATUS_LINE_ID, onClick, className, ...props }: Omit<ComponentProps<typeof Button>, 'disabled' | 'aria-disabled'> & {
  off: boolean
  /** The element that says why the button is off. */
  reasonId?: string
}) {
  return (
    <Button
      type="button"
      aria-disabled={off}
      aria-describedby={off ? reasonId : undefined}
      className={cn('aria-disabled:cursor-not-allowed aria-disabled:border aria-disabled:border-border aria-disabled:bg-muted/80 aria-disabled:text-muted-foreground', className)}
      onClick={event => { if (off) event.preventDefault(); else onClick?.(event) }}
      {...props}
    />
  )
}
