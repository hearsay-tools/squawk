import type { RepoBranchEntry } from '@open-mercato/cezar-api-client'
import { Button } from '@/components/ui/button'

const INCOMPLETE_PR_HISTORY = "Kept: GitHub did not return this branch's full pull request history"

/** GitHub did not return this branch's full PR history, so whether it has a PR is unknown. */
export function hasIncompleteHistory(entry: Pick<RepoBranchEntry, 'keptReason'>) {
  return entry.keptReason === INCOMPLETE_PR_HISTORY
}

/** Keep the full explanation available without repeating it on every row. */
export function BranchKeptReason({ entry }: { entry: Pick<RepoBranchEntry, 'keptReason'> }) {
  if (!entry.keptReason) return null
  return (
    <span data-slot="branch-kept-reason" title={entry.keptReason} className="min-w-0 text-xs text-muted-foreground">
      {hasIncompleteHistory(entry)
        ? <span className="inline-flex rounded-md border border-border bg-muted px-1.5 py-0.5">PR unknown</span>
        : entry.keptReason}
    </span>
  )
}

export function BranchHistoryNotice({ entries, retry }: { entries: readonly RepoBranchEntry[]; retry: () => void }) {
  const count = entries.filter(hasIncompleteHistory).length
  if (count === 0) return null
  return (
    <div data-slot="branch-history-notice" role="status" className="flex items-center gap-3 rounded-xl border border-border bg-card p-3 text-xs text-muted-foreground">
      <span className="min-w-0 flex-1">GitHub did not return the full pull request history for {count} {count === 1 ? 'branch' : 'branches'}. Their PR status is unknown.</span>
      <Button variant="outline" size="sm" onClick={retry}>Retry</Button>
    </div>
  )
}
