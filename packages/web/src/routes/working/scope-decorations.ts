import type { ScopeLayout, ScopeMark, ScopeRing } from './scope-geometry'

interface Point { x: number; y: number }
interface Line { x1: number; y1: number; x2: number; y2: number }
interface Rect { left: number; right: number; top: number; bottom: number }
/** x is the left edge, y is the vertical centre. */
export interface Box extends Point { width: number }
interface Caption extends Box { line?: Line }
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

const around = ({ x, y, width }: Box, half: number): Rect => ({ left: x, right: x + width, top: y - half, bottom: y + half })
const nameRect = ({ label }: ScopeRing) => around({ x: -label.width / 2, y: label.y, width: label.width }, 6)

function overlaps(a: Rect, b: Rect, gap: number) {
  return a.left < b.right + gap && a.right > b.left - gap && a.top < b.bottom + gap && a.bottom > b.top - gap
}

function distanceToRect({ x, y }: Point, { left, right, top, bottom }: Rect) {
  return Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom))
}

function crossesRect({ x1, y1, x2, y2 }: Line, { left, right, top, bottom }: Rect) {
  let from = 0
  let to = 1
  // Clip the segment against each side in turn.
  for (const [step, room] of [[x1 - x2, x1 - left], [x2 - x1, right - x1], [y1 - y2, y1 - top], [y2 - y1, bottom - y1]] as const) {
    if (!step) {
      if (room < 0) return false
    } else if (step < 0) from = Math.max(from, room / step)
    else to = Math.min(to, room / step)
  }
  return from <= to
}

function freeWidth(layout: ScopeLayout<unknown>, rings: ScopeRing[], own: ScopeMark<unknown> | undefined, x: number, y: number, side: number) {
  let width = layout.size / 2 - side * x
  for (const other of layout.marks) {
    if (other === own || Math.abs(other.y - y) > 12 + other.radius) continue
    const distance = side * (other.x - x)
    // Neither end should look like a label for this neighbour.
    const gap = other.radius + 14
    if (distance > -gap) width = Math.min(width, distance - gap)
  }
  for (const { label } of rings) {
    if (Math.abs(label.y - y) > 18 || side * x > label.width / 2) continue
    width = Math.min(width, -side * x - label.width / 2)
  }
  return width
}

/** Try the nearest lines first. Only truncate if no position can fit the title. */
export function captionBox(layout: ScopeLayout<unknown>, mark: ScopeMark<unknown>, titleWidth: number): Caption {
  const goal = Math.min(titleWidth, captionLimit)
  const outside = mark.x < 0 ? -1 : 1
  let best: Caption = { x: 0, y: 0, width: 0 }
  for (const shift of [0, 5, -5, 10, -10, 16, -16, 24, -24, 32, -32, 40, -40, 52, -52, 64, -64]) {
    const y = mark.y + shift
    if (Math.abs(y) > layout.size / 2 - 26) continue
    for (const side of [outside, -outside]) {
      const x = mark.x + side * (mark.radius + 11)
      const width = Math.min(goal, freeWidth(layout, layout.rings, mark, x, y, side))
      if (width <= best.width || width <= 12) continue
      const candidate = connect(mark, { x: side === 1 ? x : x - width, y, width })
      if (crossesMark(candidate, layout.marks)) continue
      best = candidate
      if (width === goal) return best
    }
  }
  // The last resort is the centre, where it may cover the word Land. No mark is excepted:
  // the caption must not hide its own dot.
  const names = layout.rings.filter(ring => ring.label.y)
  const width = Math.min(goal,
    2 * freeWidth(layout, names, undefined, 0, -5, -1), 2 * freeWidth(layout, names, undefined, 0, -5, 1))
  if (best.width >= width) return best
  const centre = connect(mark, { x: -width / 2, y: -5, width })
  return best.width > 0 && crossesMark(centre, layout.marks) ? best : centre
}

/** A decoration belongs visually to one mark, even on touch. `gap` is its distance to the owner's edge. */
function besideOwner(distance: (mark: Point) => number, gap: number, owner: ScopeMark<unknown>, marks: ScopeMark<unknown>[], reach: number) {
  return marks.every(other => {
    if (other === owner) return true
    const d = distance(other)
    return d - other.radius > gap && d > Math.max(other.hit, other.coarseHit) + reach
  })
}

// 12 px bold mono. The offsets start outside the 11 px selection frame of a dot.
const TIME = { char: 7.5, half: 7, beside: 12, above: 18 }

function timeBoxes(mark: Point, width: number): Box[] {
  return [
    { x: mark.x + TIME.beside, y: mark.y, width },
    { x: mark.x - TIME.beside - width, y: mark.y, width },
    { x: mark.x - width / 2, y: mark.y + TIME.above, width },
    { x: mark.x - width / 2, y: mark.y - TIME.above, width },
  ]
}

function timeFits(rect: Rect, owner: ScopeMark<unknown>, layout: ScopeLayout<unknown>, caption: Caption | undefined, placed: Iterable<Box>) {
  const half = layout.size / 2
  if (rect.left < -half || rect.right > half || rect.top < -half || rect.bottom > half) return false
  const distance = (mark: Point) => distanceToRect(mark, rect)
  if (!besideOwner(distance, distance(owner) - owner.radius, owner, layout.marks, 0)) return false
  if (caption && overlaps(rect, around(caption, 10.5), 2)) return false
  if (caption?.line && crossesRect(caption.line, rect)) return false
  if (layout.rings.some(ring => overlaps(rect, nameRect(ring), 3))) return false
  return !Array.from(placed).some(box => overlaps(rect, around(box, TIME.half), 2))
}

/** The time since the last output of a silent task, beside its own dot. */
export function silentTimes(layout: ScopeLayout<{ key: string; silent?: string | undefined }>, caption?: Caption) {
  const result = new Map<string, Box>()
  for (const mark of layout.marks) {
    const task = mark.members[0]!
    if (mark.members.length !== 1 || !task.silent) continue
    const width = Math.ceil(task.silent.length * TIME.char) + 4
    const box = timeBoxes(mark, width).find(box => timeFits(around(box, TIME.half), mark, layout, caption, result.values()))
    if (box) result.set(task.key, box)
  }
  return result
}

function clear(point: Point, layout: ScopeLayout<unknown>, caption: Caption | undefined, times: Rect[], placed: Point[]) {
  const { x, y } = point
  if (Math.abs(x) > layout.size / 2 - 3 || Math.abs(y) > layout.size / 2 - 3) return false
  if (caption?.line && distanceToLine(point, caption.line) < 3) return false
  if (caption && Math.abs(y - caption.y) < 14 && x > caption.x - 3 && x < caption.x + caption.width + 3) return false
  if (layout.rings.some(ring => distanceToRect(point, nameRect(ring)) < 3)) return false
  if (times.some(time => distanceToRect(point, time) < 4)) return false
  return placed.every(p => Math.hypot(p.x - x, p.y - y) >= 5)
}

/** Worker points are decoration, placed only after joining and hit testing. They have a 2 px radius. */
export function workerPoints(layout: ScopeLayout<{ key: string; workers: number; needsYou: boolean }>, caption?: Caption, times: ReadonlyMap<string, Box> = new Map()) {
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
      if (!points.every(point => beside(point) && clear(point, layout, caption, taken, placed))) continue
      result.set(task.key, points)
      placed.push(...points)
      break
    }
  }
  return result
}
