import { focusManager, onlineManager, QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { HostGatewayErrorCode, HostState, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { ApiError, getHealth } from '@/api/client'
import {
  isHostConnectionError, observeGatewayResponse, reportHostConnected, reportHostGatewayError, resetHostConnectionForTests, syncMainHostState,
} from '@/api/host-connection'
import { mainQueryKeys, useMainHosts, useMainHostsProjects } from '@/api/hosts'
import { createLiveCoordinator } from '@/api/live-coordinator'
import { createQueryClient } from '@/api/query-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { AppearanceProvider, useAppearance } from '@/components/appearance-provider'
import { toHostsData } from '@/components/app-shell-container'
import { Composer } from '@/components/composer/composer'
import { HostBoundary } from '@/components/host-boundary'
import { HostOfflineBanner } from '@/components/host-offline-banner'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { StatusDot } from '@/components/status-dot'
import { ThemeProvider } from '@/components/theme-provider'
import { VersionReloadNotice } from '@/components/version-reload-notice'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { LAST_LOCATION_STORAGE_KEY, writeStoredLastLocation } from '@/lib/last-location'
import { AppRoutes } from '@/routes'
import { readDraft, resetDraft, writeDraft } from '@/routes/new-task-draft'
import { LinkedFilePreview } from '@/routes/task-git/linked-file-preview'
import { AskCard } from '@/routes/task-thread/ask-card'
import { PermissionCard } from '@/routes/task-thread/permission-card'
import { THREAD_PERMISSION_STATUSES } from '@/routes/task-thread/thread-state'
import { deliverQueries } from '@/test/deliver-queries'
import { seedRunners } from '@/test/runners.testkit'
import {
  jsonResponse, makeAppearanceUiState, makeHealthResponse, makeHostProjectsEntry, makeHostSummary,
  makeHostsListResponse, makeHostsProjectsResponse, makeProject, makeProjectsResponse, makeWaitingApiRun,
} from '@/test/multi-host.testkit'

const LocationProbe = () => <div data-testid="loc">{useLocation().pathname}</div>
function AppearanceControls() {
  const { density, width, setDensity } = useAppearance()
  return <div><span data-testid="appearance">{`${density}:${width}`}</span><button type="button" onClick={() => void setDensity('compact')}>Make compact</button></div>
}
function HostsProjectsProbe() {
  const q = useMainHostsProjects()
  return <div data-testid="hosts-count">{q.isError ? 'err' : q.data ? q.data.hosts.length : 'loading'}</div>
}
function renderHostRoutes(opts: { pathname: string; basename?: string; projects: ProjectListEntry[]; bootProject: string | null; activity?: boolean }) {
  initHostContext({ pathname: opts.pathname })
  const client = createQueryClient()
  const health = makeHealthResponse(opts.bootProject)
  client.setQueryData(queryKeys.health, { ...health, capabilities: { ...health.capabilities, activity: opts.activity ?? true } })
  client.setQueryData(workspaceQueryKeys.projects, makeProjectsResponse(opts.projects, opts.bootProject))
  vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
  return render(<QueryClientProvider client={client}><ThemeProvider><MemoryRouter {...(opts.basename ? { basename: opts.basename } : {})} initialEntries={[opts.pathname]}><SidebarOriginProvider><AppRoutes /><LocationProbe /></SidebarOriginProvider></MemoryRouter></ThemeProvider></QueryClientProvider>)
}

beforeEach(() => { vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) })

afterEach(() => {
  cleanup(); setApiScope(null); resetDraft(); resetHostConnectionForTests(); resetHostContextForTests()
  localStorage.clear(); sessionStorage.clear(); vi.unstubAllGlobals()
  delete document.documentElement.dataset.density; delete document.documentElement.dataset.width
})

describe('State restore table (spec § State restore cases)', () => {
  it('row 1 & row 2: opens local boot project on / and host b project on /h/b/ with isolated state', () => {
    renderHostRoutes({ pathname: '/', projects: [makeProject('local-boot')], bootProject: 'local-boot' })
    expect(screen.getByTestId('loc').textContent).toBe('/p/local-boot/needs-you')
    writeStoredLastLocation({ projectId: 'local-boot', pathname: '/p/local-boot/git' })
    expect(localStorage.getItem(LAST_LOCATION_STORAGE_KEY)).toContain('/p/local-boot/git'); cleanup()
    renderHostRoutes({ pathname: '/h/b/', basename: '/h/b', projects: [makeProject('remote-app')], bootProject: null })
    expect(screen.getByTestId('loc').textContent).toBe('/p/remote-app/needs-you')
  })

  it('row 3: keeps per-host drafts isolated for identical project ids across host a and host b', () => {
    initHostContext({ pathname: '/h/a/p/shared/new' }); writeDraft({ ...readDraft('shared'), text: 'Draft on host A', runner: 'claude' }, 'shared')
    initHostContext({ pathname: '/h/b/p/shared/new' }); expect(readDraft('shared').text).toBe(''); writeDraft({ ...readDraft('shared'), text: 'Draft on host B', runner: 'codex' }, 'shared')
    initHostContext({ pathname: '/h/a/p/shared/new' }); expect(readDraft('shared')).toMatchObject({ text: 'Draft on host A', runner: 'claude' })
    initHostContext({ pathname: '/h/b/p/shared/new' }); expect(readDraft('shared')).toMatchObject({ text: 'Draft on host B', runner: 'codex' })
  })

  it('row 4: saved location pointing to a removed project on host b renders host project list with not-registered notice', () => {
    initHostContext({ pathname: '/h/b/' }); writeStoredLastLocation({ projectId: 'removed-repo', pathname: '/p/removed-repo/' })
    renderHostRoutes({ pathname: '/h/b/', basename: '/h/b', projects: [makeProject('alive-repo', 'Alive Repo')], bootProject: null })
    expect(screen.getByTestId('loc').textContent).toBe('/p/removed-repo/')
    expect(screen.getByText(/“removed-repo” isn’t registered here/)).toBeTruthy()
    expect(screen.getByRole('link', { name: /Alive Repo/ }).getAttribute('href')).toBe('/h/b/p/alive-repo/')
  })

  it('row 4 without the Activity feature: a removed project\'s remembered Activity page still shows the not-registered notice', () => {
    initHostContext({ pathname: '/h/b/' }); writeStoredLastLocation({ projectId: 'removed-repo', pathname: '/p/removed-repo/activity' })
    renderHostRoutes({ pathname: '/h/b/', basename: '/h/b', projects: [makeProject('alive-repo', 'Alive Repo')], bootProject: null, activity: false })
    expect(screen.getByTestId('loc').textContent).toBe('/p/removed-repo/activity')
    expect(screen.getByText(/“removed-repo” isn’t registered here/)).toBeTruthy()
  })

  it('row 5 & HostBoundary resilience: unknown host lists saved hosts; failed refetch keeps mounted; failed first read shows retryable error', async () => {
    initHostContext({ pathname: '/h/removed-b/p/demo/' }); writeDraft({ ...readDraft('demo'), text: 'kept draft' }, 'demo')
    const seenUrls: string[] = []; let failHosts = false; let hostsWarning: string | undefined
    let hostsList = [makeHostSummary('zeta', 'paused', 'Zeta Box'), makeHostSummary('alpha', 'connected', 'Alpha Box')]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input); seenUrls.push(url)
      if (url === '/api/v1/hosts') return failHosts ? jsonResponse({ error: 'server restarting' }, 503) : jsonResponse(makeHostsListResponse(hostsList, hostsWarning))
      throw new Error(`unexpected fetch: ${url}`)
    }))
    render(<QueryClientProvider client={createQueryClient()}><ThemeProvider><HostBoundary hostId="removed-b"><div data-testid="remote-child">nope</div></HostBoundary></ThemeProvider></QueryClientProvider>)
    expect(await screen.findByText(/“removed-b” isn’t a saved host/)).toBeTruthy(); expect(screen.queryByTestId('remote-child')).toBeNull()
    expect(screen.getAllByRole('link').filter((el) => el.getAttribute('data-slot') === 'saved-host-link').map((el) => el.getAttribute('href'))).toEqual(['/h/alpha/', '/h/zeta/'])
    expect(seenUrls).toEqual(['/api/v1/hosts']); expect(readDraft('demo').text).toBe('kept draft'); cleanup()

    // Failed first read -> retryable error, NOT "isn't a saved host"
    failHosts = true
    initHostContext({ pathname: '/h/alpha/p/demo/' })
    render(<QueryClientProvider client={createQueryClient()}><ThemeProvider><HostBoundary hostId="alpha"><div data-testid="live-child">mounted</div></HostBoundary></ThemeProvider></QueryClientProvider>)
    expect(await screen.findByText('Could not load saved hosts')).toBeTruthy()
    expect(screen.queryByText(/isn’t a saved host/)).toBeNull()
    cleanup()

    // Already-verified host stays mounted on failed refetch AND on corrupt-registry warning (`hosts: []`)
    failHosts = false
    const verifiedClient = createQueryClient()
    render(<QueryClientProvider client={verifiedClient}><ThemeProvider><HostBoundary hostId="alpha"><div data-testid="live-child">kept input</div></HostBoundary></ThemeProvider></QueryClientProvider>)
    const liveChild = await screen.findByTestId('live-child')
    failHosts = true
    await deliverQueries(() => verifiedClient.refetchQueries({ queryKey: mainQueryKeys.hosts }))
    expect(screen.getByTestId('live-child')).toBe(liveChild)
    failHosts = false; hostsList = []; hostsWarning = 'hosts.json could not be parsed; no hosts were loaded.'
    await deliverQueries(() => verifiedClient.refetchQueries({ queryKey: mainQueryKeys.hosts }))
    expect(screen.getByTestId('live-child')).toBe(liveChild)
  })

  it('row 6 & pulse suppression: offline host shows banner, truthful retry feedback, stops StatusDot pulses, and recovers without reload', async () => {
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
    render(<QueryClientProvider client={client}><HostOfflineBanner /><StatusDot data-testid="sidebar-dot" tone="running" pulse /></QueryClientProvider>)
    await waitFor(() => expect(screen.getByText(/Build Box is unreachable\. Showing last known data — not live\./)).toBeTruthy())
    expect(screen.getByTestId('sidebar-dot').getAttribute('data-pulse')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/Still Offline \(/)).toBeTruthy()
    hostState = 'connected'
    act(() => { reportHostConnected('remote-b') })
    await waitFor(() => expect(document.querySelector('[data-slot="host-offline-banner"]')).toBeNull())
    expect(screen.getByTestId('sidebar-dot').getAttribute('data-pulse')).toBe('true')
  })

  it('row 7 & zero-hosts request count: appearance writes only to main server (remote untouched); zero hosts makes one hosts/projects read', async () => {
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
    render(<QueryClientProvider client={createQueryClient()}><AppearanceProvider><AppearanceControls /></AppearanceProvider></QueryClientProvider>)
    await waitFor(() => expect(screen.getByTestId('appearance').textContent).toBe('ultra:wide'))
    fireEvent.click(screen.getByRole('button', { name: 'Make compact' }))
    await waitFor(() => expect(calls).toEqual([{ url: '/api/v1/workspace/ui-state', method: 'GET' }, { url: '/api/v1/workspace/ui-state', method: 'PUT' }]))
    expect(calls.some((c) => c.url.includes('/api/v1/hosts/remote-b/'))).toBe(false)
    cleanup()

    // Zero hosts at local root: 1 GET /api/v1/hosts/projects, stays 1 on focus; recovers on focus after initial 503 or warning
    resetHostContextForTests(); initHostContext({ pathname: '/' })
    const localUrls: string[] = []; let mode: 'empty' | 'fail' | 'warn' | 'one' = 'empty'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input); localUrls.push(url)
      if (url !== '/api/v1/hosts/projects') throw new Error(`unexpected local request: ${url}`)
      if (mode === 'fail') return jsonResponse({ error: 'restarting' }, 503)
      return jsonResponse(makeHostsProjectsResponse({ localProjects: [makeProject('local')], hosts: mode === 'one' ? [makeHostProjectsEntry('b', 'connected', [])] : [], ...(mode === 'warn' ? { warning: 'corrupt hosts.json' } : {}) }))
    }))
    render(<QueryClientProvider client={createQueryClient()}><HostsProjectsProbe /></QueryClientProvider>)
    await waitFor(() => expect(screen.getByTestId('hosts-count').textContent).toBe('0'))
    await deliverQueries(() => { focusManager.setFocused(false); focusManager.setFocused(true) })
    expect(localUrls).toEqual(['/api/v1/hosts/projects']); cleanup()
    for (const [startMode, initialText] of [['fail', 'err'], ['warn', '0']] as const) {
      mode = startMode
      render(<QueryClientProvider client={createQueryClient()}><HostsProjectsProbe /></QueryClientProvider>)
      await waitFor(() => expect(screen.getByTestId('hosts-count').textContent).toBe(initialText))
      mode = 'one'; act(() => { focusManager.setFocused(false); focusManager.setFocused(true) })
      await waitFor(() => expect(screen.getByTestId('hosts-count').textContent).toBe('1')); cleanup()
    }
  })
})

