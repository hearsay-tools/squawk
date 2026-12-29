import { DIAL, type ScopeLayout, type ScopeMark } from './scope-geometry'

// Positions are offsets from the dial centre. Text and dots keep their size on both dials.
export const scale = [
  { text: 'under 1m', y: 20, width: 60 },
  { text: '5m', y: DIAL.five + 10, width: 16 },
  { text: '15m', y: DIAL.fifteen + 10, width: 24 },
  { text: 'Holding', y: DIAL.holding + 15, width: 54 },
]

interface Point { x: number; y: number }
/** x is the left edge, y is the vertical centre. */
interface Caption extends Point { width: number }
const captionLimit = 190

function freeWidth({ marks, size }: ScopeLayout<unknown>, x: number, y: number, side: number) {
  let width = size / 2 - side * x
  for (const other of marks) {
    if (Math.abs(other.y - y) > 12 + other.radius) continue
    const distance = side * (other.x - x)
    if (distance > -other.radius - 2) width = Math.min(width, distance - other.radius - 2)
  }
  for (const label of scale) {
    if (Math.abs(label.y * size / DIAL.size - y) > 18 || side * x > label.width / 2) continue
    width = Math.min(width, -side * x - label.width / 2)
  }
  return width
}

/** Try the nearest lines first. Only truncate if no position can fit the title. */
export function captionBox(layout: ScopeLayout<unknown>, mark: ScopeMark<unknown>, titleWidth: number): Caption {
  const goal = Math.min(titleWidth, captionLimit)
  const outside = mark.x < 0 ? -1 : 1
  let best: Caption = { x: 0, y: 0, width: 0 }
  for (const shift of [0, 5, -5, 10, -10, 16, -16, 24, -24, 32, -32, 40, -40]) {
    const y = mark.y + shift
    if (Math.abs(y) > layout.size / 2 - 26) continue
    for (const side of [outside, -outside]) {
      const x = mark.x + side * (mark.radius + 11)
      const width = Math.min(goal, freeWidth(layout, x, y, side))
      if (width > best.width) best = { x: side === 1 ? x : x - width, y, width }
      if (width === goal) return best
    }
  }
  // The centre inside the first ring stays clear even on a crowded dial.
  const width = Math.min(goal, 2 * DIAL.recent * layout.size / DIAL.size - 30)
  return best.width >= width ? best : { x: -width / 2, y: -5, width }
}

function clear({ x, y }: Point, layout: ScopeLayout<unknown>, caption: Caption | undefined, placed: Point[]) {
  if (Math.abs(x) > layout.size / 2 - 3 || Math.abs(y) > layout.size / 2 - 18) return false
  if (caption && Math.abs(y - caption.y) < 14 && x > caption.x - 3 && x < caption.x + caption.width + 3) return false
  if (scale.some(label => Math.abs(x) < label.width / 2 + 3 && Math.abs(y - label.y * layout.size / DIAL.size) < 9)) return false
  if (layout.marks.some(m => Math.hypot(m.x - x, m.y - y) < m.radius + 3)) return false
  return placed.every(p => Math.hypot(p.x - x, p.y - y) >= 5)
}

/** Worker points are decoration, placed only after joining and hit testing. */
export function workerPoints(layout: ScopeLayout<{ key: string; workers: number }>, caption?: Caption) {
  const result = new Map<string, Point[]>()
  const placed: Point[] = []
  for (const mark of layout.marks) {
    const task = mark.members[0]!
    if (mark.members.length !== 1 || !task.workers) continue
    const count = Math.min(3, task.workers)
    for (const [dx, dy] of [[-1, 0], [1, 0], [0, 1], [0, -1]] as const) {
      const points = Array.from({ length: count }, (_, i) => ({
        x: mark.x + dx * (9 + 6 * i), y: mark.y + dy * (9 + 6 * i),
      }))
      if (!points.every(point => clear(point, layout, caption, placed))) continue
      result.set(task.key, points)
      placed.push(...points)
      break
    }
  }
  return result
}
