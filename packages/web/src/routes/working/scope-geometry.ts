import type { TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'
import { TASK_STAGES } from '@/lib/task-stages'
import { stageName } from './flight-model'

/** Only plotted tasks enter this model. */
export interface ScopeTask {
  key: string
  stage: TaskStage | undefined
  holding: boolean
  /** Drawn as a diamond, in flight or not. */
  needsYou: boolean
}

interface Point { x: number; y: number }
/** `radius` is the distance from the centre, where the dot stands. */
interface Anchor<T> extends Point { task: T; radius: number }
/** `radius` is the size of the mark. */
interface Cluster<T> extends Point { anchors: Anchor<T>[]; radius: number }

export interface ScopeMark<T> extends Point {
  members: T[]
  radius: number
  hit: number
  coarseHit: number
}

export interface ScopeRing {
  stage: TaskStage | undefined
  name: string
  /** Radius of the outer edge. */
  edge: number
  /** Radius on which the dots stand. */
  radius: number
  /** The name is centred on the vertical axis. `y` is 0 at the centre of the dial. */
  label: { y: number; width: number }
}

export interface ScopeLayout<T> {
  size: number
  /** Outermost last, except the ring for tasks with no stage. */
  rings: ScopeRing[]
  marks: ScopeMark<T>[]
}

// Reference scale in CSS pixels. Only distances from the centre scale with the dial.
export const DIAL = { size: 400 } as const
const RINGS: Record<TaskStage, { edge: number; radius: number }> = {
  plan: { edge: 150, radius: 134 },
  build: { edge: 118, radius: 103 },
  verify: { edge: 88, radius: 73 },
  deliver: { edge: 58, radius: 38 },
}
// A 22px touch target stays inside the 304px dial.
const UNSTAGED = { edge: 170, radius: 170 }
const DOT = 5
const BADGE = 11
/** Half of the diagonal of a diamond, alone and with a number. */
const DIAMOND = { dot: 7, badge: 14 }
/** The wanted gap between two dots of one ring, along the ring. */
const GAP = 28
/** 12px mono capitals with their letter spacing. */
const NAME_CHAR = 8
const DEGREE = Math.PI / 180

function ringsFor(tasks: readonly ScopeTask[], size: number): ScopeRing[] {
  const scale = size / DIAL.size
  const ring = (stage: TaskStage | undefined, reference: { edge: number; radius: number }): ScopeRing => {
    const name = stageName(stage)
    const radius = reference.radius * scale
    // Land is the centre of the dial, and its name stands there.
    const y = stage === 'deliver' ? 0 : radius
    return { stage, name, edge: reference.edge * scale, radius, label: { y, width: name.length * NAME_CHAR } }
  }
  const staged = TASK_STAGES.map(({ stage }) => ring(stage, RINGS[stage]))
  return tasks.some(task => task.stage === undefined) ? [...staged, ring(undefined, UNSTAGED)] : staged
}

/** The preferred direction of a task, in degrees clockwise from the bottom. The 45 degrees on each
 * side of the bottom are wider than any ring name, so a task alone on its ring is never moved. */
function bearing(key: string) {
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193)
  // Keys that differ only at the end need a last mix to land far apart.
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  return 45 + 270 * (((hash ^ (hash >>> 16)) >>> 0) / 2 ** 32)
}

function placeRing<T extends ScopeTask>(tasks: T[], { radius, label }: ScopeRing): Cluster<T>[] {
  if (!tasks.length) return []
  const dots = tasks.map(task => ({ task, at: bearing(task.key) }))
  dots.sort((a, b) => a.at - b.at || (a.task.key < b.task.key ? -1 : 1))
  // Half of the sector that the name takes at the bottom. A name at the centre takes none.
  const closed = label.y ? Math.asin(Math.min(1, (label.width / 2 + 12) / radius)) / DEGREE : 0
  const gap = Math.min((360 - 2 * closed) / dots.length, GAP / radius / DEGREE)
  let floor = closed
  for (const dot of dots) {
    dot.at = Math.max(dot.at, floor)
    floor = dot.at + gap
  }
  // On a ring with no closed sector the last dot also keeps its gap from the first.
  let limit = label.y ? 360 - closed : dots[0]!.at + 360 - gap
  for (let i = dots.length - 1; i >= 0; i--) {
    dots[i]!.at = Math.min(dots[i]!.at, limit)
    limit = dots[i]!.at - gap
  }
  return dots.map(({ task, at }) => {
    const x = -radius * Math.sin(at * DEGREE)
    const y = radius * Math.cos(at * DEGREE)
    return { x, y, radius: task.needsYou ? DIAMOND.dot : DOT, anchors: [{ x, y, radius, task }] }
  })
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

/** Always use the original dots, not midpoints of previously joined badges. */
function join<T extends ScopeTask>(anchors: Anchor<T>[]): Cluster<T> {
  const first = anchors[0]!
  const x = anchors.reduce((sum, p) => sum + p.x, 0) / anchors.length
  const y = anchors.reduce((sum, p) => sum + p.y, 0) / anchors.length
  const radius = anchors.some(({ task }) => task.needsYou) ? DIAMOND.badge : BADGE
  const length = Math.hypot(x, y)
  // A badge for a whole ring has no mean direction.
  if (length > 1e-6 && anchors.every(({ task }) => task.stage === first.task.stage)) {
    const scale = first.radius / length
    return { x: x * scale, y: y * scale, radius, anchors }
  }
  // A mixed badge belongs on a real position, not between two rings.
  const centre = { x, y }
  const closest = anchors.reduce((a, b) => distance(a, centre) <= distance(b, centre) ? a : b)
  return { x: closest.x, y: closest.y, radius, anchors }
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
  // A stable sort breaks ties in ring and direction order.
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
  return { x, y, radius, members: anchors.map(a => a.task), hit: Math.max(radius, Math.min(12, coarseHit)), coarseHit }
}

/** Centres are offsets from the dial centre, in CSS pixels. Keys must be unique. */
export function scopeGeometry<T extends ScopeTask>(tasks: readonly T[], size: number): ScopeLayout<T> {
  const rings = ringsFor(tasks, size)
  const dots = rings.flatMap(ring => placeRing(tasks.filter(task => task.stage === ring.stage), ring))
  const groups = groupOverlaps(dots)
  return { size, rings, marks: groups.map(group => withTargets(group, groups)) }
}
