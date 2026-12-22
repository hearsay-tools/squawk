// real-clock: fixed timestamps, no assertions about wall-clock age.
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { applyRunSummary } from '@/api/events'
import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/query-keys'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { ReferenceStatusRegistry } from '@/components/reference-status'
import { jsonResponse } from '@/test/fetch-routes'
import { summaryOf } from '@/test/run-summary-fixture'
import { ProjectFinishedRoute } from './tasks-overview'
import { WorkspaceFinishedRoute } from './global-tasks'
import {
  makeHealthResponse,
  makeHostProjectsEntry,
  makeHostRunEntry,
  makeHostsProjectsResponse,
  makeProject,
  makeProjectsResponse,
} from '@/test/multi-host.testkit'

const fetchMock = vi.fn<typeof fetch>()

const RUNNING = summaryOf({ id: 'r-live', title: 'Still running task', status: RUN_STATUS.running, workflow: 'quick-task', task: 'live', createdAt: '2026-12-17T10:00:00.000Z', tokensUsed: 0, archived: false, steps: [] } as never)
const DONE = summaryOf({ id: 'r-done', title: 'Shipped checkout fix', status: RUN_STATUS.done, workflow: 'quick-task', task: 'done', createdAt: '2026-12-17T09:00:00.000Z', tokensUsed: 0, archived: false, steps: [] } as never)
const FAILED = summaryOf({ id: 'r-fail', title: 'Broken migration run', status: RUN_STATUS.failed, workflow: 'quick-task', task: 'fail', createdAt: '2026-12-17T08:00:00.000Z', tokensUsed: 0, archived: false, steps: [] } as never)
const ARCHIVED = summaryOf({ id: 'r-arch', title: 'Older archived release', status: RUN_STATUS.done, workflow: 'quick-task', task: 'arch', createdAt: '2026-12-16T08:00:00.000Z', tokensUsed: 0, archived: true, steps: [] } as never)

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ProjectFinishedRoute (/p/:projectId/finished)', () => {
  it('shows Finished and Archived sub-tabs, excludes in-flight tasks, and switches to Archived', async () => {
    let done = DONE
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/p/acme/run-summaries') return jsonResponse([RUNNING, done, FAILED, ARCHIVED])
      if (url.pathname === '/api/v1/p/acme/runs/r-done/archive' && init?.method === 'POST') {
        done = { ...DONE, archived: true }
        return jsonResponse(done)
      }
      if (url.pathname === '/api/v1/health') return jsonResponse({ ...makeHealthResponse('acme'), capabilities: {} })
      if (url.pathname === '/api/v1/projects') return jsonResponse({ projects: [{ id: 'acme', name: 'Acme', root: '/work/acme', addedAt: '', lastOpenedAt: '', source: 'local', status: 'ok' }], bootProject: 'acme', projectsDir: '/work' })
      if (url.pathname === '/api/v1/runners') return jsonResponse({ runners: [] })
      if (url.pathname === '/api/v1/workspace/ui-state') return jsonResponse({})
      return jsonResponse({ runs: [], nextCursor: null })
    })

    render(
      <QueryClientProvider client={createQueryClient()}>
        <ReferenceStatusRegistry>
          <MemoryRouter initialEntries={['/p/acme/finished']}>
            <SidebarOriginProvider>
              <Routes>
                <Route
                  path="/p/:projectId/finished"
                  element={
                    <ProjectScopeProvider projectId="acme">
                      <ProjectFinishedRoute />
                    </ProjectScopeProvider>
                  }
                />
              </Routes>
            </SidebarOriginProvider>
          </MemoryRouter>
        </ReferenceStatusRegistry>
      </QueryClientProvider>,
    )

    expect(await screen.findByRole('heading', { level: 1, name: 'Finished' })).toBeTruthy()
    expect(await screen.findByText('Shipped checkout fix')).toBeTruthy()
    expect(screen.getByText('Broken migration run')).toBeTruthy()
    expect(screen.queryByText('Still running task')).toBeNull()
    expect(screen.queryByText('Older archived release')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Archive Shipped checkout fix' }))
    await waitFor(() => expect(screen.queryByText('Shipped checkout fix')).toBeNull())
    const tabs = document.querySelector('[data-slot="tasks-view-tabs"]') as HTMLElement
    expect(within(tabs).getByRole('button', { name: /Finished/ }).getAttribute('aria-pressed')).toBe('true')
    const archivedTab = within(tabs).getByRole('button', { name: /Archived/ })
    fireEvent.click(archivedTab)
    expect(await screen.findByText('Older archived release')).toBeTruthy()
    expect(await screen.findByText('Shipped checkout fix')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Archive Shipped checkout fix' })).toBeNull()
  })
})

