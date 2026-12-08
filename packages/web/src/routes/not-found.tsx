import { CompassIcon } from 'lucide-react'
import { PageShellActionButton, PageShellEmptyState, TablePage } from '@/components/page-shell'
import { Link } from '@/lib/project-router'

/** The 404. Neutral, not danger — a mistyped URL is a dead end, not a failure of ours —
 *  and the one action is the way home (spec, "Routing": unknown routes → 404
 *  with a "Back to tasks" action). It uses the Table template, the column Tasks — where its
 *  one action leads — and most cockpit pages share, so the card ends at the same right edge
 *  (hearsay-tools/squawk#4948). The header names the dead end once; the card says what to check
 *  (hearsay-tools/squawk#5159). */
export function NotFoundRoute() {
  return (
    <TablePage
      route="not-found"
      density="empty"
      header={{
        title: 'Page not found',
        primaryAction: (
          <PageShellActionButton asChild variant="outline">
            <Link to="/">Back to tasks</Link>
          </PageShellActionButton>
        ),
      }}
      emptyState={
        <PageShellEmptyState
          icon={<CompassIcon className="size-4" />}
          title="Check the link"
          description="It may be mistyped, or it points at something that is gone."
        />
      }
    />
  )
}
