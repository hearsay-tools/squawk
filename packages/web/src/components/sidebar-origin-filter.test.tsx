import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CockpitTaskFilterItem } from '@open-mercato/cezar-api-client'

import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/queries'
import { SidebarOriginProvider, useSidebarOrigin } from '@/components/sidebar-origin-filter'
import { initHostContext } from '@/lib/host-context'
import { hostStorageKey } from '@/lib/host-storage'

const AUTO_FILTERS: CockpitTaskFilterItem[] = [{ id: 'automations', label: 'Automations', order: 10 }]
const NIGHTLY_FILTERS: CockpitTaskFilterItem[] = [{ id: 'nightly', label: 'Nightly', order: 5 }]

afterEach(() => { cleanup(); initHostContext({ pathname: '/' }); vi.unstubAllGlobals(); localStorage.clear() })

/** Two sidebar consumers in two subtrees — project groups share one filter. */
function Consumer({ name, toggleTo = 'automations' }: { name: string; toggleTo?: string }) {
  const [origin, setOrigin, taskFilters] = useSidebarOrigin()
  return (
    <button type="button" data-filter-count={taskFilters.length} onClick={() => setOrigin(origin === 'all' ? toggleTo : 'all')}>
      {name}:{origin}
    </button>
  )
}

function withHealth(taskFilters: CockpitTaskFilterItem[] | undefined) {
  // Health that is not cached never answers: the query stays pending.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
  const client = createQueryClient()
  if (taskFilters !== undefined) client.setQueryData(queryKeys.health, { cockpitTaskFilters: taskFilters })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { client, wrapper }
}

describe('SidebarOriginProvider', () => {
  it('starts on All', () => {
    const { wrapper } = withHealth(AUTO_FILTERS)
    render(
      <SidebarOriginProvider>
        <Consumer name="a" />
      </SidebarOriginProvider>,
      { wrapper },
    )
    expect((screen.getByRole('button'))?.textContent).toContain('a:all')
  })

  it('keeps every sidebar consumer on the same origin', async () => {
    const { wrapper } = withHealth(AUTO_FILTERS)
    render(
      <SidebarOriginProvider>
        <div>
          <Consumer name="sidebar" />
        </div>
        <div>
          <Consumer name="tree" />
        </div>
      </SidebarOriginProvider>,
      { wrapper },
    )

    fireEvent.click(screen.getByRole('button', { name: 'sidebar:all' }))
    expect(screen.getByRole('button', { name: 'sidebar:automations' })).not.toBeNull()
    expect(screen.getByRole('button', { name: 'tree:automations' })).not.toBeNull()

    // …and back, from the other one.
    fireEvent.click(screen.getByRole('button', { name: 'tree:automations' }))
    expect(screen.getByRole('button', { name: 'sidebar:all' })).not.toBeNull()
  })

  it('stores the pick, and starts on it after a reload', () => {
    const { wrapper } = withHealth(AUTO_FILTERS)
    const first = render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    fireEvent.click(screen.getByRole('button', { name: 'sidebar:all' }))
    expect(localStorage.getItem('cez-sidebar-origin')).toBe('automations')
    first.unmount()

    render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    expect(screen.getByRole('button', { name: 'sidebar:automations' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'sidebar:automations' }))
    expect(localStorage.getItem('cez-sidebar-origin')).toBeNull()
  })

  it('coerces to All when plugin filters are empty and restores the pick once registered again', async () => {
    const { client, wrapper } = withHealth(AUTO_FILTERS)
    render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    fireEvent.click(screen.getByRole('button', { name: 'sidebar:all' }))
    expect(screen.getByRole('button', { name: 'sidebar:automations' }).dataset.filterCount).toBe('1')

    act(() => { client.setQueryData(queryKeys.health, { cockpitTaskFilters: [] }) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'sidebar:all' }).dataset.filterCount).toBe('0'))
    expect(localStorage.getItem('cez-sidebar-origin')).toBe('automations')

    act(() => { client.setQueryData(queryKeys.health, { cockpitTaskFilters: AUTO_FILTERS }) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'sidebar:automations' })).not.toBeNull())
  })

  it('waits while health is unknown without overwriting saved storage', () => {
    localStorage.setItem('cez-sidebar-origin', 'nightly')
    const { wrapper } = withHealth(undefined)
    render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    expect(screen.getByRole('button', { name: 'sidebar:all' }).dataset.filterCount).toBe('0')
    expect(localStorage.getItem('cez-sidebar-origin')).toBe('nightly')
  })

  it('switches hosts using destination saved cez-sidebar-origin validated against destination health', async () => {
    localStorage.setItem('cez-sidebar-origin', 'automations')
    initHostContext({ pathname: '/h/lab-b/' })
    localStorage.setItem(hostStorageKey('cez-sidebar-origin'), 'nightly')
    initHostContext({ pathname: '/' })

    const { client, wrapper } = withHealth(AUTO_FILTERS)
    const { rerender } = render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    expect(screen.getByRole('button', { name: 'sidebar:automations' })).not.toBeNull()

    // Switch to lab-b: destination health not yet settled -> reads all, never source host's filters.
    initHostContext({ pathname: '/h/lab-b/' })
    act(() => { client.removeQueries({ queryKey: queryKeys.health }) })
    rerender(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>)
    expect(screen.getByRole('button', { name: 'sidebar:all' }).dataset.filterCount).toBe('0')
    expect(localStorage.getItem(hostStorageKey('cez-sidebar-origin'))).toBe('nightly')

    // Destination health settles with nightly -> restores lab-b's saved nightly filter.
    act(() => { client.setQueryData(queryKeys.health, { cockpitTaskFilters: NIGHTLY_FILTERS }) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'sidebar:nightly' })).not.toBeNull())

    // Destination health lacks nightly -> coerces to all without reading source host's list.
    act(() => { client.setQueryData(queryKeys.health, { cockpitTaskFilters: AUTO_FILTERS }) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'sidebar:all' })).not.toBeNull())
  })

  it('throws outside a provider rather than handing out a private filter', () => {
    // React logs the thrown render error; the assertion is the throw itself.
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => render(<Consumer name="orphan" />)).toThrow(/must be used inside a <SidebarOriginProvider>/)
    } finally {
      error.mockRestore()
    }
  })
})
