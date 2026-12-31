// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { iso, NOW, run as activity } from './activity.testkit'
import { flightLayout } from './flight-layout'
import { flightRows } from './flight-model'
import { FlightScope, type DialTask } from './flight-scope'
import { scopeGeometry } from './scope-geometry'

afterEach(cleanup)

const run: DialTask = {
  key: 'a', title: 'Update map', stage: 'plan',
  holding: false, needsYou: false, output: 'Read routes · now', workers: 2, order: 2,
}
const wait: DialTask = {
  key: 'b', title: 'Print labels', stage: undefined, holding: true, needsYou: false,
  wait: 'Waiting for 3 workers', output: 'Sent labels · 12m', workers: 3, order: 1,
}
const layout = (tasks: DialTask[]) => scopeGeometry(tasks, 304)
const group = Array.from({ length: 5 }, (_, i) => ({
  ...run, key: `g${i}`, title: `Route ${i}`, order: 4 - i, stage: undefined,
}))
// Directions come from the keys: put every member on one spot so that the marks join.
const joined = (tasks: DialTask[]) => {
  const drawn = layout(tasks)
  const members = drawn.marks.flatMap(mark => mark.members).filter(task => task.key !== wait.key)
  if (members.length < 2) return drawn
  const [first] = drawn.marks
  const others = layout(tasks.filter(task => task.key === wait.key)).marks
  return { ...drawn, marks: [{ ...first!, x: 0, y: -100, radius: 11, members }, ...others.map(mark => ({ ...mark, x: 0, y: 100 }))] }
}

