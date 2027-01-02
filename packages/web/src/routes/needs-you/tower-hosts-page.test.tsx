// real-clock: fixed record timestamps, no assertion about age.
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import type { HostRunIndexEntry, HostRunsIndexState, HostState } from '@open-mercato/cezar-api-client'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { mainQueryKeys } from '@/api/hosts'
import { createQueryClient } from '@/api/query-client'
import { AppShellContainer } from '@/components/app-shell-container'
import { ThemeProvider } from '@/components/theme-provider'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { rememberThread } from '@/lib/last-thread'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import { installApiRoutes, jsonResponse, type FetchRoute, type ApiRequest } from '@/test/fetch-routes'
import {
  makeHealthResponse, makeHostProjectsEntry, makeHostRunEntry, makeHostRunsIndexState, makeHostRunSummary, makeHostsProjectsResponse,
  makeHostsRunsIndexResponse, makeProject, makeProjectsResponse,
} from '@/test/multi-host.testkit'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { project, run, snapshot } from '../working/activity.testkit'
import { WorkspaceNeedsYouRoute } from './page'

const at = (hour: number) => `2026-12-31T${String(hour).padStart(2, '0')}:00:00.000Z`
const asks = (hour: number, squawkCode: string) => ({ status: RUN_STATUS.waiting, replySince: at(hour), squawkCode })
const acme = makeProject('acme', 'Acme')
const LOCAL = { ...makeHostRunSummary('t', { title: 'Here', ...asks(3, '0001') }), projectId: 'acme' }
const BUILD_BOX = makeHostRunEntry('build-box', 'acme', 't', { title: 'On build-box', ...asks(1, '0002') })
const LAB = makeHostRunEntry('lab', 'acme', 't', { title: 'On lab', ...asks(2, '0003') })

/** The task `t` of a server. A reply belongs to one wait, so its start must be that of the row. */
const taskSince = (hour: number) => ({ ...makeRunRecord({ id: 't', title: 'Task', runner: 'claude', createdAt: at(0), startedAt: at(0) }), status: RUN_STATUS.waiting, replySince: at(hour), finishBlocked: null })

type Hosts = Record<string, Partial<HostRunsIndexState>>
const directory = (hosts: Hosts) => makeHostsProjectsResponse({ localProjects: [acme], hosts: Object.entries(hosts).map(([id, { state = 'connected' }]) => makeHostProjectsEntry(id, state, [acme])) })
const index = (hosts: Hosts, runs: HostRunIndexEntry[]) => makeHostsRunsIndexResponse({ hosts: Object.entries(hosts).map(([id, over]) => makeHostRunsIndexState(id, over)), runs })
const away = (state: HostState) => ({ state, stale: true })

const nextTask = () => new Promise(resolve => { setTimeout(resolve) }) // bound: the query cache tells its observers in the next task

let routes: ReturnType<typeof installApiRoutes>
function mount({ hosts = {}, runs = [], local = [LOCAL], first = [], width = 'desktop', path = '/needs-you' }: {
  hosts?: Hosts; runs?: HostRunIndexEntry[]; local?: (typeof LOCAL)[]; first?: FetchRoute<ApiRequest>[]; width?: 'desktop' | 'phone'; path?: string
} = {}) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: width === 'desktop' && query === DESKTOP_MEDIA_QUERY, addEventListener: () => {}, removeEventListener: () => {} }))
  const answers: Record<string, unknown> = {
    '/health': makeHealthResponse('acme'),
    '/projects': makeProjectsResponse([acme]),
    '/workspace/config': { resources: { maxParallel: 4 } },
    '/workspace/runs-index': { runs: local, truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
    '/workspace/runners': RUNNERS_RESPONSE,
    '/workspace/ui-state': {},
    '/hosts/projects': directory(hosts),
    '/hosts/runs-index': index(hosts, runs),
  }
  routes = installApiRoutes([...first, { method: 'GET', path: /^\/api\/v1(\/.*)$/, respond: (_request, match) => {
    const answer = answers[match![1]!.split('?')[0]!]
    return answer === undefined ? undefined : jsonResponse(answer)
  } }, { method: 'GET', path: /\/p\/acme\/runs\/t$/, respond: ({ url }) => jsonResponse(taskSince(url.includes('/hosts/lab/') ? 2 : 1)) }])
  const client = createQueryClient()
  render(<QueryClientProvider client={client}><ThemeProvider><MemoryRouter initialEntries={[path]}>
    <ProjectRouteMatcherContext.Provider value={() => null}><AppShellContainer><WorkspaceNeedsYouRoute /></AppShellContainer></ProjectRouteMatcherContext.Provider>
  </MemoryRouter></ThemeProvider></QueryClientProvider>)
  const answer = { projects: (next: Hosts) => client.setQueryData(mainQueryKeys.hostsProjects, directory(next)), index: (next: Hosts, rows = runs) => client.setQueryData(mainQueryKeys.hostsRunsIndex, index(next, rows)) }
  return {
    become: (next: Hosts, rows = runs) => act(async () => {
      answer.projects(next)
      answer.index(next, rows)
      await nextTask()
    }),
    /** Only one of the two reads answers. The server still holds the other. */
    answerOne: (read: keyof typeof answer, next: Hosts) => act(async () => {
      answer[read](next)
      await nextTask()
    }),
  }
}

