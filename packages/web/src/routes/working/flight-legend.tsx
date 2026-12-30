import './flight-legend.css'
import type { DialTask } from './flight-scope'

interface FlightLegendProps {
  slot: string
  running: number
  holding: number
  /** The tasks on the dial. Empty while there is no dial. */
  tasks: readonly DialTask[]
}

/** Names the marks of the dial. The silent time shows its sample only while a task has one. */
export function FlightLegend({ slot, running, holding, tasks }: FlightLegendProps) {
  const [quietest] = tasks.filter(task => task.silent).sort((a, b) => a.order - b.order)
  return <div data-slot={slot} className="flight-legend">
    <dl>
      <div data-state="running">
        <dt><span className="flight-legend-point" aria-hidden="true" />Running</dt>
        <dd>{running}</dd>
      </div>
      <div data-state="holding">
        <dt><span className="flight-legend-point" aria-hidden="true" />Holding</dt>
        <dd>{holding}</dd>
      </div>
    </dl>
    {quietest && <p data-slot="silent-legend"><b aria-hidden="true">{quietest.silent}</b>Silent for 10m or more</p>}
  </div>
}
