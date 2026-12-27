import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { setApiTransport, resetApiTransport, type ApiTransport } from './transport'
import { useQueueReason, useWorkspaceResources } from './live-resources'

function delayedResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>(done => { resolve = done })
  return { promise, resolve }
}

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { refetchOnReconnect: false } } })
  const fetch = vi.fn<ApiTransport>()
  setApiTransport(fetch)
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { wrapper, fetch, client }
}

afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  vi.restoreAllMocks()
  resetApiTransport()
})

const held = { state: 'held', reason: 'host-cpu', cpuPct: 90, memoryPct: 50, freshForMs: 3000 }

it('does not request hidden readings and rejects late responses after reconnect', async () => {
  const { wrapper, fetch } = setup()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const old = delayedResponse()
  fetch.mockReturnValueOnce(old.promise).mockResolvedValueOnce(Response.json(held))
  const hook = renderHook(useWorkspaceResources, { wrapper })
  expect(fetch).not.toHaveBeenCalled()
  visibility.mockReturnValue('visible')
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  act(() => onlineManager.setOnline(false))
  act(() => onlineManager.setOnline(true))
  await waitFor(() => expect(hook.result.current).toEqual(held))
  await act(async () => old.resolve(Response.json({ state: 'disabled' })))
  expect(hook.result.current).toEqual(held)
  act(() => onlineManager.setOnline(false))
  expect(hook.result.current).toBeUndefined()
})

it('expires a sample in transit and treats malformed and unsupported responses as unknown', async () => {
  const { wrapper, fetch, client } = setup()
  const delayed = delayedResponse()
  const clock = vi.spyOn(performance, 'now').mockReturnValue(10)
  fetch.mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(Response.json(held))
    .mockResolvedValueOnce(Response.json({ state: 'held' }))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
  const hook = renderHook(useWorkspaceResources, { wrapper })
  clock.mockReturnValue(3011)
  await act(async () => delayed.resolve(Response.json(held)))
  await waitFor(() => expect(client.isFetching()).toBe(0))
  expect(hook.result.current).toBeUndefined()
  await act(async () => { await client.refetchQueries() })
  await waitFor(() => expect(hook.result.current).toEqual(held))
  for (let i = 0; i < 2; i++) {
    await act(async () => { await client.refetchQueries() })
    await waitFor(() => expect(hook.result.current).toBeUndefined())
  }
})

it('drops an old task response and clears the reason after release', async () => {
  const { wrapper, fetch, client } = setup()
  const delayed = delayedResponse()
  fetch.mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(Response.json({ reason: 'project-cap' }))
    .mockResolvedValueOnce(Response.json({ reason: null }))
  const hook = renderHook(id => useQueueReason({ id, status: RUN_STATUS.queued } as ApiRun), { wrapper, initialProps: 'first' })
  hook.rerender('second')
  await waitFor(() => expect(hook.result.current).toBe('project-cap'))
  await act(async () => delayed.resolve(Response.json({ reason: 'account-hold' })))
  expect(hook.result.current).toBe('project-cap')
  await act(async () => { await client.refetchQueries() })
  await waitFor(() => expect(hook.result.current).toBeNull())
})
