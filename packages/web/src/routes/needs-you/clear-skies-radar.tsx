import './clear-skies-radar.css'
import type { CSSProperties, ReactNode } from 'react'
import { Link } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'

export interface RadarTask {
  projectId: string
  run: RunSummary
  /** What a holding task waits for, in the sidebar row's words. */
  stateWord?: string | undefined
}

export interface RadarSlot {
  /** Dot center offset (CSS px) from the radar dial center. */
  dx: number
  dy: number
  /** Label center offset (CSS px) from the radar dial center. */
  lx: number
  ly: number
}

const roundPx = (value: number) => Math.round(value * 10) / 10

const RUNNING_GRID: readonly (readonly [number, number])[] = [
  [22, -36], [-22, 36], [-22, -36], [22, 36], [70, 0], [-70, 0], [66, -36], [-66, 36],
  [-66, -36], [66, 36], [26, 0], [-26, 0], [22, -72], [-22, 72], [-22, -72], [22, 72],
]

/** Sixteen deterministic slots on a grid inside the 212px running zone, in the order small counts stay balanced. */
export const RUNNING_SLOTS: readonly RadarSlot[] = RUNNING_GRID.map(([x, y]) => ({
  dx: x,
  dy: y - 9,
  lx: x,
  ly: y + 8.5,
}))

const HOLDING_RADIUS = 129
const HOLDING_ORDER = [2, 8, 5, 11, 0, 6, 3, 9, 1, 7, 4, 10]
// The label sits beside its dot, shifted clockwise along the orbit by half its box plus a gap.
const LABEL_HALF_WIDTH = 38 / 2
const LABEL_HALF_HEIGHT = 17 / 2

function holdingSlot(index: number): RadarSlot {
  const angle = ((index * 30 + 15 - 90) * Math.PI) / 180
  const tangentX = -Math.sin(angle)
  const tangentY = Math.cos(angle)
  const half = LABEL_HALF_WIDTH * Math.abs(tangentX) + LABEL_HALF_HEIGHT * Math.abs(tangentY)
  const labelAngle = angle + (8 + half + 3) / HOLDING_RADIUS
  return {
    dx: roundPx(Math.cos(angle) * HOLDING_RADIUS),
    dy: roundPx(Math.sin(angle) * HOLDING_RADIUS),
    lx: roundPx(Math.cos(labelAngle) * HOLDING_RADIUS),
    ly: roundPx(Math.sin(labelAngle) * HOLDING_RADIUS),
  }
}

/** Twelve slots on the dashed holding orbit, ordered so small counts spread around the dial. */
export const HOLDING_SLOTS: readonly RadarSlot[] = HOLDING_ORDER.map(holdingSlot)

/** Compute the effective dot cap for a project (subject to the workspace ceiling) or workspace scope. */
export function effectiveDotLimit(workspaceMax: number, projectMax?: number): number {
  const effective = projectMax !== undefined ? Math.min(projectMax, workspaceMax) : workspaceMax
  return Math.max(0, Math.floor(effective))
}

/** Visible code label for a radar dot; falls back to a short ID prefix only for legacy runs without a Squawk code. */
export function radarTaskLabel(run: Pick<RunSummary, 'id' | 'squawkCode'>): string {
  return run.squawkCode ?? run.id.slice(0, 6)
}

function taskStartMs(run: Pick<RunSummary, 'startedAt' | 'createdAt'>): number {
  const parsed = Date.parse(run.startedAt ?? run.createdAt)
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed
}

/** Order root tasks oldest-first (tie-breaking by run ID, then project ID) and cap to the limit and the slots. */
export function selectRadarTasks(tasks: readonly RadarTask[], limit: number, slotCount: number): readonly RadarTask[] {
  const cap = Math.min(Math.max(0, Math.floor(limit)), slotCount)
  if (cap === 0 || tasks.length === 0) return []
  return [...tasks]
    .sort((a, b) =>
      taskStartMs(a.run) - taskStartMs(b.run)
      || a.run.id.localeCompare(b.run.id)
      || a.projectId.localeCompare(b.projectId),
    )
    .slice(0, cap)
}

type RadarKind = 'running' | 'holding'

