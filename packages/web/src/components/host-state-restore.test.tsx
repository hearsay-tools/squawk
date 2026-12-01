import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { HostGatewayErrorCode, HostState, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { observeGatewayResponse, reportHostConnected, reportHostGatewayError, resetHostConnectionForTests } from '@/api/host-connection'
import { mainQueryKeys } from '@/api/hosts'
import { createQueryClient } from '@/api/query-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { AppearanceProvider, useAppearance } from '@/components/appearance-provider'
import { HostBoundary } from '@/components/host-boundary'
import { HostOfflineBanner } from '@/components/host-offline-banner'
import { ListViewProvider } from '@/components/list-view'
import { ThemeProvider } from '@/components/theme-provider'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { writeStoredLastLocation } from '@/lib/last-location'
import { AppRoutes } from '@/routes'
import { readDraft, resetDraft, writeDraft } from '@/routes/new-task-draft'
import {
  jsonResponse, makeAppearanceUiState, makeHealthResponse, makeHostSummary,
  makeHostsListResponse, makeProject, makeProjectsResponse,
} from '@/test/multi-host.testkit'

function LocationProbe() {
  return <div data-testid="loc">{useLocation().pathname}</div>
}

function AppearanceControls() {
  const { density, width, setDensity } = useAppearance()
  return (
    <div>
      <span data-testid="appearance">{`${density}:${width}`}</span>
      <button type="button" onClick={() => void setDensity('compact')}>Make compact</button>
    </div>
  )
}

function renderHostRoutes(opts: {
  pathname: string
  basename?: string
  projects: ProjectListEntry[]
  bootProject: string | null
}) {
  initHostContext({ pathname: opts.pathname })
  const client = createQueryClient()
  client.setQueryData(queryKeys.health, makeHealthResponse(opts.bootProject))
  client.setQueryData(workspaceQueryKeys.projects, makeProjectsResponse(opts.projects, opts.bootProject))
  vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter {...(opts.basename ? { basename: opts.basename } : {})} initialEntries={[opts.pathname]}>
          <ListViewProvider><AppRoutes /><LocationProbe /></ListViewProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
})

afterEach(() => {
  cleanup(); setApiScope(null); resetDraft(); resetHostConnectionForTests(); resetHostContextForTests()
  localStorage.clear(); sessionStorage.clear(); vi.unstubAllGlobals()
  delete document.documentElement.dataset.density; delete document.documentElement.dataset.width
})

