import type { ScopeLayout, ScopeMark, ScopeRing } from './scope-geometry'

interface Point { x: number; y: number }
interface Rect { left: number; right: number; top: number; bottom: number }
/** x is the left edge, y is the vertical centre. */
export interface Box extends Point { width: number }

const around = ({ x, y, width }: Box, half: number): Rect => ({ left: x, right: x + width, top: y - half, bottom: y + half })
const nameRect = ({ label }: ScopeRing) => around({ x: -label.width / 2, y: label.y, width: label.width }, 6)

function overlaps(a: Rect, b: Rect, gap: number) {
  return a.left < b.right + gap && a.right > b.left - gap && a.top < b.bottom + gap && a.bottom > b.top - gap
}

function distanceToRect({ x, y }: Point, { left, right, top, bottom }: Rect) {
  return Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom))
}

/** A decoration belongs visually to one mark, even on touch. `gap` is its distance to the owner's edge. */
function besideOwner(distance: (mark: Point) => number, gap: number, owner: ScopeMark<unknown>, marks: ScopeMark<unknown>[], reach: number) {
  return marks.every(other => {
    if (other === owner) return true
    const d = distance(other)
    return d - other.radius > gap && d > Math.max(other.hit, other.coarseHit) + reach
  })
}

// 12 px bold mono. The offsets keep the time clear of its dot.
const TIME = { char: 7.5, half: 7, beside: 12, above: 18 }

function timeBoxes(mark: Point, width: number): Box[] {
  return [
    { x: mark.x + TIME.beside, y: mark.y, width },
    { x: mark.x - TIME.beside - width, y: mark.y, width },
    { x: mark.x - width / 2, y: mark.y + TIME.above, width },
    { x: mark.x - width / 2, y: mark.y - TIME.above, width },
  ]
}

function timeFits(rect: Rect, owner: ScopeMark<unknown>, layout: ScopeLayout<unknown>, placed: Iterable<Box>) {
  const half = layout.size / 2
  if (rect.left < -half || rect.right > half || rect.top < -half || rect.bottom > half) return false
  const distance = (mark: Point) => distanceToRect(mark, rect)
  if (!besideOwner(distance, distance(owner) - owner.radius, owner, layout.marks, 0)) return false
  if (layout.rings.some(ring => overlaps(rect, nameRect(ring), 3))) return false
  return !Array.from(placed).some(box => overlaps(rect, around(box, TIME.half), 2))
}

/** The time since the last output of a silent task, beside its own dot. */
export function silentTimes(layout: ScopeLayout<{ key: string; silent?: string | undefined }>) {
  const result = new Map<string, Box>()
  for (const mark of layout.marks) {
    const task = mark.members[0]!
    if (mark.members.length !== 1 || !task.silent) continue
    const width = Math.ceil(task.silent.length * TIME.char) + 4
    const box = timeBoxes(mark, width).find(box => timeFits(around(box, TIME.half), mark, layout, result.values()))
    if (box) result.set(task.key, box)
  }
  return result
}

function clear(point: Point, layout: ScopeLayout<unknown>, times: Rect[], placed: Point[]) {
  const { x, y } = point
  if (Math.abs(x) > layout.size / 2 - 3 || Math.abs(y) > layout.size / 2 - 3) return false
  if (layout.rings.some(ring => distanceToRect(point, nameRect(ring)) < 3)) return false
  if (times.some(time => distanceToRect(point, time) < 4)) return false
  return placed.every(p => Math.hypot(p.x - x, p.y - y) >= 5)
}

/** Worker points are decoration, placed only after joining and hit testing. They have a 2 px radius. */
export function workerPoints(layout: ScopeLayout<{ key: string; workers: number; needsYou: boolean }>, times: ReadonlyMap<string, Box> = new Map()) {
  const result = new Map<string, Point[]>()
  const placed: Point[] = []
  const taken = Array.from(times.values(), box => around(box, TIME.half))
  for (const mark of layout.marks) {
    const task = mark.members[0]!
    if (mark.members.length !== 1 || !task.workers || task.needsYou) continue
    const count = Math.min(3, task.workers)
    const beside = (point: Point) => {
      const distance = (other: Point) => Math.hypot(other.x - point.x, other.y - point.y)
      return besideOwner(distance, distance(mark) - mark.radius, mark, layout.marks, 2)
    }
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, 1], [0, -1]] as const) {
      const points = Array.from({ length: count }, (_, i) => ({
        x: mark.x + dx * (9 + 6 * i), y: mark.y + dy * (9 + 6 * i),
      }))
      if (!points.every(point => beside(point) && clear(point, layout, taken, placed))) continue
      result.set(task.key, points)
      placed.push(...points)
      break
    }
  }
  return result
}