it('draws the four rings with no controls when empty', () => {
  render(<FlightScope layout={layout([])} onActivate={vi.fn()} />)
  for (const stage of ['Plan', 'Build', 'Verify', 'Land']) expect(screen.getByText(stage)).toBeTruthy()
  expect(document.querySelectorAll('[data-ring]')).toHaveLength(4)
  expect(screen.queryByText('No stage')).toBeNull()
  expect(document.querySelector('.flight-unstaged')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

it('names state, wait, output and age and puts buttons in row order, not ring order', () => {
  render(<FlightScope layout={layout([run, wait])} onActivate={vi.fn()} />)
  expect(screen.getByText('No stage')).toBeTruthy()
  expect(document.querySelector('.flight-unstaged')).not.toBeNull()
  const holding = screen.getByRole('button', { name: /Print labels.*No stage.*Holding.*Waiting for 3 workers.*Sent labels · 12m/ })
  const running = screen.getByRole('button', { name: /Update map.*Plan.*Running.*Read routes · now.*2 workers/ })
  expect(screen.getAllByRole('button')).toEqual([holding, running])
  const workers = running.querySelectorAll('[data-slot="worker-point"]')
  expect(workers).toHaveLength(2)
  for (const point of workers) expect(point.closest('.flight-point')).toBeNull()
  expect(holding.getAttribute('data-state')).toBe('holding')
})

it('reveals details on hover or focus without selecting, and activates only the clicked task', () => {
  const onActivate = vi.fn()
  const onHover = vi.fn()
  render(<FlightScope layout={layout([run, wait])} onActivate={onActivate} onHover={onHover} hoveredKey="b" />)
  const dot = screen.getByRole('button', { name: /Update map/ })
  expect(screen.getByRole('button', { name: /Print labels/ }).getAttribute('data-highlighted')).toBe('true')
  fireEvent.mouseEnter(dot)
  expect(onHover).toHaveBeenLastCalledWith('a')
  expect(screen.getByRole('tooltip').textContent).toContain('Read routes · now')
  fireEvent.mouseLeave(dot)
  expect(onHover).toHaveBeenLastCalledWith(null)
  expect(screen.queryByRole('tooltip')).toBeNull()
  const holding = screen.getByRole('button', { name: /Print labels/ })
  act(() => holding.focus())
  expect(screen.getByRole('tooltip').textContent).toMatch(/Print labels.*No stage.*Holding.*Waiting for 3 workers.*Sent labels · 12m/)
  fireEvent.keyDown(holding, { key: 'Escape' })
  expect(screen.queryByRole('tooltip')).toBeNull()
  expect(onActivate).not.toHaveBeenCalled()
  fireEvent.click(dot)
  expect(onActivate).toHaveBeenCalledExactlyOnceWith(['a'])
})

it('names every member of a group and activates in row order', () => {
  const onActivate = vi.fn()
  render(<FlightScope layout={joined([...group, wait])} onActivate={onActivate} />)
  const badge = screen.getByRole('button', { name: /5 tasks/ })
  expect(badge.textContent).toBe('5')
  for (const member of group) expect(badge.getAttribute('aria-label')).toContain(member.title)
  expect(screen.getAllByRole('button')[0]).toBe(badge)
  fireEvent.click(badge)
  expect(onActivate).toHaveBeenCalledExactlyOnceWith(['g4', 'g3', 'g2', 'g1', 'g0'])
})

it('keeps focus and hover with the task across a join and split, then clears both on departure', () => {
  const onHover = vi.fn()
  const draw = (tasks: DialTask[]) => <FlightScope layout={joined(tasks)} onActivate={vi.fn()} onHover={onHover} />
  const single = { ...group[2]!, stage: run.stage }
  const view = render(draw([single, wait]))
  const dot = screen.getByRole('button', { name: /Route 2/ })
  act(() => dot.focus())
  fireEvent.mouseEnter(dot)
  view.rerender(draw(group))
  expect(document.activeElement).toBe(screen.getByRole('button', { name: /Route 4/ }))
  expect(onHover).toHaveBeenLastCalledWith('g2')
  view.rerender(draw([single, run]))
  expect(document.activeElement).toBe(screen.getByRole('button', { name: /Route 2/ }))
  view.rerender(draw([run]))
  expect(onHover).toHaveBeenLastCalledWith(null)
  view.rerender(draw(group))
  expect(screen.queryByRole('tooltip')).toBeNull()
  expect(document.activeElement).toBe(document.body)
})

it('uses a neutral numbered badge when a group spans stages or states', () => {
  const mixed = layout([run])
  mixed.marks[0]!.members = [run, wait]
  render(<FlightScope layout={mixed} onActivate={vi.fn()} />)
  const badge = screen.getByRole('button', { name: /2 tasks: Print labels.*Holding.*Update map.*Running/ })
  expect(badge.getAttribute('data-state')).toBe('mixed')
  expect(badge.textContent).toBe('2')
})

it('marks a task that needs the user, alone or in a group, and steps the others back only then', () => {
  const decision = { ...run, key: 'c', title: 'Choose a region', code: '0814', order: 0, needsYou: true }
  const dial = () => screen.getByRole('group', { name: 'Tasks in flight' }).getAttribute('data-needs-you')
  const view = render(<FlightScope layout={layout([run, wait])} onActivate={vi.fn()} />)
  expect(dial()).toBe('false')
  view.rerender(<FlightScope layout={layout([run, wait, decision])} onActivate={vi.fn()} />)
  expect(dial()).toBe('true')
  const mark = screen.getByRole('button', { name: '0814 Choose a region · Plan · Needs you · Read routes · now · 2 workers' })
  expect(mark.getAttribute('data-state')).toBe('needs-you')
  fireEvent.mouseEnter(mark)
  expect(screen.getByRole('tooltip').querySelector('[data-slot="squawk-code"]')?.getAttribute('data-tone')).toBe('pending')
  fireEvent.mouseLeave(mark)
  // Its glow takes the place of the worker points.
  expect(mark.querySelector('[data-slot="worker-point"]')).toBeNull()
  expect(screen.getByRole('button', { name: /Update map/ }).getAttribute('data-state')).toBe('running')

  const mixed = layout([run])
  mixed.marks[0]!.members = [run, decision]
  view.rerender(<FlightScope layout={mixed} onActivate={vi.fn()} />)
  const badge = screen.getByRole('button', { name: /^2 tasks: 0814 Choose a region.*Update map/ })
  expect(badge.getAttribute('data-state')).toBe('needs-you')
  expect(badge.textContent).toBe('1')
})

it('clears the row highlight when the dial unmounts and does not invent an output for a queue', () => {
  const onHover = vi.fn()
  const queued = { ...wait, lastOutputAt: undefined, output: undefined, workers: 0, wait: 'Queued · 1' }
  const { unmount } = render(<FlightScope layout={layout([queued])} onActivate={vi.fn()} onHover={onHover} />)
  const dot = screen.getByRole('button', { name: 'Print labels · No stage · Holding · Queued · 1' })
  fireEvent.mouseEnter(dot)
  expect(onHover).toHaveBeenLastCalledWith('b')
  unmount()
  expect(onHover).toHaveBeenLastCalledWith(null)
})

it('lists the first five group members in row order and counts the rest without worker decorations', () => {
  const more = [0, 1].map(i => ({ ...group[0]!, key: `extra${i}`, order: i + 5, title: `Extra ${i}` }))
  render(<FlightScope layout={joined([...more, ...group])} onActivate={vi.fn()} />)
  const badge = screen.getByRole('button', { name: /7 tasks:.*Extra 1/ })
  expect(badge.querySelector('[data-slot="worker-point"]')).toBeNull()
  fireEvent.mouseEnter(badge)
  const hint = screen.getByRole('tooltip')
  expect(hint.textContent).toMatch(/7 tasks.*Route 4.*Route 3.*Route 2.*Route 1.*Route 0.*and 2 more/)
  expect(hint.textContent).not.toContain('Extra')
})

it('omits worker points when all sides are occupied but keeps the count in the hint', () => {
  const crowded = layout([run])
  const dot = crowded.marks[0]!
  for (const [dx, dy] of [[10, 0], [-10, 0], [0, 10], [0, -10]] as const) {
    const other = { ...wait, key: `${dx}/${dy}`, workers: 0 }
    crowded.marks.push({ ...dot, x: dot.x + dx, y: dot.y + dy, members: [other] })
  }
  render(<FlightScope layout={crowded} onActivate={vi.fn()} />)
  const parent = screen.getByRole('button', { name: /Update map.*2 workers/ })
  expect(parent.querySelector('[data-slot="worker-point"]')).toBeNull()
  fireEvent.mouseEnter(parent)
  expect(screen.getByRole('tooltip').textContent).toContain('2 workers')
})

it('shows the silent time of a running task from ten minutes, never of a holding one', () => {
  const quiet = (id: string, minutes: number, status: 'running' | 'waiting' = 'running') => {
    const summary = toRunSummary(makeRunRecord({ id, title: `Task ${id}`, status }))
    const live = activity({ runId: id, status, stage: id === 'ten' ? 'plan' : id === 'nine' ? 'build' : 'verify',
      lastOutputAt: iso(-minutes * 60_000) })
    return { key: `p/${id}`, run: summary, projectId: 'p', position: undefined, live }
  }
  const rows = flightRows([quiet('ten', 10), quiet('nine', 9.9), quiet('held', 60, 'waiting')], NOW)
  const layout = flightLayout(rows, [], NOW, 400)
  render(<FlightScope layout={layout} onActivate={vi.fn()} />)
  const times = [...document.querySelectorAll('[data-slot="silent-time"]')]
  expect(times.map(time => [time.closest('button')!.getAttribute('aria-label')!.split(' · ')[0], time.textContent]))
    .toEqual([['Task ten', '10m']])
})