beforeEach(() => { vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} }) })
afterEach(() => { cleanup(); routes.restore(); vi.unstubAllGlobals(); localStorage.clear(); resetHostContextForTests() })

const heading = () => screen.getByRole('heading', { level: 1 }).textContent
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="needs-you-row"]')]
/** The title of each row and the host it names. */
const listed = () => rows().map(row => [
  (row.querySelector('[data-slot="needs-you-headline"]') ?? row.querySelector('h2'))?.textContent,
  row.querySelector('[data-slot="host-tag"]')?.textContent?.replace('on ', '') ?? null,
])
const barCount = () => document.querySelector('[data-station="needs-you"]')?.textContent
const tabCount = () => document.querySelector('[data-tab="/needs-you"] [data-slot="station-count"]')?.textContent
const notes = () => document.querySelector('[data-slot="tower-host-notes"]')?.textContent?.trim()
const openRow = (title: string) => fireEvent.click(within(rows().find(row => row.textContent?.includes(title))!).getByRole('button', { expanded: false }))
const active = () => document.querySelector<HTMLElement>('[data-slot="needs-you-row"][data-active]')!

it('lists the decisions of all connected hosts, names the host of each, and counts them in the heading, the bar and the project switch', async () => {
  const two = { 'build-box': {}, lab: {} }
  mount({ hosts: two, runs: [LAB, BUILD_BOX] })
  await waitFor(() => expect(heading()).toBe('3 decisions need you'))
  expect(listed()).toEqual([['On build-box', 'build-box'], ['On lab', 'lab'], ['Here', null]])
  expect(barCount()).toMatch(/^Tower3/)
  expect(notes()).toBeUndefined()
  // The code of another host means another task here.
  expect(active().textContent).toContain('0002')
  expect(within(active()).queryByRole('button', { name: /Copy/ })).toBeNull()
  openRow('Here')
  expect(within(active()).getByRole('button', { name: 'Copy @0001' })).toBeTruthy()

  fireEvent.click(document.querySelector('[data-slot="project-switch-button"]')!)
  const all = await waitFor(() => {
    const found = [...document.querySelectorAll('[data-slot="switch-all-projects"]')].map(row => row.textContent)
    expect(found).toHaveLength(3)
    return found
  })
  expect(document.querySelector('[data-slot="switch-all-hosts"]')?.textContent).toMatch(/^All hosts3 tasks need you/)
  expect(all[0]).toMatch(/^All projects1 task needs you/)
  expect(all.slice(1)).toEqual([expect.stringMatching(/^All projects on build-box1 task needs you/), expect.stringMatching(/^All projects on lab1 task needs you/)])
  expect(document.querySelector('[data-slot="elsewhere-chip"]')).toBeNull()
})

it('limits Tower and its counts to this server after switching from a loaded combined index', async () => {
  mount({ hosts: { lab: {} }, runs: [LAB] })
  await waitFor(() => expect(heading()).toBe('2 decisions need you'))
  expect(screen.getByText('Tower · All hosts')).toBeTruthy()
  fireEvent.click(document.querySelector('[data-slot="project-switch-button"]')!)
  fireEvent.click(document.querySelector('[data-slot="switch-all-projects"][data-host-id="local"] a')!)
  await waitFor(() => expect(heading()).toBe('1 decision needs you'))
  expect(listed()).toEqual([['Here', null]])
  expect(barCount()).toMatch(/^Tower1/)
  expect(document.querySelector('[data-station="working"]')?.getAttribute('href')).toBe('/working?scope=local')
  expect(document.querySelector('[data-slot="elsewhere-chip"]')).toBeNull()
  expect(screen.getByText('Tower · All projects')).toBeTruthy()
})

