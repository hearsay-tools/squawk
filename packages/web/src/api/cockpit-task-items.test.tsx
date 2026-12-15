// real-clock: no time-dependent data; wait for query notifications.
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { initHostContext } from '@/lib/host-context'
import { useCockpitTaskItems } from './queries'
import { createQueryClient } from './query-client'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setApiScope(null)
  initHostContext({ pathname: '/' })
})

function mount() {
  const client = createQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook((id: string) => useCockpitTaskItems(id), { initialProps: 'one', wrapper })
}

it('separates hosts, projects and tasks and ignores a late answer after navigation', async () => {
  let finish!: (response: Response) => void
  const late = new Promise<Response>(resolve => { finish = resolve })
  const answer = (text: string) => Response.json({ lines: [{ id: 'source', text }] })
  vi.stubGlobal('fetch', vi.fn(async (path: string) => path.includes('/runs/one/') ? late : answer(path)))
  setApiScope('first')
  const { result, rerender } = mount()
  rerender('two')
  const line = () => result.current.data?.lines[0]?.text
  await waitFor(() => expect(line()).toBe('/api/v1/p/first/runs/two/cockpit-items'))
  setApiScope('next')
  rerender('two')
  expect(line()).toBeUndefined()
  await waitFor(() => expect(line()).toBe('/api/v1/p/next/runs/two/cockpit-items'))
  initHostContext({ pathname: '/h/remote' })
  rerender('two')
  expect(line()).toBeUndefined()
  const remote = '/api/v1/hosts/remote/api/v1/p/next/runs/two/cockpit-items'
  await waitFor(() => expect(line()).toBe(remote))
  await act(async () => finish(answer('previous task')))
  expect(line()).toBe(remote)
})

it('rejects a malformed line before its target can render', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ lines: [
    { id: 'bad', text: 'Read', link: { label: 'Details', target: { kind: 'page', path: 'https://example.org' } } },
  ] })))
  const { result } = mount()
  await waitFor(() => expect(result.current.isError).toBe(true))
  expect(result.current.data).toBeUndefined()
})
