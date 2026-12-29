import { taskStageSchema, type TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'

/** Times are milliseconds on the server clock. Only plotted tasks enter this model. */
export interface ScopeTask {
  key: string
  start: number
  stage: TaskStage | undefined
  holding: boolean
  lastOutputAt: number | undefined
}

interface Point { x: number; y: number }
interface Anchor<T> extends Point { task: T; radius: number }
interface Cluster<T> extends Point { anchors: Anchor<T>[]; radius: number }

export interface ScopeMark<T> extends Point {
  members: T[]
  radius: number
  hit: number
  coarseHit: number
}

interface Wedge {
  stage: TaskStage | undefined
  /** Degrees clockwise from the top. */
  start: number
  arc: number
}

export interface ScopeLayout<T> {
  size: number
  wedges: Wedge[]
  marks: ScopeMark<T>[]
}

// Reference scale in CSS pixels. Only distances from the centre scale with the dial.
export const DIAL = { size: 400, recent: 66, minute: 82, five: 107, fifteen: 132, holding: 160 } as const
const DOT = 5
const BADGE = 11

function wedgesFor(tasks: readonly ScopeTask[]): Wedge[] {
  const extra = tasks.some(t => t.stage === undefined)
  const arc = extra ? 80 : 90
  const wedges: Wedge[] = taskStageSchema.options.map((stage, i) => ({ stage, start: (extra ? 20 : 0) + i * arc, arc }))
  if (extra) wedges.push({ stage: undefined, start: -20, arc: 40 })
  return wedges
}

function distanceFromCentre(task: ScopeTask, now: number) {
  if (task.holding) return DIAL.holding
  const minutes = (now - (task.lastOutputAt ?? now)) / 60_000
  if (minutes < 1) return DIAL.recent
  if (minutes < 5) return DIAL.minute + (DIAL.five - DIAL.minute) * (minutes - 1) / 4
  return DIAL.five + (DIAL.fifteen - DIAL.five) * Math.min(1, (minutes - 5) / 10)
}

function placeLine<T extends ScopeTask>(line: T[], wedge: Wedge, now: number, size: number): Cluster<T>[] {
  line.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start
    if (a.key === b.key) return 0
    return a.key < b.key ? -1 : 1
  })
  return line.map((task, i) => {
    const angle = (wedge.start + wedge.arc * (i + 0.5) / line.length) * Math.PI / 180
    const radius = distanceFromCentre(task, now) * size / DIAL.size
    const x = radius * Math.sin(angle)
    const y = -radius * Math.cos(angle)
    return { x, y, radius: DOT, anchors: [{ x, y, radius, task }] }
  })
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

/** Always use the original dots, not midpoints of previously joined badges. */
function join<T extends ScopeTask>(anchors: Anchor<T>[]): Cluster<T> {
  const first = anchors[0]!.task
  const x = anchors.reduce((sum, p) => sum + p.x, 0) / anchors.length
  const y = anchors.reduce((sum, p) => sum + p.y, 0) / anchors.length
  if (anchors.every(({ task }) => task.stage === first.stage && task.holding === first.holding)) {
    const mean = anchors.reduce((sum, p) => sum + p.radius, 0) / anchors.length
    const scale = mean / Math.hypot(x, y)
    return { x: x * scale, y: y * scale, radius: BADGE, anchors }
  }
  // A mixed badge belongs on a real position, not between two lines.
  const centre = { x, y }
  const closest = anchors.reduce((a, b) => distance(a, centre) <= distance(b, centre) ? a : b)
  return { x: closest.x, y: closest.y, radius: BADGE, anchors }
}

function collisions<T>(marks: Cluster<T>[]) {
  const pairs: { i: number; j: number; gap: number }[] = []
  for (const [i, a] of marks.entries()) {
    for (let j = i + 1; j < marks.length; j++) {
      const b = marks[j]!
      const gap = distance(a, b)
      if (gap < a.radius + b.radius) pairs.push({ i, j, gap })
    }
  }
  // A stable sort breaks ties in wedge, line and start order.
  return pairs.sort((a, b) => a.gap - b.gap)
}

function groupOverlaps<T extends ScopeTask>(initial: Cluster<T>[]) {
  let marks = initial
  // Every nonempty pass joins at least the closest pair, so this must terminate.
  for (;;) {
    const pairs = collisions(marks)
    if (!pairs.length) return marks
    const used = new Set<number>()
    const removed = new Set<number>()
    for (const { i, j } of pairs) {
      if (used.has(i) || used.has(j)) continue
      marks[i] = join([...marks[i]!.anchors, ...marks[j]!.anchors])
      used.add(i)
      used.add(j)
      removed.add(j)
    }
    marks = marks.filter((_, i) => !removed.has(i))
  }
}

function withTargets<T>(mark: Cluster<T>, marks: Cluster<T>[]): ScopeMark<T> {
  const { x, y, radius, anchors } = mark
  let limit = Infinity
  for (const other of marks) {
    if (other === mark) continue
    const d = distance(mark, other)
    // The halfway point can be inside a larger neighbour's visible badge.
    limit = Math.min(limit, d / 2, d - other.radius)
  }
  const coarseHit = Math.max(radius, Math.min(22, limit))
  return { x, y, radius, members: anchors.map(a => a.task), hit: Math.min(12, coarseHit), coarseHit }
}

/** Centres are offsets from the dial centre, in CSS pixels. Keys must be unique. */
export function scopeGeometry<T extends ScopeTask>(tasks: readonly T[], now: number, size: number): ScopeLayout<T> {
  const wedges = wedgesFor(tasks)
  const dots = wedges.flatMap(wedge => [false, true].flatMap(holding => {
    const line = tasks.filter(task => task.stage === wedge.stage && task.holding === holding)
    return placeLine(line, wedge, now, size)
  }))
  const groups = groupOverlaps(dots)
  return { size, wedges, marks: groups.map(group => withTargets(group, groups)) }
}
