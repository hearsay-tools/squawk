// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest'
import { taskStageSchema } from '@open-mercato/cezar-api-client/contract/run-status'
import { silentTimes, workerPoints } from './scope-decorations'
import { scopeGeometry, type ScopeLayout, type ScopeMark, type ScopeTask } from './scope-geometry'

const stages = taskStageSchema.options
const task = (index: number, patch: Partial<ScopeTask> = {}): ScopeTask => ({
  key: `p/${index}`, stage: stages[0], holding: false, needsYou: false, ...patch,
})

// Anonymous all-30 measurement: running and holding tasks by stage, No stage last.
const running = [3, 8, 1, 1, 1]
const holding = [6, 6, 1, 0, 3]
const measured = running.flatMap((count, i) => [
  ...Array.from({ length: count }, (_, n) => task(i * 100 + n, { stage: stages[i] })),
  ...Array.from({ length: holding[i]! }, (_, n) => task(i * 100 + 50 + n, { stage: stages[i], holding: true })),
])

const angle = ({ x, y }: { x: number; y: number }) => (Math.atan2(x, -y) * 180 / Math.PI + 360) % 360
const radius = ({ x, y }: { x: number; y: number }) => Math.hypot(x, y)

function samples() {
  let seed = 6139
  const draw = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor(seed / 2 ** 32 * limit)
  }
  return [[], measured, ...Array.from({ length: 300 }, (_, i) =>
    Array.from({ length: draw(101) }, (_, n) => task(n, {
      stage: i % 7 === 0 ? undefined : stages[draw(5)],
      holding: i % 5 !== 0 && draw(3) === 0,
      needsYou: i % 4 === 0 && draw(4) === 0,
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
    layouts = sets.map(rows => scopeGeometry(rows, size))
  })

  it('keeps every task exactly once', () => {
    layouts.forEach(({ marks }, i) => {
      expect(marks.flatMap(m => m.members.map(t => t.key)).sort()).toEqual(sets[i]!.map(t => t.key).sort())
    })
  })

  it('does not depend on input order', () => {
    sets.forEach((rows, i) => expect(scopeGeometry([...rows].reverse(), size)).toEqual(layouts[i]))
  })

  it('rejoins overlapping dots and badges until no visible shapes overlap', () => {
    expect(firstOverlap(layouts, m => {
      const single = m.members.length === 1
      if (m.members.some(task => task.needsYou)) return single ? 7 : 14
      return single ? 5 : 11
    })).toBeUndefined()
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
      const layout = scopeGeometry(rows.map(t => ({ ...t, workers: 2 })), size)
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

  it('keeps silent times inside the dial, clear of marks, names, points and each other', () => {
    let shown = 0
    for (const rows of sets) {
      const layout = scopeGeometry(rows.map(t => ({ ...t, workers: 2, silent: '2h 5m' })), size)
      const times = silentTimes(layout)
      const points = [...workerPoints(layout, times).values()].flat()
      shown += times.size
      const rects = [...times].map(([key, box]) => ({ key, left: box.x, right: box.x + box.width, top: box.y - 7, bottom: box.y + 7 }))
      const names = layout.rings.map(({ label }) => ({
        left: -label.width / 2, right: label.width / 2, top: label.y - 6, bottom: label.y + 6,
      }))
      for (const [i, rect] of rects.entries()) {
        const gap = (p: { x: number; y: number }) => Math.hypot(
          Math.max(rect.left - p.x, 0, p.x - rect.right), Math.max(rect.top - p.y, 0, p.y - rect.bottom))
        const owner = layout.marks.find(m => m.members[0]!.key === rect.key)!
        expect(owner.members).toHaveLength(1)
        expect(Math.min(rect.left, rect.top)).toBeGreaterThanOrEqual(-size / 2)
        expect(Math.max(rect.right, rect.bottom)).toBeLessThanOrEqual(size / 2)
        expect(layout.marks.filter(m => m !== owner && (gap(m) <= m.coarseHit || gap(m) - m.radius <= gap(owner) - owner.radius))).toEqual([])
        const overlapped = [...names, ...rects.slice(i + 1)].filter(other =>
          rect.left < other.right && rect.right > other.left && rect.top < other.bottom && rect.bottom > other.top)
        expect(overlapped).toEqual([])
        expect(points.filter(p => gap(p) < 4)).toEqual([])
      }
    }
    expect(shown).toBeGreaterThan(0)
  })

  it('keeps the measured 30 as separate dots', () => {
    const { marks } = scopeGeometry(measured, size)
    expect(measured).toHaveLength(30)
    expect(marks).toHaveLength(30)
  })

  it('puts each stage on its own ring, running and holding together', () => {
    const rows = [...stages, undefined].flatMap((stage, i) => [task(i, { stage }), task(i + 10, { stage, holding: true })])
    const { marks, rings } = scopeGeometry(rows, size)
    expect(rings.map(r => [r.name, Math.round(r.edge * 400 / size), Math.round(r.radius * 400 / size)])).toEqual([
      ['Plan', 150, 134], ['Build', 118, 103], ['Verify', 88, 73], ['Land', 58, 38], ['No stage', 170, 170],
    ])
    for (const mark of marks) {
      expect(mark.members).toHaveLength(1)
      expect(radius(mark)).toBeCloseTo(rings.find(r => r.stage === mark.members[0]!.stage)!.radius)
    }
  })

  it('keeps the direction of a task that is alone on its ring, from No stage to Land', () => {
    for (let i = 0; i < 200; i++) {
      const directions = [...stages, undefined].map(stage => angle(scopeGeometry([task(i, { stage })], size).marks[0]!))
      for (const direction of directions) expect(direction).toBeCloseTo(directions[0]!)
    }
  })

  it('moves tasks of one ring aside without a dot under the name of the ring', () => {
    const rows = stages.flatMap((stage, s) => Array.from({ length: 8 }, (_, i) => task(s * 100 + i, { stage, key: `same${s}${i}` })))
    const { marks, rings } = scopeGeometry(rows, size)
    for (const mark of marks) {
      const { label, radius: r } = rings.find(ring => ring.stage === mark.members[0]!.stage)!
      if (mark.members.length === 1 && label.y) {
        expect(Math.abs(mark.y - label.y) > 11 || Math.abs(mark.x) - 5 > label.width / 2, `${label.width} ${r}`).toBe(true)
      }
    }
  })

  it('keeps 12 tasks in Land as separate dots', () => {
    const rows = Array.from({ length: 12 }, (_, i) => task(i, { stage: 'deliver', holding: i % 4 !== 0 }))
    const { marks } = scopeGeometry(rows, size)
    expect(marks.map(m => m.members.length)).toEqual(Array(12).fill(1))
  })

  it('badges a ring with more tasks than it can show', () => {
    const rows = Array.from({ length: 100 }, (_, i) => task(i, { stage: 'deliver' }))
    const { marks } = scopeGeometry(rows, size)
    expect(marks.reduce((n, m) => n + m.members.length, 0)).toBe(100)
    for (const mark of marks) expect(Number.isFinite(mark.x + mark.y)).toBe(true)
  })
})

it('adds the No stage ring only when a task needs it', () => {
  const names = (rows: ScopeTask[]) => scopeGeometry(rows, 400).rings.map(r => r.name)
  expect(names([])).toEqual(['Plan', 'Build', 'Verify', 'Land'])
  expect(names([task(0)])).toEqual(['Plan', 'Build', 'Verify', 'Land'])
  expect(names([task(0), task(1, { stage: undefined })])).toEqual(['Plan', 'Build', 'Verify', 'Land', 'No stage'])
})

it('shows a silent time beside a single mark, and omits it when no side has room', () => {
  const layout = scopeGeometry([task(0)], 400)
  const rows = layout.marks.map(mark => ({ ...mark, members: [{ key: 'a', silent: '12m' }] }))
  const [mark] = rows
  Object.assign(mark!, { x: 40, y: -40 })
  expect(silentTimes({ ...layout, marks: rows }).get('a')).toEqual({ x: 52, y: -40, width: 27 })
  for (const [dx, dy] of [[22, 0], [-22, 0], [0, 20], [0, -20]] as const) {
    rows.push({ ...mark!, x: mark!.x + dx, y: mark!.y + dy, members: [{ key: `${dx}/${dy}`, silent: '' }] })
  }
  expect(silentTimes({ ...layout, marks: rows }).size).toBe(0)
})

it.each([400, 304])('puts worker points beside dots, clear of every mark in the measured 30 at %i px', size => {
  const layout = scopeGeometry(measured.map(t => ({ ...t, workers: 4 })), size)
  const points = workerPoints(layout)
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
    }
  }
})
