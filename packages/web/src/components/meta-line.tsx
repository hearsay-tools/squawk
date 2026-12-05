import { Children, type ReactNode } from 'react'

import { cn } from '@/lib/utils'

/**
 * A wrapping line of facts with a middot between each pair (hearsay-tools/squawk#4915).
 *
 * Each item leads with its own dot, and the inner row is pulled left by one dot slot under a
 * left-edge clip. The dot that would open a line falls into the clipped slot, so a wrapped line
 * never starts or ends on a stray dot. The clip keeps 3px outside the left edge and 8px on the
 * other sides, so a focus ring on the first item stays visible. Each item is a flex row whose dot
 * is its own column, so a fact that wraps keeps its later lines beside the dot, out of the clip.
 * `null`, `false` and `undefined` children are dropped, so a caller lists its optional facts
 * inline.
 */
export function MetaLine({
  as: Tag = 'p',
  className,
  itemClassName,
  children,
  ...rest
}: {
  as?: 'p' | 'h2' | 'div'
  className?: string | undefined
  itemClassName?: string | undefined
  children: ReactNode
  'data-slot'?: string
}) {
  return (
    <Tag className={cn('min-w-0 [clip-path:inset(-8px_-8px_-8px_-3px)]', className)} {...rest}>
      <span data-slot="meta-line-row" className="-ml-[15px] flex flex-wrap items-baseline gap-y-1">
        {Children.toArray(children).map((child, index) => (
          <span
            key={index}
            data-slot="meta-line-item"
            className={cn("flex min-w-0 items-baseline before:w-[15px] before:shrink-0 before:text-center before:content-['·'_/_'']", itemClassName)}
          >
            {child}
          </span>
        ))}
      </span>
    </Tag>
  )
}
