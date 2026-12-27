import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { runTitle } from '@/lib/task-groups'
import type { Project } from './calm'
import { TimeLeft, type useFlight } from './flight'
import { Today } from './today'
import { TowerScope } from './tower-scope'

export function TowerSide({ projects, workspace, flight, dotLimit, calm }: {
  projects: Project[]; workspace: boolean; flight: ReturnType<typeof useFlight>; dotLimit: number; calm: boolean
}) {
  const { running, holding, first, at } = flight
  const next = first[0]
  return <aside data-slot="tower-side" aria-label="Tasks in flight" className="tower-side">
    <h2 className="text-sm font-semibold">Tasks in flight</h2>
    <TowerScope running={running} holding={holding} limit={dotLimit} workingTo="../working" />
    {calm ? <Button asChild variant="outline"><Link to="../working" relative="path">See what's in flight</Link></Button> : null}
    <dl className="tower-facts">
      {next && Number.isFinite(at) ? <div>
        <dt>Next</dt>
        <dd className="flex min-w-0"><span className="truncate">{runTitle(next.run)}</span><span className="shrink-0">, <TimeLeft at={at} /></span></dd>
      </div> : null}
      <Today projects={projects} workspace={workspace} />
    </dl>
  </aside>
}
