import { runAddress } from '@/api/run-address'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useNavigate } from 'react-router'
import { act, waitFor } from '@testing-library/react'
import * as React from 'react'
import { useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as client from '@/api/client'
import { createQueryClient } from '@/api/query-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import type { ProjectsResponse } from '@open-mercato/cezar-api-client'
import { LastLocationController } from '@/components/last-location-controller'
import { ProjectSwitchPanel } from '@/components/project-switch/project-switch-panel'
import { useProjectSwitch } from '@/components/use-project-switch'
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import { PROJECT_LOCATIONS_STORAGE_KEY } from '@/lib/last-location'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import { automationsScreen, bundledNavigation, reportsScreen } from '@/test/navigation.testkit'
import { matchProjectRoute } from '@/routes'

/**
 * The real controller + the real project switch + the real resolver, in one router: the seams the unit
 * tests mock. Storage is written one effect AFTER the render that shows a page, so a link built
 * from storage alone would lag the page you are standing on.
 */

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  getRun: vi.fn(),
  getCockpitScreenEntity: vi.fn(),
}))

const entry = (id: string) => ({
  id,
  name: id,
  root: `/work/${id}`,
  addedAt: '2026-07-29T10:00:00.000Z',
  lastOpenedAt: '2026-07-29T10:00:00.000Z',
  source: 'local' as const,
  status: 'ok' as const,
})
const REGISTRY: ProjectsResponse = { bootProject: 'boot', projectsDir: '/work', projects: [entry('boot'), { ...entry('other'), forge: 'github' }, entry('third')] }

const NAV = { projects: REGISTRY.projects, signals: new Map() }

function Switch() {
  const projectSwitch = useProjectSwitch()
  return (
    <ProjectSwitchPanel
      nav={NAV}
      currentProjectId="boot"
      projectTarget={projectSwitch.target}
      onSwitchProject={(id) => void projectSwitch.go(id)}
      onClose={() => {}}
    />
  )
}

function Controls() {
  const navigate = useNavigate()
  const location = useLocation()
  const [palette, setPalette] = React.useState(true)
  return (
    <>
      <button onClick={() => navigate('/p/boot/git?view=repo#top')}>go git</button>
      <button onClick={() => navigate('/p/boot/skills?q=1')}>explicit</button>
      <button onClick={() => navigate(-1)}>back</button>
      <button onClick={() => setPalette(false)}>unmount palette</button>
      {palette ? <PaletteLike /> : null}
      <output data-testid="at">{location.pathname + location.search}</output>
    </>
  )
}

/** A second control with its own hook instance, like the palette's rows. */
function PaletteLike() {
  const projectSwitch = useProjectSwitch()
  return (
    <>
      <button onClick={() => void projectSwitch.go('other')}>palette other</button>
      <button onClick={() => void projectSwitch.go('third')}>palette third</button>
    </>
  )
}

/** `activity` seeds a health payload with that Activity capability; omitted, health stays pending. */
function mount(path: string, { activity }: { activity?: boolean } = {}) {
  const client = createQueryClient()
  client.setQueryData(workspaceQueryKeys.projects, REGISTRY)
  if (activity !== undefined) client.setQueryData(queryKeys.health, { bootProject: 'boot', capabilities: { activity } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ProjectRouteMatcherContext.Provider value={matchProjectRoute}>
          <LastLocationController />
          <Switch />
          <Controls />
        </ProjectRouteMatcherContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

const link = (id: string) => document.querySelector<HTMLElement>(`[data-slot="switch-project"][data-project-id="${id}"] a`)!
const href = (id: string) => link(id).getAttribute('href')

function viewport(desktop: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: desktop && query === DESKTOP_MEDIA_QUERY, addEventListener: () => {}, removeEventListener: () => {} }))
}

