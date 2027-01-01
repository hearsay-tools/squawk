// @vitest-environment jsdom
import { Profiler } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { taskStageSchema } from '@open-mercato/cezar-api-client/contract/run-status'
import { toGlobalTasks } from '@/lib/global-tasks'
import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { ACTIVITY_WAIT_KIND, iso, NOW, project, run, RUN_STATUS, worker } from './activity.testkit'
import { FlightList } from './flight-list'
import { useServerNow } from './use-server-now'
import { flightRows, projectFlights, workspaceFlights, type Flight } from './flight-model'

const a = toRunSummary(makeRunRecord({ id: 'a', title: 'Port the client', startedAt: iso(-500_000), status: RUN_STATUS.running }))
const b = { ...a, id: 'b', title: 'Add a route', startedAt: iso(-400_000) }
const data = project({ projectId: 'p', tasks: [
  run({ runId: 'a', stage: taskStageSchema.enum.verify, outputs: ['Checking types'], lastOutputAt: iso(-1_000) }),
  run({ runId: 'b', lastOutputAt: iso(-50_000) }),
] })
const flights = projectFlights('p', [a, b], data)
const CLIENT = NOW + 900_000

const onRender = vi.fn()
function TimedList({ rows, total }: { rows: Flight[]; total: number }) {
  const now = useServerNow(iso(0), CLIENT, rows)
  return <FlightList rows={flightRows(rows, now)} total={total} />
}