describe('HostOfflineBanner gateway rules and main-server version reload', () => {
  it.each<{ code: HostGatewayErrorCode; expectedText: RegExp }>([
    { code: 'host-paused', expectedText: /is paused\. Run hsq host start remote-b/ },
    { code: 'host-version-mismatch', expectedText: /runs a different Squawk version/ },
    { code: 'host-not-hosted', expectedText: /is not running in hosted mode/ },
    { code: 'host-identity-changed', expectedText: /identity changed/ },
    { code: 'host-several-servers', expectedText: /Several Squawk servers are running/ },
  ])('shows 409 state $code at once', ({ code, expectedText }) => {
    initHostContext({ pathname: '/h/remote-b/p/demo/' }); vi.stubGlobal('fetch', vi.fn(() => new Promise<never>(() => {})))
    const client = createQueryClient(); client.setQueryData(mainQueryKeys.hosts, makeHostsListResponse([makeHostSummary('remote-b', 'connected', 'Build Box')]))
    act(() => { reportHostGatewayError('remote-b', code) }); render(<QueryClientProvider client={client}><HostOfflineBanner /></QueryClientProvider>)
    expect(screen.getByText(expectedText)).toBeTruthy()
  })

  it('ignores single 502, remote 404, and protocol errors; triggers on 2 consecutive 502s; delayed /hosts with changed label does not clear newer 409', async () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/' })
    let healthStatus = 502; let deferHosts = false; let resolveHosts: ((res: Response) => void) | null = null
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/v1/hosts/remote-b/api/v1/health') {
        const res = healthStatus === 200 ? jsonResponse(makeHealthResponse(null)) : jsonResponse({ code: 'host-unreachable', error: 'down' }, 502)
        Object.defineProperty(res, 'url', { value: `http://127.0.0.1:4173${url}` }); return res
      }
      if (deferHosts) return await new Promise<Response>((resolve) => { resolveHosts = resolve })
      return jsonResponse(makeHostsListResponse([makeHostSummary('remote-b', 'connected', 'Old label')]))
    }))
    const client = createQueryClient()
    client.setQueryData(mainQueryKeys.hosts, makeHostsListResponse([makeHostSummary('remote-b', 'connected', 'Old label')]))
    render(<QueryClientProvider client={client}><HostOfflineBanner /></QueryClientProvider>)
    const gwUrl = '/api/v1/hosts/remote-b/api/v1/health'

    await expect(getHealth()).rejects.toThrow(); await act(async () => { await Promise.resolve() })
    expect(document.querySelector('[data-slot="host-offline-banner"]')).toBeNull()
    healthStatus = 200; await getHealth()
    act(() => {
      observeGatewayResponse(gwUrl, new Response('', { status: 404 }))
      observeGatewayResponse(gwUrl, new Response('', { status: 502 }), { code: 'host-unexpected-redirect', error: 'redirect' })
      observeGatewayResponse(gwUrl, new Response('', { status: 400 }), { code: 'host-nested-gateway-unsupported', error: 'nested' })
    })
    expect(document.querySelector('[data-slot="host-offline-banner"]')).toBeNull()

    healthStatus = 502; await expect(getHealth()).rejects.toThrow(); await expect(getHealth()).rejects.toThrow()
    await waitFor(() => expect(document.querySelector('[data-slot="host-offline-banner"]')).not.toBeNull())
    act(() => { syncMainHostState('remote-b', 'connected', Date.now() + 100) })
    expect(document.querySelector('[data-slot="host-offline-banner"]')).not.toBeNull()
    healthStatus = 200; await getHealth()
    await waitFor(() => expect(document.querySelector('[data-slot="host-offline-banner"]')).toBeNull())

    // Delayed in-flight /hosts with a changed host label must keep its start fetchGen and not clear a newer 409.
    let now = Date.now(); const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      deferHosts = true
      const pendingRefetch = client.refetchQueries({ queryKey: mainQueryKeys.hosts, exact: true })
      await waitFor(() => expect(resolveHosts).not.toBeNull())
      act(() => { reportHostGatewayError('remote-b', 'host-paused') })
      now += 100; deferHosts = false
      resolveHosts!(jsonResponse(makeHostsListResponse([makeHostSummary('remote-b', 'connected', 'New label')])))
      await pendingRefetch
    } finally {
      nowSpy.mockRestore()
    }
    await waitFor(() => expect(screen.getByText(/New label is paused/)).toBeTruthy())
  })

  it('triggers VersionReloadNotice from main server health under a host prefix', async () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/' })
    let mainVer = '0.19.0'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input) === '/api/v1/health' ? jsonResponse({ ...makeHealthResponse('local'), version: mainVer }) : jsonResponse({ code: 'host-version-mismatch', error: 'mismatch' }, 409)))
    const client = createQueryClient(); const reload = vi.fn()
    render(<QueryClientProvider client={client}><VersionReloadNotice reload={reload} /></QueryClientProvider>)
    await waitFor(() => expect(client.getQueryData(mainQueryKeys.health)).toBeTruthy())
    mainVer = '0.20.0'
    await act(async () => { await client.refetchQueries({ queryKey: mainQueryKeys.health }) })
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
  })

  it('pauses host-scoped queries offline, keeps main-server reads and immediate mutations working under a prefix, preserves root browser-offline pause, and recovers once', async () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/tasks/run-1/files' })
    let remoteCalls = 0; let mainHostsCalls = 0; let hostMode: 'ok' | 'paused' = 'ok'; let remoteBody = 'cached remote body'
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/v1/hosts') { mainHostsCalls += 1; return jsonResponse(makeHostsListResponse([makeHostSummary('remote-b', hostMode === 'ok' ? 'connected' : 'paused', 'Build Box')])) }
      remoteCalls += 1
      const res = hostMode === 'paused'
        ? jsonResponse({ code: 'host-paused', error: 'Host is paused.' }, 409)
        : url.endsWith('/health')
          ? jsonResponse(makeHealthResponse('demo'))
          : jsonResponse({ type: 'file', path: 'README.md', content: remoteBody, size: 18, binary: false, tooLarge: false })
      Object.defineProperty(res, 'url', { value: `http://127.0.0.1:4173${url}` }); return res
    }))
    let runMutation!: () => Promise<unknown>
    function MechanismProbe() {
      const hosts = useMainHosts({ enabled: true }); const remote = useQuery({ queryKey: ['demo-remote'], queryFn: () => getHealth() }); const mut = useMutation({ mutationFn: () => getHealth() })
      runMutation = () => mut.mutateAsync()
      return <div data-testid="probe">{`${remote.isError ? 'err' : remote.data ? 'ok' : 'pend'}:${remote.fetchStatus}:${hosts.data?.hosts[0]?.state ?? 'none'}`}</div>
    }
    const client = createQueryClient()
    render(<QueryClientProvider client={client}><MemoryRouter basename="/h/remote-b" initialEntries={['/h/remote-b/p/demo/tasks/run-1/files']}><MechanismProbe /><LinkedFilePreview runId="run-1" path="README.md" artifactId={null} /></MemoryRouter></QueryClientProvider>)
    expect(await screen.findByText('cached remote body')).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('probe').textContent).toBe('ok:idle:connected'))

    hostMode = 'paused'
    await deliverQueries(() => client.refetchQueries({ queryKey: ['demo-remote'] }))
    expect(onlineManager.isOnline()).toBe(false); expect(screen.getByTestId('probe').textContent).toMatch(/^ok:/); expect(screen.getByText('cached remote body')).toBeTruthy()

    const callsWhileOffline = remoteCalls; const hostsBefore = mainHostsCalls
    act(() => { void client.invalidateQueries({ queryKey: ['demo-remote'] }) })
    await waitFor(() => expect(screen.getByTestId('probe').textContent).toContain(':paused:'))
    expect(remoteCalls).toBe(callsWhileOffline)
    await act(async () => { await client.refetchQueries({ queryKey: mainQueryKeys.hosts }) })
    expect(mainHostsCalls).toBe(hostsBefore + 1)
    await expect(runMutation()).rejects.toThrow(/paused/i)

    act(() => { window.dispatchEvent(new Event('offline')) })
    hostMode = 'ok'; remoteBody = 'updated remote body'
    await act(async () => { await client.refetchQueries({ queryKey: mainQueryKeys.hosts }) })
    expect(onlineManager.isOnline()).toBe(false)
    const callsBeforeRecover = remoteCalls
    act(() => { window.dispatchEvent(new Event('online')) })
    expect(onlineManager.isOnline()).toBe(true); expect(await screen.findByText('updated remote body')).toBeTruthy(); expect(remoteCalls - callsBeforeRecover).toBeLessThanOrEqual(2); cleanup()

    // Local root preserves TanStack Query's default 'online' mode for both mutations and hostsProjects.
    resetHostConnectionForTests(); resetHostContextForTests(); initHostContext({ pathname: '/' })
    const rootMutFn = vi.fn(async () => 'done'); let triggerRootMut!: () => void
    function RootProbe() {
      const hp = useMainHostsProjects(); const mut = useMutation({ mutationFn: rootMutFn })
      triggerRootMut = () => mut.mutate()
      return <div data-testid="root-probe">{`${hp.fetchStatus}:${mut.isPaused ? 'paused' : mut.isSuccess ? 'ok' : 'idle'}`}</div>
    }
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(makeHostsProjectsResponse({ hosts: [] }))))
    render(<QueryClientProvider client={createQueryClient()}><RootProbe /></QueryClientProvider>)
    await waitFor(() => expect(screen.getByTestId('root-probe').textContent).toBe('idle:idle'))
    act(() => { window.dispatchEvent(new Event('offline')); triggerRootMut() })
    await waitFor(() => expect(screen.getByTestId('root-probe').textContent).toBe('idle:paused'))
    expect(rootMutFn).not.toHaveBeenCalled()
    act(() => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(screen.getByTestId('root-probe').textContent).toBe('idle:ok')); expect(rootMutFn).toHaveBeenCalledTimes(1); cleanup()

    // Finite live reads suppress gateway 409 host states (e.g. Activity never gets unavailableActivity) and pause while offline.
    resetHostConnectionForTests(); resetHostContextForTests(); initHostContext({ pathname: '/h/remote-b/p/demo/activity' })
    const liveValues = vi.fn(); let liveFetches = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      liveFetches += 1
      const res = jsonResponse({ code: 'host-paused', error: 'Host is paused.' }, 409)
      Object.defineProperty(res, 'url', { value: `http://127.0.0.1:4173${String(input)}` }); return res
    }))
    const coord = createLiveCoordinator()
    coord.configure({ apiBase: '/api/v1/hosts/remote-b', bootProject: null })
    const release = coord.subscribe({ kind: 'read', path: '/api/v1/workspace/activity?project=demo', intervalMs: 5_000 }, { value: liveValues })
    coord.invalidateReads()
    await waitFor(() => expect(onlineManager.isOnline()).toBe(false))
    expect(liveValues).not.toHaveBeenCalled()
    const fetchesAtOffline = liveFetches; coord.invalidateReads(); expect(liveFetches).toBe(fetchesAtOffline)
    release(); coord.dispose()
  })
})

