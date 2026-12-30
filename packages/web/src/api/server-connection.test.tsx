import { onlineManager, QueryClient, QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { HostOfflineBanner } from '@/components/host-offline-banner'
import { HostIndexStatusStrip } from '@/routes/global-tasks-states'
import { activityAwaitingAnswer, activityQueryKey } from './activity-live'
import { GlobalEventsProvider } from './global-events'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { reportHostConnected, reportHostGatewayError, resetHostConnectionForTests } from './host-connection'
import { onLiveReconcile } from './live-coordinator'
import { createQueryClient } from './query-client'

const wire = vi.hoisted(() => ({ source: new EventTarget(), health: vi.fn(), remote: false }))
vi.mock('./live-workspace-source', () => ({ LiveWorkspaceSource: class {
  addEventListener = wire.source.addEventListener.bind(wire.source)
  close() {}
} }))
vi.mock('./client-hosts', async importOriginal => ({ ...await importOriginal<typeof import('./client-hosts')>(), getMainHealth: wire.health }))
vi.mock('./hosts', async importOriginal => ({ ...await importOriginal<typeof import('./hosts')>(),
  useActiveHostStatus: () => wire.remote ? { hostId: 'desk', hostLabel: 'Desk', offline: true, state: 'unreachable' } : null,
}))

function delayedHealth() {
  let resolve!: (health: { version: string }) => void
  const promise = new Promise<{ version: string }>(done => { resolve = done })
  return { promise, resolve }
}

function mount(indexError?: string, client = new QueryClient(), extra?: ReactNode) {
  vi.useFakeTimers()
  wire.source = new EventTarget()
  render(
    <QueryClientProvider client={client}>
      <GlobalEventsProvider>
        <HostOfflineBanner />
        <HostIndexStatusStrip entries={[]} error={indexError} />
        {extra}
      </GlobalEventsProvider>
    </QueryClientProvider>,
  )
  return client
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const network = (state: 'online' | 'offline') => act(async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(state === 'online')
  window.dispatchEvent(new Event(state))
  await vi.advanceTimersByTimeAsync(0)
})
const warning = () => screen.queryByText(/Connection to Squawk lost/)

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  resetHostContextForTests()
  resetHostConnectionForTests()
  vi.useRealTimers()
  wire.health.mockReset()
  wire.remote = false
})

it('does not confuse startup, a workspace drop or HTTP-only reads with server loss', async () => {
  wire.health.mockResolvedValue({ version: '1' })
  mount()
  expect(warning()).toBeNull()
  wire.source.dispatchEvent(new Event('error'))
  await advance(0)
  expect(wire.health).toHaveBeenCalledOnce()
  expect(warning()).toBeNull()
  await advance(30_000)
  expect(warning()).toBeNull()
})

it('gives server loss priority over remote host loss and restores the host warning automatically', async () => {
  wire.remote = true
  wire.health.mockRejectedValueOnce(new TypeError('network')).mockResolvedValue({ version: '1' })
  mount()
  expect(screen.getByText('Retry')).toBeTruthy()
  wire.source.dispatchEvent(new Event('error'))
  await advance(0)
  expect(warning()).toBeTruthy()
  expect(screen.queryByText('Retry')).toBeNull()
  await advance(3_000)
  expect(warning()).toBeNull()
  expect(screen.getByText('Retry')).toBeTruthy()
})

it('marks cached activity once per outage, even with repeated failed probes', async () => {
  wire.health.mockRejectedValueOnce(new TypeError('network')).mockRejectedValueOnce(new TypeError('network'))
    .mockResolvedValueOnce({ version: '1' }).mockRejectedValueOnce(new TypeError('network'))
  const client = mount()
  const scope = { kind: 'workspace' } as const
  const answer = () => client.setQueryData(activityQueryKey(scope), { projects: [] })
  answer()
  expect(activityAwaitingAnswer(client, scope)).toBe(false)
  wire.source.dispatchEvent(new Event('error'))
  await advance(0)
  expect(activityAwaitingAnswer(client, scope)).toBe(true)
  answer()
  await advance(3_000)
  expect(warning()).toBeTruthy()
  expect(activityAwaitingAnswer(client, scope)).toBe(false)
  await advance(3_000)
  expect(warning()).toBeNull()
  expect(activityAwaitingAnswer(client, scope)).toBe(false)
  wire.source.dispatchEvent(new Event('error'))
  await advance(0)
  expect(activityAwaitingAnswer(client, scope)).toBe(true)
})

it('detects an outage without any workspace events and ignores late replies after pagehide', async () => {
  const pending = delayedHealth()
  wire.health.mockRejectedValueOnce(new TypeError('network')).mockReturnValueOnce(pending.promise)
  mount()
  await advance(24_000)
  expect(warning()).toBeTruthy()
  window.dispatchEvent(new Event('pagehide'))
  pending.resolve({ version: '1' })
  await advance(10_000)
  expect(warning()).toBeTruthy()
})

