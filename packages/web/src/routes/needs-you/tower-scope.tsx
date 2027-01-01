import './tower-scope.css'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { ArrowRightIcon } from 'lucide-react'
import { openFlight } from '../working/open-flight'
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
  const [params] = useSearchParams()
  const scope = params.get('scope') === 'local' ? '?scope=local' : ''
  const { running, holding, rows, needsYou, now, dial } = flight
  function open(keys: string[]) {
    const decision = needsYou.find(row => row.key === keys[0])
    if (!decision && keys.length > 1) {
      const search = setFlightGroup(keys)(new URLSearchParams(scope))
      void navigate({ pathname: workingTo, search: search.toString() }, { relative: 'path' })
      return
    }
    const task = decision ?? rows.find(row => row.key === keys[0])
    if (task) openFlight(task, navigate)
  }
  const layout = dial ? flightLayout(rows, needsYou, now, 304) : undefined
  return (
    <div className="tower-scope-figure">
      {layout && <FlightScope layout={layout} onActivate={open} />}
      <div className="flex flex-wrap items-center justify-center gap-x-4">
        <FlightLegend slot="tower-scope-legend" needsYou={needsYou.length} running={running} holding={holding}
          tasks={layout?.marks.flatMap(mark => mark.members) ?? []} />
        {showLink ? <Link to={workingTo + scope} relative="path" className="flex min-h-tap items-center gap-1 text-[13px] font-medium text-accent-text pointer-hover:underline active:underline">
          View In Flight <ArrowRightIcon aria-hidden className="size-4" />
        </Link> : null}
      </div>
    </div>
  )
}
