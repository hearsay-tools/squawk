import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useMainHostsProjects } from '@/api/hosts'
import { AppShell } from '@/components/app-shell'
import { DrawerProjects, type MobileProjectNav } from '@/components/mobile-projects'
import { ProjectRail } from '@/components/project-rail'
import type { RailHostsData } from '@/components/rail-hosts'
import { ThemeProvider } from '@/components/theme-provider'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import type { HostSignalsSnapshot } from '@/lib/host-signals'
import { scopedSignal } from '@/lib/signal-scope'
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
    render(<ThemeProvider><MemoryRouter initialEntries={['/p/local-app/']}><ProjectRail projects={[makeProject('local-app', 'Local App')]} signals={new Map()} version="0.19.0" hostsData={HOSTS_DATA} /></MemoryRouter></ThemeProvider>)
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
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ThemeProvider><MemoryRouter basename="/h/alpha" initialEntries={['/h/alpha/p/remote-api/']}><ProjectRail projects={[makeProject('remote-api', 'Remote API')]} signals={new Map()} version="0.19.0" hostsData={HOSTS_DATA} /><RailHostsUrlProbe /></MemoryRouter></ThemeProvider></QueryClientProvider>)
    const localGroup = document.querySelector('[data-slot="rail-host-group"][data-host-id="local"]') as HTMLElement
    expect(within(localGroup).getByRole('link', { name: 'This server' }).getAttribute('href')).toBe('/')
    expect(within(localGroup).getByRole('link', { name: 'Local App (This server)' }).getAttribute('href')).toBe('/p/local-app/')
    await waitFor(() => expect(screen.getByTestId('rail-probe').textContent).toBe('4'))
    expect(seenUrls).toEqual(['/api/v1/hosts/projects'])
  })

  it('shows host state and failed-projects cue in collapsed rail and mobile drawer', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={queryClient}><ThemeProvider><MemoryRouter initialEntries={['/p/local-app/']}><ProjectRail projects={[makeProject('local-app', 'Local App')]} signals={new Map()} version="0.19.0" hostsData={HOSTS_DATA} /><DrawerProjects nav={{ projects: [makeProject('local-app', 'Local App')], signals: new Map(), hostsData: HOSTS_DATA }} currentProjectId="local-app" onNavigate={() => {}} /></MemoryRouter></ThemeProvider></QueryClientProvider>)
    const betaCollapsed = document.querySelector('[data-slot="rail-host-header"][data-host-id="beta"]') as HTMLElement
    expect(betaCollapsed.getAttribute('data-projects-error')).toBe('true')
    expect(betaCollapsed.getAttribute('aria-label')).toBe('Beta Host — Could not load projects')
    const drawer = document.querySelector('[data-slot="drawer-hosts"]') as HTMLElement
    expect(within(drawer).getByText('This server')).toBeTruthy()
    expect(within(drawer).getByText('Could not load projects')).toBeTruthy()
    expect(within(drawer).getByRole('link', { name: 'Remote API (Alpha Host)' }).getAttribute('href')).toBe('/h/alpha/p/remote-api/')
  })

  it('paints remote host needs-you pills in desktop rail, mobile drawer, and the menu button scope while skipping stale hosts', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    const hostSignals: HostSignalsSnapshot = {
      knownHosts: new Set(['alpha']),
      byHost: new Map([
        ['alpha', new Map([['remote-api', { needsYou: 2, failedUnread: 0, inMotion: 1, finishedUnread: 0 }]])],
      ]),
    }
    const hostsData: RailHostsData = { ...HOSTS_DATA, hostSignals }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}><ThemeProvider><MemoryRouter initialEntries={['/p/local-app/']}>
        <ProjectRail projects={[makeProject('local-app', 'Local App')]} signals={new Map()} version="0.19.0" hostsData={hostsData} />
        <DrawerProjects nav={{ projects: [makeProject('local-app', 'Local App')], signals: new Map(), hostsData }} currentProjectId="local-app" onNavigate={() => {}} />
      </MemoryRouter></ThemeProvider></QueryClientProvider>,
    )
    const railRemote = document.querySelector('[data-slot="rail-project"][data-host-id="alpha"][data-project-id="remote-api"]') as HTMLElement
    expect(railRemote.querySelector('[data-slot="attention-count"][data-signal-tone="amber"]')?.textContent).toBe('2')
    expect(railRemote.querySelector('[data-slot="rail-project-state"]')?.textContent).toContain('2 needs you')
    const drawerRemote = document.querySelector('[data-slot="drawer-project"][data-host-id="alpha"][data-project-id="remote-api"]') as HTMLElement
    expect(drawerRemote.querySelector('[data-slot="attention-count"][data-signal-tone="amber"]')?.textContent).toBe('2')
    expect(drawerRemote.querySelector('[data-slot="drawer-project-state"]')?.textContent).toContain('2 needs you')
    expect(scopedSignal({ projects: [makeProject('local-app', 'Local App')], signals: new Map(), hostsData }, { kind: 'drawer', except: 'local-app' })).toEqual({
      needsYou: 2, failedUnread: 0, inMotion: 1, finishedUnread: 0,
    })
    // A disconnected/unlisted host in hostSignals is excluded from the menu button scope.
    const disconnectedHostsData: RailHostsData = {
      ...hostsData,
      hosts: [makeHostProjectsEntry('alpha', 'unreachable', null, 'Alpha Host')],
    }
    expect(scopedSignal({ projects: [makeProject('local-app', 'Local App')], signals: new Map(), hostsData: disconnectedHostsData }, { kind: 'drawer', except: 'local-app' })).toEqual({
      needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 0,
    })
  })

  it('paints This server and other connected host signals under /h/<hostId>/ without double-counting the active host', () => {
    initHostContext({ pathname: '/h/alpha/p/remote-api/' })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    localStorage.setItem(PROJECT_RAIL_EXPANDED_STORAGE_KEY, '1')
    const hostSignals: HostSignalsSnapshot = {
      local: {
        known: true,
        byProject: new Map([
          ['cezar', { needsYou: 2, failedUnread: 0, inMotion: 0, finishedUnread: 0 }],
          ['squeal', { needsYou: 0, failedUnread: 0, inMotion: 3, finishedUnread: 1 }],
        ]),
      },
      knownHosts: new Set(['alpha', 'beta']),
      byHost: new Map([
        // Active host alpha is also in hostSignals — the menu button scope must not double-count it.
        ['alpha', new Map([
          ['remote-api', { needsYou: 5, failedUnread: 0, inMotion: 0, finishedUnread: 0 }],
          ['alpha-other', { needsYou: 0, failedUnread: 1, inMotion: 0, finishedUnread: 0 }],
        ])],
        ['beta', new Map([['beta-app', { needsYou: 1, failedUnread: 0, inMotion: 0, finishedUnread: 0 }]])],
      ]),
    }
    const hostsData: RailHostsData = {
      localProjects: [makeProject('cezar', 'cezar'), makeProject('squeal', 'squeal'), makeProject('notes', 'notes')],
      hosts: [
        makeHostProjectsEntry('alpha', 'connected', [makeProject('remote-api', 'Remote API'), makeProject('alpha-other', 'Alpha Other')], 'Alpha Host'),
        makeHostProjectsEntry('beta', 'connected', [makeProject('beta-app', 'Beta App')], 'Beta Host'),
      ],
      hostSignals,
    }
    const activeSignals = new Map([
      ['remote-api', { needsYou: 5, failedUnread: 0, inMotion: 0, finishedUnread: 0 }],
      ['alpha-other', { needsYou: 0, failedUnread: 1, inMotion: 0, finishedUnread: 0 }],
    ])
    const activeProjects = [makeProject('remote-api', 'Remote API'), makeProject('alpha-other', 'Alpha Other')]
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={queryClient}><ThemeProvider><MemoryRouter basename="/h/alpha" initialEntries={['/h/alpha/p/remote-api/']}>
        <ProjectRail projects={activeProjects} signals={activeSignals} version="0.19.0" hostsData={hostsData} />
        <DrawerProjects nav={{ projects: activeProjects, signals: activeSignals, hostsData }} currentProjectId="remote-api" onNavigate={() => {}} />
      </MemoryRouter></ThemeProvider></QueryClientProvider>,
    )

    // "This server" rows render both counts and idle in desktop rail and mobile drawer.
    const railCezar = document.querySelector('[data-slot="rail-project"][data-host-id="local"][data-project-id="cezar"]') as HTMLElement
    expect(railCezar.querySelector('[data-slot="attention-count"][data-signal-tone="amber"]')?.textContent).toBe('2')
    expect(railCezar.querySelector('[data-slot="rail-project-state"]')?.textContent).toContain('2 needs you')
    const railSqueal = document.querySelector('[data-slot="rail-project"][data-host-id="local"][data-project-id="squeal"]') as HTMLElement
    expect(railSqueal.querySelector('[data-slot="attention-count"][data-signal-tone="violet"]')?.textContent).toBe('3')
    expect(railSqueal.querySelector('[data-slot="attention-dot"]')?.getAttribute('data-signal-tone')).toBe('green')
    const railNotes = document.querySelector('[data-slot="rail-project"][data-host-id="local"][data-project-id="notes"]') as HTMLElement
    expect(railNotes.querySelector('[data-slot="rail-project-state"]')?.textContent).toBe('idle')

    const drawerCezar = document.querySelector('[data-slot="drawer-project"][data-host-id="local"][data-project-id="cezar"]') as HTMLElement
    expect(drawerCezar.querySelector('[data-slot="attention-count"][data-signal-tone="amber"]')?.textContent).toBe('2')
    expect(drawerCezar.querySelector('[data-slot="drawer-project-state"]')?.textContent).toContain('2 needs you')

    // Other remote host (beta) also renders counts.
    const railBeta = document.querySelector('[data-slot="rail-project"][data-host-id="beta"][data-project-id="beta-app"]') as HTMLElement
    expect(railBeta.querySelector('[data-slot="attention-count"][data-signal-tone="amber"]')?.textContent).toBe('1')
    expect(railBeta.querySelector('[data-slot="rail-project-state"]')?.textContent).toContain('1 needs you')

    // The menu button scope = alpha-other (1 failed) + This server (2 needsYou, 3 inMotion, 1 finished) + beta (1 needsYou); remote-api (5) excluded.
    expect(scopedSignal({ projects: activeProjects, signals: activeSignals, hostsData }, { kind: 'drawer', except: 'remote-api' })).toEqual({
      needsYou: 3, failedUnread: 1, inMotion: 3, finishedUnread: 1,
    })

    // While hostSignals is loading (null), This server marks activity unknown instead of fake idle.
    cleanup()
    const loadingData: RailHostsData = { ...hostsData, hostSignals: null }
    render(
      <QueryClientProvider client={queryClient}><ThemeProvider><MemoryRouter basename="/h/alpha" initialEntries={['/h/alpha/p/remote-api/']}>
        <ProjectRail projects={activeProjects} signals={activeSignals} version="0.19.0" hostsData={loadingData} />
      </MemoryRouter></ThemeProvider></QueryClientProvider>,
    )
    const loadingNotes = document.querySelector('[data-slot="rail-project"][data-host-id="local"][data-project-id="notes"] a') as HTMLElement
    expect(loadingNotes.getAttribute('aria-label')).toBe('notes (This server) · activity unknown')
  })
})


