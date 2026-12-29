// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest'
import { taskStageSchema } from '@open-mercato/cezar-api-client/contract/run-status'
import { captionBox, workerPoints } from './scope-decorations'
import { scopeGeometry, type ScopeLayout, type ScopeMark, type ScopeTask } from './scope-geometry'

const now = 10_000_000
const stages = taskStageSchema.options
const task = (index: number, patch: Partial<ScopeTask> = {}): ScopeTask => ({
  key: `p/${index}`, start: index, stage: stages[0], holding: false, lastOutputAt: now, ...patch,
})

// Anonymous all-30 measurement, by stage (No stage last). Within each running
// line only the seconds since output matter; holding tasks need only counts.
const running = [[9, 1, 45], [71, 2, 6, 6, 3, 84, 3, 1], [9], [2], [24]]
const holding = [6, 6, 1, 0, 3]
const measured = running.flatMap((seconds, i) => [
  ...seconds.map((age, n) => task(i * 100 + n, { stage: stages[i], lastOutputAt: now - age * 1000 })),
  ...Array.from({ length: holding[i]! }, (_, n) => task(i * 100 + 50 + n, { stage: stages[i], holding: true })),
])

function samples() {
  let seed = 6139
  const draw = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 2 ** 32 * limit)
  }
  return [[], measured, ...Array.from({ length: 300 }, (_, i) =>
    Array.from({ length: draw(101) }, (_, n) => task(n, {
      stage: i % 7 === 0 ? undefined : stages[draw(5)],
      start: draw(8),
      holding: i % 5 !== 0 && draw(3) === 0,
      lastOutputAt: now - draw(i % 3 === 0 ? 1800 : 60) * 1000,
    })),
  )]
}

function firstOverlap(layouts: ScopeLayout<ScopeTask>[], radius: (m: ScopeMark<ScopeTask>) => number) {
  for (const { marks } of layouts) {
    for (const [i, a] of marks.entries()) {
      for (const b of marks.slice(i + 1)) {
        if (Math.hypot(a.x - b.x, a.y - b.y) < radius(a) + radius(b) - 1e-8) return [a, b]
      }
    }
  }
  return undefined
}

describe.each([400, 304])('scope at %i px', size => {
  let sets: ScopeTask[][]
  let layouts: ScopeLayout<ScopeTask>[]
  beforeAll(() => {
    sets = samples()
    layouts = sets.map(rows => scopeGeometry(rows, now, size))
  })

  it('keeps every task exactly once', () => {
    layouts.forEach(({ marks }, i) => {
      expect(marks.flatMap(m => m.members.map(t => t.key)).sort()).toEqual(sets[i]!.map(t => t.key).sort())
    })
  })

  it('does not depend on input order, including tied starts', () => {
    sets.forEach((rows, i) => expect(scopeGeometry([...rows].reverse(), now, size)).toEqual(layouts[i]))
  })

  it('rejoins overlapping dots and badges until no visible shapes overlap', () => {
    expect(firstOverlap(layouts, m => m.members.length === 1 ? 5 : 11)).toBeUndefined()
  })

  it.each(['hit', 'coarseHit'] as const)('keeps %s circles disjoint and at least as large as their marks', field => {
    expect(firstOverlap(layouts, m => m[field])).toBeUndefined()
    for (const { marks } of layouts) {
      const valid = marks.every(m => m[field] >= m.radius && Math.hypot(m.x, m.y) + m[field] <= size / 2)
      expect(valid).toBe(true)
    }
  })

  it('keeps worker points closest to their own mark and outside every other hit circle', () => {
    const crowded = Array.from({ length: 4 }, (_, i) => task(i))
    for (const rows of [crowded, ...sets]) {
      const layout = scopeGeometry(rows.map(t => ({ ...t, workers: 2 })), now, size)
      const points = workerPoints(layout)
      if (rows === crowded) expect(points.size).toBeGreaterThan(0)
      for (const owner of layout.marks) {
        for (const point of points.get(owner.members[0]!.key) ?? []) {
          const gap = (m: ScopeMark<ScopeTask>) => Math.hypot(m.x - point.x, m.y - point.y)
          const intruder = layout.marks.find(m => m !== owner && (
            gap(m) - m.radius <= gap(owner) - owner.radius || gap(m) - 2 <= m.hit || gap(m) - 2 <= m.coarseHit
          ))
          expect(intruder).toBeUndefined()
        }
      }
    }
  })

  it('keeps the measured 30 separate at 400 and groups only visible collisions at 304', () => {
    const { marks } = scopeGeometry(measured, now, size)
    expect(measured).toHaveLength(30)
    expect(marks).toHaveLength(size === 400 ? 30 : 26)
    expect(Math.max(...marks.map(m => m.members.length))).toBe(size === 400 ? 1 : 4)
  })

  it.each([
    ['starting', undefined, false, 66], ['recent', 20, false, 66], ['one minute', 60, false, 82],
    ['three minutes', 180, false, 94.5], ['five minutes', 300, false, 107], ['twelve minutes', 720, false, 124.5],
    ['fifteen minutes', 900, false, 132], ['two hours', 7200, false, 132], ['holding', undefined, true, 160],
    ['queued', undefined, true, 160], ['finished parent with a live worker', 20, true, 160],
  ] as const)('places %s on the server-time scale', (_, seconds, isHolding, expected) => {
    const lastOutputAt = seconds === undefined ? undefined : now - seconds * 1000
    const [mark] = scopeGeometry([task(0, { lastOutputAt, holding: isHolding })], now, size).marks
    expect(Math.hypot(mark!.x, mark!.y)).toBeCloseTo(expected * size / 400)
  })
})

