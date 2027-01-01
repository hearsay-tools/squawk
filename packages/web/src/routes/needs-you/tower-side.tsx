import type { ReactElement } from 'react'
import { CodedTitle } from '@/components/squawk-code'
import type { TowerHost } from '@/lib/tower-hosts'
import { runTitle } from '@/lib/task-groups'
import type { Project } from './calm'
import { TimeLeft, useFlight } from './flight'
import { Today } from './today'
import { TowerScope } from './tower-scope'

export function TowerSide({ projects, workspace, hosts, calm }: {
  projects: Project[]; workspace: boolean
  hosts: readonly TowerHost[]
  calm: ReactElement | null
}) {
  const flight = useFlight(projects, workspace, hosts)
  const { next, at } = flight
  return <aside data-slot="tower-side" aria-label="Tasks in flight" className="tower-side">
    <h2 className={calm ? 'sr-only' : 'text-sm font-semibold'}>Tasks in flight</h2>
    {flight.offline && <p data-slot="last-known" className="text-sm font-medium text-muted-foreground">Last known</p>}
    <TowerScope flight={flight} workingTo="../working" showLink={calm !== null} />
    {calm}
    <dl className="tower-facts">
      {next && Number.isFinite(at) ? <TimeLeft now={flight.now} at={at} title={<>{next.global?.hostLabel && `${next.global.hostLabel} · `}<CodedTitle code={next.run.squawkCode} title={runTitle(next.run)} tone="running" /></>} /> : null}
      <Today projects={projects} workspace={workspace} localOnly={hosts.some(({ state }) => state === 'connected')} />
    </dl>
  </aside>
}