function show(rows: Flight[], total = rows.length) {
  return render(<MemoryRouter><Routes>
    <Route path="/" element={<Profiler id="list" onRender={onRender}><TimedList rows={rows} total={total} /></Profiler>} />
    <Route path="/p/p/tasks/a" element={<div>Thread</div>} />
    <Route path="/p/p/needs-you" element={<div>Actions</div>} />
  </Routes></MemoryRouter>)
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(CLIENT) })
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('In flight rows', () => {
  it.each([2, 13])('names each task by its code under a Squawk heading with %i tasks', total => {
    show(projectFlights('p', [{ ...a, squawkCode: '0814' }, { ...b, squawkCode: '6712' }], data), total)
    expect(screen.getByText('Squawk')).toBeTruthy()
    const codes = [...document.querySelectorAll('[data-slot="flight-row"]')].map(row => row.querySelector('[data-slot="squawk-code"]')?.textContent)
    expect(codes.sort()).toEqual(['0814', '6712'])
  })

  it('moves at the server minute without another event, not on every second or the client clock', () => {
    show(flights)
    const first = () => screen.getAllByRole('link')[0]?.textContent
    expect(first()).toBe(a.title)
    expect(screen.getAllByText('now')).toHaveLength(2)
    expect(screen.getAllByRole('img', { name: 'Running' })).toHaveLength(2)
    expect(screen.getByText('No stage')).toBeTruthy()
    expect(screen.getByText('Verify')).toBeTruthy()
    expect(screen.getByText('Checking types')).toBeTruthy()
    expect(screen.queryByText('Starting')).toBeNull()
    onRender.mockClear()
    act(() => vi.advanceTimersByTime(9999))
    expect(onRender).not.toHaveBeenCalled()
    expect(first()).toBe(a.title)
    act(() => vi.advanceTimersByTime(1))
    expect(first()).toBe(b.title)
    expect(screen.getByText('1m')).toBeTruthy()
    act(() => vi.advanceTimersByTime(540_000))
    expect(screen.getByText('10m').tagName).toBe('STRONG')
  })

  it('keeps output ahead of the server clock at now until a full minute after its timestamp', () => {
    const future = run({ runId: a.id, lastOutputAt: iso(5_000) })
    show(projectFlights('p', [a], project({ tasks: [future] })))
    expect(screen.getByText('now')).toBeTruthy()
    act(() => vi.advanceTimersByTime(64_999))
    expect(screen.getByText('now')).toBeTruthy()
    act(() => vi.advanceTimersByTime(1))
    expect(screen.getByText('1m')).toBeTruthy()
  })

  it('uses the unfiltered total for density and keeps a queued wait in the last column', () => {
    const queue = { ...a, status: RUN_STATUS.queued }
    const rows = projectFlights('p', [queue], project({ tasks: [run({ runId: 'a', status: queue.status })] }))
    const expanded = show(rows, 12)
    expect(screen.getByText('queued · #1').getAttribute('data-slot')).toBe('flight-last')
    expanded.unmount()
    show(rows, 13)
    expect(screen.getByText('queued · #1').getAttribute('data-slot')).toBe('flight-last')
  })

  it('puts a short wait in both densities and never emphasizes the time of a hold', () => {
    const waitingOn = { kind: ACTIVITY_WAIT_KIND.workers, count: 3 }
    const item = { ...a, projectId: 'p', status: RUN_STATUS.waiting, waitingOn }
    const tasks = toGlobalTasks([item], [])
    const live = project({ projectId: 'p', tasks: [run({ runId: 'a', outputs: ['Sent labels'], lastOutputAt: iso(-720_000) })] })
    for (const total of [9, 30]) {
      const view = show(workspaceFlights(tasks, [live]), total)
      expect(screen.getByText('Waits for')).toBeTruthy()
      expect(screen.getByTitle('Waiting for 3 workers').textContent).toBe('3 workers')
      expect(view.container.querySelector('[data-slot="flight-detail"]')?.textContent).toBe(total > 12 ? undefined : 'p · Sent labels · 12m')
      expect(view.container.querySelector('strong')).toBeNull()
      view.unmount()
    }
    show(workspaceFlights(tasks))
    expect(screen.getByText('State')).toBeTruthy()
    expect(screen.getByText('Waiting for 3 workers')).toBeTruthy()
  })

  it('counts only the open workers of a finished parent', () => {
    const parent = { ...a, projectId: 'p', status: RUN_STATUS.done }
    const workers = [worker(), worker({ status: RUN_STATUS.done })]
    const tasks = [run({ runId: 'a', workers })]
    show(workspaceFlights(toGlobalTasks([parent], []), [project({ projectId: 'p', tasks })]))
    expect(screen.getByTitle('Waiting for workers').textContent).toBe('1 worker')
  })

  it('opens the thread from the row but leaves the real title link and selected text alone', () => {
    show(flights)
    const link = screen.getByRole('link', { name: a.title })
    expect(link.getAttribute('href')).toBe('/p/p/tasks/a')
    const output = screen.getByText('Checking types')
    window.getSelection()?.selectAllChildren(output)
    fireEvent.click(output)
    expect(link.isConnected).toBe(true)
    window.getSelection()?.removeAllRanges()
    fireEvent.click(output)
    expect(screen.getByText('Thread')).toBeTruthy()
  })

  it('leaves nested actions to Needs you', () => {
    const task = { ...a, openCards: [{ id: 'action', title: 'Inspect', kind: 'manual', authority: 'supervisor' as const, phase: cardOpenPhaseSchema.enum.open, blocking: false, notify: 'never' as const, createdAt: iso(-10) }] }
    show(projectFlights('p', [task], data))
    fireEvent.click(screen.getByRole('link', { name: '1 action' }))
    expect(screen.getByText('Actions')).toBeTruthy()
  })

  it('keeps a remote row without activity in Running and never borrows the local stage', () => {
    const tasks = toGlobalTasks([{ ...a, projectId: 'p' }], [])
    const other = tasks.map(task => ({ ...task, hostId: 'second', hostLabel: 'Second' }))
    show(workspaceFlights([...other, ...tasks], [data]))
    expect(screen.getByText('p · Checking types')).toBeTruthy()
    const links = screen.getAllByRole('link')
    expect(links.map(link => link.getAttribute('href'))).toEqual(['/p/p/tasks/a', '/h/second/p/p/tasks/a'])
    expect(screen.getByText('Running · 2')).toBeTruthy()
    expect(screen.getByText('Second · p')).toBeTruthy()
    expect(screen.getByText('Running')).toBeTruthy()
    expect(screen.getAllByText('Verify')).toHaveLength(1)
    expect(screen.queryByText('No stage')).toBeNull()
  })
})