it('spaces running and holding separately by start within each quarter', () => {
  const rows = [task(1), task(2, { holding: true }), task(3, { start: 0 }), ...stages.slice(1).map((stage, i) => task(i + 4, { stage }))]
  const { marks, wedges } = scopeGeometry(rows, now, 400)
  expect(wedges.map(w => w.start)).toEqual([0, 90, 180, 270])
  const angles = marks.map(m => [m.members[0]!.key, Math.round(Math.atan2(m.x, -m.y) * 1800 / Math.PI + 3600) % 3600 / 10])
  expect(Object.fromEntries(angles)).toEqual({ 'p/3': 22.5, 'p/1': 67.5, 'p/2': 45, 'p/4': 135, 'p/5': 225, 'p/6': 315 })
})

it('opens a 40 degree No stage wedge at the top only when needed', () => {
  const rows = [task(0, { stage: undefined }), task(1, { stage: undefined }), task(2)]
  const { marks, wedges } = scopeGeometry(rows, now, 400)
  expect(wedges.map(w => w.start)).toEqual([20, 100, 180, 260, -20])
  expect(marks.map(m => Math.round(Math.atan2(m.x, -m.y) * 180 / Math.PI)).sort((a, b) => a - b)).toEqual([-10, 10, 60])
  expect(scopeGeometry([], now, 400).wedges).toHaveLength(4)
})

it.each([400, 304])('puts worker points beside dots, clear of every mark and caption in the measured 30 at %i px', size => {
  const layout = scopeGeometry(measured.map(t => ({ ...t, workers: 4 })), now, size)
  for (const selected of layout.marks) {
    const caption = captionBox(layout, selected, 190)
    const points = workerPoints(layout, caption)
    expect(points.size).toBeGreaterThan(0)
    for (const mark of layout.marks) {
      const dots = points.get(mark.members[0]!.key)
      if (mark.members.length > 1) expect(dots).toBeUndefined()
      if (!dots) continue
      expect(dots).toHaveLength(3)
      for (const dot of dots) {
        expect(Math.hypot(mark.x - dot.x, mark.y - dot.y)).toBeLessThanOrEqual(22)
        const gaps = layout.marks.map(m => Math.hypot(m.x - dot.x, m.y - dot.y) - m.radius)
        expect(Math.min(...gaps)).toBeGreaterThan(2)
        expect(Math.abs(dot.y - caption.y) > 13 || dot.x < caption.x - 2 || dot.x > caption.x + caption.width + 2).toBe(true)
      }
    }
  }
})

it('takes the first space that fits the caption, not the first 90 px, then the widest space', () => {
  const layout = scopeGeometry([task(0)], now, 400)
  const mark = layout.marks[0]!
  // The right side has 94 px. The left has more than 190 px on the same line.
  Object.assign(mark, { x: 90, y: -55 })
  expect(captionBox(layout, mark, 80)).toEqual({ x: 106, y: -55, width: 80 })
  expect(captionBox(layout, mark, 160)).toEqual({ x: -86, y: -55, width: 160 })
  expect(captionBox(layout, mark, 220).width).toBe(190)
  mark.x = 0
  expect(captionBox(layout, mark, 220).width).toBe(184)
})

it.each([400, 304])('keeps captions and their lines clear of other marks for every selection in the measured 30 at %i px', size => {
  const layout = scopeGeometry(measured, now, size)
  for (const row of measured) {
    const selected = layout.marks.find(m => m.members.includes(row))!
    for (const width of [90, 170, 190]) {
      const box = captionBox(layout, selected, width)
      expect(Boolean(box.line)).toBe(Math.abs(box.y - selected.y) > selected.radius + 6 + 10.5)
      for (const other of layout.marks) {
        if (other === selected) continue
        const context = `${row.key} near ${other.members[0]!.key} at width ${width}`
        if (Math.abs(box.y - other.y) <= 10.5 + other.radius) {
          const gap = Math.max(box.x - other.x, other.x - box.x - box.width) - other.radius
          expect(gap, context).toBeGreaterThanOrEqual(14 - 1e-8)
        }
        if (!box.line) continue
        // Rotate the line onto the x axis and measure the gap to the finite segment.
        const { x1, y1, x2, y2 } = box.line
        const angle = Math.atan2(y2 - y1, x2 - x1)
        const along = (other.x - x1) * Math.cos(angle) + (other.y - y1) * Math.sin(angle)
        const across = (other.y - y1) * Math.cos(angle) - (other.x - x1) * Math.sin(angle)
        const past = Math.max(0, -along, along - Math.hypot(x2 - x1, y2 - y1))
        expect(Math.hypot(past, across), context).toBeGreaterThan(other.radius + 0.5)
      }
    }
  }
})

it('connects the full Build caption below the neighbouring dot instead of ending beside it', () => {
  const layout = scopeGeometry(measured, now, 400)
  const selected = layout.marks.find(m => m.members.includes(measured[13]!))!
  const box = captionBox(layout, selected, 170)
  expect(box.width).toBe(170)
  expect(box.line).toBeDefined()
  expect(box.line!.x1).toBeCloseTo(selected.x - 11)
  expect(box.line!.y1).toBeCloseTo(selected.y + 11)
  expect(box.line!.x2).toBeCloseTo(box.x + box.width - 2)
  expect(box.line!.y2).toBeCloseTo(box.y - 8.5)
})
