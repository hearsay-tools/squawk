import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/queries'
import {
  conversationsAvailability,
  conversationsAvailable,
  rememberedPageAvailability,
  useCapabilityAvailability,
  useConversationsAvailability,
  usePageActions,
  useWorkersAvailability,
  workersAvailability,
  workersAvailable,
} from '@/lib/capabilities'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('waits on health for unmatched remembered routes and accepts matched ones', () => {
  expect(rememberedPageAvailability(null, undefined)).toBe('unknown')
  expect(rememberedPageAvailability(null, [])).toBe('absent')
  expect(rememberedPageAvailability({ pattern: '/git', params: {} }, undefined)).toBe('available')
  expect(rememberedPageAvailability({ pattern: '/notes', params: {}, pluginScreen: true }, [])).toBe('available')
})

it('reads arbitrary plugin capabilities from the active health response', async () => {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
  const client = createQueryClient()
  const hook = renderHook(() => useCapabilityAvailability('notes'), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  expect(hook.result.current).toBe('unknown')
  for (const [capabilities, expected] of [[{ notes: true }, 'available'], [{ notes: false }, 'disabled'], [{}, 'absent']] as const) {
    act(() => { client.setQueryData(queryKeys.health, { capabilities }) })
    await waitFor(() => expect(hook.result.current).toBe(expected))
  }
})

describe('usePageActions', () => {
  function mount(page: string, health?: unknown) {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
    const client = createQueryClient()
    if (health !== undefined) client.setQueryData(queryKeys.health, health)
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const hook = renderHook(() => usePageActions(page), { wrapper })
    return { client, hook }
  }

  it('returns empty until health answers and filters actions by page while keeping last known health', async () => {
    const githubAction = { id: 'gh-a', page: '/github', label: 'Action A', order: 10, target: { kind: 'page', path: '/notes/new' } } as const
    const gitAction = { id: 'git-a', page: '/git', label: 'Git action', order: 10, target: { kind: 'page', path: '/notes' } } as const
    const { client, hook } = mount('/github')
    expect(hook.result.current).toEqual([])
    act(() => { client.setQueryData(queryKeys.health, { cockpitPageActions: [githubAction, gitAction] }) })
    await waitFor(() => expect(hook.result.current).toEqual([githubAction]))
    act(() => { client.removeQueries({ queryKey: queryKeys.health }) })
    hook.rerender()
    expect(hook.result.current).toEqual([githubAction])
  })
})

describe.each([
  {
    name: 'workers',
    availabilityOf: workersAvailability,
    availableOf: workersAvailable,
    useAvailability: useWorkersAvailability,
  },
  {
    name: 'conversations',
    availabilityOf: conversationsAvailability,
    availableOf: conversationsAvailable,
    useAvailability: useConversationsAvailability,
  },
])('$name capability reader', ({ name, availabilityOf, availableOf, useAvailability }) => {
  function mount(health?: unknown) {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
    const client = createQueryClient()
    if (health !== undefined) client.setQueryData(queryKeys.health, health)
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const hook = renderHook(() => useAvailability(), { wrapper })
    return { client, hook }
  }

  it('distinguishes unknown, available and absent from a payload', () => {
    expect(availabilityOf(undefined)).toBe('unknown')
    expect(availabilityOf(null)).toBe('unknown')
    expect(availabilityOf({ capabilities: { [name]: true } })).toBe('available')
    expect(availabilityOf({ capabilities: { [name]: false } })).toBe('absent')
    expect(availabilityOf({ capabilities: {} })).toBe('absent')
    expect(availabilityOf({})).toBe('absent')

    if (availableOf) {
      expect(availableOf({ capabilities: { [name]: true } })).toBe(true)
      expect(availableOf({ capabilities: { [name]: false } })).toBe(false)
      expect(availableOf({ capabilities: {} })).toBe(false)
      expect(availableOf({})).toBe(false)
      expect(availableOf(undefined)).toBe(false)
      expect(availableOf(null)).toBe(false)
    }
  })

  it('is unknown until health has answered and follows later payloads', async () => {
    const { client, hook } = mount()
    expect(hook.result.current).toBe('unknown')
    act(() => { client.setQueryData(queryKeys.health, { capabilities: {} }) })
    await waitFor(() => expect(hook.result.current).toBe('absent'))
    act(() => { client.setQueryData(queryKeys.health, { capabilities: { [name]: true } }) })
    await waitFor(() => expect(hook.result.current).toBe('available'))
  })

  it('keeps the last known answer while the health payload is gone', () => {
    const { client, hook } = mount({ capabilities: { [name]: true } })
    expect(hook.result.current).toBe('available')
    act(() => { client.removeQueries({ queryKey: queryKeys.health }) })
    hook.rerender()
    expect(client.getQueryData(queryKeys.health)).toBeUndefined()
    expect(hook.result.current).toBe('available')
  })
})
