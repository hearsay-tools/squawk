import { RelativeTime, Sha } from '@/components/data-primitives'
import { Pill } from '@/components/pill'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

/**
 * Neutral banner shown above a read-only stored diff snapshot after a task's worktree was
 * reclaimed or removed (E2 slice S4, hearsay-tools/squawk#4631). Reused by both the Changes
 * tab/pane (`variant="bar"`) and `RunDiff` (`variant="card"`).
 */
export function StoredDiffBanner({
  observedAt,
  headSha,
  truncated,
  variant = 'bar',
  className,
}: {
  observedAt: string
  headSha?: string | undefined
  truncated: boolean
  variant?: 'bar' | 'card'
  className?: string | undefined
}) {
  return (
    <div
      data-slot="stored-diff-note"
      role="status"
      className={cn(
        'flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground',
        variant === 'bar'
          ? 'mb-4 border-y border-border bg-card px-4 py-2.5 md:px-9'
          : 'rounded-md border border-card-edge bg-card px-3 py-2 shadow-card',
        className,
      )}
    >
      <Pill dot="neutral" shape="ring" className="shrink-0">
        Stored snapshot
      </Pill>
      <span data-slot="stored-diff-summary" className="min-w-0 text-foreground">
        Worktree removed — read-only diff captured{' '}
        <RelativeTime iso={observedAt} ago className="font-medium" />.
      </span>
      {headSha ? <Sha sha={headSha} prefix="HEAD " /> : null}
      {truncated ? (
        <Badge
          variant="outline"
          data-slot="stored-diff-truncated"
          className="shrink-0 text-xs text-semantic-amber"
          title="This stored diff snapshot exceeded the size limit and was truncated."
        >
          Truncated
        </Badge>
      ) : null}
    </div>
  )
}