it('has the same list and count on a phone', async () => {
  mount({ hosts: { 'build-box': {}, lab: {} }, runs: [LAB, BUILD_BOX], width: 'phone' })
  await waitFor(() => expect(tabCount()).toMatch(/^3\b/))
  expect(listed().map(([, host]) => host)).toEqual(['build-box', 'lab', null])
  expect(heading()).toBe('3 decisions need you')
})

it('puts the last known decisions of an offline host last, without an answer or a count, and takes them back', async () => {
  const page = mount({ hosts: { 'build-box': {}, lab: {} }, runs: [LAB, BUILD_BOX] })
  await waitFor(() => expect(heading()).toBe('3 decisions need you'))
  fireEvent.change(await within(active()).findByLabelText('Reply to task'), { target: { value: 'Half an answer' } })

  await page.become({ 'build-box': away('unreachable'), lab: {} })
  expect(heading()).toBe('2 decisions need you')
  expect(barCount()).toMatch(/^Tower2/)
  expect(notes()).toBe('1 more on build-box, offline.')
  expect(listed()).toEqual([['On lab', 'lab'], ['Here', null], ['On build-box', 'build-boxoffline']])
  // The row stays open. It says why there is no answer, and nothing in it reads the host.
  expect(active().textContent).toContain('build-box is not connected (offline), so you cannot answer now.')
  expect(within(active()).queryByRole('textbox')).toBeNull()
  expect(within(active()).queryAllByRole('button').map(({ textContent }) => textContent)).toEqual([])
  expect(within(active()).getByRole('link', { name: /Open task/ }).getAttribute('href')).toBe('/h/build-box/p/acme/tasks/t')
  expect(active().textContent).not.toMatch(/\d of \d/)

  await page.become({ 'build-box': {}, lab: {} })
  expect(heading()).toBe('3 decisions need you')
  await waitFor(() => expect(within(active()).getByLabelText('Reply to task')).toHaveProperty('value', 'Half an answer'))
  fireEvent.change(within(active()).getByLabelText('Reply to task'), { target: { value: '' } })
})

it.each(['projects', 'index'] as const)('names a host offline in the bar exactly while Tower takes no answer for it, when the %s read answers first', async first => {
  const second = first === 'projects' ? 'index' : 'projects'
  const page = mount({ hosts: { lab: {} }, runs: [LAB] })
  await waitFor(() => expect(heading()).toBe('2 decisions need you'))
  const chip = () => document.querySelector('[data-slot="host-chip"]')?.textContent
  const live = ['2 decisions need you', undefined]
  const offline = ['1 decision needs you', 'lab offline']
  // Both parts of the page follow the index, also while the other read still has the old state.
  const steps: [Hosts, typeof live, typeof live][] = [[{ lab: away('unreachable') }, live, offline], [{ lab: {} }, offline, live]]
  for (const [next, before, after] of steps) {
    await page.answerOne(first, next)
    expect([heading(), chip()]).toEqual(first === 'index' ? after : before)
    await page.answerOne(second, next)
    expect([heading(), chip()]).toEqual(after)
  }
})

it('keeps the answers of a connected host that has not confirmed its rows, and does not count them', async () => {
  mount({ hosts: { lab: { stale: true } }, runs: [LAB] })
  await waitFor(() => expect(listed()).toEqual([['On lab', 'labnot confirmed'], ['Here', null]]))
  expect([heading(), notes()]).toEqual(['1 decision needs you', '1 more on lab, not confirmed.'])
  expect(await within(active()).findByLabelText('Reply to task')).toBeTruthy()
})

it('says that nothing needs the user only after every connected host answered; an offline host does not hold it', async () => {
  const page = mount({ hosts: { lab: { loaded: false, stale: true }, attic: { ...away('paused'), loaded: false } }, local: [] })
  await waitFor(() => expect(notes()).toBe('Tasks of attic are not counted: paused. Loading tasks of lab.'))
  expect(heading()).toBe('Needs you')
  expect(screen.getByText('Loading decisions…')).toBeTruthy()
  expect(screen.queryByRole('region', { name: 'No remaining decisions' })).toBeNull()

  await page.become({ lab: {}, attic: { ...away('paused'), loaded: false } }, [])
  expect([heading(), notes()]).toEqual(['No action needed', 'Tasks of attic are not counted: paused.'])
  expect(screen.getByRole('region', { name: 'No remaining decisions' })).toBeTruthy()
  expect(document.querySelector('[data-slot="tower-side-scope"]')).toBeNull()

  await page.become({}, [])
  expect([heading(), notes(), document.querySelector('[data-slot="tower-side-scope"]')]).toEqual(['No action needed', undefined, null])
})