describe('the report headline on Finished rows', () => {
  it('follows the run summary without a reload or a request per row', async () => {
    let done = DONE
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/p/acme/run-summaries') return jsonResponse([done, FAILED])
      if (url.pathname === '/api/v1/health') return jsonResponse({ ...makeHealthResponse('acme'), capabilities: {} })
      if (url.pathname === '/api/v1/projects') return jsonResponse({ projects: [], bootProject: 'acme', projectsDir: '/work' })
      if (url.pathname === '/api/v1/runners') return jsonResponse({ runners: [] })
      if (url.pathname === '/api/v1/workspace/ui-state') return jsonResponse({})
      return jsonResponse({ runs: [], nextCursor: null })
    })
    const client = createQueryClient()
    render(
      <QueryClientProvider client={client}>
        <ReferenceStatusRegistry>
          <MemoryRouter initialEntries={['/p/acme/finished']}>
            <SidebarOriginProvider>
              <ProjectScopeProvider projectId="acme"><ProjectFinishedRoute /></ProjectScopeProvider>
            </SidebarOriginProvider>
          </MemoryRouter>
        </ReferenceStatusRegistry>
      </QueryClientProvider>,
    )
    expect(await screen.findByText('Shipped checkout fix')).toBeTruthy()
    const headlines = () => [...document.querySelectorAll('[data-slot="task-report-headline"]')].map((line) => line.textContent)
    expect(headlines()).toEqual([])

    // The summary frame of the workspace stream lands in this cache entry.
    for (const headline of ['Checkout works again', 'Checkout works; the release is out']) {
      done = { ...DONE, reportHeadline: headline }
      act(() => { client.setQueryData<RunSummary[]>(queryKeys.runs.list('acme'), (rows) => applyRunSummary(rows, done)) })
      await waitFor(() => expect(headlines()).toEqual([headline]))
    }
    const row = document.querySelector('[data-slot="task-report-headline"]')!.closest('[data-run-id]')
    expect(row?.getAttribute('data-run-id')).toBe('r-done')
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/runs/r-'))).toEqual([])
  })
})

