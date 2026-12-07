import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/queries'
import { SidebarOriginProvider, useSidebarOrigin } from '@/components/sidebar-origin-filter'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear() })

/** Two sidebar consumers in two subtrees — project groups share one filter. */
function Consumer({ name }: { name: string }) {
  const [origin, setOrigin, automations] = useSidebarOrigin()
  return (
    <button type="button" data-automations={automations} onClick={() => setOrigin(origin === 'all' ? 'automations' : 'all')}>
      {name}:{origin}
    </button>
  )
}

function withHealth(automations: boolean | undefined) {
  // Health that is not cached never answers: the query stays pending.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
  const client = createQueryClient()
  if (automations !== undefined) client.setQueryData(queryKeys.health, { capabilities: { automations } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { client, wrapper }
}

describe('SidebarOriginProvider', () => {
  it('starts on All', () => {
    const { wrapper } = withHealth(true)
    render(
      <SidebarOriginProvider>
        <Consumer name="a" />
      </SidebarOriginProvider>,
      { wrapper },
    )
    expect((screen.getByRole('button'))?.textContent).toContain('a:all')
  })

  it('keeps every sidebar consumer on the same origin', async () => {
    const { wrapper } = withHealth(true)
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
    const { wrapper } = withHealth(true)
    const first = render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    fireEvent.click(screen.getByRole('button', { name: 'sidebar:all' }))
    expect(localStorage.getItem('cez-sidebar-origin')).toBe('automations')
    first.unmount()

    render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    expect(screen.getByRole('button', { name: 'sidebar:automations' })).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'sidebar:automations' }))
    expect(localStorage.getItem('cez-sidebar-origin')).toBeNull()
  })

  it('reads All while automations are off, and returns to the pick once they are on (hearsay-tools/squawk#1401)', async () => {
    const { client, wrapper } = withHealth(true)
    render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    fireEvent.click(screen.getByRole('button', { name: 'sidebar:all' }))
    expect(screen.getByRole('button', { name: 'sidebar:automations' }).dataset.automations).toBe('true')

    act(() => { client.setQueryData(queryKeys.health, { capabilities: { automations: false } }) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'sidebar:all' }).dataset.automations).toBe('false'))

    act(() => { client.setQueryData(queryKeys.health, { capabilities: { automations: true } }) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'sidebar:automations' })).not.toBeNull())
  })

  it('reads All, with automations unavailable, until health has answered', () => {
    localStorage.setItem('cez-sidebar-origin', 'direct')
    const { wrapper } = withHealth(undefined)
    render(<SidebarOriginProvider><Consumer name="sidebar" /></SidebarOriginProvider>, { wrapper })
    expect(screen.getByRole('button', { name: 'sidebar:all' }).dataset.automations).toBe('false')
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