it('shows no loading rows for a host that has not confirmed that it has none', async () => {
  mount({ hosts: { lab: { stale: true } }, local: [] })
  await waitFor(() => expect(notes()).toBe('Tasks of lab are not counted: not confirmed.'))
  expect(heading()).toBe('Needs you')
  expect(screen.queryByText('Loading decisions…')).toBeNull()
  expect(screen.queryByRole('region', { name: 'No remaining decisions' })).toBeNull()
})

it('opens the first decision of all hosts when the page loads, also when a host answers later', async () => {
  const page = mount({ hosts: { lab: {}, 'build-box': { loaded: false, stale: true } }, runs: [LAB] })
  await waitFor(() => expect(listed()).toHaveLength(2))
  expect(active().textContent).toContain('On lab')
  await page.become({ lab: {}, 'build-box': {} }, [LAB, BUILD_BOX])
  expect(active().textContent).toContain('On build-box')
})

it('keeps the open decision under the hands of the user when a host answers later', async () => {
  const page = mount({ hosts: { lab: {}, 'build-box': { loaded: false, stale: true } }, runs: [LAB] })
  await waitFor(() => expect(listed()).toHaveLength(2))
  fireEvent.input(await within(active()).findByLabelText('Reply to task'), { target: { value: 'Half' } })
  await page.become({ lab: {}, 'build-box': {} }, [LAB, BUILD_BOX])
  expect(listed()).toHaveLength(3)
  expect(within(active()).getByLabelText('Reply to task')).toHaveProperty('value', 'Half')
  expect(active().textContent).toContain('On lab')
  fireEvent.input(within(active()).getByLabelText('Reply to task'), { target: { value: '' } })
})

it('does not say that a decision ended when its host only lost its rows', async () => {
  const page = mount({ hosts: { lab: {} }, runs: [LAB], local: [] })
  await waitFor(() => expect(heading()).toBe('1 decision needs you'))
  await page.become({ lab: { loaded: false, stale: true } }, [])
  expect(await screen.findByText(/lab has not confirmed this decision/)).toBeTruthy()
  await page.become({ lab: {} }, [])
  expect(screen.getByText(/This no longer needs you/)).toBeTruthy()
})

it.each(['/hosts/projects', '/hosts/runs-index'])('keeps this server usable and does not say that Tower is clear when %s fails', async path => {
  const broken: FetchRoute<ApiRequest> = { path: new RegExp(`^/api/v1${path}`), respond: () => jsonResponse({ error: 'broken' }, 500) }
  mount({ hosts: { lab: {} }, runs: [LAB], local: [], first: [broken] })
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load the decisions of other hosts.')
  expect(heading()).toBe('Tower is not complete')
  expect(screen.queryByRole('region', { name: 'No remaining decisions' })).toBeNull()
})

it('does not say that the tasks of a connected host load after their read failed', async () => {
  mount({ hosts: { lab: {} }, local: [], first: [{ path: '/api/v1/hosts/runs-index', respond: () => jsonResponse({ error: 'broken' }, 500) }] })
  expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
  expect([heading(), notes()]).toEqual(['Tower is not complete', 'Tasks of lab are not counted: not confirmed.'])
  expect(screen.queryByText('Loading decisions…')).toBeNull()
})

it('does not take the answered task of another host for the last task opened here', async () => {
  rememberThread('acme', { id: 't' })
  const done = { ...LOCAL, status: RUN_STATUS.done, finishedAt: at(4), seenAt: at(4) } as typeof LOCAL
  mount({ hosts: { lab: {} }, runs: [LAB], local: [done], first: [
    { path: '/api/v1/hosts/lab/api/v1/p/acme/runs/t/messages', respond: () => jsonResponse({ delivered: true }) },
  ] })
  await waitFor(() => expect(heading()).toBe('1 decision needs you'))
  fireEvent.change(await within(active()).findByLabelText('Reply to task'), { target: { value: 'Go on' } })
  fireEvent.click(within(active()).getByRole('button', { name: /^(Send|Reply)/ }))
  await waitFor(() => expect(rows()).toHaveLength(0))
  expect(screen.getByRole('link', { name: /Back to last task/ }).getAttribute('href')).toBe('/p/acme/tasks/t')
})