describe('phone shell counts per surface, host prefix and route (hearsay-tools/squawk#4882)', () => {
  const needs = (needsYou: number) => ({ needsYou, failedUnread: 0, inMotion: 0, finishedUnread: 0 })
  // The open server holds api (2) and web (1); This server has cezar (3); alpha's api (5) and
  // beta's beta-app (2) are connected hosts.
  const nav = (): MobileProjectNav => ({
    projects: [makeProject('api', 'API'), makeProject('web', 'Web')],
    signals: new Map([['api', needs(2)], ['web', needs(1)]]),
    hostsData: {
      localProjects: [makeProject('cezar', 'cezar')],
      hosts: [
        makeHostProjectsEntry('alpha', 'connected', [makeProject('api', 'API')], 'Alpha Host'),
        makeHostProjectsEntry('beta', 'connected', [makeProject('beta-app', 'Beta App')], 'Beta Host'),
      ],
      hostSignals: {
        local: { known: true, byProject: new Map([['cezar', needs(3)]]) },
        knownHosts: new Set(['alpha', 'beta']),
        byHost: new Map([['alpha', new Map([['api', needs(5)]])], ['beta', new Map([['beta-app', needs(2)]])]]),
      },
    },
  })

  const cases = [
    { label: 'root project route', prefix: '', path: '/p/api/needs-you', workingHref: '/p/api/working', tasks: '2', menu: String(1 + 5 + 2) },
    { label: 'root global route', prefix: '', path: '/tools', workingHref: '/working', tasks: '3', menu: String(3 + 5 + 2) },
    { label: 'host project route', prefix: '/h/alpha', path: '/p/api/needs-you', workingHref: '/h/alpha/p/api/working', tasks: '2', menu: String(1 + 3 + 2) },
    { label: 'host global route', prefix: '/h/alpha', path: '/tools', workingHref: '/h/alpha/working', tasks: '3', menu: String(3 + 3 + 2) },
  ]

  it.each(cases)('$label: Working opens $workingHref and Needs you counts $tasks; the menu button counts $menu', ({ prefix, path, workingHref, tasks, menu }) => {
    if (prefix) initHostContext({ pathname: `${prefix}${path}` })
    render(
      <ThemeProvider><MemoryRouter {...(prefix ? { basename: prefix } : {})} initialEntries={[`${prefix}${path}`]}>
        <AppShell mobileProjects={nav()}><p>route</p></AppShell>
      </MemoryRouter></ThemeProvider>,
    )
    const tab = document.querySelector('[data-slot="mobile-tab-bar"] [data-tab="/working"]')!
    expect(tab.getAttribute('href')).toBe(workingHref)
    expect(document.querySelector('[data-tab="/needs-you"] [data-slot="attention-count"]')?.getAttribute('data-count')).toBe(tasks)
    const menuButton = screen.getByRole('button', { name: /^Open projects/ })
    expect(menuButton.querySelector('[data-slot="attention-count"]')?.getAttribute('data-count')).toBe(menu)
  })
})
