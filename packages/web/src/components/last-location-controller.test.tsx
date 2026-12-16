import { bundledNavigation } from '@/test/navigation.testkit'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import type { ProjectsResponse, WorkspaceLastLocation } from '@open-mercato/cezar-api-client'
import { LAST_LOCATION_STORAGE_KEY, PROJECT_LOCATIONS_STORAGE_KEY } from '@/lib/last-location'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import { matchProjectRoute } from '@/routes'
import { LastLocationController } from './last-location-controller'

const REGISTRY: ProjectsResponse = {
  bootProject: 'boot',
  projectsDir: '/work',
  projects: [
    {
      id: 'boot',
      name: 'Boot',
      root: '/work/boot',
      addedAt: '2026-07-29T10:00:00.000Z',
      lastOpenedAt: '2026-07-29T10:00:00.000Z',
      source: 'local',
      status: 'ok',
    },
    {
      id: 'other',
      name: 'Other',
      root: '/work/other',
      addedAt: '2026-07-29T10:00:00.000Z',
      lastOpenedAt: '2026-07-29T10:00:00.000Z',
      source: 'local',
      status: 'not-git',
    },
    {
      id: 'gone',
      name: 'Gone',
      root: '/work/gone',
      addedAt: '2026-07-29T10:00:00.000Z',
      lastOpenedAt: '2026-07-29T10:00:00.000Z',
      source: 'local',
      status: 'missing',
    },
  ],
}

let clients: QueryClient[] = []

function NavigationControls() {
  const navigate = useNavigate()
  return (
    <>
      <button onClick={() => navigate('/p/boot/tasks/middle')}>Middle</button>
      <button onClick={() => navigate('/p/other/tasks/final?tab=events#tool-3')}>Final</button>
    </>
  )
}

/** `activity` seeds a health payload with that Activity capability; omitted, health stays pending. */
function mount(entry: string, { activity }: { activity?: boolean } = {}) {
  const client = createQueryClient()
  clients.push(client)
  client.setQueryData(workspaceQueryKeys.projects, REGISTRY)
  if (activity !== undefined) client.setQueryData(queryKeys.health, { bootProject: 'boot', capabilities: { activity } })
  const matcher = vi.fn(matchProjectRoute)
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <ProjectRouteMatcherContext.Provider value={matcher}>
          <LastLocationController />
        </ProjectRouteMatcherContext.Provider>
        <NavigationControls />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { client, matcher, ...rendered }
}

