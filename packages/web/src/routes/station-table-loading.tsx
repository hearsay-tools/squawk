import { DecisionSkeleton } from '@/components/decision-skeleton'
import { TablePage, useStationPageHeading } from '@/components/page-shell'

/** Keep the heading in place before the route chunk and its list are ready. */
export function StationTableLoading({ route }: { route: 'needs-you' | 'finished' | 'global-finished' }) {
  const tower = route === 'needs-you'
  const header = useStationPageHeading({ station: tower ? 'needs-you' : 'finished' })
  return (
    <TablePage route={route} density="sparse" header={header}>
      {tower ? (
        <div className="rounded-xl border border-border bg-card p-4 md:p-5"><DecisionSkeleton label="Loading decisions…" /></div>
      ) : <p role="status" className="text-sm text-muted-foreground">Loading tasks…</p>}
    </TablePage>
  )
}
