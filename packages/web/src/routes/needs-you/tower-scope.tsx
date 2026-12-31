import './tower-scope.css'
import { Link, useNavigate } from 'react-router'
import { ArrowRightIcon } from 'lucide-react'
import { scopeTo } from '@/lib/project-router'
import { setFlightGroup } from '../working/flight-group'
import { flightLayout } from '../working/flight-layout'
import { FlightLegend } from '../working/flight-legend'
import { FlightScope } from '../working/flight-scope'
import type { useFlight } from './flight'

interface TowerScopeProps {
  flight: ReturnType<typeof useFlight>
  workingTo: string
  showLink: boolean
}

export function TowerScope({ flight, workingTo, showLink }: TowerScopeProps) {
  const navigate = useNavigate()
  const { running, holding, rows, needsYou, now, dial } = flight
  function open(keys: string[]) {
    const decision = needsYou.find(row => row.key === keys[0])
    if (!decision && keys.length > 1) {
      const search = setFlightGroup(keys)(new URLSearchParams())
      void navigate({ pathname: workingTo, search: search.toString() }, { relative: 'path' })
      return
    }
    const task = decision ?? rows.find(row => row.key === keys[0])
    if (task) void navigate(scopeTo(task.projectId, `/tasks/${encodeURIComponent(task.run.id)}`))
  }
  const layout = dial ? flightLayout(rows, needsYou, now, 304) : undefined
  return (
    <div className="tower-scope-figure">
      {layout && <FlightScope layout={layout} onActivate={open} />}
      <div className="flex flex-wrap items-center justify-center gap-x-4">
        <FlightLegend slot="tower-scope-legend" needsYou={needsYou.length} running={running} holding={holding}
          tasks={layout?.marks.flatMap(mark => mark.members) ?? []} />
        {showLink ? <Link to={workingTo} relative="path" className="flex min-h-tap items-center gap-1 text-[13px] font-medium text-accent-text pointer-hover:underline active:underline">
          View In Flight <ArrowRightIcon aria-hidden className="size-4" />
        </Link> : null}
      </div>
    </div>
  )
}
