import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { usePermissionDecision } from './permissions'
import { createQueryClient } from './query-client'
import { queryKeys, workspaceQueryKeys } from './query-keys'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each(['boot', 'other'])('refreshes only the run lists owned by %s after a permission decision', async project => {
  const client = createQueryClient()
  client.setQueryData(workspaceQueryKeys.projects, { bootProject: 'boot' })
  const scopes = ['default', 'boot', 'other']
  for (const scope of scopes) client.setQueryData(queryKeys.runs.list(scope), [])
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ delivered: true })))
  const { result } = renderHook(() => usePermissionDecision('r1', project), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await act(async () => { await result.current.mutateAsync({ requestId: 'request-a', optionId: 'once' }) })
  expect(scopes.filter(scope => client.getQueryState(queryKeys.runs.list(scope))?.isInvalidated))
    .toEqual(project === 'boot' ? ['default', 'boot'] : ['other'])
})
