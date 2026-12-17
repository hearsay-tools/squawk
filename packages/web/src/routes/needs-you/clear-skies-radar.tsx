import './clear-skies-radar.css'
import type { CSSProperties, ReactNode } from 'react'
import { Link } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'

export interface RadarTask {
  projectId: string
  run: RunSummary
}

export type RadarAlign = 'start' | 'center' | 'end'

export interface RadarSlot {
  ring: 'inner' | 'outer'
  deg: number
  /** Dot center offset (CSS px) from the radar dial center. */
  dx: number
  dy: number
  /** Label anchor offset (CSS px) from the radar dial center. */
  ax: number
  ay: number
  alignX: RadarAlign
  alignY: RadarAlign
}

export const RADAR_DIAL_SIZE = 160
const INNER_RADIUS = 44
const OUTER_RADIUS = 79

const ALIGN_TRANSLATE: Record<RadarAlign, string> = {
  start: '0%',
  center: '-50%',
  end: '-100%',
}

const roundPx = (value: number) => Math.round(value * 10) / 10

function innerSlot(deg: number): RadarSlot {
  const rad = ((deg - 90) * Math.PI) / 180
  const dx = roundPx(Math.cos(rad) * INNER_RADIUS)
  const dy = roundPx(Math.sin(rad) * INNER_RADIUS)
  // Place inner-ring labels toward the horizontal centerline so they stay inside
  // the inner ring and clear the center dot and all 12 outer-ring dots.
  const ax = roundPx(dx + (dx >= 0 ? 3 : -3))
  const ay = roundPx(dy + (dy < 0 ? 15 : -15))
  return { ring: 'inner', deg, dx, dy, ax, ay, alignX: 'center', alignY: 'center' }
}

function outerSlot(deg: number): RadarSlot {
  const rad = ((deg - 90) * Math.PI) / 180
  const ux = Math.cos(rad)
  const uy = Math.sin(rad)
  const dx = roundPx(ux * OUTER_RADIUS)
  const dy = roundPx(uy * OUTER_RADIUS)
  const rightSide = ux >= 0
  if (Math.abs(uy) > 0.9) {
    return {
      ring: 'outer',
      deg,
      dx,
      dy,
      ax: roundPx(dx + (rightSide ? -4 : 4)),
      ay: roundPx(dy + (uy < 0 ? -9 : 9)),
      alignX: rightSide ? 'start' : 'end',
      alignY: uy < 0 ? 'end' : 'start',
    }
  }
  if (Math.abs(uy) > 0.5) {
    return {
      ring: 'outer',
      deg,
      dx,
      dy,
      ax: roundPx(dx + (rightSide ? 9 : -9)),
      ay: roundPx(dy + (uy < 0 ? -5 : 5)),
      alignX: rightSide ? 'start' : 'end',
      alignY: 'center',
    }
  }
  return {
    ring: 'outer',
    deg,
    dx,
    dy,
    ax: roundPx(dx + (rightSide ? 10 : -10)),
    ay: dy,
    alignX: rightSide ? 'start' : 'end',
    alignY: 'center',
  }
}

const INNER_SLOTS = [45, 135, 225, 315].map(innerSlot)
const OUTER_SLOTS = Array.from({ length: 12 }, (_, i) => outerSlot(i * 30 + 15))

/**
 * Sixteen deterministic, non-overlapping slots (4 inner + 12 outer), interleaved across
 * quadrants and rings so small counts (1–4 tasks) stay visually balanced while up to 16
 * labels remain collision-free at 360px mobile and desktop widths.
 */
export const RADAR_SLOTS: readonly RadarSlot[] = [
  INNER_SLOTS[0]!,
  OUTER_SLOTS[7]!,
  OUTER_SLOTS[10]!,
  INNER_SLOTS[1]!,
  OUTER_SLOTS[2]!,
  OUTER_SLOTS[8]!,
  INNER_SLOTS[2]!,
  OUTER_SLOTS[0]!,
  OUTER_SLOTS[5]!,
  INNER_SLOTS[3]!,
  OUTER_SLOTS[3]!,
  OUTER_SLOTS[9]!,
  OUTER_SLOTS[11]!,
  OUTER_SLOTS[4]!,
  OUTER_SLOTS[6]!,
  OUTER_SLOTS[1]!,
]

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

/** Order running root tasks oldest-first (tie-breaking by run ID, then project ID) and cap to the limit. */
export function selectRadarTasks(tasks: readonly RadarTask[], limit: number): readonly RadarTask[] {
  const cap = Math.min(Math.max(0, Math.floor(limit)), RADAR_SLOTS.length)
  if (cap === 0 || tasks.length === 0) return []
  return [...tasks]
    .sort((a, b) =>
      taskStartMs(a.run) - taskStartMs(b.run)
      || a.run.id.localeCompare(b.run.id)
      || a.projectId.localeCompare(b.projectId),
    )
    .slice(0, cap)
}

export function ClearSkiesRadar({ tasks, limit }: { tasks: readonly RadarTask[]; limit: number }) {
  const plotted = selectRadarTasks(tasks, limit)
  return (
    <div
      data-slot="clear-skies-radar"
      data-has-dots={plotted.length > 0 ? 'true' : 'false'}
      className="clear-skies-radar"
    >
      <div data-slot="clear-skies-radar-dial" className="clear-skies-radar-dial" aria-hidden="true">
        <span data-slot="clear-skies-radar-ring-outer" className="clear-skies-radar-ring clear-skies-radar-ring--outer" />
        <span data-slot="clear-skies-radar-ring-inner" className="clear-skies-radar-ring clear-skies-radar-ring--inner" />
        <span data-slot="clear-skies-radar-sweep" className="clear-skies-radar-sweep" />
        <span data-slot="clear-skies-radar-center" className="clear-skies-radar-center" />
      </div>
      {plotted.length > 0 ? (
        <ul data-slot="clear-skies-radar-dots" className="clear-skies-radar-dots" aria-label="Running tasks">
          {plotted.map((task, index) => {
            const slot = RADAR_SLOTS[index]!
            const code = radarTaskLabel(task.run)
            const title = runTitle(task.run).trim()
            const to = scopeTo(task.projectId, `/tasks/${encodeURIComponent(task.run.id)}`)
            const style = {
              '--dot-x': `${slot.dx}px`,
              '--dot-y': `${slot.dy}px`,
              '--label-dx': `${roundPx(slot.ax - slot.dx)}px`,
              '--label-dy': `${roundPx(slot.ay - slot.dy)}px`,
              '--label-tx': ALIGN_TRANSLATE[slot.alignX],
              '--label-ty': ALIGN_TRANSLATE[slot.alignY],
            } as CSSProperties
            return (
              <li key={`${task.projectId}:${task.run.id}`} className="clear-skies-radar-item" style={style}>
                <Link
                  to={to}
                  data-slot="clear-skies-radar-dot"
                  data-ring={slot.ring}
                  aria-label={title ? `${code} ${title}` : code}
                  title={title ? `${code} · ${title}` : code}
                  className="clear-skies-radar-dot"
                >
                  <span className="clear-skies-radar-point" aria-hidden="true" />
                  <span data-slot="clear-skies-dot-label" className="clear-skies-dot-label">{code}</span>
                </Link>
              </li>
            )
          })}
        </ul>
      ) : null}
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
