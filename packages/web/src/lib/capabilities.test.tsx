import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/queries'
import {
  automationsAvailable,
  conversationsAvailability,
  conversationsAvailable,
  reportsAvailability,
  reportsAvailable,
  useAutomationsAvailability,
  useAutomationsAvailable,
  useCapabilityAvailability,
  useConversationsAvailability,
  useReportsAvailability,
  useWebhooksAvailability,
  useWorkersAvailability,
  webhooksAvailability,
  webhooksAvailable,
  workersAvailability,
  workersAvailable,
} from '@/lib/capabilities'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('automationsAvailable', () => {
  it('is true only when the payload says automations: true', () => {
    expect(automationsAvailable({ capabilities: { automations: true } })).toBe(true)
    expect(automationsAvailable({ capabilities: { automations: false } })).toBe(false)
    expect(automationsAvailable({ capabilities: {} })).toBe(false)
    expect(automationsAvailable({})).toBe(false)
    expect(automationsAvailable(undefined)).toBe(false)
    expect(automationsAvailable(null)).toBe(false)
  })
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

describe('useAutomationsAvailability', () => {
  function mount(health?: unknown) {
    // Health that is not cached never answers: the query stays pending.
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
    const client = createQueryClient()
    if (health !== undefined) client.setQueryData(queryKeys.health, health)
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const hook = renderHook(() => ({ availability: useAutomationsAvailability(), available: useAutomationsAvailable() }), { wrapper })
    return { client, hook }
  }

  it('is unknown, and so unavailable, until health has answered', () => {
    const { hook } = mount()
    expect(hook.result.current).toEqual({ availability: 'unknown', available: false })
  })

  it('follows the payload once it has answered, distinguishing disabled and absent', async () => {
    const { client, hook } = mount({ capabilities: { automations: false } })
    expect(hook.result.current).toEqual({ availability: 'disabled', available: false })
    act(() => { client.setQueryData(queryKeys.health, { capabilities: {} }) })
    await waitFor(() => expect(hook.result.current).toEqual({ availability: 'absent', available: false }))
    act(() => { client.setQueryData(queryKeys.health, { capabilities: { automations: true } }) })
    await waitFor(() => expect(hook.result.current).toEqual({ availability: 'available', available: true }))
  })

  it('keeps the last known answer while the health payload is gone', () => {
    const { client, hook } = mount({ capabilities: { automations: true } })
    act(() => { client.removeQueries({ queryKey: queryKeys.health }) })
    hook.rerender()
    expect(client.getQueryData(queryKeys.health)).toBeUndefined()
    expect(hook.result.current).toEqual({ availability: 'available', available: true })
  })
})

describe.each([
  {
    name: 'reports',
    availabilityOf: reportsAvailability,
    availableOf: reportsAvailable,
    useAvailability: useReportsAvailability,
  },
  {
    name: 'webhooks',
    availabilityOf: webhooksAvailability,
    availableOf: webhooksAvailable,
    useAvailability: useWebhooksAvailability,
  },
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

    expect(availableOf({ capabilities: { [name]: true } })).toBe(true)
    expect(availableOf({ capabilities: { [name]: false } })).toBe(false)
    expect(availableOf({ capabilities: {} })).toBe(false)
    expect(availableOf({})).toBe(false)
    expect(availableOf(undefined)).toBe(false)
    expect(availableOf(null)).toBe(false)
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
