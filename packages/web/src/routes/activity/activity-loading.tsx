import { BoardPage, useStationPageHeading } from '@/components/page-shell'

/** Lightweight route skeleton for both Working routes; independent of the feature chunk. */
export function ActivityLoading({ route = 'working' }: { route?: 'working' | 'global-working' } = {}) {
  const header = useStationPageHeading({ station: 'working', loadFailed: true })
  return (
    <BoardPage
      route={route}
      density="sparse"
      rootProps={{ 'aria-busy': 'true' }}
      header={header}
    >
      <p data-slot="activity-loading" role="status" className="text-xs text-muted-foreground">
        Loading working tasks…
      </p>
    </BoardPage>
  )
}
