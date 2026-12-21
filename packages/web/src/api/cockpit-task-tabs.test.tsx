import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { CockpitTaskTab, CockpitTaskTabGroup } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { useCockpitTaskTabs } from './cockpit-task-tabs'
import { queryKeys } from './query-keys'
import { setApiTransport, type ApiTransport } from './transport'

const runId = '93d9b907-7b9c-4cdb-bac4-414f40ab64eb'
const A_ID = 'a38758b1-daa2-48e0-a9ac-021da66a2601'
const B_ID = 'a38758b1-daa2-48e0-a9ac-021da66a2602'
const C_ID = 'a38758b1-daa2-48e0-a9ac-021da66a2603'
const OLDER_ID = 'a38758b1-daa2-48e0-a9ac-021da66a2609'

const artifactTab = (id: string, title: string, matchIds: string[] = [id]): CockpitTaskTab => ({
  id,
  title,
  matchIds,
  target: { kind: 'artifact', artifactId: id },
})

const group = (tabs: CockpitTaskTab[], extra: Partial<CockpitTaskTabGroup> = {}): CockpitTaskTabGroup => ({
  id: 'reports',
  label: 'Reports',
  icon: 'file-text',
  targetKind: 'artifact',
  tabs,
  ...extra,
})

const body = (tabGroups: CockpitTaskTabGroup[]) => Response.json({ lines: [], tabGroups })

afterEach(() => {
  cleanup()
  setApiScope(null)
  onlineManager.setOnline(true)
})

function setupClient() {
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { client, wrapper }
}

it('answers on the first read for a direct visit to a missing artifact without a second fetch', async () => {
  const fetcher = vi.fn<ApiTransport>().mockResolvedValueOnce(body([group([artifactTab(B_ID, 'B')])]))
  setApiTransport(fetcher)
  const { client, wrapper } = setupClient()
  const { result } = renderHook(() => useCockpitTaskTabs(runId, C_ID), { wrapper })
  await waitFor(() => expect(result.current.hasArtifact).toBe(false))
  expect(fetcher).toHaveBeenCalledTimes(1)
  client.clear()
})

it('refetches once when navigating from a cached task to a newly published or missing artifact', async () => {
  let resolveSecond!: (res: Response) => void
  const fetcher = vi.fn<ApiTransport>()
    .mockResolvedValueOnce(body([group([artifactTab(B_ID, 'B')])]))
    .mockReturnValueOnce(new Promise<Response>(resolve => { resolveSecond = resolve }))
    .mockResolvedValueOnce(body([group([artifactTab(B_ID, 'B')])]))
  setApiTransport(fetcher)
  const { client, wrapper } = setupClient()
  const { result, rerender } = renderHook(
    ({ artifactId }: { artifactId?: string }) => useCockpitTaskTabs(runId, artifactId),
    { wrapper, initialProps: {} },
  )
  await waitFor(() => expect(result.current.tabGroups[0]?.tabs).toHaveLength(1))
  expect(result.current.hasArtifact).toBeUndefined()

  rerender({ artifactId: A_ID })
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
  expect(result.current.hasArtifact).toBeUndefined()
  await act(async () => { resolveSecond(body([group([artifactTab(A_ID, 'A'), artifactTab(B_ID, 'B')])])) })
  await waitFor(() => expect(result.current.hasArtifact).toBe(true))

  rerender({ artifactId: C_ID })
  await waitFor(() => expect(result.current.hasArtifact).toBe(false))
  expect(fetcher).toHaveBeenCalledTimes(3)
  client.clear()
})

it('matches older snapshot IDs through matchIds without triggering a refetch or redirect', async () => {
  const fetcher = vi.fn<ApiTransport>().mockResolvedValueOnce(body([group([artifactTab(A_ID, 'A', [A_ID, OLDER_ID])])]))
  setApiTransport(fetcher)
  const { client, wrapper } = setupClient()
  const { result } = renderHook(() => useCockpitTaskTabs(runId, OLDER_ID), { wrapper })
  await waitFor(() => expect(result.current.hasArtifact).toBe(true))
  expect(fetcher).toHaveBeenCalledTimes(1)
  client.clear()
})

it('keeps hasArtifact undefined when no artifact provider is loaded, when a provider is truncated or incomplete, or on error', async () => {
  for (const response of [
    body([]),
    body([group([artifactTab(B_ID, 'B')], { truncated: true })]),
    body([group([], { incomplete: true })]),
    body([group([artifactTab(B_ID, 'B')]), group([], { id: 'other-artifact', incomplete: true })]),
    new Response(JSON.stringify({ error: 'failed' }), { status: 500 }),
  ]) {
    cleanup()
    const fetcher = vi.fn<ApiTransport>().mockResolvedValueOnce(response)
    const restore = setApiTransport(fetcher)
    const { client, wrapper } = setupClient()
    const { result } = renderHook(() => useCockpitTaskTabs(runId, C_ID), { wrapper })
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(result.current.hasArtifact).toBeUndefined()
    expect(fetcher).toHaveBeenCalledTimes(1)
    client.clear()
    restore()
  }
})

it('never treats a stale pre-mount cache or offline pause as authoritative until a fresh read succeeds', async () => {
  const fetcher = vi.fn<ApiTransport>().mockResolvedValueOnce(body([group([artifactTab(B_ID, 'B')])]))
  setApiTransport(fetcher)
  onlineManager.setOnline(false)
  const { client, wrapper } = setupClient()
  client.setQueryData(queryKeys.runs.cockpitItems(runId), { lines: [], tabGroups: [group([artifactTab(B_ID, 'B')])] })
  const { result } = renderHook(() => useCockpitTaskTabs(runId, C_ID), { wrapper })
  await act(async () => {})
  expect(result.current.hasArtifact).toBeUndefined()
  expect(fetcher).not.toHaveBeenCalled()

  act(() => { onlineManager.setOnline(true) })
  await waitFor(() => expect(result.current.hasArtifact).toBe(false))
  expect(fetcher).toHaveBeenCalledTimes(1)
  client.clear()
})

it('does not treat a manual live cache patch after a failed read as authoritative until a real read succeeds', async () => {
  const fetcher = vi.fn<ApiTransport>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'store unavailable' }), { status: 409 }))
    .mockResolvedValueOnce(body([group([artifactTab(B_ID, 'B')])]))
  setApiTransport(fetcher)
  const { client, wrapper } = setupClient()
  const key = queryKeys.runs.cockpitItems(runId)
  client.setQueryData(key, { lines: [], tabGroups: [group([artifactTab(B_ID, 'B')])] })

  const { result } = renderHook(() => useCockpitTaskTabs(runId, C_ID), { wrapper })
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(client.getQueryState(key)?.status).toBe('error'))
  expect(result.current.hasArtifact).toBeUndefined()

  // A manual cache patch clears TanStack Query's error status, but is not a fresh server read.
  act(() => {
    client.setQueryData(key, { lines: [], tabGroups: [group([artifactTab(B_ID, 'B (patched)')])] })
  })
  await waitFor(() => expect(result.current.tabGroups[0]?.tabs[0]?.title).toBe('B (patched)'))
  expect(result.current.hasArtifact).toBeUndefined()
  expect(fetcher).toHaveBeenCalledTimes(1)

  await act(async () => { await client.refetchQueries({ queryKey: key }) })
  await waitFor(() => expect(result.current.hasArtifact).toBe(false))
  expect(fetcher).toHaveBeenCalledTimes(2)
  client.clear()
})