it('bounds a stalled probe and detects another outage after recovery', async () => {
  const stalled = delayedHealth()
  wire.health.mockReturnValueOnce(stalled.promise).mockResolvedValue({ version: '1' })
  mount()
  wire.source.dispatchEvent(new Event('error'))
  await advance(5_000)
  expect(warning()).toBeTruthy()
  stalled.resolve({ version: '1' })
  await advance(0)
  expect(warning()).toBeTruthy()
  await advance(3_000)
  expect(warning()).toBeNull()
  wire.health.mockRejectedValueOnce(new TypeError('network'))
  wire.source.dispatchEvent(new Event('error'))
  await advance(0)
  expect(warning()).toBeTruthy()
})

it('suppresses a failed global host index during server loss but keeps independent host errors', async () => {
  wire.health.mockRejectedValueOnce(new TypeError('network')).mockResolvedValue({ version: '1' })
  mount('502 Bad Gateway')
  wire.source.dispatchEvent(new Event('error'))
  await advance(0)
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(warning()).toBeTruthy()
  await advance(3_000)
  expect(warning()).toBeNull()
  expect(screen.getByText(/502 Bad Gateway/)).toBeTruthy()
})

it('stays live while the browser is offline and the server still answers', async () => {
  wire.health.mockResolvedValue({ version: '1' })
  const client = mount()
  const scope = { kind: 'workspace' } as const
  client.setQueryData(activityQueryKey(scope), { projects: [] })
  await network('offline')
  expect(wire.health).toHaveBeenCalledOnce()
  expect(warning()).toBeNull()
  expect(activityAwaitingAnswer(client, scope)).toBe(false)
  // The server can still stop later, with no further network event.
  wire.health.mockRejectedValue(new TypeError('network'))
  await advance(20_000)
  expect(warning()).toBeTruthy()
  expect(activityAwaitingAnswer(client, scope)).toBe(true)
})

it('names the offline browser and reconciles once when it is online again', async () => {
  wire.health.mockRejectedValue(new TypeError('network'))
  mount()
  const reconciled = vi.fn()
  const release = onLiveReconcile(reconciled)
  await network('offline')
  expect(warning()?.parentElement?.textContent).toContain('Your browser is offline.')
  await advance(3_000)
  expect(warning()).toBeTruthy()
  expect(reconciled).not.toHaveBeenCalled()
  wire.health.mockResolvedValue({ version: '1' })
  await network('online')
  expect(warning()).toBeNull()
  await advance(30_000)
  expect(reconciled).toHaveBeenCalledOnce()
  release()
})

it('checks at once when the page starts in an offline browser', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  wire.health.mockRejectedValue(new TypeError('network'))
  mount()
  await advance(0)
  expect(screen.getByText(/Your browser is offline/)).toBeTruthy()
})

it('runs one read for repeated events and ignores a read from before the change', async () => {
  const before = delayedHealth()
  const during = delayedHealth()
  wire.health.mockReturnValueOnce(before.promise).mockReturnValueOnce(during.promise)
  mount()
  wire.source.dispatchEvent(new Event('error'))
  await network('offline')
  await network('offline')
  wire.source.dispatchEvent(new Event('error'))
  expect(wire.health).toHaveBeenCalledTimes(2)
  before.resolve({ version: '1' })
  await advance(4_999)
  expect(warning()).toBeNull()
  // The repeated event did not move the deadline of the read.
  await advance(1)
  expect(warning()).toBeTruthy()
  during.resolve({ version: '1' })
  await advance(0)
  expect(warning()).toBeTruthy()
})

it('waits for the page to show before it reads after a network change', async () => {
  wire.health.mockRejectedValue(new TypeError('network'))
  mount()
  window.dispatchEvent(new Event('pagehide'))
  await network('offline')
  await advance(30_000)
  expect(wire.health).not.toHaveBeenCalled()
  window.dispatchEvent(new Event('pageshow'))
  await advance(0)
  expect(warning()).toBeTruthy()
  cleanup()
  wire.health.mockClear()
  await network('online')
  expect(wire.health).not.toHaveBeenCalled()
})

/** A read, a send and a draft, as a page has them. */
function page() {
  const read = vi.fn(async () => 'fresh')
  const send = vi.fn(async (_text: string) => 'sent')
  let start!: () => void
  function Page() {
    const query = useQuery({ queryKey: ['page-read'], queryFn: read, staleTime: 0 })
    const mutation = useMutation({ mutationFn: send })
    start = () => mutation.mutate('hello')
    return <><output>{`${query.fetchStatus} ${mutation.isPaused ? 'held' : mutation.status}`}</output><textarea /></>
  }
  const client = createQueryClient()
  const refresh = () => act(async () => {
    void client.invalidateQueries({ queryKey: ['page-read'] })
    start()
    await vi.advanceTimersByTimeAsync(0)
  })
  const field = () => screen.getByRole<HTMLTextAreaElement>('textbox')
  return { read, send, client, refresh, field, node: <Page />, state: () => screen.getByRole('status').textContent }
}

