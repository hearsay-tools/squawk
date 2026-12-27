import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeHostRunSummary } from '@/test/multi-host.testkit'
import { Today } from './today'

const read = vi.hoisted(() => vi.fn())
vi.mock('@/api/client', () => ({ getFinishedSince: read }))
const midnight = new Date(2026, 11, 3)
const active = makeHostRunSummary('one', { status: RUN_STATUS.running })
const done = { ...active, status: RUN_STATUS.done, finishedAt: new Date(midnight.getTime() - 1500).toISOString() }
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(midnight.getTime() - 2000)
})
afterEach(() => { cleanup(); vi.useRealTimers(); read.mockReset() })
async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms - 1) })
  // React commits the enabled query first; QueryClient publishes on the next tick.
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
}
function mount(workspace = false) {
  const client = new QueryClient()
  const page = (runs: typeof active[]) => <QueryClientProvider client={client}>
    <dl><Today projects={[{ id: 'one', name: 'First', runs }]} workspace={workspace} /></dl>
  </QueryClientProvider>
  const view = render(page([active]))
  return (...runs: typeof active[]) => view.rerender(page(runs))
}

it('coalesces completions, ignores progress and refreshes on continue and local midnight', async () => {
  read.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 2, costUsd: 18.4 }).mockResolvedValueOnce({ count: 1, costUsd: 0 }).mockResolvedValue({ count: 0 })
  const update = mount()
  expect(screen.queryByText('Today')).toBeNull()
  await tick(500)
  expect(screen.getByText('0 tasks finished')).toBeTruthy()
  update({ ...active, title: 'Progress' })
  await tick(300)
  expect(read).toHaveBeenCalledTimes(1)
  update(done)
  await tick(100)
  const other = { ...done, id: 'two' }
  update(done, other)
  await tick(300)
  expect(screen.getByText('2 tasks finished · $18.40')).toBeTruthy()
  update(active, other)
  await tick(300)
  expect(screen.getByText('1 task finished · $0.00')).toBeTruthy()
  await tick(500)
  expect(screen.queryByText(/1 task finished/)).toBeNull()
  await tick(300)
  expect(read).toHaveBeenCalledTimes(4)
  expect(read).toHaveBeenLastCalledWith(midnight.toISOString(), 'one', expect.anything())
})

it.each(['unavailable', 'refused'])('hides an %s All projects total', async reason => {
  if (reason === 'refused') read.mockRejectedValue(new Error('400'))
  else read.mockResolvedValue({ unavailable: true })
  mount(true)
  await tick(400)
  expect(read).toHaveBeenCalledWith(expect.any(String), undefined, expect.anything())
  expect(document.body.textContent).toBe('')
})
