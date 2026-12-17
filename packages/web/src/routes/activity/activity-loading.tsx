import { BoardPage } from '@/components/page-shell'

/** Lightweight route skeleton for both Working routes; independent of the feature chunk. */
export function ActivityLoading({ route = 'working' }: { route?: 'working' | 'global-working' } = {}) {
  return (
    <BoardPage
      route={route}
      density="sparse"
      rootProps={{ 'aria-busy': 'true' }}
      header={{ title: 'Working' }}
    >
      <p data-slot="activity-loading" role="status" className="text-xs text-muted-foreground">
        Loading working tasks…
      </p>
    </BoardPage>
  )
}