it('holds a read and a send until the server answers the offline browser, then runs each once', async () => {
  const held = delayedHealth()
  wire.health.mockReturnValue(held.promise)
  const { node, client, read, send, refresh, field, state } = page()
  mount(undefined, client, node)
  await advance(0)
  field().value = 'My draft'
  await network('offline')
  read.mockClear()
  await refresh()
  expect(state()).toBe('paused held')
  expect(send).not.toHaveBeenCalled()
  held.resolve({ version: '1' })
  await advance(0)
  expect(state()).toBe('idle success')
  expect(read).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
  // A new event needs a new answer. The online event then must not repeat the send.
  wire.health.mockRejectedValue(new TypeError('network'))
  await network('offline')
  expect(onlineManager.isOnline()).toBe(false)
  expect(warning()).toBeTruthy()
  wire.health.mockResolvedValue({ version: '1' })
  await network('online')
  await advance(30_000)
  expect(warning()).toBeNull()
  expect(send).toHaveBeenCalledOnce()
  expect(field().value).toBe('My draft')
})

it('drops a confirmed answer on loss, on hide and on unmount', async () => {
  wire.health.mockResolvedValue({ version: '1' })
  mount(undefined, createQueryClient())
  await network('offline')
  expect(onlineManager.isOnline()).toBe(true)
  wire.health.mockRejectedValue(new TypeError('network'))
  await advance(20_000)
  expect(onlineManager.isOnline()).toBe(false)
  // Recovery with no online event: the server itself came back.
  wire.health.mockResolvedValue({ version: '1' })
  await advance(3_000)
  expect(warning()).toBeNull()
  expect(onlineManager.isOnline()).toBe(true)
  window.dispatchEvent(new Event('pagehide'))
  expect(onlineManager.isOnline()).toBe(false)
  window.dispatchEvent(new Event('pageshow'))
  await advance(0)
  expect(onlineManager.isOnline()).toBe(true)
  cleanup()
  expect(onlineManager.isOnline()).toBe(false)
})

it('keeps reads of a disconnected host paused although the main server answers', async () => {
  initHostContext({ pathname: '/h/remote/' })
  wire.health.mockResolvedValue({ version: '1' })
  const { node, client, read, refresh, state } = page()
  mount(undefined, client, node)
  await advance(0)
  act(() => reportHostGatewayError('remote', 'host-paused'))
  await network('offline')
  read.mockClear()
  await refresh()
  expect(state()).toContain('paused')
  expect(read).not.toHaveBeenCalled()
  await act(async () => { reportHostConnected('remote'); await vi.advanceTimersByTimeAsync(0) })
  expect(read).toHaveBeenCalledOnce()
})

it('keeps reads of a host paused when it disconnects while the main server recovers', async () => {
  initHostContext({ pathname: '/h/remote/' })
  wire.health.mockRejectedValue(new TypeError('network'))
  const { node, client, read, refresh, state } = page()
  mount(undefined, client, node)
  await advance(0)
  await network('offline')
  let finish!: () => void
  const release = onLiveReconcile(() => new Promise<void>(resolve => { finish = resolve }))
  wire.health.mockResolvedValue({ version: '1' })
  await advance(3_000)
  await act(async () => { reportHostGatewayError('remote', 'host-paused') })
  read.mockClear()
  finish()
  await advance(0)
  expect(warning()).toBeNull()
  await refresh()
  expect(state()).toContain('paused')
  await advance(30_000)
  expect(read).not.toHaveBeenCalled()
  await act(async () => { reportHostConnected('remote'); await vi.advanceTimersByTimeAsync(0) })
  expect(read).toHaveBeenCalledOnce()
  release()
})

it.each(['repeated', 'new'] as const)('keeps sends right when a %s offline event arrives during recovery', async event => {
  wire.health.mockRejectedValue(new TypeError('network'))
  const { node, client, send, refresh, field, state } = page()
  mount(undefined, client, node)
  await advance(0)
  field().value = 'My draft'
  await network('offline')
  await refresh()
  expect(state()).toBe('paused held')
  let finish!: () => void
  const reconciled = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  const release = onLiveReconcile(reconciled)
  // The server comes back while the browser stays offline, and its reconcile is slow.
  wire.health.mockResolvedValue({ version: '1' })
  await advance(3_000)
  expect(reconciled).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
  expect(warning()).toBeTruthy()
  if (event === 'new') {
    // A real change drops the answer from before it, although that recovery still runs.
    wire.health.mockRejectedValue(new TypeError('network'))
    await network('online')
    await network('offline')
    expect(onlineManager.isOnline()).toBe(false)
    finish()
    await advance(0)
    expect(warning()).toBeTruthy()
    expect(onlineManager.isOnline()).toBe(false)
  } else {
    await network('offline')
    await network('offline')
    expect(onlineManager.isOnline()).toBe(true)
    finish()
    await advance(0)
    expect(warning()).toBeNull()
    for (let second = 0; second < 30; second += 15) {
      await advance(15_000)
      wire.source.dispatchEvent(new Event('ping'))
    }
    expect(onlineManager.isOnline()).toBe(true)
  }
  expect(reconciled).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
  expect(field().value).toBe('My draft')
  release()
})
