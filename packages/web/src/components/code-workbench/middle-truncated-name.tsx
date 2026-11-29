import { cn } from '@/lib/utils'

/** The longest tail kept whole: `.testkit.tsx` fits, a dotted stem does not. */
const MAX_TAIL = 12

/**
 * A file name's end that must stay visible: its extension, plus the segment before it when both
 * fit in `MAX_TAIL` (`.test.tsx`, `.config.ts`). A name with no extension, or a dotfile, has none.
 */
export function nameTail(name: string): string {
  const last = name.lastIndexOf('.')
  if (last <= 0) return ''
  const previous = name.lastIndexOf('.', last - 1)
  return previous > 0 && name.length - previous <= MAX_TAIL ? name.slice(previous) : name.slice(last)
}

/**
 * A file name that loses characters from its middle, never its extension (decision 5 on
 * hearsay-tools/squawk#4378): the stem truncates with an ellipsis and the tail stays whole. The
 * full path shows in the tooltip.
 */
export function MiddleTruncatedName({ name, path, className }: { name: string; path: string; className?: string }) {
  const tail = nameTail(name)
  const stem = name.slice(0, name.length - tail.length)
  return (
    <span data-slot="middle-truncated-name" title={path} className={cn('flex min-w-0', className)}>
      <span className="min-w-0 truncate">{stem}</span>
      {tail ? <span className="shrink-0 whitespace-pre">{tail}</span> : null}
    </span>
  )
}
