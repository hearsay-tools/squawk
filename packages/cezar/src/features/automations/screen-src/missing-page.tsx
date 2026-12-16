import { Link, PageShellActionButton, TablePage } from '@hearsay-tools/squawk/cockpit-kit'

export function MissingPage() {
  return (
    <TablePage route="not-found" density="empty" header={{
      title: 'Page not found',
      primaryAction: <PageShellActionButton asChild variant="outline"><Link to="/">Back to tasks</Link></PageShellActionButton>,
    }} />
  )
}
