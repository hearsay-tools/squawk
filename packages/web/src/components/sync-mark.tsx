import { useProjectRun } from '@/api/queries'
import { RefreshCwIcon } from '@/components/design-icons'

/** Data younger than this is current for a reader: a refresh of it needs no mark. */
const CURRENT_MS = 10_000

/** Says that the decision on screen is a saved copy and that its task is being read again. It reads
 *  nothing itself. The mark fades in late, so a fast answer shows none. */
export function SyncMark({ projectId, runId }: { projectId: string; runId: string }) {
  const { data, isFetching, dataUpdatedAt } = useProjectRun(projectId, runId, false)
  if (!data || !isFetching || Date.now() - dataUpdatedAt < CURRENT_MS) return null
  return (
    <span role="status" data-slot="sync-mark" className="inline-flex items-center gap-1 delay-300 duration-200 animate-in fade-in fill-mode-both">
      <RefreshCwIcon aria-hidden="true" className="size-3 motion-safe:animate-spin" />
      Syncing…
    </span>
  )
}
