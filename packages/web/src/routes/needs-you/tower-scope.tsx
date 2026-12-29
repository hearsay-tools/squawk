import './tower-scope.css'
import { Link, useNavigate } from 'react-router'
import { ArrowRightIcon } from 'lucide-react'
import { scopeTo } from '@/lib/project-router'
import { setFlightGroup } from '../working/flight-group'
import { flightLayout } from '../working/flight-layout'
import { FlightScope } from '../working/flight-scope'
import type { useFlight } from './flight'

interface TowerScopeProps {
  flight: ReturnType<typeof useFlight>
  workingTo: string
  showLink: boolean
}

export function TowerScope({ flight, workingTo, showLink }: TowerScopeProps) {
  const navigate = useNavigate()
  const { running, holding, rows, now, dial } = flight
  function open(keys: string[]) {
    if (keys.length > 1) {
      const search = setFlightGroup(keys)(new URLSearchParams())
      void navigate({ pathname: workingTo, search: search.toString() }, { relative: 'path' })
      return
    }
    const task = rows.find(row => row.key === keys[0])
    if (task) void navigate(scopeTo(task.projectId, `/tasks/${encodeURIComponent(task.run.id)}`))
  }
  return (
    <div className="tower-scope-figure">
      {dial && <FlightScope layout={flightLayout(rows, now, 304)} onActivate={open} />}
      <div className="flex flex-wrap items-center justify-center gap-x-4">
        <dl data-slot="tower-scope-legend" className="tower-scope-legend">
          <div className="tower-scope-legend-entry" data-state="running">
            <dt><span className="tower-scope-legend-point" aria-hidden="true" />Running</dt>
            <dd>{running}</dd>
          </div>
          <div className="tower-scope-legend-entry" data-state="holding">
            <dt><span className="tower-scope-legend-point" aria-hidden="true" />Holding</dt>
            <dd>{holding}</dd>
          </div>
        </dl>
        {showLink ? <Link to={workingTo} relative="path" className="flex min-h-tap items-center gap-1 text-[13px] font-medium text-accent-text pointer-hover:underline active:underline">
          View In Flight <ArrowRightIcon aria-hidden className="size-4" />
        </Link> : null}
      </div>
    </div>
  )
}
