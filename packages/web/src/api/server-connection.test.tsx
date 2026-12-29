import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { HostOfflineBanner } from '@/components/host-offline-banner'
import { HostIndexStatusStrip } from '@/routes/global-tasks-states'
import { activityAwaitingAnswer, activityQueryKey } from './activity-live'
import { GlobalEventsProvider } from './global-events'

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

function mount(indexError?: string) {
  vi.useFakeTimers()
  wire.source = new EventTarget()
  const client = new QueryClient()
  render(
    <QueryClientProvider client={client}>
      <GlobalEventsProvider>
        <HostOfflineBanner />
        <HostIndexStatusStrip entries={[]} error={indexError} />
      </GlobalEventsProvider>
    </QueryClientProvider>,
  )
  return client
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const warning = () => screen.queryByText(/Connection to Squawk lost/)

afterEach(() => {
  cleanup()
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