describe('State restore table (spec § State restore cases)', () => {
  it('row 1 & row 2: opens local boot project on / and host b project on /h/b/ with isolated state', () => {
    renderHostRoutes({ pathname: '/', projects: [makeProject('local-boot')], bootProject: 'local-boot' })
    expect(screen.getByTestId('loc').textContent).toBe('/p/local-boot/')
    writeStoredLastLocation({ projectId: 'local-boot', pathname: '/p/local-boot/git' })
    cleanup()

    renderHostRoutes({ pathname: '/h/b/', basename: '/h/b', projects: [makeProject('remote-app')], bootProject: null })
    expect(screen.getByTestId('loc').textContent).toBe('/p/remote-app/')
  })

  it('row 3: keeps per-host drafts isolated for identical project ids across host a and host b', () => {
    initHostContext({ pathname: '/h/a/p/shared/new' })
    writeDraft({ ...readDraft('shared'), text: 'Draft on host A', runner: 'claude' }, 'shared')
    initHostContext({ pathname: '/h/b/p/shared/new' })
    expect(readDraft('shared').text).toBe('')
    writeDraft({ ...readDraft('shared'), text: 'Draft on host B', runner: 'codex' }, 'shared')
    initHostContext({ pathname: '/h/a/p/shared/new' })
    expect(readDraft('shared')).toMatchObject({ text: 'Draft on host A', runner: 'claude' })
    initHostContext({ pathname: '/h/b/p/shared/new' })
    expect(readDraft('shared')).toMatchObject({ text: 'Draft on host B', runner: 'codex' })
  })

  it('row 4: saved location pointing to a removed project on host b renders the host project list with not-registered notice', () => {
    initHostContext({ pathname: '/h/b/' })
    writeStoredLastLocation({ projectId: 'removed-repo', pathname: '/p/removed-repo/' })
    renderHostRoutes({ pathname: '/h/b/', basename: '/h/b', projects: [makeProject('alive-repo', 'Alive Repo')], bootProject: null })
    expect(screen.getByTestId('loc').textContent).toBe('/p/removed-repo/')
    expect(screen.getByText(/“removed-repo” isn’t registered here/)).toBeTruthy()
    expect(screen.getByRole('link', { name: /Alive Repo/ }).getAttribute('href')).toBe('/h/b/p/alive-repo/')
  })

  it('row 5: removed host shows host-not-found page listing saved hosts without sending requests to any host', async () => {
    initHostContext({ pathname: '/h/removed-b/p/demo/' })
    writeDraft({ ...readDraft('demo'), text: 'kept draft' }, 'demo')
    const seenUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      seenUrls.push(url)
      if (url === '/api/v1/hosts') {
        return jsonResponse(makeHostsListResponse([makeHostSummary('zeta', 'paused', 'Zeta Box'), makeHostSummary('alpha', 'connected', 'Alpha Box')]))
      }
      throw new Error(`unexpected fetch: ${url}`)
    }))
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ThemeProvider><HostBoundary hostId="removed-b"><div data-testid="remote-child">should not mount</div></HostBoundary></ThemeProvider>
      </QueryClientProvider>,
    )
    expect(await screen.findByText(/“removed-b” isn’t a saved host/)).toBeTruthy()
    expect(screen.queryByTestId('remote-child')).toBeNull()
    expect(screen.getAllByRole('link').filter((el) => el.getAttribute('data-slot') === 'saved-host-link').map((el) => el.getAttribute('href')))
      .toEqual(['/h/alpha/', '/h/zeta/'])
    expect(seenUrls).toEqual(['/api/v1/hosts'])
    expect(readDraft('demo').text).toBe('kept draft')
  })

  it('row 6: offline host shows offline banner, keeps data, handles retry feedback, and recovers without reload', async () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/' })
    let hostState: HostState = 'unreachable'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/v1/hosts') return jsonResponse(makeHostsListResponse([makeHostSummary('remote-b', hostState, 'Build Box')]))
      if (url === '/api/v1/hosts/remote-b/api/v1/health') {
        return hostState === 'connected' ? jsonResponse(makeHealthResponse(null)) : jsonResponse({ code: 'host-unreachable', error: 'Host is unreachable.' }, 502)
      }
      return jsonResponse({}, 200)
    }))
    const client = createQueryClient()
    client.setQueryData(mainQueryKeys.hosts, makeHostsListResponse([makeHostSummary('remote-b', 'unreachable', 'Build Box')]))
    render(
      <QueryClientProvider client={client}>
        <HostOfflineBanner /><div data-testid="held-data">Held task content</div>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByText(/Build Box is unreachable\. Showing last known data — not live\./)).toBeTruthy())
    expect(screen.getByTestId('held-data')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/Checked just now — still Offline\./)).toBeTruthy()
    hostState = 'connected'
    act(() => { reportHostConnected('remote-b') })
    await waitFor(() => expect(document.querySelector('[data-slot="host-offline-banner"]')).toBeNull())
  })

  it('row 7: reads and writes appearance through the main server even under a host prefix', async () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/' })
    const calls: Array<{ url: string; method: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method ?? 'GET' })
      if (url === '/api/v1/workspace/ui-state') {
        return jsonResponse(init?.method === 'PUT' ? JSON.parse(String(init.body)) : makeAppearanceUiState({ accent: 'cezarion', density: 'ultra', width: 'wide' }))
      }
      throw new Error(`appearance must not call ${url}`)
    }))
    render(
      <QueryClientProvider client={createQueryClient()}>
        <AppearanceProvider><AppearanceControls /></AppearanceProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('appearance').textContent).toBe('ultra:wide'))
    fireEvent.click(screen.getByRole('button', { name: 'Make compact' }))
    await waitFor(() => expect(calls).toEqual([{ url: '/api/v1/workspace/ui-state', method: 'GET' }, { url: '/api/v1/workspace/ui-state', method: 'PUT' }]))
  })
})

describe('HostOfflineBanner gateway error mapping', () => {
  it.each<{ code: HostGatewayErrorCode; expectedText: RegExp }>([
    { code: 'host-unreachable', expectedText: /is unreachable\./ },
    { code: 'host-paused', expectedText: /is paused\. Run hsq host start remote-b/ },
    { code: 'host-version-mismatch', expectedText: /runs a different Squawk version/ },
    { code: 'host-not-hosted', expectedText: /is not running in hosted mode/ },
    { code: 'host-identity-changed', expectedText: /identity changed/ },
    { code: 'host-several-servers', expectedText: /Several Squawk servers are running/ },
    { code: 'host-unexpected-redirect', expectedText: /unexpected redirect/ },
  ])('renders plain-English banner for $code', ({ code, expectedText }) => {
    initHostContext({ pathname: '/h/remote-b/p/demo/' })
    vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
    const client = createQueryClient()
    client.setQueryData(mainQueryKeys.hosts, makeHostsListResponse([makeHostSummary('remote-b', 'connected', 'Build Box')]))
    act(() => { reportHostGatewayError('remote-b', code) })
    render(<QueryClientProvider client={client}><HostOfflineBanner /></QueryClientProvider>)
    expect(screen.getByText(expectedText)).toBeTruthy()
    expect(screen.getByText(/Showing last known data — not live\./)).toBeTruthy()
  })

  it('ignores non-gateway 502 responses without a valid schema code', () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/' })
    observeGatewayResponse('/api/v1/hosts/remote-b/api/v1/health', new Response('bad gateway', { status: 502 }), undefined)
    const client = createQueryClient()
    client.setQueryData(mainQueryKeys.hosts, makeHostsListResponse([makeHostSummary('remote-b', 'connected', 'Build Box')]))
    vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
    render(<QueryClientProvider client={client}><HostOfflineBanner /></QueryClientProvider>)
    expect(document.querySelector('[data-slot="host-offline-banner"]')).toBeNull()
  })
})