function RadarDots({ kind, tasks, slots }: { kind: RadarKind; tasks: readonly RadarTask[]; slots: readonly RadarSlot[] }) {
  return tasks.map((task, index) => {
    const slot = slots[index]!
    const code = radarTaskLabel(task.run)
    const title = runTitle(task.run).trim()
    const stateWord = kind === 'holding' ? task.stateWord : undefined
    const label = [code, stateWord, title].filter(Boolean)
    const to = scopeTo(task.projectId, `/tasks/${encodeURIComponent(task.run.id)}`)
    const style = {
      '--dot-x': `${slot.dx}px`,
      '--dot-y': `${slot.dy}px`,
      '--label-dx': `${roundPx(slot.lx - slot.dx)}px`,
      '--label-dy': `${roundPx(slot.ly - slot.dy)}px`,
    } as CSSProperties
    return (
      <li key={`${task.projectId}:${task.run.id}`} className="clear-skies-radar-item" style={style}>
        <Link
          to={to}
          data-slot="clear-skies-radar-dot"
          data-state={kind}
          aria-label={label.join(' ')}
          title={label.join(' · ')}
          className="clear-skies-radar-dot"
        >
          <span className="clear-skies-radar-point" aria-hidden="true" />
          <span data-slot="clear-skies-dot-label" className="clear-skies-dot-label">{code}</span>
        </Link>
      </li>
    )
  })
}

export interface ClearSkiesRadarProps {
  /** Every running root task. The radar plots the oldest ones, up to `limit` and the running slots. */
  running: readonly RadarTask[]
  /** Every other working root task. The radar plots the oldest ones, up to the holding slots. */
  holding: readonly RadarTask[]
  limit: number
  /** Where the +K link goes: the Working page, relative to the current route path. */
  workingTo: string
}

export function ClearSkiesRadar({ running, holding, limit, workingTo }: ClearSkiesRadarProps) {
  const plottedRunning = selectRadarTasks(running, limit, RUNNING_SLOTS.length)
  const plottedHolding = selectRadarTasks(holding, HOLDING_SLOTS.length, HOLDING_SLOTS.length)
  const hiddenHolding = holding.length - plottedHolding.length
  return (
    <div className="clear-skies-radar-figure">
      <div
        data-slot="clear-skies-radar"
        data-has-dots={plottedRunning.length + plottedHolding.length > 0 ? 'true' : 'false'}
        className="clear-skies-radar"
      >
        <div data-slot="clear-skies-radar-dial" className="clear-skies-radar-dial" aria-hidden="true">
          <span data-slot="clear-skies-radar-ring-holding" className="clear-skies-radar-ring clear-skies-radar-ring--holding" />
          <span data-slot="clear-skies-radar-ring-outer" className="clear-skies-radar-ring clear-skies-radar-ring--outer" />
          <span data-slot="clear-skies-radar-ring-inner" className="clear-skies-radar-ring clear-skies-radar-ring--inner" />
          <span data-slot="clear-skies-radar-sweep" className="clear-skies-radar-sweep" />
          <span data-slot="clear-skies-radar-center" className="clear-skies-radar-center" />
        </div>
        {plottedRunning.length + plottedHolding.length > 0 ? (
          <ul data-slot="clear-skies-radar-dots" className="clear-skies-radar-dots" aria-label="Tasks in flight">
            <RadarDots kind="running" tasks={plottedRunning} slots={RUNNING_SLOTS} />
            <RadarDots kind="holding" tasks={plottedHolding} slots={HOLDING_SLOTS} />
          </ul>
        ) : null}
      </div>
      <dl data-slot="clear-skies-radar-legend" className="clear-skies-radar-legend">
        <div className="clear-skies-radar-legend-entry" data-state="running">
          <dt><span className="clear-skies-radar-legend-point" aria-hidden="true" />Running</dt>
          <dd>{running.length}</dd>
        </div>
        <div className="clear-skies-radar-legend-entry" data-state="holding">
          <dt><span className="clear-skies-radar-legend-point" aria-hidden="true" />Holding</dt>
          <dd>{holding.length}</dd>
          {hiddenHolding > 0 ? (
            <dd>
              <Link
                to={workingTo}
                relative="path"
                data-slot="clear-skies-radar-more"
                aria-label={`${hiddenHolding} more holding ${hiddenHolding === 1 ? 'task' : 'tasks'}`}
                className="clear-skies-radar-more"
              >
                +{hiddenHolding}
              </Link>
            </dd>
          ) : null}
        </div>
      </dl>
    </div>
  )
}

export function ClearSkiesEmptyState({
  radar,
  title,
  description,
  actions,
}: {
  radar: ReactNode
  title: string
  description: ReactNode
  actions?: ReactNode
}) {
  return (
    <section data-slot="clear-skies-empty" aria-label={title} className="clear-skies-empty">
      {radar}
      <h2 className="clear-skies-title">{title}</h2>
      <p className="clear-skies-description">{description}</p>
      {actions ? <div className="clear-skies-actions">{actions}</div> : null}
    </section>
  )
}
