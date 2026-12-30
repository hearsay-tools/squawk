import { QueryClientProvider, useMutation } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HostOfflineBanner } from '@/components/host-offline-banner'
import { GlobalEventsProvider } from './global-events'
import { resetHostConnectionForTests } from './host-connection'
import { configureLiveSession, onLiveReconcile, resetLiveSession } from './live-coordinator'
import { createQueryClient } from './query-client'
import { resetApiTransport, setApiTransport } from './transport'

// The real live coordinator and workspace source: only the worker and HTTP are stand-ins.
class Worker {
  port = { postMessage() {}, start() {}, close() {} }
  addEventListener() {}
}
const send = vi.fn(async () => 'sent')
const waves = vi.fn(async (_signal: AbortSignal, _periodic: boolean) => {})
let up: boolean
let release: () => void

function Send() {
  const { mutate } = useMutation({ mutationFn: send })
  return <><button onClick={() => mutate()}>Send</button><textarea defaultValue="My draft" /></>
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const network = async (state: 'online' | 'offline') => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(state === 'online')
  window.dispatchEvent(new Event(state))
  await advance(0)
}
const banner = () => screen.queryByText(/Connection to Squawk lost/)

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('SharedWorker', Worker)
  up = true
  setApiTransport(async url => {
    if (!up) throw new TypeError('network')
    return Response.json(url.endsWith('/health') ? { version: '1', bootProject: 'boot' } : {})
  })
  render(<QueryClientProvider client={createQueryClient()}><GlobalEventsProvider><HostOfflineBanner /><Send /></GlobalEventsProvider></QueryClientProvider>)
  act(() => configureLiveSession({ bootProject: 'boot', apiBase: '' }))
  await advance(0)
  release = onLiveReconcile(waves)
  up = false
  await network('offline')
  act(() => screen.getByText('Send').click())
  await advance(0)
  expect(banner()).toBeTruthy()
  expect(send).not.toHaveBeenCalled()
  expect(waves).not.toHaveBeenCalled()
  up = true
})
afterEach(() => {
  release()
  cleanup()
  resetLiveSession()
  resetHostConnectionForTests()
  resetApiTransport()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.clearAllMocks()
})

const recoveries: Array<[string, () => Promise<unknown>]> = [
  ['the browser is online again', () => network('online')],
  ['the server returns to an offline browser', () => advance(3_000)],
  ['the tab returns after the server did', async () => {
    window.dispatchEvent(new Event('pagehide'))
    await advance(10_000)
    window.dispatchEvent(new Event('pageshow'))
    await advance(0)
  }],
]
it.each(recoveries)('reconciles once and sends once when %s', async (_name, recover) => {
  await recover()
  expect(banner()).toBeNull()
  expect(waves).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledOnce()
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('My draft')
})

it('recovers by itself when the restore of the online event fails', async () => {
  waves.mockRejectedValueOnce(new Error('read failed'))
  await network('online')
  expect(banner()).toBeNull()
  expect(waves).toHaveBeenCalledTimes(2)
  expect(send).toHaveBeenCalledOnce()
})
