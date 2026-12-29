import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeHostRunSummary } from '@/test/multi-host.testkit'
import { Today } from './today'

const read = vi.hoisted(() => vi.fn())
const health = vi.hoisted(() => vi.fn())
vi.mock('@/api/client', () => ({ getFinishedSince: read, getHealth: health }))
const midnight = new Date(2026, 11, 3)
const active = makeHostRunSummary('one', { status: RUN_STATUS.running })
const done = { ...active, status: RUN_STATUS.done, finishedAt: new Date(midnight.getTime() - 1500).toISOString() }
beforeEach(() => {
  health.mockReset().mockResolvedValue({ capabilities: { costMetrics: true, tokenMetrics: true } })
  vi.useFakeTimers()
  vi.setSystemTime(midnight.getTime() - 2000)
})
afterEach(() => { cleanup(); vi.useRealTimers(); read.mockReset() })
function pendingRead() {
  let resolve!: (value: { count: number }) => void
  const promise = new Promise<{ count: number }>(done => { resolve = done })
  return { promise, resolve }
}
async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms - 1) })
  // React commits the enabled query first; QueryClient publishes on the next tick.
  await act(async () => { await vi.advanceTimersByTimeAsync(1) })
}
function mount(workspace = false) {
  const client = new QueryClient()
  const page = (runs: typeof active[], id = 'one') => <QueryClientProvider client={client}>
    <dl><Today projects={[{ id, name: 'First', runs }]} workspace={workspace} /></dl>
  </QueryClientProvider>
  const view = render(page([active]))
  return {
    update: (...runs: typeof active[]) => view.rerender(page(runs)),
    switchScope: () => view.rerender(page([active], 'two')),
  }
}

it.each([
  ['cost is hidden', { tokenMetrics: false, tokenUsageMetrics: true, costMetrics: false }],
  ['all metrics are hidden', { tokenMetrics: false, tokenUsageMetrics: false, costMetrics: false }],
  ['health is pending', undefined],
] as const)('shows only the finished count when %s', async (_, capabilities) => {
  if (capabilities) health.mockResolvedValue({ capabilities })
  else health.mockReturnValue(new Promise(() => {}))
  read.mockResolvedValue({ count: 2, costUsd: 18.4 })
  mount()
  await tick(500)
  expect(screen.getByText('2 tasks finished')).toBeTruthy()
})

it('coalesces completions, ignores progress and refreshes on continue and local midnight', async () => {
  read.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 2, costUsd: 18.4 }).mockResolvedValueOnce({ count: 1, costUsd: 0 }).mockResolvedValue({ count: 0 })
  const { update } = mount()
  expect(screen.queryByText('Today')).toBeNull()
  await tick(500)
  expect(screen.getByText('0 tasks finished')).toBeTruthy()
  update({ ...active, title: 'Progress' })
  await tick(300)
  expect(read).toHaveBeenCalledTimes(1)
  update(done)
  await tick(100)
  expect(screen.getByText('0 tasks finished')).toBeTruthy()
  const other = { ...done, id: 'two' }
  update(done, other)
  await tick(300)
  expect(screen.getByText('2 tasks finished · $18.40')).toBeTruthy()
  update(active, other)
  await tick(300)
  expect(screen.getByText('1 task finished · $0.00')).toBeTruthy()
  await tick(30_000)
  expect(screen.queryByText(/1 task finished/)).toBeNull()
  await tick(300)
  expect(read).toHaveBeenCalledTimes(4)
  expect(read).toHaveBeenLastCalledWith(midnight.toISOString(), 'one', expect.anything())
})

it.each(['unavailable', 'refused'])('hides an %s All projects total', async reason => {
  read.mockResolvedValueOnce({ count: 11 })
  if (reason === 'refused') read.mockRejectedValue(new Error('400'))
  else read.mockResolvedValue({ unavailable: true })
  const { update } = mount(true)
  await tick(400)
  expect(screen.getByText('11 tasks finished')).toBeTruthy()
  update(done)
  await tick(400)
  expect(read).toHaveBeenCalledWith(expect.any(String), undefined, expect.anything())
  expect(document.body.textContent).toBe('')
})

it('keeps the previous number only during a read of the same scope and day', async () => {
  const pending = pendingRead()
  read.mockResolvedValueOnce({ count: 3 }).mockReturnValueOnce(pending.promise)
  const { update, switchScope } = mount()
  await tick(400)
  update(done)
  await tick(400)
  expect(screen.getByText('3 tasks finished')).toBeTruthy()
  switchScope()
  expect(screen.queryByText('Today')).toBeNull()
  pending.resolve({ count: 4 })
  await tick(50)
  expect(screen.queryByText('Today')).toBeNull()
})

it('discards yesterday after sleep without a visibility event', async () => {
  vi.setSystemTime(midnight.getTime() - 600_000)
  read.mockResolvedValue({ count: 5 })
  mount()
  await tick(400)
  expect(screen.getByText('5 tasks finished')).toBeTruthy()
  vi.setSystemTime(new Date(2026, 11, 3, 8))
  await tick(30_000)
  expect(screen.queryByText('Today')).toBeNull()
  await tick(400)
  expect(read).toHaveBeenLastCalledWith(midnight.toISOString(), 'one', expect.anything())
})

it('supersedes a first read that started before the first finish', async () => {
  const first = pendingRead()
  read.mockReturnValueOnce(first.promise).mockResolvedValue({ count: 1 })
  const { update } = mount()
  await tick(400)
  update(done)
  await tick(400)
  first.resolve({ count: 0 })
  await tick(50)
  expect(screen.getByText('1 task finished')).toBeTruthy()
})

it.each(['failed', 'unavailable'])('recovers a %s read on the visible clock, then stops', async reason => {
  vi.setSystemTime(new Date(2026, 11, 3, 10))
  if (reason === 'failed') read.mockRejectedValueOnce(new Error('400'))
  else read.mockResolvedValueOnce({ unavailable: true })
  read.mockResolvedValue({ count: 6 })
  mount()
  await tick(500)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    await tick(90_000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Today')).toBeNull()
  } finally { hidden.mockRestore() }
  await tick(30_000)
  await tick(50)
  expect(screen.getByText('6 tasks finished')).toBeTruthy()
  await tick(180_000)
  expect(read).toHaveBeenCalledTimes(2)
})

it('retries on browser recovery only while a total is missing', async () => {
  read.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ count: 1 })
  mount()
  await tick(400)
  act(() => { window.dispatchEvent(new Event('online')) })
  await tick(50)
  expect(screen.getByText('1 task finished')).toBeTruthy()
  act(() => { window.dispatchEvent(new Event('online')) })
  expect(read).toHaveBeenCalledTimes(2)
})
