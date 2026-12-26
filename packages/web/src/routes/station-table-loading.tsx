import { TablePage, useStationPageHeading } from '@/components/page-shell'

/** Keep the heading in place before the route chunk and its list are ready. */
export function StationTableLoading({ route }: { route: 'needs-you' | 'finished' | 'global-finished' }) {
  const tower = route === 'needs-you'
  const header = useStationPageHeading({ station: tower ? 'needs-you' : 'finished' })
  return (
    <TablePage route={route} density="sparse" header={header}>
      <p role="status" className="text-sm text-muted-foreground">
        {tower ? 'Loading decisions…' : 'Loading tasks…'}
      </p>
    </TablePage>
  )
}