beforeEach(() => {
  localStorage.clear()
  viewport(true)
  vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('switch + controller', () => {
  it('points the row of the current project at the page just navigated to, not the one before it', () => {
    mount('/p/boot/skills')
    expect(href('boot')).toBe('/p/boot/skills')

    fireEvent.click(screen.getByRole('button', { name: 'go git' }))

    expect(href('boot')).toBe('/p/boot/git?view=repo#top')
  })

  // hearsay-tools/squawk#5313: the QA path. Without the Activity feature, an Activity page an
  // explicit URL opened is Not Found, so neither the switch nor the palette may send a user back.
  it('never links or switches back to an Activity page without the Activity feature', async () => {
    localStorage.setItem(
      PROJECT_LOCATIONS_STORAGE_KEY,
      JSON.stringify({ third: { projectId: 'third', pathname: '/p/third/activity' } }),
    )
    mount('/p/other/activity', { activity: false })
    fireEvent.click(screen.getByRole('button', { name: 'go git' }))

    expect(href('other')).toBe('/p/other/needs-you')
    expect(href('third')).toBe('/p/third/needs-you')
    fireEvent.click(screen.getByRole('button', { name: 'palette third' }))
    await waitFor(() => expect(screen.getByTestId('at').textContent).toBe('/p/third/needs-you'))
  })

  it('links an inactive project to its remembered page, fresh after A-B-A', () => {
    mount('/p/other/skills')
    fireEvent.click(screen.getByRole('button', { name: 'go git' }))
    expect(href('other')).toBe('/p/other/skills')
  })

  it.each(['/p/other/tasks/%', '/p/other/tasks/%E0%A4%A'])(
    'renders an explicit URL normally when the OTHER project remembered a malformed path (%s)',
    (bad) => {
      localStorage.setItem(
        PROJECT_LOCATIONS_STORAGE_KEY,
        JSON.stringify({ other: { projectId: 'other', pathname: bad } }),
      )
      expect(() => mount('/p/boot/skills')).not.toThrow()
      expect(href('other')).toBe('/p/other/needs-you')
      expect(href('boot')).toBe('/p/boot/skills')
    },
  )
})

describe('a switch from a station', () => {
  beforeEach(() => {
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({ other: { projectId: 'other', pathname: '/p/other/skills' } }))
  })
  const all = () => document.querySelector('[data-slot="switch-all-projects"] a')?.getAttribute('href')

  it.each([
    ['/p/boot/needs-you', '/p/other/needs-you', '/p/third/needs-you', '/needs-you'],
    ['/p/boot/working?tag=x', '/p/other/working', '/p/third/working', '/working'],
    ['/p/boot/finished', '/p/other/finished', '/p/third/finished', '/finished'],
    ['/finished', '/p/other/finished', '/p/third/finished', '/finished'],
    // third has no GitHub, and All projects has no Intake.
    ['/p/boot/github', '/p/other/github', '/p/third/needs-you', '/needs-you'],
    ['/p/boot/github/issues/4', '/p/other/github', '/p/third/needs-you', '/needs-you'],
  ])('from %s opens %s, %s and %s', (from, other, third, allProjects) => {
    mount(from)
    expect([href('other'), href('third'), all()]).toEqual([other, third, allProjects])
  })

  it.each(['/p/boot/tasks/a', '/p/boot/skills', '/p/boot/new'])('from %s opens the last page of the project, and Tower of All projects', (from) => {
    mount(from)
    expect([href('other'), all()]).toEqual(['/p/other/skills', '/needs-you'])
  })

  it('keeps the station from the palette too', async () => {
    mount('/p/boot/working')
    fireEvent.click(screen.getByRole('button', { name: 'palette other' }))
    await waitFor(() => expect(screen.getByTestId('at').textContent).toBe('/p/other/working'))
  })
})

describe('switch intent', () => {
  type Deferred = { resolve: () => void; reject: (error: unknown) => void }
  const pending = new Map<string, Deferred>()
  const at = () => screen.getByTestId('at').textContent
  const remember = (id: string, pathname: string) => ({ projectId: id, pathname })

  beforeEach(() => {
    pending.clear()
    vi.mocked(client.getRun).mockImplementation(
      ({ runId: id }) =>
        new Promise((resolve, reject) => {
          pending.set(id, { resolve: () => resolve({} as never), reject })
        }),
    )
    localStorage.setItem(
      PROJECT_LOCATIONS_STORAGE_KEY,
      JSON.stringify({
        other: remember('other', '/p/other/tasks/b'),
        third: remember('third', '/p/third/tasks/c'),
      }),
    )
  })

  it.each(['switch', 'palette'])('opens the task list, not the task, on a phone via the %s', async (control) => {
    viewport(false)
    mount('/p/boot/skills')
    expect(href('other')).toBe('/p/other/needs-you')
    fireEvent.click(control === 'switch' ? link('other') : screen.getByRole('button', { name: 'palette other' }))
    await waitFor(() => expect(at()).toBe('/p/other/needs-you'))
    expect(pending.has('b')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(at()).toBe('/p/boot/skills')
  })

  it('keeps the filtered GitHub list and ordinary pages on a phone', () => {
    viewport(false)
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({
      other: { ...remember('other', '/p/other/github/prs/9/changes'), search: '?filter=open', hash: '#diff' },
      third: remember('third', '/p/third/working'),
    }))
    mount('/p/boot/skills')
    expect(href('other')).toBe('/p/other/github/prs?filter=open')
    expect(href('third')).toBe('/p/third/working')
  })

  const settle = (id: string) => act(async () => void pending.get(id)?.resolve())

  it.each([
    ['/p/other/reports', 'switch'],
    ['/p/other/automations/a/log', 'palette'],
  ] as const)('restores %s when health answers after a choice in the %s', async (pathname, control) => {
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({ other: remember('other', pathname) }))
    vi.mocked(client.getCockpitScreenEntity).mockResolvedValue({ exists: true })
    const cache = mount('/p/boot/skills')
    if (control === 'switch') {
      fireEvent.click(link('other'))
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'palette other' }))
      fireEvent.click(screen.getByRole('button', { name: 'unmount palette' }))
    }
    act(() => { cache.setQueryData(queryKeys.health, { capabilities: {}, navigation: bundledNavigation(), cockpitScreens: [reportsScreen, automationsScreen] }) })
    await waitFor(() => expect(at()).toBe(pathname))
    expect(localStorage.getItem(PROJECT_LOCATIONS_STORAGE_KEY)).toContain(pathname)
  })

  it('keeps the saved page when health arrives after the switch fell back to home', async () => {
    const pathname = '/p/other/reports'
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({ other: remember('other', pathname) }))
    const cache = mount('/p/boot/skills')
    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'palette other' }))
      await act(() => vi.advanceTimersByTimeAsync(2_500))
      expect(at()).toBe('/p/other/needs-you')
      await act(async () => {
        cache.setQueryData(queryKeys.health, { capabilities: {}, navigation: bundledNavigation(), cockpitScreens: [reportsScreen, automationsScreen] })
        await vi.advanceTimersByTimeAsync(1)
      })
      expect(at()).toBe('/p/other/needs-you')
    } finally {
      vi.useRealTimers()
    }
    fireEvent.click(screen.getByRole('button', { name: 'explicit' }))
    await waitFor(() => expect(href('other')).toBe(pathname))
  })

  it('falls back to home when late health confirms the registration is absent', async () => {
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({ other: remember('other', '/p/other/reports') }))
    const cache = mount('/p/boot/skills')
    fireEvent.click(screen.getByRole('button', { name: 'palette other' }))
    act(() => { cache.setQueryData(queryKeys.health, { capabilities: {}, navigation: [] }) })
    await waitFor(() => expect(at()).toBe('/p/other/needs-you'))
  })

  it('does not resume a pending plugin switch after explicit navigation', async () => {
    localStorage.setItem(PROJECT_LOCATIONS_STORAGE_KEY, JSON.stringify({ other: remember('other', '/p/other/reports') }))
    const cache = mount('/p/boot/skills')
    fireEvent.click(screen.getByRole('button', { name: 'palette other' }))
    fireEvent.click(screen.getByRole('button', { name: 'explicit' }))
    act(() => { cache.setQueryData(queryKeys.health, { capabilities: {}, navigation: bundledNavigation(), cockpitScreens: [reportsScreen, automationsScreen] }) })
    await waitFor(() => expect(href('other')).toBe('/p/other/reports'))
    expect(at()).toBe('/p/boot/skills?q=1')
  })

  it('the switch verifies a stale entity', async () => {
    mount('/p/boot/skills')
    fireEvent.click(link('other'))
    await waitFor(() => expect(client.getRun).toHaveBeenCalledWith(runAddress('b', { projectId: 'other' }), expect.anything()))
    expect(at()).toBe('/p/boot/skills')
    vi.mocked(client.getRun).mockClear()
    pending.get('b')?.reject(new client.ApiError(404, 'gone'))
    await waitFor(() => expect(at()).toBe('/p/other/needs-you'))
  })

  it('the newest click wins across controls whatever order the answers arrive in', async () => {
    mount('/p/boot/skills')
    fireEvent.click(link('other'))
    fireEvent.click(screen.getByRole('button', { name: 'palette third' }))
    await waitFor(() => expect(pending.size).toBe(2))

    await settle('c')
    await waitFor(() => expect(at()).toBe('/p/third/tasks/c'))
    await settle('b')
    expect(at()).toBe('/p/third/tasks/c')
  })

  it('a later query-only navigation cancels a pending switch', async () => {
    mount('/p/boot/skills')
    fireEvent.click(screen.getByRole('button', { name: 'palette other' }))
    await waitFor(() => expect(pending.has('b')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'explicit' }))
    await settle('b')
    expect(at()).toBe('/p/boot/skills?q=1')
  })

  it('going away and back to the same history entry still cancels a pending switch', async () => {
    mount('/p/boot/git')
    fireEvent.click(screen.getByRole('button', { name: 'palette other' }))
    await waitFor(() => expect(pending.has('b')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'explicit' }))
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    await waitFor(() => expect(at()).toBe('/p/boot/git'))
    await settle('b')
    expect(at()).toBe('/p/boot/git')
  })

  it('a pending switch outlives the palette that started it, unless the user navigates', async () => {
    mount('/p/boot/skills')
    fireEvent.click(screen.getByRole('button', { name: 'palette other' }))
    await waitFor(() => expect(pending.has('b')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'unmount palette' }))
    await settle('b')
    await waitFor(() => expect(at()).toBe('/p/other/tasks/b'))

    cleanup()
    mount('/p/boot/skills')
    fireEvent.click(screen.getByRole('button', { name: 'palette third' }))
    await waitFor(() => expect(pending.has('c')).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'unmount palette' }))
    fireEvent.click(screen.getByRole('button', { name: 'explicit' }))
    await settle('c')
    expect(at()).toBe('/p/boot/skills?q=1')
  })
})

describe('route matcher wiring', () => {
  it('fails loudly when no route matcher is provided, instead of sending every switch home', () => {
    function Bare() {
      useProjectSwitch()
      return null
    }
    // React logs the render error before it rethrows; the assertion below is the signal.
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() =>
        render(
          <QueryClientProvider client={createQueryClient()}>
            <MemoryRouter initialEntries={['/p/boot/']}>
              <Bare />
            </MemoryRouter>
          </QueryClientProvider>,
        ),
      ).toThrow('useProjectSwitch needs a ProjectRouteMatcherContext provider')
    } finally {
      quiet.mockRestore()
    }
  })
})
