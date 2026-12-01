import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useMainHostsProjects } from '@/api/hosts'
import { DrawerProjects } from '@/components/mobile-projects'
import { ProjectRail } from '@/components/project-rail'
import type { RailHostsData } from '@/components/rail-hosts'
import { ThemeProvider } from '@/components/theme-provider'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { PROJECT_RAIL_EXPANDED_STORAGE_KEY } from '@/lib/project-rail-expanded'
import { UnknownHostRoute } from '@/routes/unknown-host'
import { jsonResponse, makeHostProjectsEntry, makeHostsProjectsResponse, makeProject } from '@/test/multi-host.testkit'

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
})

afterEach(() => {
  cleanup(); resetHostContextForTests(); localStorage.clear(); vi.unstubAllGlobals()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
})

const HOSTS_DATA: RailHostsData = {
  localProjects: [makeProject('local-app', 'Local App')],
  hosts: [
    makeHostProjectsEntry('zeta', 'paused', [], 'Zeta Host'),
    makeHostProjectsEntry('beta', 'connected', null, 'Beta Host'),
    makeHostProjectsEntry('alpha', 'connected', [makeProject('remote-api', 'Remote API')], 'Alpha Host'),
    makeHostProjectsEntry('empty-box', 'connected', [], 'Empty Box'),
  ],
}

function RailHostsUrlProbe() {
  const q = useMainHostsProjects()
  return <div data-testid="rail-probe">{q.data ? q.data.hosts.length : 'loading'}</div>
}

describe('ProjectRail with saved hosts', () => {
  it('renders identically with no host groups when zero hosts are saved, and surfaces a corrupt hosts.json warning even with zero hosts', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <ThemeProvider><MemoryRouter initialEntries={['/p/local-app/']}>
        <ProjectRail projects={[makeProject('local-app', 'Local App')]} signals={new Map()} version="0.19.0" hostsData={{ localProjects: [makeProject('local-app', 'Local App')], hosts: [] }} />
      </MemoryRouter></ThemeProvider>,
    )
    expect(document.querySelector('[data-slot="rail-host-group"]')).toBeNull()
    expect(screen.queryByText('This server')).toBeNull()
    cleanup()

    // Corrupt hosts.json warning with zero hosts renders in desktop rail, mobile drawer, and UnknownHostRoute
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    const warning = 'hosts.json could not be parsed; no hosts were loaded.'
    const warnData: RailHostsData = { localProjects: [makeProject('local-app', 'Local App')], hosts: [], warning }
    render(
      <QueryClientProvider client={queryClient}><ThemeProvider><MemoryRouter initialEntries={['/p/local-app/']}>
        <ProjectRail projects={[makeProject('local-app', 'Local App')]} signals={new Map()} version="0.19.0" hostsData={warnData} />
        <DrawerProjects nav={{ projects: [makeProject('local-app', 'Local App')], signals: new Map(), hostsData: warnData }} currentProjectId="local-app" onNavigate={() => {}} />
        <UnknownHostRoute hostId="alpha" hosts={[]} warning={warning} />
      </MemoryRouter></ThemeProvider></QueryClientProvider>,
    )
    expect(document.querySelector('[data-slot="rail-hosts-warning"]')?.textContent).toBe(warning)
    expect(document.querySelector('[data-slot="drawer-hosts-warning"]')?.textContent).toBe(warning)
    expect(document.querySelector('[data-slot="unknown-host-warning"]')?.textContent).toBe(warning)
  })

  it('orders This server first then hosts alphabetically, distinguishes failed project reads from empty, and uses plain <a> across hosts', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    render(
      <ThemeProvider>
        <MemoryRouter initialEntries={['/p/local-app/']}>
          <ProjectRail projects={[makeProject('local-app', 'Local App')]} signals={new Map()} version="0.19.0" hostsData={HOSTS_DATA} />
        </MemoryRouter>
      </ThemeProvider>,
    )
    const groups = [...document.querySelectorAll('[data-slot="rail-host-group"]')]
    expect(groups.map((el) => el.getAttribute('data-host-id'))).toEqual(['local', 'alpha', 'beta', 'empty-box', 'zeta'])

    const alphaGroup = groups[1] as HTMLElement
    expect(within(alphaGroup).getByText('Alpha Host')).toBeTruthy()
    expect(within(alphaGroup).getByText('Connected')).toBeTruthy()
    expect(within(alphaGroup).getByRole('link', { name: 'Remote API (Alpha Host)' }).getAttribute('href')).toBe('/h/alpha/p/remote-api/')

    const betaGroup = groups[2] as HTMLElement
    expect(within(betaGroup).getByText('Could not load projects')).toBeTruthy()
    expect(within(betaGroup).queryByText('No projects')).toBeNull()

    expect(within(groups[3] as HTMLElement).getByText('No projects')).toBeTruthy()
    expect(within(groups[4] as HTMLElement).getByText('Paused')).toBeTruthy()
    expect(within(groups[4] as HTMLElement).queryByText('No projects')).toBeNull()
  })

  it('links back to This server via plain <a> and reads /api/v1/hosts/projects from the main server under a prefix', async () => {
    initHostContext({ pathname: '/h/alpha/p/remote-api/' })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    const seenUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(String(input))
      return jsonResponse(makeHostsProjectsResponse({ localProjects: [makeProject('local-app', 'Local App')], hosts: HOSTS_DATA.hosts as never }))
    }))

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ThemeProvider><MemoryRouter basename="/h/alpha" initialEntries={['/h/alpha/p/remote-api/']}>
        <ProjectRail projects={[makeProject('remote-api', 'Remote API')]} signals={new Map()} version="0.19.0" hostsData={HOSTS_DATA} />
        <RailHostsUrlProbe />
      </MemoryRouter></ThemeProvider></QueryClientProvider>,
    )

    const localGroup = document.querySelector('[data-slot="rail-host-group"][data-host-id="local"]') as HTMLElement
    expect(within(localGroup).getByRole('link', { name: 'This server' }).getAttribute('href')).toBe('/')
    expect(within(localGroup).getByRole('link', { name: 'Local App (This server)' }).getAttribute('href')).toBe('/p/local-app/')
    await waitFor(() => expect(screen.getByTestId('rail-probe').textContent).toBe('4'))
    expect(seenUrls).toEqual(['/api/v1/hosts/projects'])
  })

  it('shows host state and failed-projects cue in collapsed rail and mobile drawer', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <MemoryRouter initialEntries={['/p/local-app/']}>
            <ProjectRail projects={[makeProject('local-app', 'Local App')]} signals={new Map()} version="0.19.0" hostsData={HOSTS_DATA} />
            <DrawerProjects nav={{ projects: [makeProject('local-app', 'Local App')], signals: new Map(), hostsData: HOSTS_DATA }} currentProjectId="local-app" onNavigate={() => {}} />
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    )
    const betaCollapsed = document.querySelector('[data-slot="rail-host-header"][data-host-id="beta"]') as HTMLElement
    expect(betaCollapsed.getAttribute('data-projects-error')).toBe('true')
    expect(betaCollapsed.getAttribute('aria-label')).toBe('Beta Host — Could not load projects')

    const drawer = document.querySelector('[data-slot="drawer-hosts"]') as HTMLElement
    expect(within(drawer).getByText('This server')).toBeTruthy()
    expect(within(drawer).getByText('Could not load projects')).toBeTruthy()
    expect(within(drawer).getByRole('link', { name: 'Remote API (Alpha Host)' }).getAttribute('href')).toBe('/h/alpha/p/remote-api/')
  })
})
