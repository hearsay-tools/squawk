import { DIAL, type ScopeLayout, type ScopeMark } from './scope-geometry'

// Positions are offsets from the dial centre. Text and dots keep their size on both dials.
export const scale = [
  { text: 'under 1m', y: 20, width: 60 },
  { text: '5m', y: DIAL.five + 10, width: 16 },
  { text: '15m', y: DIAL.fifteen + 10, width: 24 },
  { text: 'Holding', y: DIAL.holding + 15, width: 54 },
]

interface Point { x: number; y: number }
interface Line { x1: number; y1: number; x2: number; y2: number }
/** x is the left edge, y is the vertical centre. */
interface Caption extends Point { width: number; line?: Line }
const captionLimit = 190

// The frame extends 6 px beyond the mark. The caption is 21 px tall, with rounded corners.
function connect(mark: ScopeMark<unknown>, box: Caption): Caption {
  const frame = mark.radius + 6
  if (Math.abs(box.y - mark.y) <= frame + 10.5) return box
  // Aim 2 px inside the rounded corner so the stroke meets its visible edge.
  const direction = Math.sign(box.y - mark.y)
  const x1 = mark.x + (box.x + box.width / 2 < mark.x ? -frame : frame)
  const x2 = Math.max(box.x + 2, Math.min(x1, box.x + box.width - 2))
  return { ...box, line: { x1, y1: mark.y + direction * frame, x2, y2: box.y - direction * 8.5 } }
}

function distanceToLine({ x, y }: Point, { x1, y1, x2, y2 }: Line) {
  const dx = x2 - x1
  const dy = y2 - y1
  const t = ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)
  const nearest = Math.min(1, Math.max(0, t))
  return Math.hypot(x - x1 - nearest * dx, y - y1 - nearest * dy)
}

function crossesMark({ line }: Caption, marks: ScopeMark<unknown>[]) {
  return line && marks.some(m => distanceToLine(m, line) <= m.radius + 0.5)
}

function freeWidth({ marks, size }: ScopeLayout<unknown>, mark: ScopeMark<unknown>, x: number, y: number, side: number) {
  let width = size / 2 - side * x
  for (const other of marks) {
    if (other === mark || Math.abs(other.y - y) > 12 + other.radius) continue
    const distance = side * (other.x - x)
    // Neither end should look like a label for this neighbour.
    const gap = other.radius + 14
    if (distance > -gap) width = Math.min(width, distance - gap)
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
      const width = Math.min(goal, freeWidth(layout, mark, x, y, side))
      if (width <= best.width || width <= 12) continue
      const candidate = connect(mark, { x: side === 1 ? x : x - width, y, width })
      if (crossesMark(candidate, layout.marks)) continue
      best = candidate
      if (width === goal) return best
    }
  }
  // The centre inside the first ring stays clear even on a crowded dial.
  const width = Math.min(goal, 2 * DIAL.recent * layout.size / DIAL.size - 30,
    2 * freeWidth(layout, mark, 0, -5, -1), 2 * freeWidth(layout, mark, 0, -5, 1))
  if (best.width >= width) return best
  const centre = connect(mark, { x: -width / 2, y: -5, width })
  return best.width > 0 && crossesMark(centre, layout.marks) ? best : centre
}

/** A worker point has a 2 px radius. It belongs visually to one mark, even on touch. */
function besideOwner({ x, y }: Point, owner: ScopeMark<unknown>, marks: ScopeMark<unknown>[]) {
  const gap = Math.hypot(owner.x - x, owner.y - y) - owner.radius
  return marks.every(other => {
    if (other === owner) return true
    const distance = Math.hypot(other.x - x, other.y - y)
    return distance - other.radius > gap && distance > Math.max(other.hit, other.coarseHit) + 2
  })
}

function clear({ x, y }: Point, layout: ScopeLayout<unknown>, caption: Caption | undefined, placed: Point[]) {
  if (Math.abs(x) > layout.size / 2 - 3 || Math.abs(y) > layout.size / 2 - 18) return false
  if (caption?.line && distanceToLine({ x, y }, caption.line) < 3) return false
  if (caption && Math.abs(y - caption.y) < 14 && x > caption.x - 3 && x < caption.x + caption.width + 3) return false
  if (scale.some(label => Math.abs(x) < label.width / 2 + 3 && Math.abs(y - label.y * layout.size / DIAL.size) < 9)) return false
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
      if (!points.every(point => besideOwner(point, mark, layout.marks) && clear(point, layout, caption, placed))) continue
      result.set(task.key, points)
      placed.push(...points)
      break
    }
  }
  return result
}