describe('S4b UI defect fixes (hearsay-tools/squawk#4541)', () => {
  it('renders UnknownHostRoute and host-lookup-error with flushPadding inside a full-height grid wrapper', async () => {
    initHostContext({ pathname: '/h/missing/p/demo/' })
    let fail = false
    vi.stubGlobal('fetch', vi.fn(async () => fail ? jsonResponse({ error: 'down' }, 503) : jsonResponse(makeHostsListResponse([]))))
    render(<QueryClientProvider client={createQueryClient()}><ThemeProvider><HostBoundary hostId="missing"><div /></HostBoundary></ThemeProvider></QueryClientProvider>)
    await waitFor(() => expect(document.querySelector('[data-route="unknown-host"]')).not.toBeNull())
    const unknown = document.querySelector('[data-route="unknown-host"]') as HTMLElement
    expect(unknown.getAttribute('data-flush-padding')).toBe('true')
    expect(unknown.parentElement?.className).toContain('grid')
    cleanup()
    fail = true
    render(<QueryClientProvider client={createQueryClient()}><ThemeProvider><HostBoundary hostId="missing"><div /></HostBoundary></ThemeProvider></QueryClientProvider>)
    await waitFor(() => expect(document.querySelector('[data-route="host-lookup-error"]')).not.toBeNull())
    const lookupErr = document.querySelector('[data-route="host-lookup-error"]') as HTMLElement
    expect(lookupErr.getAttribute('data-flush-padding')).toBe('true')
    expect(lookupErr.parentElement?.className).toContain('grid')
  })

  it.each([
    { key: 'banner offline overrides stale connected list state', projectsState: 'connected' as HostState, offline: true, activeState: 'unreachable' as const, reportedConnected: false, expected: 'unreachable', previousState: undefined },
    { key: 'banner paused overrides stale connected list state', projectsState: 'connected' as HostState, offline: true, activeState: 'paused' as const, reportedConnected: false, expected: 'paused', previousState: undefined },
    { key: 'connected recovery overrides stale unreachable list state', projectsState: 'unreachable' as HostState, offline: false, activeState: null, reportedConnected: true, expected: 'connected', previousState: undefined },
    { key: 'unreported initial state preserves projects state', projectsState: 'unreachable' as HostState, offline: false, activeState: null, reportedConnected: false, expected: 'unreachable', previousState: undefined },
    { key: 'connecting active state keeps an offline chip source', projectsState: 'unreachable' as HostState, offline: true, activeState: 'connecting' as const, reportedConnected: false, expected: 'connecting', previousState: 'unreachable' as HostState },
    { key: 'connecting active state keeps a degraded chip source', projectsState: 'version-mismatch' as HostState, offline: true, activeState: 'connecting' as const, reportedConnected: false, expected: 'connecting', previousState: 'version-mismatch' as HostState },
    { key: 'paused replacement clears a stale retry source', projectsState: 'connecting' as HostState, entryPreviousState: 'unreachable' as HostState, offline: true, activeState: 'paused' as const, reportedConnected: false, expected: 'paused', previousState: undefined },
    { key: 'connected replacement clears a stale retry source', projectsState: 'connecting' as HostState, entryPreviousState: 'version-mismatch' as HostState, offline: false, activeState: null, reportedConnected: true, expected: 'connected', previousState: undefined },
  ])('toHostsData $key', ({ projectsState, entryPreviousState, offline, activeState, reportedConnected, expected, previousState }) => {
    const response = makeHostsProjectsResponse({
      hosts: [
        { ...makeHostProjectsEntry('remote-b', projectsState, [], 'Build Box'), ...(entryPreviousState === undefined ? {} : { previousState: entryPreviousState }) },
        makeHostProjectsEntry('other', 'paused', [], 'Other'),
      ],
    })
    const result = toHostsData(response, { hostId: 'remote-b', hostLabel: 'Build Box', offline, state: activeState, gatewayCode: null }, reportedConnected)
    expect(result?.hosts.find((h) => h.id === 'remote-b')).toMatchObject({ state: expected, ...(previousState === undefined ? {} : { previousState }) })
    if (previousState === undefined) expect(result?.hosts.find((h) => h.id === 'remote-b')?.previousState).toBeUndefined()
    expect(result?.hosts.find((h) => h.id === 'other')?.state).toBe('paused')
  })

  it('toHostsData preserves entry identity when active state does not change', () => {
    const host = makeHostProjectsEntry('remote-b', 'connecting', [], 'Build Box')
    const response = makeHostsProjectsResponse({ hosts: [host] })
    const result = toHostsData(response, { hostId: 'remote-b', hostLabel: 'Build Box', offline: true, state: 'connecting', gatewayCode: null })
    expect(result?.hosts[0]).toBe(host)
  })

  it('clears composer host-offline submission errors on host recovery while keeping ordinary errors', async () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/tasks/r1' })
    let hostDown = true
    vi.stubGlobal('fetch', vi.fn(async () => hostDown ? jsonResponse({ code: 'host-unreachable', error: 'Host is unreachable.' }, 502) : jsonResponse({})))
    const client = createQueryClient()
    let nextError: Error = new ApiError(502, 'Host is unreachable.', { code: 'host-unreachable' })
    render(
      <QueryClientProvider client={client}>
        <Composer retainDraftUntilSuccess onSubmit={async () => { throw nextError }} />
      </QueryClientProvider>,
    )
    const textarea = screen.getByRole('textbox')
    fireEvent.change(textarea, { target: { value: 'hello' } })
    act(() => { reportHostGatewayError('remote-b', 'host-unreachable'); reportHostGatewayError('remote-b', 'host-unreachable') })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Host is unreachable.')).toBeTruthy()
    hostDown = false
    act(() => { reportHostConnected('remote-b') })
    await waitFor(() => expect(screen.queryByText('Host is unreachable.')).toBeNull())
    expect((textarea as HTMLTextAreaElement).value).toBe('hello')

    // Ordinary non-host errors are preserved across an unrelated offline/recovery cycle,
    // even when they arrive while the host is already degraded.
    nextError = new ApiError(500, 'Remote internal error.')
    act(() => { reportHostGatewayError('remote-b', 'host-unreachable') })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Remote internal error.')).toBeTruthy()
    act(() => { reportHostConnected('remote-b') })
    expect(screen.getByText('Remote internal error.')).toBeTruthy()

    // Single transient host-unreachable cleared via supervisor syncMainHostState notifies recovery too.
    nextError = new ApiError(502, 'Host is unreachable.', { code: 'host-unreachable' })
    resetHostConnectionForTests()
    act(() => { reportHostGatewayError('remote-b', 'host-unreachable') })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Host is unreachable.')).toBeTruthy()
    act(() => { syncMainHostState('remote-b', 'connected', Date.now() + 1_000) })
    await waitFor(() => expect(screen.queryByText('Host is unreachable.')).toBeNull())
  })

  it.each([
    { label: 'gateway 502 host-unreachable', prefixed: true, error: new ApiError(502, 'Host is unreachable.', { code: 'host-unreachable' }), expected: true },
    { label: 'gateway 409 host-paused', prefixed: true, error: new ApiError(409, 'Host is paused.', { code: 'host-paused' }), expected: true },
    { label: 'status-0 transport ApiError on remote host', prefixed: true, error: new ApiError(0, 'cannot reach'), expected: true },
    { label: 'status-0 transport ApiError with hostId at root', prefixed: false, error: new ApiError(0, 'cannot reach', { hostId: 'remote-b' }), expected: true },
    { label: 'wrapped Error with gateway cause', prefixed: true, error: new Error('Session closed.', { cause: new ApiError(502, 'Host is unreachable.', { code: 'host-unreachable' }) }), expected: true },
    { label: 'status-0 ApiError at local root without hostId', prefixed: false, error: new ApiError(0, 'cannot reach'), expected: false },
    { label: 'unrelated TypeError on remote host', prefixed: true, error: new TypeError('Cannot read properties'), expected: false },
    { label: 'remote HTTP 500 error', prefixed: true, error: new ApiError(500, 'Internal error'), expected: false },
    { label: 'remote HTTP 409 non-gateway error', prefixed: true, error: new ApiError(409, 'Conflict'), expected: false },
  ])('isHostConnectionError classifies $label as $expected', ({ prefixed, error, expected }) => {
    if (prefixed) initHostContext({ pathname: '/h/remote-b/p/demo/tasks/r1' })
    else resetHostContextForTests()
    expect(isHostConnectionError(error)).toBe(expected)
  })

  it('clears AskCard and PermissionCard host-offline errors on recovery while keeping non-connection errors', async () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/tasks/r1' })
    let permResponse: Response = jsonResponse({ code: 'host-unreachable', error: 'Host is unreachable.' }, 502)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('permission') ? permResponse : jsonResponse({}),
    ))
    let askActionError: Error = new ApiError(502, 'Host is unreachable.', { code: 'host-unreachable' })
    const client = seedRunners(createQueryClient())
    const waitingRun = makeWaitingApiRun('r1')
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AskCard
            run={waitingRun}
            ask={{
              kind: 'ask',
              id: 'a1',
              resolved: false,
              questions: [{ header: 'Choice', question: 'Pick one', options: [{ label: 'Alpha' }] }],
            }}
            onFinish={async () => { throw askActionError }}
          />
          <PermissionCard
            runId="r1"
            sessionOpen
            permission={{
              kind: 'permission',
              id: 'permission:p1',
              requestId: 'p1',
              title: 'Allow tool',
              status: THREAD_PERMISSION_STATUSES[0],
              options: [{ id: 'allow', label: 'Allow', kind: 'allow_once' }],
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    act(() => { reportHostGatewayError('remote-b', 'host-unreachable'); reportHostGatewayError('remote-b', 'host-unreachable') })
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() => expect(screen.getAllByText('Host is unreachable.')).toHaveLength(2))

    act(() => { reportHostConnected('remote-b') })
    await waitFor(() => expect(screen.queryByText('Host is unreachable.')).toBeNull())

    // Non-connection 500 arriving while host is degraded stays visible after recovery.
    askActionError = new ApiError(500, 'Ask failed remotely.')
    permResponse = jsonResponse({ error: 'Permission failed remotely.' }, 500)
    act(() => { reportHostGatewayError('remote-b', 'host-unreachable') })
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(await screen.findByText('Ask failed remotely.')).toBeTruthy()
    expect(await screen.findByText('Permission failed remotely.')).toBeTruthy()
    act(() => { reportHostConnected('remote-b') })
    expect(screen.getByText('Ask failed remotely.')).toBeTruthy()
    expect(screen.getByText('Permission failed remotely.')).toBeTruthy()
  })
})
