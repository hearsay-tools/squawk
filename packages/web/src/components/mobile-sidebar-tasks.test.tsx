import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { runAddress } from '@/api/run-address'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { AppShell } from '@/components/app-shell'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { TaskQuickListContainer } from '@/components/task-quick-list'
import { ThemeProvider } from '@/components/theme-provider'
import { resetToasts, Toaster } from '@/components/ui/toaster'
import { resetSwipeStore } from '@/components/use-swipe-to-archive'

const api = vi.hoisted(() => ({ archiveRun: vi.fn(), pinRun: vi.fn() }))
vi.mock('@/api/client', async (original) => ({ ...(await original<typeof import('@/api/client')>()), ...api }))

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
  api.archiveRun.mockResolvedValue({})
  api.pinRun.mockResolvedValue({})
})
afterEach(() => { cleanup(); resetToasts(); resetSwipeStore(); localStorage.clear(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function Location() { return <output data-testid="location">{useLocation().pathname}</output> }

function openDrawer(route: string) {
  const createdAt = '2026-07-01T00:00:00Z'
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(queryKeys.health, { bootProject: 'boot', capabilities: {} })
  client.setQueryData(workspaceQueryKeys.projects, { bootProject: 'boot', projects: [] })
  client.setQueryData(queryKeys.runs.list('boot'), [
    { id: 'finished', title: 'Finished task', task: 't', workflow: 'w', status: RUN_STATUS.done, pinned: true, createdAt, tokensUsed: 0, archived: false, steps: [] },
    { id: 'unpinned-finished', title: 'Unpinned finished task', task: 't', workflow: 'w', status: RUN_STATUS.done, createdAt, tokensUsed: 0, archived: false, steps: [] },
  ])
  render(<QueryClientProvider client={client}><ThemeProvider><MemoryRouter initialEntries={[route]}><SidebarOriginProvider>
    <AppShell sidebarProjectId="boot" taskQuickList={<TaskQuickListContainer projectId="boot" />}><Location /></AppShell>
    <Toaster />
  </SidebarOriginProvider></MemoryRouter></ThemeProvider></QueryClientProvider>)
  fireEvent.click(screen.getByRole('button', { name: /^Open projects/ }))
  return screen.getByRole('dialog', { name: 'Navigation' })
}

describe('mobile sidebar tasks (#811)', () => {
  it('omits the obsolete header All link and Archive all button, and folds pinned Finished rows in the drawer', () => {
    const drawer = openDrawer('/finished')
    const quickList = within(drawer.querySelector('[data-slot="quick-list"]') as HTMLElement)
    expect(quickList.queryByRole('link', { name: 'All' })).toBeNull()
    expect(quickList.queryByRole('button', { name: 'Archive all' })).toBeNull()
    expect(drawer.querySelector('[data-run-id="finished"]')).not.toBeNull()
    expect(drawer.querySelector('[data-run-id="unpinned-finished"]')).toBeNull()
    const toggle = quickList.getByRole('button', { name: /Finished 1/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(drawer.querySelector('[data-run-id="finished"]')).toBeNull()
    expect(screen.getByTestId('location').textContent).toBe('/finished')
  })

  it('releases the modal focus trap so swipe Undo on a pinned Finished row is exposed and keyboard reachable', async () => {
    const drawer = openDrawer('/finished')
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 47 } as DOMRect)
    const row = drawer.querySelector('[data-run-id="finished"]')!
    fireEvent.pointerDown(row, { pointerId: 1, clientX: 300, clientY: 20, button: 0 })
    fireEvent.pointerMove(row, { pointerId: 1, clientX: 280, clientY: 20 })
    fireEvent.pointerMove(row, { pointerId: 1, clientX: 40, clientY: 20 })
    fireEvent.pointerUp(row, { pointerId: 1, clientX: 40, clientY: 20 })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const undo = screen.getByRole('button', { name: 'Undo' })
    expect(undo.closest('[aria-hidden="true"]')).toBeNull()
    act(() => undo.focus())
    expect(document.activeElement).toBe(undo)
    fireEvent.click(undo)
    await waitFor(() => expect(api.archiveRun).toHaveBeenCalledWith(runAddress('finished', { projectId: 'boot' }), false))
    await waitFor(() => expect(api.pinRun).toHaveBeenCalledWith(runAddress('finished', { projectId: 'boot' }), true))
    expect(api.archiveRun).toHaveBeenCalledWith(runAddress('finished', { projectId: 'boot' }), true)
  })
})