describe('WorkspaceFinishedRoute (/finished)', () => {
  it('shows Finished and Archived sub-tabs across projects, excludes running tasks, and preserves unread project notices', async () => {
    let done = DONE
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/p/acme/runs/r-done/archive' && init?.method === 'POST') {
        done = { ...DONE, archived: true }
        return jsonResponse(done)
      }
      if (url.pathname === '/api/v1/health') return jsonResponse({ ...makeHealthResponse('acme'), capabilities: {} })
      if (url.pathname === '/api/v1/projects') {
        return jsonResponse({
          projects: [
            { id: 'acme', name: 'Acme', root: '/work/acme', addedAt: '', lastOpenedAt: '', source: 'local', status: 'ok' },
            { id: 'broken', name: 'Broken Repo', root: '/work/broken', addedAt: '', lastOpenedAt: '', source: 'local', status: 'ok' },
          ],
          bootProject: 'acme',
          projectsDir: '/work',
        })
      }
      if (url.pathname === '/api/v1/workspace/runs-index') {
        return jsonResponse({
          runs: [
            { ...RUNNING, projectId: 'acme' },
            { ...done, projectId: 'acme' },
            { ...ARCHIVED, projectId: 'acme' },
          ],
          referenceStatuses: {},
          perProjectLimit: 200,
          truncated: [],
          unread: ['broken'],
          generation: 'g1',
          eventSeq: 1,
        })
      }
      if (url.pathname === '/api/v1/runners') return jsonResponse({ runners: [] })
      if (url.pathname === '/api/v1/workspace/ui-state') return jsonResponse({})
      return jsonResponse({ runs: [], truncated: [] })
    })

    render(
      <QueryClientProvider client={createQueryClient()}>
        <ReferenceStatusRegistry>
          <MemoryRouter initialEntries={['/finished']}>
            <SidebarOriginProvider>
              <Routes>
                <Route path="/finished" element={<WorkspaceFinishedRoute />} />
              </Routes>
            </SidebarOriginProvider>
          </MemoryRouter>
        </ReferenceStatusRegistry>
      </QueryClientProvider>,
    )

    expect(await screen.findByRole('heading', { level: 1, name: 'Finished' })).toBeTruthy()
    expect(await screen.findByText('Shipped checkout fix')).toBeTruthy()
    expect(screen.queryByText('Still running task')).toBeNull()
    expect(document.querySelector('[data-slot="workspace-unread-notice"]')?.textContent).toContain('Broken Repo')

    fireEvent.click(screen.getByRole('button', { name: 'Archive Shipped checkout fix' }))
    await waitFor(() => expect(screen.queryByText('Shipped checkout fix')).toBeNull())
    const tabs = document.querySelector('[data-slot="tasks-view-tabs"]') as HTMLElement
    expect(within(tabs).getByRole('button', { name: /Finished/ }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(within(tabs).getByRole('button', { name: /Archived/ }))
    await waitFor(() => expect(screen.getByText('Older archived release')).toBeTruthy())
    expect(await screen.findByText('Shipped checkout fix')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Archive Shipped checkout fix' })).toBeNull()
  })

  it('filters remote host search hits to finished runs on /finished when the host index is unavailable (B3)', async () => {
    const localProj = makeProject('alpha', 'Alpha')
    const remoteProj = makeProject('remote-p', 'Remote')
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://cockpit.test')
      if (url.pathname === '/api/v1/projects') {
        return jsonResponse(makeProjectsResponse([localProj]))
      }
      if (url.pathname === '/api/v1/workspace/runs-index') {
        return jsonResponse({ runs: [], perProjectLimit: 200, truncated: [], unread: [], referenceStatuses: {}, generation: 'g1', eventSeq: 1 })
      }
      if (url.pathname === '/api/v1/hosts/projects') {
        return jsonResponse(
          makeHostsProjectsResponse({
            localProjects: [localProj],
            hosts: [makeHostProjectsEntry('h1', 'connected', [remoteProj], 'build-box')],
          }),
        )
      }
      if (url.pathname === '/api/v1/hosts/runs-index') {
        return jsonResponse({ error: 'index unavailable' }, 503)
      }
      if (url.pathname === '/api/v1/hosts/runs-search') {
        return jsonResponse({
          runs: [
            makeHostRunEntry('h1', 'remote-p', 'r-remote-done', { title: 'Remote finished deploy', status: RUN_STATUS.done, archived: false }),
            makeHostRunEntry('h1', 'remote-p', 'r-remote-run', { title: 'Remote running deploy', status: RUN_STATUS.running, archived: false }),
          ],
          unanswered: [],
          truncated: [],
        })
      }
      if (url.pathname === '/api/v1/runners') return jsonResponse({ runners: [] })
      if (url.pathname === '/api/v1/workspace/ui-state') return jsonResponse({})
      return jsonResponse(makeHealthResponse('alpha'))
    })

    render(
      <QueryClientProvider client={createQueryClient()}>
        <ReferenceStatusRegistry>
          <MemoryRouter initialEntries={['/finished?q=deploy']}>
            <SidebarOriginProvider>
              <Routes>
                <Route path="/finished" element={<WorkspaceFinishedRoute />} />
              </Routes>
            </SidebarOriginProvider>
          </MemoryRouter>
        </ReferenceStatusRegistry>
      </QueryClientProvider>,
    )

    expect(await screen.findByText('Remote finished deploy')).toBeTruthy()
    expect(screen.queryByText('Remote running deploy')).toBeNull()
  })
})