function stored(): unknown {
  const raw = localStorage.getItem(LAST_LOCATION_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

function projectMemories(): unknown {
  const raw = localStorage.getItem(PROJECT_LOCATIONS_STORAGE_KEY)
  return raw === null ? null : JSON.parse(raw)
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
})

afterEach(() => {
  cleanup()
  for (const client of clients) client.clear()
  clients = []
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('LastLocationController', () => {
  it('remembers a valid scoped URL exactly, in this browser', () => {
    mount('/p/boot/tasks/run-1/changes?file=src%2Findex.ts#L12')

    expect(stored()).toEqual({
      projectId: 'boot',
      pathname: '/p/boot/tasks/run-1/changes',
      search: '?file=src%2Findex.ts',
      hash: '#L12',
    })
  })

  it('keeps the settled final location after rapid navigation', () => {
    mount('/p/boot/')

    fireEvent.click(screen.getByRole('button', { name: 'Middle' }))
    fireEvent.click(screen.getByRole('button', { name: 'Final' }))

    expect(stored()).toEqual({
      projectId: 'other',
      pathname: '/p/other/tasks/final',
      search: '?tab=events',
      hash: '#tool-3',
    })
  })

  it('does not rewrite an unchanged remembered location', () => {
    const lastLocation: WorkspaceLastLocation = {
      projectId: 'boot',
      pathname: '/p/boot/tasks/run-1',
    }
    localStorage.setItem(LAST_LOCATION_STORAGE_KEY, JSON.stringify(lastLocation))
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({ boot: lastLocation }))
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    mount('/p/boot/tasks/run-1')

    expect(setItem).not.toHaveBeenCalled()
    expect(stored()).toEqual(lastLocation)
  })

  it.each([
    ['an unscoped route', '/tasks/run-1'],
    ['global settings', '/settings/global/appearance'],
    ['an unknown project', '/p/unknown/tasks/run-1'],
    ['a missing project', '/p/gone/tasks/run-1'],
  ])('does not overwrite the remembered location from %s', (_case, entry) => {
    const kept: WorkspaceLastLocation = { projectId: 'boot', pathname: '/p/boot/git' }
    localStorage.setItem(LAST_LOCATION_STORAGE_KEY, JSON.stringify(kept))

    mount(entry)

    expect(stored()).toEqual(kept)
  })

  it('keeps an independent last page per project, surviving a remount', () => {
    mount('/p/boot/git')
    fireEvent.click(screen.getByRole('button', { name: 'Final' }))
    cleanup()
    mount('/settings/global/appearance')

    expect(projectMemories()).toEqual({
      boot: { projectId: 'boot', pathname: '/p/boot/git' },
      other: { projectId: 'other', pathname: '/p/other/tasks/final', search: '?tab=events', hash: '#tool-3' },
    })
    // The bare-root key still holds only the latest page.
    expect(stored()).toMatchObject({ projectId: 'other' })
  })

  it.each([
    ['global settings', '/settings/global/appearance'],
    ['an unscoped route', '/tasks/run-1'],
    ['a missing project', '/p/gone/tasks/run-1'],
  ])('does not let %s touch any project memory', (_case, entry) => {
    const kept = { boot: { projectId: 'boot', pathname: '/p/boot/git' } }
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify(kept))

    mount(entry)

    expect(projectMemories()).toEqual(kept)
  })

  it('replaces a corrupted stored value with the current location', () => {
    localStorage.setItem(LAST_LOCATION_STORAGE_KEY, 'not json')

    mount('/p/boot/tasks/run-1')

    expect(stored()).toEqual({ projectId: 'boot', pathname: '/p/boot/tasks/run-1' })
  })

  it('does not write before the registry can validate the project', () => {
    const client = createQueryClient()
    clients.push(client)
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/p/boot/tasks/run-1']}>
          <ProjectRouteMatcherContext.Provider value={matchProjectRoute}>
            <LastLocationController />
          </ProjectRouteMatcherContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>,
    )

    expect(stored()).toBeNull()
  })

  // hearsay-tools/squawk#5313: an Activity page renders Not Found without the Activity feature, so
  // it must not become where the next bare-root launch or project switch lands.
  it.each(['/p/other/activity', '/p/other/activity/', '/p/other/Activity?x=1#h'])(
    'keeps the remembered pages when %s is visited without the Activity feature',
    (entry) => {
      const kept: WorkspaceLastLocation = { projectId: 'other', pathname: '/p/other/git' }
      localStorage.setItem(LAST_LOCATION_STORAGE_KEY, JSON.stringify(kept))
      localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({ other: kept }))

      mount(entry, { activity: false })

      expect(stored()).toEqual(kept)
      expect(projectMemories()).toEqual({ other: kept })
    },
  )

  it('does not replace a saved plugin page with the fallback home while health is unknown', () => {
    const kept = { projectId: 'other', pathname: '/p/other/automations/demo/log', search: '?x=1' }
    localStorage.setItem(LAST_LOCATION_STORAGE_KEY, JSON.stringify(kept))
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({ other: kept }))
    mount('/p/other/')
    expect(stored()).toEqual(kept)
    expect(projectMemories()).toEqual({ other: kept })
  })

  it('files an Activity page only once health says Activity is available', async () => {
    const { client } = mount('/p/other/activity?x=1#h')
    expect(stored()).toBeNull()
    expect(projectMemories()).toBeNull()

    act(() => client.setQueryData(queryKeys.health, { bootProject: 'boot', navigation: bundledNavigation(), capabilities: { activity: true } }))

    const page = { projectId: 'other', pathname: '/p/other/activity', search: '?x=1', hash: '#h' }
    await waitFor(() => expect(stored()).toEqual(page))
    expect(projectMemories()).toEqual({ other: page })
  })

  it('needs the router matcher', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() =>
      render(
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter initialEntries={['/p/boot/']}>
            <LastLocationController />
          </MemoryRouter>
        </QueryClientProvider>,
      ),
    ).toThrow('LastLocationController needs a ProjectRouteMatcherContext provider')
  })
})

it('files a nested screen only after this host confirms its route, even with no visible link', async () => {
  const { client, matcher } = mount('/p/other/notes/42?tab=open')
  expect(stored()).toBeNull()
  act(() => client.setQueryData(queryKeys.health, { cockpitScreens: [] }))
  await waitFor(() => expect(matcher).toHaveBeenCalledWith('/p/other/notes/42', []))
  expect(stored()).toBeNull()
  const notes = { id: 'notes', scope: 'project', route: '/notes', title: 'Notes', entryUrl: '/api/v1/cockpit/screens/notes/entry.mjs' }
  act(() => client.setQueryData(queryKeys.health, { cockpitScreens: [notes] }))
  await waitFor(() => expect(stored()).toEqual({ projectId: 'other', pathname: '/p/other/notes/42', search: '?tab=open' }))
})