it('says nothing of a failed read of other hosts under a host', async () => {
  initHostContext({ pathname: '/h/lab/needs-you' })
  const own: Record<string, unknown> = {
    '/health': makeHealthResponse('acme'), '/projects': makeProjectsResponse([acme]), '/workspace/config': { resources: { maxParallel: 4 } },
    '/workspace/runs-index': { runs: [], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 },
  }
  mount({ first: [
    { path: /^\/api\/v1\/hosts\/lab\/api\/v1(\/[^?]*)/, respond: (_request, match) => own[match![1]!] === undefined ? undefined : jsonResponse(own[match![1]!]) },
    { path: '/api/v1/hosts/projects', respond: () => jsonResponse({ error: 'broken' }, 404) }, // no retry: the failure is there at once
  ] })
  const read = () => routes.requests.filter(({ url }) => url === '/api/v1/hosts/projects').length
  await waitFor(() => expect(read()).toBe(1))
  await act(nextTask)
  await waitFor(() => expect(heading()).toBe('No action needed'))
  expect(screen.queryByText(/decisions of other hosts/)).toBeNull()
  expect(screen.getByRole('region', { name: 'No remaining decisions' })).toBeTruthy()
})

it('asks for nothing of other hosts without a saved one, and never under a host', async () => {
  mount()
  await waitFor(() => expect(heading()).toBe('1 decision needs you'))
  expect(routes.requests.filter(({ url }) => url.includes('/hosts/')).map(({ url }) => url)).toEqual(['/api/v1/hosts/projects'])
  cleanup()
  routes.restore()

  initHostContext({ pathname: '/h/lab/needs-you' })
  const own = (url: string) => url.replace('/api/v1/hosts/lab', '')
  const ownServer: FetchRoute<ApiRequest> = { path: /^\/api\/v1\/hosts\/lab\/api\/v1(\/.*)$/, respond: request => {
    const path = own(request.url)
    return path.startsWith('/api/v1/workspace/runs-index') ? jsonResponse({ runs: [LOCAL], truncated: [], referenceStatuses: {}, perProjectLimit: 200, generation: 'g', eventSeq: 0 })
      : path.startsWith('/api/v1/projects') ? jsonResponse(makeProjectsResponse([acme]))
      : path.startsWith('/api/v1/workspace/config') ? jsonResponse({ resources: { maxParallel: 4 } })
      : path.startsWith('/api/v1/health') ? jsonResponse(makeHealthResponse('acme')) : undefined
  } }
  mount({ hosts: { lab: {}, 'build-box': {} }, runs: [BUILD_BOX], first: [ownServer] })
  await waitFor(() => expect(heading()).toBe('1 decision needs you'))
  expect(listed()).toEqual([['Here', null]])
  expect(routes.requests.filter(({ url }) => url.includes('/hosts/runs-index'))).toEqual([])
})

it('plots identical task ids with no local projects, and removes stale marks and counts', async () => {
  const wide = vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1440, 900))
  onTestFinished(() => wide.mockRestore())
  const runs = [makeHostRunEntry('lab', 'acme', 't', { title: 'Packaging' }), makeHostRunEntry('build-box', 'acme', 't', { title: 'Pending', status: RUN_STATUS.queued })]
  const page = mount({ local: [], hosts: { lab: {}, 'build-box': {} }, runs, first: [
    { method: 'GET', path: '/api/v1/projects', respond: () => jsonResponse(makeProjectsResponse([])) },
    { method: 'GET', path: '/api/v1/health', respond: () => jsonResponse(makeHealthResponse(null)) },
    { method: 'GET', path: '/api/v1/hosts/lab/api/v1/workspace/activity', respond: () => jsonResponse(snapshot(project({ projectId: 'acme', tasks: [run({ runId: 't', stage: 'verify' })] }))) },
    { method: 'GET', path: '/api/v1/hosts/build-box/api/v1/workspace/activity', respond: () => jsonResponse({}, 503) },
  ] })
  const dial = await screen.findByRole('group', { name: 'Tasks in flight' })
  const marks = within(dial)
  const plotted = () => document.querySelector('[data-slot="tower-scope-legend"] dl')?.textContent
  await marks.findByRole('button', { name: /Packaging · lab · Verify · Running/ })
  const pending = marks.getByRole('button', { name: /Pending · build-box · No stage · Holding/ })
  fireEvent.mouseEnter(pending)
  expect(marks.getByRole('tooltip').textContent).toContain('build-box')
  expect(plotted()).toBe('Running1Holding1')
  await page.become({ lab: {}, 'build-box': { stale: true } })
  expect(plotted()).toBe('Running1Holding0')
  expect(marks.queryByRole('button', { name: /build-box/ })).toBeNull()
})
