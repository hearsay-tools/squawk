import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { useTowerTitle } from './tower-titles'
import type { Project } from './calm'
import { TimeLeft, type useFlight } from './flight'
import { Today } from './today'
import { TowerScope } from './tower-scope'

export function TowerSide({ projects, workspace, flight, dotLimit, calm }: {
  projects: Project[]; workspace: boolean; flight: ReturnType<typeof useFlight>; dotLimit: number; calm: boolean
}) {
  const runTitle = useTowerTitle()
  const { running, holding, first, at } = flight
  const next = first[0]
  return <aside data-slot="tower-side" aria-label="Tasks in flight" className="tower-side">
    <h2 className="text-sm font-semibold">Tasks in flight</h2>
    <TowerScope running={running} holding={holding} limit={dotLimit} workingTo="../working" />
    {calm ? <Button asChild variant="outline"><Link to="../working" relative="path">See what's in flight</Link></Button> : null}
    <dl className="tower-facts">
      {next && Number.isFinite(at) ? <TimeLeft at={at} title={runTitle(next.run)} /> : null}
      <Today projects={projects} workspace={workspace} />
    </dl>
  </aside>
}
