import type { ReactNode } from 'react'
import { useHealth } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { useActivityAvailability } from '@/lib/capabilities'
import { NotFoundRoute } from '@/routes/not-found'
import { ActivityLoading } from './activity-loading'

/**
 * Both Activity routes behind `capabilities.activity` (hearsay-tools/squawk#5313). Until health has
 * answered, the skeleton shows and the view is not mounted, so no `/workspace/activity` read and no
 * `activity:` subscription starts. Health without the capability renders Not Found: the bundled
 * Activity feature is absent. Independent of the feature chunk, as `ActivityLoading`.
 */
export function ActivityGate({ children }: { children: ReactNode }) {
  const availability = useActivityAvailability()
  const health = useHealth()
  if (availability === 'unknown') {
    if (health.isError && !health.isFetching) {
      return (
        <div role="alert" data-slot="activity-health-error" className="m-4 flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
          <p className="text-sm font-medium text-foreground">Could not load activity</p>
          <p className="text-sm text-muted-foreground">
            {health.error instanceof Error ? health.error.message : 'Could not reach the server'}
          </p>
          <Button variant="outline" onClick={() => void health.refetch()}>Retry</Button>
        </div>
      )
    }
    return <ActivityLoading />
  }
  if (availability === 'absent') return <NotFoundRoute />
  return children
}
