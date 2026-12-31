// real-clock: fixed timestamps, no assertions about wall-clock age.
import type { ApiRun, HostRunsIndexState, ProjectsResponse, RunSummary } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, STEP_KIND, STEP_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { useSyncExternalStore, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { hostRunDetailKey, queryKeys, workspaceQueryKeys } from '@/api/query-keys'
import { createQueryClient } from '@/api/query-client'
import { runsIndexSync } from '@/api/runs-index-sync'
import { ReferenceStatusRegistry } from '@/components/reference-status'
import { StationPageContext } from '@/components/shell-contexts'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { stationData } from '@/lib/station-data'
import { hasUnsentInput } from '@/lib/version-reload'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import {
  makeHealthResponse, makeHostProjectsEntry, makeHostRunsIndexState, makeHostsProjectsResponse, makeHostsRunsIndexResponse, makeProject, makeProjectsResponse,
} from '@/test/multi-host.testkit'
import { WorkspaceFinishedRoute } from '../global-tasks'
import { ProjectFinishedRoute } from '../tasks-overview'

/** The unread results of Hangar over a cockpit that keeps the writes it receives. */

const SEEN = '2026-12-27T13:00:00.000Z'
type Task = ApiRun & { hostId?: string }
const task = (id: string, title: string, hour: number, extra: Partial<Task> = {}): Task => ({
  ...makeRunRecord({
    id, title, createdAt: '2026-12-27T01:00:00.000Z', finishedAt: `2026-12-27T${String(hour).padStart(2, '0')}:00:00.000Z`,
    steps: [{ ...step('s', 'Work', STEP_STATUS.done), sessionId: `session-${id}` }],
  }),
  ...extra,
})
const step = (id: string, name: string, status: ApiRun['steps'][number]['status']): ApiRun['steps'][number] =>
  ({ id, name, kind: STEP_KIND.agent, status, iterations: 1, tokensUsed: 0 })
const failed = (extra: Partial<Task> = {}) => task('bad', 'Migrate the table', 9, { status: RUN_STATUS.failed, error: 'Type check failed\nin two files', ...extra })
const three = () => [failed(), task('new', 'Checkout fix', 11), task('old', 'Nightly health', 10)]

const ACME = makeProject('acme', 'Acme', { repoUrl: 'https://github.com/acme/app' })

let api: InstalledApiRoutes
const clients: QueryClient[] = []
let tasks: Task[] = []
let host: HostRunsIndexState | undefined
let unreadProjects: string[] = []
let eventSeq = 1
/** Answers a write, or lets the cockpit do it. */
let gate: ((url: string) => Response | Promise<Response> | undefined) | undefined
let readList: (() => Response | Promise<Response>) | undefined
let readProjects: (() => Response) | undefined

const summary = (item: Task): RunSummary => toRunSummary(item)
const find = (id: string, hostId?: string) => tasks.find(item => item.id === id && item.hostId === hostId)
function patch(id: string, hostId: string | undefined, change: Partial<Task>) {
  tasks = tasks.map(item => item.id === id && item.hostId === hostId ? { ...item, ...change } : item)
  return jsonResponse(find(id, hostId))
}
let receipts = 0
const NEXT: Record<string, (body: Record<string, unknown>, before: Task) => Partial<Task>> = {
  read: () => ({ seenAt: SEEN }),
  unread: () => ({ seenAt: undefined }),
  archive: (body, { pinned, archiveReceipt }) => body.archived === true
    ? { archived: true, pinned: false, archiveReceipt: { id: `receipt-${++receipts}`, ...(pinned ? { pinned: true as const } : {}) } }
    : { archived: false, pinned: archiveReceipt?.pinned ?? false, archiveReceipt: undefined },
  pin: body => ({ pinned: body.pinned === true }),
  continue: () => ({ status: RUN_STATUS.running, finishedAt: undefined }),
}

/** The refusal of the server when the task is past what the request names. */
function stale(item: Task, { expectedResult, receipt }: Record<string, unknown>): Response | undefined {
  const reason = expectedResult !== undefined && expectedResult !== observedResult(item) ? 'The task has a newer result.'
    : receipt !== undefined && receipt !== item.archiveReceipt?.id ? 'The task was archived again later.' : undefined
  return reason ? jsonResponse({ code: 'stale_result', error: reason }, 409) : undefined
}
const receiptsOf = (ids: string[]) => Object.fromEntries(ids.map(id => [id, `receipt-of-${id}`]))
/** The answer to a bulk archive that took `ids`. */
const bulkAnswer = (ids: string[], skipped: { id: string; reason: string }[] = []) =>
  jsonResponse({ archived: ids.length, ids, pinnedIds: [], receipts: receiptsOf(ids), skipped })

function startCockpit(list: Task[]) {
  tasks = list
  api = installApiRoutes([
    { method: 'POST', path: /\/p\/acme\/runs\/archive-finished$/, respond: ({ body, url }) => {
      const { results } = body as { results: { id: string }[] }
      return gate?.(url) ?? bulkAnswer(results.map(({ id }) => id))
    } },
    { method: 'POST', path: /(?:\/hosts\/(\w+)\/api\/v1)?\/p\/acme\/runs\/(\w+)\/(read|unread|archive|pin|continue)$/, respond: ({ url, body }, match) => {
      const answer = gate?.(url)
      const act = () => {
        const before = find(match![2]!, match![1])!
        const sent = (body ?? {}) as Record<string, unknown>
        const refused = stale(before, sent)
        if (refused) return refused
        const result = patch(match![2]!, match![1], NEXT[match![3]!]!(sent, before))
        return match![3] === 'continue' ? jsonResponse({ continued: true }) : result
      }
      if (answer === undefined) return act()
      return Promise.resolve(answer).then(response => response.ok ? act() : response)
    } },
    { method: 'GET', path: /(?:\/hosts\/(\w+)\/api\/v1)?\/p\/acme\/runs\/(\w+)$/, respond: (_request, match) => jsonResponse(find(match![2]!, match![1])) },
    { path: /\/p\/acme\/run-summaries(\?|$)/, respond: () => readList?.() ?? jsonResponse(tasks.filter(item => !item.hostId).map(summary)) },
    { path: /\/workspace\/runs-index(\?|$)/, respond: () => readList?.() ?? jsonResponse({
      runs: tasks.filter(item => !item.hostId).map(item => ({ ...summary(item), projectId: 'acme' })),
      referenceStatuses: {}, perProjectLimit: 200, truncated: [], unread: unreadProjects, generation: 'g1', eventSeq: 1,
    }) },
    { path: /\/hosts\/projects$/, respond: () => jsonResponse(makeHostsProjectsResponse({
      localProjects: [ACME], hosts: host ? [makeHostProjectsEntry(host.id, host.state, [ACME], host.label)] : [],
    })) },
    { path: /\/hosts\/runs-index(\?|$)/, respond: () => jsonResponse(makeHostsRunsIndexResponse({
      hosts: host ? [host] : [], runs: tasks.flatMap(item => item.hostId ? [{ ...summary(item), projectId: 'acme', hostId: item.hostId }] : []), eventSeq: ++eventSeq,
    })) },
    { path: /\/health$/, respond: () => jsonResponse(makeHealthResponse('acme')) },
    { path: /\/api\/v1\/projects$/, respond: () => readProjects?.() ?? jsonResponse(makeProjectsResponse([ACME])) },
    { path: /\/providers/, respond: () => jsonResponse({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] }) },
    { path: /\/runners$/, respond: () => jsonResponse({ runners: [] }) },
    { path: /./, respond: () => jsonResponse({ runs: [], nextCursor: null, truncated: [] }) },
  ])
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})
afterEach(async () => {
  for (const dismiss of document.querySelectorAll('[data-slot="refused-note"] button')) fireEvent.click(dismiss)
  cleanup()
  // Drafts outlive a page. Confirm the empty list with a missing task on detail.
  api.prepend({ method: 'GET', path: /\/runs\/[^/]+$/, respond: () => jsonResponse({ error: 'not found' }, 404) })
  for (const client of clients.splice(0)) {
    await client.fetchQuery({ queryKey: queryKeys.runs.list('acme'), queryFn: () => [], staleTime: 0 })
    await client.fetchQuery({ queryKey: hostRunDetailKey('lab', 'acme', 'bad'), queryFn: () => failed({ archived: true }), staleTime: 0 })
  }
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
  act(() => resetToasts())
  api.restore()
  host = undefined
  gate = undefined
  readList = undefined
  readProjects = undefined
  unreadProjects = []
  vi.unstubAllGlobals()
})

const PAGES = {
  project: { path: '/p/acme/finished', content: <ProjectScopeProvider projectId="acme"><ProjectFinishedRoute /></ProjectScopeProvider> },
  workspace: { path: '/finished', content: <WorkspaceFinishedRoute /> },
}
/** The counts of the bar over the same list read, as the shell gives them to the heading. */
function Shell({ name, client, children }: { name: keyof typeof PAGES; client: QueryClient; children: ReactNode }) {
  const read = () => name === 'project'
    ? client.getQueryData<RunSummary[]>(queryKeys.runs.list('acme')) : client.getQueryData<{ runs: RunSummary[] }>(workspaceQueryKeys.runsIndex)?.runs
  const runs = useSyncExternalStore(change => client.getQueryCache().subscribe(change), read)
  return <StationPageContext.Provider value={{ data: runs && stationData(runs), unread: !runs, incomplete: false, scopeName: null, otherHosts: null }}>{children}</StationPageContext.Provider>
}
function open(name: keyof typeof PAGES = 'project') {
  const client = createQueryClient()
  clients.push(client)
  const { path, content } = PAGES[name]
  const page = (shown: boolean, elsewhere?: string) => <QueryClientProvider client={client}><ReferenceStatusRegistry><MemoryRouter initialEntries={[path]}><SidebarOriginProvider>
    {shown ? <Shell name={name} client={client}>{content}</Shell> : elsewhere && <ProjectScopeProvider projectId={elsewhere}>{null}</ProjectScopeProvider>}<Toaster />
  </SidebarOriginProvider></MemoryRouter></ReferenceStatusRegistry></QueryClientProvider>
  const view = render(page(true))
  return { client, leave: (elsewhere?: string) => view.rerender(page(false, elsewhere)), back: () => view.rerender(page(true)), refresh: () => act(async () => { await client.invalidateQueries() }) }
}

const frame = () => document.querySelector<HTMLElement>('[data-slot="hangar-result-frame"]')
const openId = () => frame()?.dataset.runId
const closedRows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="hangar-result-row"]')]
const row = (id: string) => closedRows().find(item => item.dataset.runId === id)!
const places = (id: string) => document.querySelectorAll(`[data-slot="hangar-unread"] [data-run-id="${id}"], [data-slot="hangar-read-row"][data-run-id="${id}"]`).length
const readRows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="hangar-read-row"]')]
const readRow = (id: string) => readRows().find(item => item.dataset.runId === id)!
const openMenu = async (id: string) => {
  const trigger = within(readRow(id)).getByRole('button')
  fireEvent.keyDown(trigger, { key: 'Enter' })
  return within(await screen.findByRole('menu'))
}
const archiveRead = async (id: string) => {
  await waitFor(() => expect(readRow(id)).toBeTruthy())
  fireEvent.click((await openMenu(id)).getByRole('menuitem', { name: 'Archive' }))
}
const posts = () => api.requests.filter(({ method }) => method === 'POST').map(({ url }) => url.replace(/^.*?\/api\/v1/, ''))
/** The texts that Retry or Send gave to the task. */
const retried = (id: string) => api.requests.filter(({ method, url }) => method === 'POST' && url.endsWith(`/runs/${id}/continue`)).map(({ body }) => (body as { text?: string }).text)
const details = () => api.requests.filter(({ method, url }) => method === 'GET' && /\/p\/acme\/runs\/\w+$/.test(url)).map(({ url }) => url.split('/').at(-1))
const press = (key: string, extra = {}) => fireEvent.keyDown(document.body, { key, ...extra })
const button = (name: string) => within(frame()!).getByRole('button', { name })
const focused = () => document.activeElement?.getAttribute('data-slot')
const note = () => screen.findByLabelText<HTMLTextAreaElement>('Retry instruction (optional)')

/** Holds the answer to the matching writes until the test gives it. */
function hold(pattern: RegExp) {
  let answer!: (response: Response) => void
  const held = new Promise<Response>(resolve => { answer = resolve })
  gate = url => pattern.test(url) ? held : undefined
  return (response = jsonResponse({})) => act(async () => answer(response))
}

describe.each(['project', 'workspace'] as const)('the unread results of the %s', (name) => {
  it('lists pinned results first, then newest finish, including cancelled but not Tower decisions', async () => {
    startCockpit([
      task('cancel', 'Stopped', 10, { status: RUN_STATUS.cancelled }),
      failed({ seenAt: SEEN }), task('pin', 'Pinned task', 6, { seenAt: SEEN, pinned: true }),
      task('newest', 'Newest task', 11, { seenAt: SEEN }),
      task('decide', 'On Tower', 12, { seenAt: SEEN, cards: [{
        id: '00000000-0000-4000-8000-000000000001', title: 'Choose', kind: 'manual', authority: 'supervisor', blocking: true,
        phase: cardPhaseSchema.enum.open, createdAt: SEEN, updatedAt: SEEN, createdByRunId: 'decide', notify: 'while-open', payload: {},
      }] }),
    ])
    open(name)
    await waitFor(() => expect(readRows().map(item => item.dataset.runId)).toEqual(['pin', 'newest', 'cancel', 'bad']))
    expect(screen.queryByRole('table')).toBeNull()
    expect(within(readRow('bad')).getByRole('img', { name: 'Failed' })).toBeTruthy()
    expect(within(readRow('bad')).getByRole('link', { name: /Failed\s*Migrate the table.*Type check failed/ })).toBeTruthy()
    expect(within(readRow('pin')).getByRole('link', { name: /Finished\s*Pinned\s*Pinned task/ })).toBeTruthy()
    const stopped = within(readRow('cancel'))
    expect(stopped.getByRole('img', { name: 'Cancelled' })).toBeTruthy()
    expect(stopped.getByRole('link', { name: /Cancelled\s*Stopped/ }).getAttribute('href')).toBe('/p/acme/tasks/cancel')
    expect(stopped.getByRole('link').contains(stopped.getByRole('button'))).toBe(false)
    const menu = await openMenu('cancel')
    expect(menu.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Pin', 'Archive'])
  })

  it('waits for a tap before opening a row menu so a swipe can start on the trigger', async () => {
    startCockpit([failed({ seenAt: SEEN })])
    open(name)
    const trigger = await screen.findByRole('button', { name: 'Actions for Migrate the table' })
    fireEvent.pointerDown(trigger, { pointerType: 'touch', button: 0, ctrlKey: false })
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(trigger)
    expect(await screen.findByRole('menuitem', { name: 'Mark unread' })).toBeTruthy()
  })

  it('keeps the pin trigger focusable and leaves other menus working while the request runs', async () => {
    startCockpit([failed({ seenAt: SEEN }), task('next', 'Checkout', 8, { seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    const done = hold(/runs\/bad\/pin$/)
    fireEvent.click((await openMenu('bad')).getByRole('menuitem', { name: 'Pin' }))
    await waitFor(() => expect(posts()).toHaveLength(1))
    const trigger = within(readRow('bad')).getByRole('button')
    expect(trigger.matches(':disabled')).toBe(false)
    expect(trigger.getAttribute('aria-disabled')).toBe('true')
    expect((await openMenu('next')).getByRole('menuitem', { name: 'Archive' }).matches('[data-disabled]')).toBe(false)
    await done()
  })

  it.each(['Mark unread', 'Archive'])('moves focus to the next task link after %s removes its row', async action => {
    startCockpit([failed({ seenAt: SEEN }), task('next', 'Checkout', 8, { seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    fireEvent.click((await openMenu('bad')).getByRole('menuitem', { name: action }))
    await waitFor(() => expect(readRow('bad')).toBeUndefined())
    await waitFor(() => expect(document.activeElement).toBe(within(readRow('next')).getByRole('link')))
  })

  it.each(['Pin', 'Mark unread', 'Archive'])('names the task when %s fails after leaving the page', async label => {
    startCockpit([failed({ seenAt: SEEN })])
    const page = open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    const done = hold(/runs\/bad\//)
    fireEvent.click((await openMenu('bad')).getByRole('menuitem', { name: label }))
    await waitFor(() => expect(posts()).toHaveLength(1))
    page.leave()
    await done(jsonResponse({ error: 'Write refused' }, 409))
    expect((await screen.findByText(/Write refused/)).textContent).toContain('Migrate the table')
  })

  it.each([true, false])('brings back a read result with its pin (%s) after the user opened another project', async pinned => {
    startCockpit([failed({ seenAt: SEEN, pinned }), task('next', 'Checkout', 8, { seenAt: SEEN })])
    const page = open(name)
    await archiveRead('bad')
    expect(await screen.findByText('Archived "Migrate the table"')).toBeTruthy()
    expect(find('bad')).toMatchObject({ archived: true, pinned: false })
    page.leave('other')
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(find('bad')).toMatchObject({ archived: false, pinned }))
    expect(posts()).toEqual(['archive', 'archive'].map(action => `/p/acme/runs/bad/${action}`))
    page.back()
    await waitFor(() => expect(places('bad')).toBe(1))
    expect(document.querySelectorAll('[data-slot="toast"][data-state="open"]')).toHaveLength(0)
  })

  it.each([
    ['fails', () => { gate = () => jsonResponse({ error: 'Write refused' }, 500) }, /Migrate the table: .*Write refused/],
    ['names an older finish', () => { patch('bad', undefined, { error: 'Failed again', resultId: 'second' }) }, /Migrate the table: .*The task has a newer result/],
  ] as const)('offers no Undo when Archive of a read result %s', async (_how, refuse, message) => {
    startCockpit([failed({ seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    refuse()
    await archiveRead('bad')
    expect(await screen.findByText(message)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(screen.queryByText(/^Archived/)).toBeNull()
    expect(find('bad')?.archived).toBe(false)
  })

  it('offers no Undo for a read result when the answer names no archive', async () => {
    startCockpit([failed({ seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(readRow('bad')).toBeTruthy())
    api.prepend({ method: 'POST', path: /\/runs\/bad\/archive$/, respond: () => patch('bad', undefined, { archived: true }) })
    await archiveRead('bad')
    expect(await screen.findByText('Archived "Migrate the table"')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('leaves a read result that was restored, unpinned and archived again later', async () => {
    startCockpit([failed({ seenAt: SEEN, pinned: true })])
    open(name)
    await archiveRead('bad')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    patch('bad', undefined, { archived: true, pinned: false, archiveReceipt: { id: 'later' } })
    fireEvent.click(undo)
    const refused = await screen.findByText('Migrate the table: The task was archived again later.')
    expect(within(refused.closest<HTMLElement>('[data-slot="toast"]')!).queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(find('bad')).toMatchObject({ archived: true, pinned: false, archiveReceipt: { id: 'later' } })
  })

  it('treats a result marked unread after Mark all read as unread even when the finish did not change', async () => {
    startCockpit([task('old', 'Health', 9)])
    const page = open(name)
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read 1' }))
    await screen.findByRole('region', { name: 'No unread results' })
    fireEvent.click((await openMenu('old')).getByRole('menuitem', { name: 'Mark unread' }))
    await waitFor(() => expect(openId()).toBe('old'))
    tasks.push(task('new', 'Checkout', 10))
    await page.refresh()
    await waitFor(() => expect(row('new')).toBeTruthy())
    patch('old', undefined, { seenAt: SEEN })
    await page.refresh()
    expect(await screen.findByText('This result is no longer unread.')).toBeTruthy()
    expect(button('Next')).toBeTruthy()
  })

  it('moves a read result to unread without replacing the open frame, text or focus', async () => {
    startCockpit([failed(), failed({ id: 'later', title: 'Later failure', finishedAt: SEEN, seenAt: SEEN })])
    open(name)
    const field = await note()
    fireEvent.change(field, { target: { value: 'Save this note' } })
    const menu = await openMenu('later')
    const done = hold(/later\/unread$/)
    fireEvent.click(menu.getByRole('menuitem', { name: 'Mark unread' }))
    await waitFor(() => expect(posts()).toEqual(['/p/acme/runs/later/unread']))
    field.focus()
    await done()
    await waitFor(() => expect(row('later')).toBeTruthy())
    expect(places('later')).toBe(1)
    expect(find('later')?.finishedAt).toBe(SEEN)
    expect(openId()).toBe('bad')
    expect(await note()).toBe(field)
    expect(field.value).toBe('Save this note')
    expect(document.activeElement).toBe(field)
  })

  it('archives only matching read roots, not workers, and keeps the heading count of the bar', async () => {
    const parent = '74c3c0d8-cf52-4229-9af0-40163bd57590'
    const child = '4b2d1366-bf60-4de5-8e10-5127ca0514c5'
    const worker = task(child, 'Checkout worker', 9, { delegation: {
      role: 'worker', parentRunId: parent, permissions: [],
      workspace: { kind: 'shared', ownerRunId: child, hostRunId: parent, resourceId: child, path: '.', baselineSha: 'a'.repeat(40) },
    } })
    startCockpit([...three(), worker, task(parent, 'Checkout parent', 8, { seenAt: SEEN }), task('hidden', 'Other task', 7, { seenAt: SEEN })])
    open(name)
    await note()
    const heading = () => screen.getByRole('heading', { level: 1 }).textContent
    expect(heading()).toBe('1 failed result to read')
    fireEvent.change(screen.getByRole('textbox', { name: /^Search/ }), { target: { value: 'checkout' } })
    await waitFor(() => expect(openId()).toBe('new'))
    expect(heading()).toBe('1 failed result to read')
    expect(places(child)).toBe(0)
    gate = () => bulkAnswer([parent])
    fireEvent.click(screen.getByRole('button', { name: 'Archive read results 1' }))
    await screen.findByRole('button', { name: 'Undo' })
    expect(api.requests.filter(r => r.method === 'POST').map(r => r.body)).toEqual([{ results: [{ id: parent, expectedResult: observedResult(find(parent)!) }] }])
    expect(screen.getByText('Archived 1 task')).toBeTruthy()
    expect(heading()).toBe('1 failed result to read')
  })

  it('Undo after leaving takes back only the returned archives, each by its receipt', async () => {
    startCockpit(['one', 'two', 'skipped'].map(id => task(id, id, 8, { seenAt: SEEN })))
    const page = open(name)
    gate = () => {
      for (const id of ['one', 'two']) patch(id, undefined, { archived: true, archiveReceipt: { id: `receipt-of-${id}`, ...(id === 'two' ? { pinned: true } : {}) } })
      return bulkAnswer(['one', 'two'], [{ id: 'skipped', reason: 'The task has a newer result.' }])
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 3' }))
    const undo = await screen.findByRole('button', { name: 'Undo' })
    expect(screen.getByText(/Archived 2 tasks/).textContent).toBe('Archived 2 tasks\nNot archived:\nskipped: The task has a newer result.')
    expect(places('skipped')).toBe(1)
    page.leave()
    gate = undefined
    fireEvent.click(undo)
    await waitFor(() => expect(posts()).toHaveLength(3))
    expect(posts().slice(1).sort()).toEqual(['/p/acme/runs/one/archive', '/p/acme/runs/two/archive'])
    expect(find('two')?.pinned).toBe(true)
  })

  it('reads the list again after losing an archive response and never offers a guessed Undo', async () => {
    startCockpit([task('lost', 'Lost answer', 8, { seenAt: SEEN })])
    open(name)
    gate = () => {
      patch('lost', undefined, { archived: true })
      return jsonResponse({ error: 'Response lost' }, 503)
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 1' }))
    const notice = await screen.findByText(/Response lost/)
    await waitFor(() => expect(places('lost')).toBe(0))
    expect(notice.textContent).not.toContain('No results archived')
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('retries a refused bulk Undo only for the task still missing and restores its pin', async () => {
    startCockpit(['one', 'two'].map(id => task(id, id, 8, { seenAt: SEEN, pinned: id === 'two' })))
    open(name)
    gate = () => {
      for (const id of ['one', 'two']) patch(id, undefined, { archived: true, pinned: false, archiveReceipt: { id: `receipt-of-${id}`, ...(id === 'two' ? { pinned: true } : {}) } })
      return bulkAnswer(['one', 'two'])
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Archive read results 2' }))
    const undo = await screen.findByRole('button', { name: 'Undo' })
    gate = url => url.endsWith('/two/archive') ? jsonResponse({ error: 'Not now' }, 409) : undefined
    fireEvent.click(undo)
    const failure = (await screen.findByText(/Not now/)).closest<HTMLElement>('[data-slot="toast"]')!
    await waitFor(() => expect(places('one')).toBe(1))
    expect(places('two')).toBe(0)
    gate = undefined
    fireEvent.click(within(failure).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(places('two')).toBe(1))
    expect(posts().slice(1)).toEqual(['one/archive', 'two/archive', 'two/archive'].map(path => `/p/acme/runs/${path}`))
    expect(find('two')?.pinned).toBe(true)
  })

  it('leaves the unsent note of a result read elsewhere in its frame through bulk archive and Undo', async () => {
    startCockpit([failed()])
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this text' } })
    patch('bad', undefined, { seenAt: SEEN })
    await page.refresh()
    const unsent = await screen.findByLabelText<HTMLTextAreaElement>('Unsent note')
    gate = () => {
      patch('bad', undefined, { archived: true, archiveReceipt: { id: 'receipt-of-bad' } })
      return bulkAnswer(['bad'])
    }
    fireEvent.click(screen.getByRole('button', { name: 'Archive read results 1' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Archive read results/ })).toBeNull())
    expect(unsent.value).toBe('Keep this text')
    gate = undefined
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByRole('button', { name: 'Archive read results 1' })
    expect(screen.getByLabelText('Unsent note')).toBe(unsent)
    expect(unsent.value).toBe('Keep this text')
    expect(hasUnsentInput()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(hasUnsentInput()).toBe(false)
  })

  it('opens the first failed result in place and has a row for each other one', async () => {
    startCockpit([...three(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open(name)
    await waitFor(() => expect(openId()).toBe('bad'))
    expect(closedRows().map(item => item.dataset.runId)).toEqual(['new', 'old'])
    expect(['bad', 'new', 'old', 'seen'].map(places)).toEqual([1, 1, 1, 1])
    expect(row('seen')).toBeUndefined()
    expect(document.querySelector('[data-slot="result-error"]')?.textContent).toBe('Type check failed\nin two files')
  })

  it('sends no write for a click, J or K, and asks for the detail of the open result once', async () => {
    startCockpit(three())
    open(name)
    await note()
    press('j')
    expect(openId()).toBe('new')
    await waitFor(() => expect(details()).toEqual(['bad', 'new']))
    // A held key moves one result, so the results that it would pass send nothing.
    press('j', { repeat: true })
    press('j', { repeat: true })
    expect(openId()).toBe('new')
    press('k')
    fireEvent.click(row('old'))
    await waitFor(() => expect(openId()).toBe('old'))
    expect(focused()).toBe('hangar-focus')
    await waitFor(() => expect(details()).toEqual(['bad', 'new', 'bad', 'old']))
    expect(posts()).toEqual([])
  })

  it.each([
    ['Mark read', '/p/acme/runs/bad/read'], ['Archive', '/p/acme/runs/bad/archive'], ['Retry', '/p/acme/runs/bad/continue'],
  ])('%s takes the open result away, opens the next one and gives it the focus', async (action, path) => {
    startCockpit(three())
    open(name)
    await note()
    const control = button(action)
    await waitFor(() => expect(control.matches(':disabled')).toBe(false))
    control.focus()
    fireEvent.click(control)
    await waitFor(() => expect(openId()).toBe('new'))
    expect(posts()).toEqual([path])
    await waitFor(() => expect(focused()).toBe('hangar-focus'))
    await waitFor(() => expect(closedRows().map(item => item.dataset.runId)).toEqual(['old']))
    expect(places('bad')).toBe(action === 'Mark read' ? 1 : 0)
  })

  it('has the result in exactly one place until the list says that it is read', async () => {
    startCockpit(three())
    open(name)
    await note()
    const counts = new Set<number>()
    const watch = new MutationObserver(() => counts.add(places('bad')))
    watch.observe(document.body, { subtree: true, childList: true, attributes: true })
    const answer = hold(/bad\/read$/)
    fireEvent.click(button('Mark read'))
    expect(openId()).toBe('bad')
    await answer()
    await waitFor(() => expect(row('bad')).toBeUndefined())
    await waitFor(() => expect(places('bad')).toBe(1))
    watch.disconnect()
    expect([...counts]).toEqual([1])
  })

  it('keeps the result, its text and the reason when the server refuses', async () => {
    startCockpit(three())
    open(name)
    fireEvent.change(await note(), { target: { value: 'Try the other table' } })
    gate = () => jsonResponse({ error: 'Not now' }, 409)
    for (const action of ['Mark read', 'Archive', 'Retry']) {
      await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
      fireEvent.click(button(action))
      expect((await within(frame()!).findByRole('alert')).textContent).toContain('Not now')
    }
    expect(openId()).toBe('bad')
    expect((await note()).value).toBe('Try the other table')
  })

  it('archives with E, once, and Undo brings back the result, its pin and its text', async () => {
    startCockpit([failed({ pinned: true }), ...three().slice(1)])
    open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    press('e')
    press('e', { repeat: true })
    await waitFor(() => expect(openId()).toBe('new'))
    expect(await screen.findByText('Archived "Migrate the table"')).toBeTruthy()
    await waitFor(() => expect(row('bad')).toBeUndefined())
    expect(hasUnsentInput()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(row('bad')).toBeTruthy())
    expect(posts()).toEqual(['archive', 'archive'].map(action => `/p/acme/runs/bad/${action}`))
    expect(find('bad')).toMatchObject({ archived: false, pinned: true })
    expect(openId()).toBe('new')
    fireEvent.click(row('bad'))
    expect((await note()).value).toBe('Keep this')
  })

  it.each(['Mark read', 'Archive', 'Retry'])('%s of a result that is not the newest changes nothing, says why and keeps the text', async (action) => {
    startCockpit(three())
    open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    // The page has not read the second failure yet. It came at the same time as the first.
    patch('bad', undefined, { error: 'Failed again', resultId: 'second' })
    button(action).focus()
    fireEvent.click(button(action))
    const reason = await screen.findByText(/Migrate the table: The task has a newer result\./)
    expect(reason.closest('[role="alert"]')).toBeTruthy()
    expect((await screen.findByLabelText<HTMLTextAreaElement>('Unsent note')).value).toBe('Keep this')
    expect(find('bad')).toMatchObject({ status: RUN_STATUS.failed, archived: false })
    expect(find('bad')?.seenAt).toBeUndefined()
    // It never tries the newer result by itself. The user has to open that one.
    expect(posts()).toHaveLength(1)
    await waitFor(() => expect(row('bad')?.textContent).toContain('Failed again'))
    // The pressed button is gone with the old result.
    expect(focused()).toBe('hangar-focus')
    fireEvent.click(row('bad'))
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    fireEvent.click(button(action))
    await waitFor(() => expect(posts()).toHaveLength(2))
    expect(find('bad')).toMatchObject({ 'Mark read': { seenAt: SEEN }, Archive: { archived: true }, Retry: { status: RUN_STATUS.running } }[action]!)
  })

  it('Undo leaves a task that was archived again later, and says so', async () => {
    startCockpit(three())
    open(name)
    await note()
    press('e')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    patch('bad', undefined, { archiveReceipt: { id: 'later' } })
    fireEvent.click(undo)
    const refused = await screen.findByText('Migrate the table: The task was archived again later.')
    expect(find('bad')?.archived).toBe(true)
    expect(within(refused.closest<HTMLElement>('[data-slot="toast"]')!).queryByRole('button', { name: 'Undo' })).toBeNull()
  })

  it('takes E in the note as a letter', async () => {
    startCockpit(three())
    open(name)
    fireEvent.keyDown(await note(), { key: 'e' })
    expect(posts()).toEqual([])
  })

  it('names the task when Undo is refused after the user left the page', async () => {
    startCockpit(three())
    const page = open(name)
    await note()
    press('e')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    page.leave()
    gate = () => jsonResponse({ error: 'Not now' }, 409)
    fireEvent.click(undo)
    expect(await screen.findByText(/Migrate the table: .*Not now/)).toBeTruthy()
  })

  it('keeps typed text with its result over a move, the archive and a reopened page', async () => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'For this one' } })
    press('j')
    const other = await screen.findByLabelText<HTMLTextAreaElement>('Message to continue the task')
    expect(other.value).toBe('')
    expect(button('Send').matches(':disabled')).toBe(true)
    press('k')
    expect((await note()).value).toBe('For this one')
    fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="archived"]')!)
    await waitFor(() => expect(frame()).toBeNull())
    expect(screen.queryByRole('button', { name: /Mark all read/ })).toBeNull()
    fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="active"]')!)
    expect((await note()).value).toBe('For this one')
    page.leave()
    expect(hasUnsentInput()).toBe(true)
  })

  it('has the number of the bar in the heading after each action', async () => {
    startCockpit([...three(), failed({ id: 'worse', finishedAt: '2026-12-27T08:00:00.000Z' })])
    open(name)
    const heading = () => screen.getByRole('heading', { level: 1 }).textContent
    await note()
    expect(heading()).toBe('2 failed results to read')
    const act = async (action: string, next: string, title: string) => {
      const control = button(action)
      await waitFor(() => expect(control.matches(':disabled')).toBe(false))
      fireEvent.click(control)
      await waitFor(() => expect(openId()).toBe(next))
      await waitFor(() => expect(heading()).toBe(title))
    }
    await act('Retry', 'worse', '1 failed result to read')
    await act('Mark read', 'new', '2 unread results')
    await act('Archive', 'old', '1 unread result')
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read 1' }))
    await waitFor(() => expect(heading()).toBe('No unread results'))
  })

  it('gives the focus to the empty column after the last action', async () => {
    startCockpit([failed(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open(name)
    await note()
    button('Mark read').focus()
    fireEvent.click(button('Mark read'))
    const region = await screen.findByRole('region', { name: 'No unread results' })
    await waitFor(() => expect(document.activeElement).toBe(region))
    expect(region.textContent).toBe('New results appear here.')
  })

  it('leaves the focus in the search field when an action ends after the user went there', async () => {
    startCockpit(three())
    open(name)
    await note()
    const answer = hold(/bad\/archive$/)
    fireEvent.click(button('Archive'))
    const search = screen.getByRole('textbox', { name: /^Search/ })
    search.focus()
    await answer()
    await waitFor(() => expect(openId()).toBe('new'))
    expect(document.activeElement).toBe(search)
  })

  it('narrows the results with the search, without a notice, a lost note or a moved focus', async () => {
    startCockpit([...three(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open(name)
    fireEvent.change(await note(), { target: { value: 'Still here' } })
    const search = screen.getByRole<HTMLInputElement>('textbox', { name: /^Search/ })
    const type = (value: string) => { search.focus(); fireEvent.change(search, { target: { value } }) }
    type('checkout')
    await waitFor(() => expect(openId()).toBe('new'))
    expect(closedRows()).toEqual([])
    expect(screen.queryByText(/no longer unread/)).toBeNull()
    expect(document.activeElement).toBe(search)
    expect(screen.getByRole('button', { name: 'Mark all read 1' })).toBeTruthy()
    type('nothing like this')
    expect(await screen.findByText('No unread result matches the search and the filters.')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'No unread results' })).toBeNull()
    expect(document.activeElement).toBe(search)
    type('')
    await waitFor(() => expect(openId()).toBe('bad'))
    expect((await note()).value).toBe('Still here')
    expect(document.activeElement).toBe(search)
  })

  it('asks before Mark all read takes a failed result, and marks exactly the results in view', async () => {
    startCockpit(three())
    open(name)
    await note()
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark 3 results as read?' })
    expect(dialog.textContent).toContain('1 of them failed.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(posts()).toEqual([])
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Mark all read 3' })))
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    // A result that finishes while the question is open is not in the answer.
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Mark all read' }))
    tasks = [...tasks, task('late', 'Just finished', 12)]
    await waitFor(() => expect(openId()).toBe('late'))
    expect(posts().sort()).toEqual(['bad', 'new', 'old'].map(id => `/p/acme/runs/${id}/read`))
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read 1' }))
    await screen.findByRole('region', { name: 'No unread results' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('keeps the focus on Mark all read while the marks are on their way, and takes no second press', async () => {
    startCockpit(three())
    open(name)
    await note()
    const answers: (() => void)[] = []
    gate = url => new Promise(resolve => answers.push(() => resolve(jsonResponse({ error: 'Not now' }, url.includes('/bad/') ? 409 : 200))))
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Mark all read' }))
    await waitFor(() => expect(answers).toHaveLength(3))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    const all = screen.getByRole('button', { name: 'Mark all read 3' })
    expect(document.activeElement).toBe(all)
    expect([all.getAttribute('aria-disabled'), all.getAttribute('aria-busy')]).toEqual(['true', 'true'])
    fireEvent.click(all)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await act(async () => answers.forEach(answer => answer()))
    expect(await screen.findByText(/Mark all read failed/)).toBeTruthy()
    const left = await screen.findByRole('button', { name: 'Mark all read 1' })
    expect(document.activeElement).toBe(left)
    expect(left.getAttribute('aria-disabled')).toBe('false')
    expect(posts()).toHaveLength(3)
  })

  it('sends at most four read marks at a time and marks every result', async () => {
    startCockpit(Array.from({ length: 11 }, (_, index) => task(`t${index}`, `Task ${index}`, index + 1)))
    open(name)
    await waitFor(() => expect(closedRows()).toHaveLength(10))
    const waiting: (() => void)[] = []
    let most = 0
    gate = () => new Promise(resolve => {
      waiting.push(() => resolve(jsonResponse({})))
      most = Math.max(most, waiting.length)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 11' }))
    await waitFor(() => expect(waiting).toHaveLength(4))
    while (posts().length < 11 || waiting.length > 0) {
      const sent = posts().length
      await act(async () => waiting.shift()?.())
      if (sent < 11) await waitFor(() => expect(posts()).toHaveLength(sent + 1))
    }
    expect(most).toBe(4)
    expect(new Set(posts()).size).toBe(11)
    await waitFor(() => expect(frame()).toBeNull())
    expect(tasks.every(item => item.seenAt === SEEN)).toBe(true)
  })

  it.each(['results', 'archive'])('marks no new failure of a task that finished again while its read mark waited on %s', async view => {
    startCockpit(Array.from({ length: 6 }, (_, index) => task(`t${index}`, `Task ${index}`, index + 1)))
    const page = open(name)
    await waitFor(() => expect(closedRows()).toHaveLength(5))
    const waiting: (() => void)[] = []
    gate = () => new Promise(resolve => { waiting.push(() => resolve(jsonResponse({}))) })
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 6' }))
    await waitFor(() => expect(waiting).toHaveLength(4))
    if (view === 'archive') {
      fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="archived"]')!)
      await waitFor(() => expect(frame()).toBeNull())
    }
    patch('t0', undefined, { status: RUN_STATUS.failed, error: 'Failed again', finishedAt: '2026-12-27T12:00:00.000Z' })
    await page.refresh()
    if (view === 'results') await waitFor(() => expect(row('t0').textContent).toContain('Failed again'))
    else await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toContain('1 failed result'))
    gate = undefined
    await act(async () => waiting.forEach(answer => answer()))
    await waitFor(() => expect(find('t1')?.seenAt).toBe(SEEN))
    expect(posts()).toHaveLength(5)
    if (view === 'archive') fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="active"]')!)
    await screen.findByRole('button', { name: 'Mark all read 1' })
    expect(find('t0')?.seenAt).toBeUndefined()
    expect(screen.queryByText(/Mark all read failed/)).toBeNull()
    expect(screen.getByText(/Not marked as read: Task 0: This result is no longer unread\./)).toBeTruthy()
  })

  it('does not say that the other results are read when one of them finished again', async () => {
    startCockpit(Array.from({ length: 6 }, (_, index) => task(`t${index}`, `Task ${index}`, index + 1)))
    const page = open(name)
    await waitFor(() => expect(closedRows()).toHaveLength(5))
    const waiting: (() => void)[] = []
    gate = url => new Promise(resolve => { waiting.push(() => resolve(jsonResponse({ error: 'Not now' }, url.includes('/t5/') ? 409 : 200))) })
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 6' }))
    await waitFor(() => expect(waiting).toHaveLength(4))
    patch('t0', undefined, { finishedAt: '2026-12-27T12:00:00.000Z' })
    await page.refresh()
    await waitFor(() => expect(row('t0').querySelector('time')?.getAttribute('datetime')).toBe('2026-12-27T12:00:00.000Z'))
    gate = undefined
    await act(async () => waiting.forEach(answer => answer()))
    expect((await screen.findByText(/Mark all read failed/)).textContent).not.toContain('The other results are read')
    expect(find('t0')?.seenAt).toBeUndefined()
  })

  it('closes the question when no result is left, and does not open it again for a new one', async () => {
    startCockpit(three())
    const page = open(name)
    await note()
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    await screen.findByRole('alertdialog')
    tasks = tasks.map(item => ({ ...item, seenAt: SEEN }))
    await page.refresh()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    tasks = [...tasks, failed({ id: 'late', finishedAt: '2026-12-27T12:00:00.000Z' })]
    await page.refresh()
    await screen.findByRole('button', { name: 'Mark all read 1' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('marks no result that finished again while the question was open', async () => {
    startCockpit(three())
    const page = open(name)
    await note()
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark 3 results as read?' })
    patch('old', undefined, { status: RUN_STATUS.failed, error: 'Failed again', finishedAt: '2026-12-27T12:00:00.000Z' })
    tasks = [...tasks, task('late', 'Just finished', 12)]
    await page.refresh()
    await waitFor(() => expect(row('late')).toBeTruthy())
    expect(dialog.textContent).toContain('Mark 3 results as read?1 of them failed.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark all read' }))
    await screen.findByRole('button', { name: 'Mark all read 2' })
    expect(posts().sort()).toEqual(['bad', 'new'].map(id => `/p/acme/runs/${id}/read`))
  })

  it.each(['Mark read', 'Archive', 'Retry'])('sends a slow %s once, and its late refusal keeps the text and the open result', async (action) => {
    startCockpit(three())
    open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    const answer = hold(/\/bad\//)
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    fireEvent.click(button(action))
    press('e')
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(true))
    fireEvent.click(button(action))
    press('j')
    expect(openId()).toBe('new')
    await answer(jsonResponse({ error: 'Not now' }, 409))
    expect(await screen.findByText(/Migrate the table: .*Not now/)).toBeTruthy()
    expect(openId()).toBe('new')
    expect(posts()).toHaveLength(1)
    fireEvent.click(row('bad'))
    expect((await note()).value).toBe('Keep this')
  })

  it.each(['Mark read', 'Archive', 'Retry'])('keeps the text of a slow %s that is refused for a newer result after the user went on', async (action) => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    const answer = hold(/\/bad\//)
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    fireEvent.click(button(action))
    press('j')
    expect(openId()).toBe('new')
    patch('bad', undefined, { error: 'Failed again', resultId: 'second' })
    await answer(jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409))
    await page.refresh()
    expect((await screen.findByLabelText<HTMLTextAreaElement>('Unsent note')).value).toBe('Keep this')
    expect(document.querySelector('[data-slot="refused-note"]')?.textContent).toContain('Migrate the table: The task has a newer result.')
    expect(openId()).toBe('new')
    expect(posts()).toHaveLength(1)
  })

  it.each(['Mark read', 'Archive', 'Retry'])('keeps the text of a refused %s when the user goes on before the page has read the newer result', async (action) => {
    startCockpit(three())
    open(name)
    fireEvent.change(await note(), { target: { value: ' Keep this ' } })
    const answer = hold(/\/bad\//)
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    fireEvent.click(button(action))
    // The reads after the refusal still say the older result, so its form stays.
    await answer(jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409))
    await screen.findByText(/Migrate the table: The task has a newer result\./)
    expect(document.querySelector('[data-slot="refused-note"]')).toBeNull()
    expect((await note()).value).toBe(' Keep this ')
    press('j')
    expect(openId()).toBe('new')
    expect((await screen.findByLabelText<HTMLTextAreaElement>('Unsent note')).value).toBe(' Keep this ')
    expect(document.querySelector('[data-slot="refused-note-place"]')?.textContent).toMatch(/^acme/i)
    expect(posts()).toHaveLength(1)
    // The text is only in the notice, so Dismiss ends it although no read closed the result.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(hasUnsentInput()).toBe(false)
    fireEvent.click(row('bad'))
    expect((await note()).value).toBe('')
  })

  it.each([
    ['another row', () => fireEvent.click(row('new')), ['Keep this']],
    ['leaving the page', page => { page.leave(); page.back() }, ['Keep this']],
    ['Next', () => fireEvent.click(button('Next')), []],
  ] satisfies [string, (page: ReturnType<typeof open>) => void, string[]][])('keeps the text of a refused Retry past a gone result unless the user ends it (%s)', async (_way, goOn, kept) => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Keep this' } })
    const answer = hold(/\/bad\//)
    await waitFor(() => expect(button('Retry').matches(':disabled')).toBe(false))
    fireEvent.click(button('Retry'))
    patch('bad', undefined, { error: 'Failed again', resultId: 'second' })
    await answer(jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409))
    await page.refresh()
    const unsent = (place: string) => [...document.querySelectorAll<HTMLTextAreaElement>(`[data-slot="${place}"] [aria-label="Unsent note"]`)].map(({ value }) => value)
    const gone = () => document.querySelectorAll('[data-slot="result-gone"]').length
    const inFrame = () => {
      expect(gone()).toBe(1)
      expect(unsent('result-gone')).toEqual(['Keep this'])
      expect(unsent('refused-note')).toEqual([])
    }
    await waitFor(inFrame)
    // J and K wait until the user has answered the frame.
    press('j')
    press('k')
    inFrame()
    goOn(page)
    await waitFor(() => expect(gone()).toBe(0))
    expect(unsent('refused-note')).toEqual(kept)
    expect(screen.queryAllByDisplayValue('Keep this')).toHaveLength(kept.length)
    expect(hasUnsentInput()).toBe(kept.length > 0)
  })

  it.each(['Mark read', 'Archive', 'Retry'].flatMap(action => [[action, false], [action, true]] as const))(
    'says nothing about an earlier refusal after an accepted %s (the user went on: %s)', async (action, wentOn) => {
      startCockpit(three())
      open(name)
      fireEvent.change(await note(), { target: { value: 'Keep this' } })
      await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
      const refuse = hold(/\/bad\//)
      fireEvent.click(button(action))
      await refuse(jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409))
      await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
      const accept = hold(/\/bad\//)
      fireEvent.click(button(action))
      if (wentOn) press('j')
      await accept(jsonResponse(tasks.find(({ id }) => id === 'bad')))
      await waitFor(() => expect(hasUnsentInput()).toBe(false))
      expect(document.querySelector('[data-slot="refused-note"]')).toBeNull()
      expect(screen.queryByDisplayValue('Keep this')).toBeNull()
    })

  it('opens the thread and a new task in the project of the task', async () => {
    startCockpit([failed(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open(name)
    await note()
    const href = (label: string) => screen.getByRole('link', { name: label }).getAttribute('href')
    expect(href('Open task')).toBe('/p/acme/tasks/bad')
    expect(screen.queryByRole('link', { name: 'New task' })).toBeNull()
    expect(href(name === 'project' ? 'Start another task' : 'Start a task')).toBe('/p/acme/new')
  })

  it('shows the state of a pull request on the row and in the open frame', async () => {
    startCockpit([failed(), task('new', 'Checkout fix', 11, { pullRequestUrl: 'https://github.com/acme/app/pull/412' })])
    api.prepend({ path: /\/p\/acme\/github\/ref-status/, respond: () => jsonResponse({ available: true, prs: { 412: 'ready' }, issues: {}, conflicts: [], recheckAfterMs: null }) })
    open(name)
    await waitFor(() => expect(row('new').textContent).toContain('PR #412 ready to merge'))
    fireEvent.click(row('new'))
    expect(document.querySelector('[data-slot="result-details"]')?.textContent).toContain('PR #412 ready to merge')
  })

  it('keeps a note of a result that was read elsewhere until the user goes on', async () => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Not sent yet' } })
    patch('bad', undefined, { seenAt: SEEN })
    await page.refresh()
    expect(await screen.findByText('This result is no longer unread.')).toBeTruthy()
    expect(screen.getByLabelText('Unsent note')).toHaveProperty('value', 'Not sent yet')
    expect(screen.getByText(/does not reload this page for an update before that/)).toBeTruthy()
    expect(hasUnsentInput()).toBe(true)
    press('e')
    expect(posts()).toEqual([])
    fireEvent.click(button('Next'))
    await waitFor(() => expect(openId()).toBe('new'))
    expect(hasUnsentInput()).toBe(false)
  })

  it.each(['read', 'archived'])('gives the note back to the field when a result %s elsewhere is unread again', async (change) => {
    startCockpit(three())
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'Use the other table' } })
    patch('bad', undefined, change === 'read' ? { seenAt: SEEN } : { archived: true })
    await page.refresh()
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    patch('bad', undefined, { seenAt: undefined, archived: false })
    await page.refresh()
    expect((await note()).value).toBe('Use the other table')
    expect(hasUnsentInput()).toBe(true)
    await waitFor(() => expect(button('Retry').matches(':disabled')).toBe(false))
    fireEvent.click(button('Retry'))
    await waitFor(() => expect(openId()).toBe('new'))
    expect(retried('bad')).toEqual(['Use the other table'])
    expect(hasUnsentInput()).toBe(false)
  })

  it('shows a second failure as a new result with an empty note', async () => {
    startCockpit([failed()])
    const page = open(name)
    fireEvent.change(await note(), { target: { value: 'First try' } })
    await waitFor(() => expect(button('Retry').matches(':disabled')).toBe(false))
    fireEvent.click(button('Retry'))
    await screen.findByRole('region', { name: 'No unread results' })
    patch('bad', undefined, { status: RUN_STATUS.failed, finishedAt: '2026-12-27T12:00:00.000Z' })
    await page.refresh()
    await waitFor(() => expect(openId()).toBe('bad'))
    expect((await note()).value).toBe('')
  })

  it.each(['list', 'detail'])('takes no action for a result that finished again, as soon as the %s says so', async (source) => {
    startCockpit(three())
    const page = open(name)
    await note()
    if (source === 'detail') press('j')
    patch('bad', undefined, { error: 'Failed again', finishedAt: '2026-12-27T12:00:00.000Z' })
    if (source === 'detail') press('k')
    else await page.refresh()
    expect(await screen.findByText('This result is no longer unread.')).toBeTruthy()
    for (const action of ['Mark read', 'Archive', 'Retry']) expect(within(frame()!).queryByRole('button', { name: action })).toBeNull()
    press('e')
    expect(posts()).toEqual([])
    await page.refresh()
    await waitFor(() => expect(row('bad')?.textContent).toContain('Failed again'))
    fireEvent.click(button('Next'))
    await waitFor(() => expect(openId()).toBe('new'))
    expect(find('bad')?.seenAt).toBeUndefined()
  })

  it('names a project that could not be read and never says that nothing is unread', async () => {
    startCockpit([task('seen', 'Seen before', 8, { seenAt: SEEN })])
    const page = open(name)
    await screen.findByRole('region', { name: 'No unread results' })
    page.client.setDefaultOptions({ queries: { ...page.client.getDefaultOptions().queries, retry: false } })
    if (name === 'workspace') unreadProjects = ['acme']
    else readList = () => jsonResponse({ error: 'Down' }, 500)
    await page.refresh()
    expect(await screen.findByText('Could not read 1 project: Acme')).toBeTruthy()
    expect(document.body.textContent).not.toContain('No unread results')
    expect(screen.queryByRole('region', { name: 'No unread results' })).toBeNull()
    expect(screen.getByText('Not all results could be read yet.')).toBeTruthy()
  })
})

describe.each(['index', 'registry'])('All projects after a failed new read of the %s', (source) => {
  const down = () => jsonResponse({ error: 'Down' }, 500)
  const fail = () => { if (source === 'index') readList = down; else readProjects = down }
  const recover = () => { readList = undefined; readProjects = undefined }
  const notice = () => screen.findByText('The task list could not be read again, so it can be old: Down')
  function openWorkspace() {
    const page = open('workspace')
    page.client.setDefaultOptions({ queries: { ...page.client.getDefaultOptions().queries, retry: false } })
    return page
  }

  it.each(['unread', 'read elsewhere'])('keeps the typed note of a result that is %s, through a second failure and Retry', async (state) => {
    startCockpit([...three(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    const page = openWorkspace()
    fireEvent.change(await note(), { target: { value: 'Not sent yet' } })
    const label = state === 'unread' ? 'Retry instruction (optional)' : 'Unsent note'
    if (state !== 'unread') {
      patch('bad', undefined, { seenAt: SEEN })
      await page.refresh()
    }
    const field = await screen.findByLabelText(label)
    expect(document.querySelector('[data-slot="mark-all-read"]')).not.toBeNull()
    runsIndexSync(page.client).ready('g1', 1)
    fail()
    for (let read = 0; read < 2; read += 1) {
      await page.refresh()
      expect(await notice()).toBeTruthy()
      expect(screen.getByLabelText(label)).toBe(field)
      expect(field).toHaveProperty('value', 'Not sent yet')
      expect(document.querySelector('[data-slot="mark-all-read"]')).toBeNull()
      expect(document.querySelector('[data-slot="archive-read-results"]')).toBeNull()
      // A usage tick, a task frame and an edit of a project write the cache. None is a read of the list.
      const title = `Renamed ${read}`
      act(() => {
        const sync = runsIndexSync(page.client)
        sync.usage('acme', { seen: { cpuPct: read + 1, rssBytes: 1, procCount: 1 } })
        sync.flush()
        sync.run('acme', { type: 'run-summary', seq: read + 2, relationships: '', summary: { ...summary(find('seen')!), title } })
        sync.flush()
        page.client.setQueryData<ProjectsResponse>(workspaceQueryKeys.projects, list => list && { ...list, projects: [...list.projects] })
      })
      expect(page.client.getQueryState(source === 'index' ? workspaceQueryKeys.runsIndex : workspaceQueryKeys.projects)?.error).toBeNull()
      expect(await screen.findByText(title)).toBeTruthy()
      expect(await notice()).toBeTruthy()
      expect(screen.getByLabelText(label)).toBe(field)
      expect(field).toHaveProperty('value', 'Not sent yet')
      expect(document.querySelector('[data-slot="mark-all-read"], [data-slot="archive-read-results"]')).toBeNull()
    }
    recover()
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-slot="workspace-unread-notice"]')!).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(document.querySelector('[data-slot="workspace-unread-notice"]')).toBeNull())
    expect(screen.getByLabelText(label)).toBe(field)
    expect(field).toHaveProperty('value', 'Not sent yet')
    expect(document.querySelector('[data-slot="mark-all-read"]')).not.toBeNull()
  })

  it('stays old when only the other list can be read again', async () => {
    startCockpit(three())
    const page = openWorkspace()
    await note()
    const retry = () => fireEvent.click(within(document.querySelector<HTMLElement>('[data-slot="workspace-unread-notice"]')!).getByRole('button', { name: 'Retry' }))
    const other = source === 'index' ? workspaceQueryKeys.projects : workspaceQueryKeys.runsIndex
    readList = readProjects = down
    await page.refresh()
    await waitFor(() => expect(page.client.getQueryState(other)?.status).toBe('error'))
    expect(await notice()).toBeTruthy()
    recover()
    fail()
    retry()
    await waitFor(() => expect(page.client.getQueryState(other)).toMatchObject({ status: 'success', fetchStatus: 'idle' }))
    await waitFor(() => expect(page.client.isFetching()).toBe(0))
    expect(await notice()).toBeTruthy()
    expect(document.querySelector('[data-slot="mark-all-read"]')).toBeNull()
    recover()
    retry()
    await waitFor(() => expect(document.querySelector('[data-slot="workspace-unread-notice"]')).toBeNull())
    expect(document.querySelector('[data-slot="mark-all-read"]')).not.toBeNull()
  })

  it('does not say that nothing is unread or read while the list is old', async () => {
    startCockpit([])
    const page = openWorkspace()
    await screen.findByRole('region', { name: 'No unread results' })
    expect(screen.getByText('No read results.')).toBeTruthy()
    fail()
    await page.refresh()
    expect(await notice()).toBeTruthy()
    expect(document.body.textContent).not.toContain('No unread results')
    expect(screen.queryByRole('region', { name: 'No unread results' })).toBeNull()
    expect(screen.queryByText('No read results.')).toBeNull()
    expect(screen.getByText('Not all results could be read yet.')).toBeTruthy()
  })

  it('does not say that nothing matches a search of an old list', async () => {
    startCockpit([...three(), task('seen', 'Seen before', 8, { seenAt: SEEN })])
    const page = openWorkspace()
    await note()
    fireEvent.change(screen.getByLabelText('Search tasks across projects'), { target: { value: 'nowhere' } })
    expect(await screen.findByText('No unread result matches the search and the filters.')).toBeTruthy()
    expect(screen.getByText('No matching tasks')).toBeTruthy()
    fail()
    await page.refresh()
    expect(await notice()).toBeTruthy()
    expect(screen.getByText('Not all results could be read yet.')).toBeTruthy()
    expect(screen.queryByText('No unread result matches the search and the filters.')).toBeNull()
    expect(screen.queryByText('No matching tasks')).toBeNull()
  })

  it('does not say that nothing is read beside an unread result of an old list', async () => {
    startCockpit(three())
    const page = openWorkspace()
    expect(await screen.findByText('No read results.')).toBeTruthy()
    fail()
    await page.refresh()
    expect(await notice()).toBeTruthy()
    expect(screen.queryByText('No read results.')).toBeNull()
  })
})

describe('Archive and Undo on All projects when two hosts have the same project and task ids', () => {
  const HOSTS = [undefined, 'lab'] as const
  it.each(HOSTS.flatMap(owner => (['read', 'unread'] as const).flatMap(state => [true, false].map(pinned => ({ owner, state, pinned })))))(
    'changes only the $state task of $owner (pinned: $pinned)', async ({ owner, state, pinned }) => {
      host = makeHostRunsIndexState('lab', { label: 'Lab' })
      const seen = state === 'read' ? { seenAt: SEEN } : {}
      startCockpit(HOSTS.map(hostId => failed({ ...seen, pinned, title: `On ${hostId ?? 'here'}`, ...(hostId ? { hostId } : {}) })))
      const page = open('workspace')
      const title = `On ${owner ?? 'here'}`
      if (state === 'read') {
        const trigger = await screen.findByRole('button', { name: `Actions for ${title}` })
        fireEvent.keyDown(trigger, { key: 'Enter' })
        fireEvent.click(await screen.findByRole('menuitem', { name: 'Archive' }))
      } else {
        await note()
        const closed = closedRows().find(item => item.textContent?.includes(title))
        if (closed) fireEvent.click(closed)
        await waitFor(() => expect(frame()?.textContent).toContain(title))
        await waitFor(() => expect(button('Archive').matches(':disabled')).toBe(false))
        fireEvent.click(button('Archive'))
      }
      expect(await screen.findByText(`Archived "${title}"`)).toBeTruthy()
      const other = owner ? undefined : 'lab'
      expect(find('bad', owner)).toMatchObject({ archived: true, pinned: false })
      page.leave('other')
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      await waitFor(() => expect(find('bad', owner)).toMatchObject({ archived: false, pinned }))
      const path = `${owner ? '/api/v1/hosts/lab' : ''}/api/v1/p/acme/runs/bad/archive`
      expect(api.requests.filter(({ method }) => method === 'POST').map(({ url }) => url)).toEqual([path, path])
      expect(find('bad', other)).toMatchObject({ archived: false, pinned })
      page.back()
      await waitFor(() => expect(places('bad')).toBe(2))
    })
})

describe('a list that cannot be read after an accepted action', () => {
  it('is named on the row, which takes no second action', async () => {
    startCockpit(three())
    const { client } = open()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    await note()
    readList = () => jsonResponse({ error: 'Down' }, 500)
    fireEvent.click(button('Mark read'))
    await waitFor(() => expect(openId()).toBe('new'))
    const again = await within(row('bad')).findByRole('button', { name: 'Read again' })
    expect(row('bad').tagName).toBe('DIV')
    expect(screen.getByRole('button', { name: 'Mark all read 2' })).toBeTruthy()
    fireEvent.click(row('bad'))
    press('k')
    expect(openId()).toBe('new')
    readList = undefined
    fireEvent.click(again)
    await waitFor(() => expect(row('bad')).toBeUndefined())
    expect(posts()).toEqual(['/p/acme/runs/bad/read'])
  })

  it('does not blame the search when the last result was read', async () => {
    startCockpit([failed()])
    const { client } = open()
    client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retry: false } })
    await note()
    readList = () => jsonResponse({ error: 'Down' }, 500)
    fireEvent.click(button('Mark read'))
    await within(await waitFor(() => row('bad') ?? expect.fail('The row is not closed.'))).findByRole('button', { name: 'Read again' })
    expect(screen.getByText('Not all results could be read yet.')).toBeTruthy()
    expect(screen.queryByText('No unread result matches the search and the filters.')).toBeNull()
  })

  it('is named on the row of another host too', async () => {
    host = makeHostRunsIndexState('lab', { label: 'Lab' })
    startCockpit([failed({ id: 'far', hostId: 'lab' }), task('far2', 'Second', 8, { hostId: 'lab' })])
    open('workspace')
    await note()
    let down = true
    api.prepend({ path: /\/hosts\/runs-index\?hostId=lab$/, respond: () => down ? jsonResponse({ error: 'Down' }, 503) : undefined })
    fireEvent.click(button('Mark read'))
    await waitFor(() => expect(openId()).toBe('far2'))
    const again = await within(row('far')).findByRole('button', { name: 'Read again' })
    down = false
    fireEvent.click(again)
    await waitFor(() => expect(row('far')).toBeUndefined())
    expect(posts()).toHaveLength(1)
  })
})

describe('a typed note', () => {
  const type = async (value: string) => fireEvent.change(await note(), { target: { value } })
  const readElsewhere = () => patch('bad', undefined, { seenAt: SEEN })
  const unreadElsewhere = () => patch('bad', undefined, { seenAt: undefined })
  /** A read of the list that another page of the cockpit asks for. */
  const reread = ({ client }: { client: QueryClient }) => act(async () => {
    await client.fetchQuery({ queryKey: queryKeys.runs.list('acme'), queryFn: () => tasks.map(summary), staleTime: 0 })
  })

  it('is still in the field when only the detail knew that the result was read elsewhere', async () => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    const reread = () => act(async () => { await page.client.invalidateQueries({ queryKey: queryKeys.runs.detail('bad', 'acme') }) })
    readElsewhere()
    await reread()
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    unreadElsewhere()
    await reread()
    expect((await note()).value).toBe('Use the other table')
  })

  it.each(['Mark read', 'Archive', 'Retry'])('is still in the field after a refused %s that crossed a read elsewhere', async (action) => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    const answer = hold(/\/bad\//)
    fireEvent.click(button(action))
    readElsewhere()
    await page.refresh()
    await answer(jsonResponse({ error: 'Not now' }, 409))
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    unreadElsewhere()
    await page.refresh()
    expect((await note()).value).toBe('Use the other table')
  })

  it('is still in the field when Mark all read took its result and it is unread again', async () => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 3' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all read' }))
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    unreadElsewhere()
    await page.refresh()
    expect((await note()).value).toBe('Use the other table')
  })

  it('goes with the user from a result that is gone, also when the page is left', async () => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    readElsewhere()
    await page.refresh()
    await screen.findByLabelText('Unsent note')
    page.leave()
    expect(hasUnsentInput()).toBe(false)
  })

  it('stays while its project cannot be read, also when the user goes on', async () => {
    startCockpit(three())
    const page = open('workspace')
    await type('Use the other table')
    unreadProjects = ['acme']
    const all = tasks
    tasks = []
    await page.refresh()
    expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Use the other table')
    fireEvent.click(button('Close'))
    unreadProjects = []
    tasks = all
    await page.refresh()
    await waitFor(() => expect(openId()).toBe('bad'))
    expect((await note()).value).toBe('Use the other table')
  })

  it('stays while its host is offline', async () => {
    host = makeHostRunsIndexState('lab', { label: 'Lab' })
    startCockpit([failed({ hostId: 'lab' })])
    const page = open('workspace')
    await type('Use the other table')
    host = makeHostRunsIndexState('lab', { label: 'Lab', state: 'unreachable', stale: true })
    await page.refresh()
    expect(await screen.findByText(/Lab is offline/)).toBeTruthy()
    host = makeHostRunsIndexState('lab', { label: 'Lab' })
    await page.refresh()
    await waitFor(() => expect(screen.queryByText(/Lab is offline/)).toBeNull())
    expect((await note()).value).toBe('Use the other table')
  })

  it('comes back with Undo while an older read of the list still says that the task is archived', async () => {
    host = makeHostRunsIndexState('lab', { label: 'Lab' })
    startCockpit([failed({ hostId: 'lab' }), task('far2', 'Second', 8, { hostId: 'lab' })])
    open('workspace')
    await type('Use the other table')
    const reads: (() => void)[] = []
    api.prepend({ path: /\/hosts\/runs-index\?hostId=lab$/, respond: () => {
      const answer = jsonResponse(makeHostsRunsIndexResponse({
        hosts: [host!], runs: tasks.map(item => ({ ...summary(item), projectId: 'acme', hostId: 'lab' })), eventSeq: ++eventSeq,
      }))
      return new Promise<Response>(resolve => { reads.push(() => resolve(answer)) })
    } })
    press('e')
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(find('bad', 'lab')?.archived).toBe(false))
    await act(async () => reads[0]!())
    await waitFor(() => expect(row('bad')).toBeUndefined())
    await waitFor(() => expect(reads).toHaveLength(2))
    await act(async () => reads[1]!())
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    await waitFor(async () => expect((await note()).value).toBe('Use the other table'))
  })

  it.each(['the next result', 'another page'])('comes back with Undo after a slow Archive that a read overtook while the user went to %s', async (place) => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    const answer = hold(/bad\/archive$/)
    press('e')
    if (place === 'another page') page.leave()
    else press('j')
    patch('bad', undefined, { archived: true })
    await page.refresh()
    await reread(page)
    await answer()
    gate = undefined
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(find('bad')?.archived).toBe(false))
    page.back()
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    await waitFor(async () => expect((await note()).value).toBe('Use the other table'))
  })

  it.each(['Mark read', 'Archive', 'Retry'])('is still there after a slow %s that the server refuses, when a read closed the result meanwhile', async (action) => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    await waitFor(() => expect(button(action).matches(':disabled')).toBe(false))
    const answer = hold(/\/bad\//)
    fireEvent.click(button(action))
    press('j')
    readElsewhere()
    await page.refresh()
    unreadElsewhere()
    await page.refresh()
    await answer(jsonResponse({ error: 'Not now' }, 409))
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    expect((await note()).value).toBe('Use the other table')
  })

  it('comes back when the user presses Undo again after a refused Undo', async () => {
    startCockpit(three())
    open()
    await type('Use the other table')
    press('e')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    await waitFor(() => expect(row('bad')).toBeUndefined())
    gate = () => jsonResponse({ error: 'Not now' }, 409)
    fireEvent.click(undo)
    const refused = await screen.findByText(/Migrate the table: .*Not now/)
    gate = undefined
    fireEvent.click(within(refused.closest('[data-slot="toast"]')!).getByRole('button', { name: 'Undo' }))
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    await waitFor(async () => expect((await note()).value).toBe('Use the other table'))
  })

  it('does not come back over a newer text when Undo is late', async () => {
    startCockpit(three())
    const page = open()
    await type('First words')
    press('e')
    const undo = await screen.findByRole('button', { name: 'Undo' })
    await waitFor(() => expect(row('bad')).toBeUndefined())
    patch('bad', undefined, { archived: false })
    await page.refresh()
    fireEvent.click(await waitFor(() => row('bad') ?? expect.fail('The result is not back.')))
    await type('Newer words')
    fireEvent.click(undo)
    await waitFor(() => expect(posts()).toHaveLength(2))
    await page.refresh()
    expect((await note()).value).toBe('Newer words')
  })

  it('does not stay with a closed result that was read elsewhere', async () => {
    startCockpit(three())
    const page = open()
    await type('Use the other table')
    press('j')
    readElsewhere()
    await page.refresh()
    expect(hasUnsentInput()).toBe(false)
  })
})

describe('the open frame', () => {
  it.each([
    ['its report', { report: { headline: 'Shipped the fix', state: 'All **green**' } }, 'Shipped the fixAll green'],
    ['its closing summary', { doneAccepted: { summary: 'Closed the last gap', at: SEEN } }, 'Closed the last gap'],
    ['no words', {}, 'No summary.'],
  ])('shows a finished task with %s', async (_name, extra, text) => {
    startCockpit([task('new', 'Checkout fix', 11, extra as Partial<Task>)])
    open()
    await screen.findByLabelText('Message to continue the task')
    const shown = () => document.querySelector('[data-slot="result-summary"]') ?? screen.getByText('No summary.')
    // The headline is there first, from the list. The rest comes with the detail.
    await waitFor(() => expect(shown().textContent?.replaceAll('\n', '')).toBe(text))
  })

  it('links only the web addresses of a summary, because the page has no files of the task', async () => {
    startCockpit([task('new', 'Checkout fix', 11, { doneAccepted: { summary: 'See [the pull request](https://github.com/acme/app/pull/7) and [the notes](docs/notes.md).', at: SEEN } } as Partial<Task>)])
    open()
    await waitFor(() => expect(document.querySelector('[data-slot="result-summary"]')?.textContent).toContain('the notes'))
    const links = [...document.querySelectorAll('[data-slot="result-summary"] a')]
    expect(links.map(link => [link.textContent, link.getAttribute('href')])).toEqual([['the pull request', 'https://github.com/acme/app/pull/7']])
  })

  it('names the failed step of a workflow with several steps only', async () => {
    startCockpit([failed({ steps: [step('a', 'Work', STEP_STATUS.done), { ...step('b', 'Verify', STEP_STATUS.failed), sessionId: 'b' }] }), failed({ id: 'one', finishedAt: '2026-12-27T08:00:00.000Z' })])
    open()
    expect(await screen.findByText('Failed in Verify')).toBeTruthy()
    press('j')
    await note()
    expect(within(frame()!).getByText('Failed')).toBeTruthy()
  })

  it('has no field for a task that cannot be continued, says why and keeps the other actions', async () => {
    startCockpit([failed({ steps: [{ ...step('s', 'Work', STEP_STATUS.failed), startedAt: SEEN }] })])
    open()
    expect(await screen.findByText('This task cannot be continued, because it has no saved session.')).toBeTruthy()
    expect(within(frame()!).queryByRole('textbox')).toBeNull()
    expect(within(frame()!).queryByRole('button', { name: 'Retry' })).toBeNull()
    fireEvent.click(button('Mark read'))
    await waitFor(() => expect(posts()).toEqual(['/p/acme/runs/bad/read']))
  })

  it('can still archive when the detail does not load, and loads it on request', async () => {
    startCockpit(three())
    let down = true
    api.prepend({ method: 'GET', path: /\/runs\/bad$/, respond: () => down ? jsonResponse({ error: 'Down' }, 404) : undefined })
    open()
    const reload = await screen.findByRole('button', { name: 'Reload details' }, { timeout: 5000 })
    expect(button('Archive').matches(':disabled')).toBe(false)
    down = false
    fireEvent.click(reload)
    expect(await note()).toBeTruthy()
  })
})

describe('the results of another host', () => {
  const lab = (extra: Partial<HostRunsIndexState> = {}) => makeHostRunsIndexState('lab', { label: 'Lab', ...extra })
  const remote = () => failed({ id: 'far', title: 'Far away', hostId: 'lab' })

  it('puts read results of other hosts last, routes their menus and disables offline rows', async () => {
    host = lab()
    startCockpit([task('near', 'Local', 6, { seenAt: SEEN }), ...['first', 'second', 'third', 'last'].map(id =>
      task(id, id, 11, { seenAt: SEEN, hostId: 'lab', pinned: true }))])
    const page = open('workspace')
    await waitFor(() => expect(readRows()).toHaveLength(5))
    expect(readRows()[0]?.dataset.runId).toBe('near')
    expect(screen.getByRole('heading', { name: 'On other hosts' })).toBeTruthy()
    expect(readRow('first').textContent).toContain('Lab')
    expect(within(readRow('first')).getByRole('link').getAttribute('href')).toBe('/h/lab/p/acme/tasks/first')
    for (const [id, label, action] of [['first', 'Unpin', 'pin'], ['second', 'Mark unread', 'unread'], ['third', 'Archive', 'archive']] as const) {
      const menu = await openMenu(id)
      fireEvent.click(menu.getByRole('menuitem', { name: label }))
      await waitFor(() => expect(api.requests.some(r => r.url === `/api/v1/hosts/lab/api/v1/p/acme/runs/${id}/${action}`)).toBe(true))
      await waitFor(() => expect(within(readRow('last')).getByRole('button').matches(':disabled')).toBe(false))
    }
    host = lab({ state: 'unreachable', stale: true })
    await page.refresh()
    await waitFor(() => expect(readRow('last').textContent).toContain('host is offline'))
    expect(within(readRow('last')).getByRole('button').matches(':disabled')).toBe(true)
    expect(within(readRow('last')).queryByRole('link')).toBeNull()
    expect(posts()).toHaveLength(3)
  })

  it('stand under their own heading and take every action on that host', async () => {
    host = lab()
    startCockpit([task('new', 'Checkout fix', 11), remote(), { ...remote(), id: 'far2', title: 'Second far one' }, { ...remote(), id: 'far3', title: 'Third far one' }])
    open('workspace')
    await waitFor(() => expect(closedRows()).toHaveLength(3))
    expect(openId()).toBe('new')
    const heading = screen.getByRole('heading', { name: 'On other hosts' })
    expect(heading.compareDocumentPosition(frame()!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    expect(heading.compareDocumentPosition(row('far')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(row('far'))
    expect(within(frame()!).getByRole('link', { name: 'Open task' }).getAttribute('href')).toBe('/h/lab/p/acme/tasks/far')
    for (const [id, action, path] of [['far', 'Mark read', 'read'], ['far2', 'Archive', 'archive'], ['far3', 'Retry', 'continue']] as const) {
      await waitFor(() => expect(openId()).toBe(id))
      await note()
      fireEvent.click(button(action))
      await waitFor(() => expect(api.requests.filter(({ method }) => method === 'POST').at(-1)?.url).toContain(`/hosts/lab/api/v1/p/acme/runs/${id}/${path}`))
      await waitFor(() => expect(row(id)).toBeUndefined())
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(find('far2', 'lab')?.archived).toBe(false))
    expect(api.requests.filter(({ method }) => method === 'POST').every(({ url }) => url.includes('/hosts/lab/'))).toBe(true)
  })

  it('show the state of a pull request that their host knows', async () => {
    host = lab()
    startCockpit([task('far', 'Far away', 11, { hostId: 'lab', pullRequestUrl: 'https://github.com/acme/app/pull/7' }), failed({ hostId: 'lab' })])
    api.prepend({ path: /\/hosts\/lab\/api\/v1\/p\/acme\/github\/ref-status/, respond: () => jsonResponse({ available: true, prs: { 7: 'merged' }, issues: {}, conflicts: [], recheckAfterMs: null }) })
    open('workspace')
    await waitFor(() => expect(row('far').textContent).toContain('PR #7 merged'))
  })

  it('has its actions off and says so while that host is offline, and sends it no request', async () => {
    host = lab({ state: 'unreachable', stale: true })
    startCockpit([remote(), task('far2', 'Second task', 8, { hostId: 'lab' })])
    open('workspace')
    await waitFor(() => expect(openId()).toBe('far'))
    expect(row('far2').textContent).toContain('host is offline')
    expect(within(frame()!).getByText('Lab is offline. You can act on this result when it is connected.')).toBeTruthy()
    for (const action of ['Open task', 'Mark read', 'Archive']) expect(button(action).matches(':disabled')).toBe(true)
    press('e')
    expect(posts()).toEqual([])
    expect(details()).toEqual([])
    expect(screen.queryByRole('button', { name: /Mark all read/ })).toBeNull()
  })

  it('names the host that refuses Mark all read and keeps its results', async () => {
    host = lab()
    startCockpit([task('new', 'Checkout fix', 11), { ...task('far', 'Far away', 9), hostId: 'lab' }])
    open('workspace')
    await waitFor(() => expect(closedRows()).toHaveLength(1))
    gate = url => url.includes('/hosts/lab/') ? jsonResponse({ error: 'Tunnel dropped' }, 503) : undefined
    fireEvent.click(screen.getByRole('button', { name: 'Mark all read 2' }))
    await waitFor(() => expect(screen.getAllByRole('alert').map(item => item.textContent).join()).toMatch(/failed on Lab \(.*Tunnel dropped.*\)\. The other results are read\./))
    await waitFor(() => expect(places('far')).toBe(1))
    expect(find('new')?.seenAt).toBe(SEEN)
  })

  it('does not say that nothing is unread before every host has answered', async () => {
    host = lab({ loaded: false })
    startCockpit([task('seen', 'Seen before', 8, { seenAt: SEEN })])
    open('workspace')
    expect(await screen.findByText('Not all results could be read yet.')).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'No unread results' })).toBeNull()
  })
})

it.each([
  ['Mark unread', 'trigger'], ['Archive', 'trigger'], ['Archive', 'search'], ['Archive', 'neighbour'],
])('after a refused %s in the workspace leaves focus on the %s', async (action, target) => {
  startCockpit([failed({ seenAt: SEEN }), task('next', 'Checkout', 8, { seenAt: SEEN }), task('last', 'Keep', 7, { seenAt: SEEN })])
  open('workspace')
  const trigger = await screen.findByRole('button', { name: 'Actions for Migrate the table' })
  trigger.focus()
  const done = hold(/runs\/bad\//)
  fireEvent.click((await openMenu('bad')).getByRole('menuitem', { name: action }))
  await waitFor(() => expect(readRow('bad')).toBeUndefined())
  expect(trigger.isConnected).toBe(false)
  const search = screen.getByRole('textbox', { name: /^Search/ })
  if (target === 'search') search.focus()
  if (target === 'neighbour') {
    fireEvent.change(search, { target: { value: 'Checkout' } })
    await waitFor(() => expect(readRow('last')).toBeUndefined())
  }
  await done(jsonResponse({ error: 'Write refused' }, 409))
  await screen.findByText(/Write refused/)
  if (target === 'neighbour') {
    await waitFor(() => expect(document.activeElement === within(readRow('next')).getByRole('link')).toBe(true))
    expect(readRow('bad')).toBeUndefined()
    return
  }
  const restored = await screen.findByRole('button', { name: 'Actions for Migrate the table' })
  await waitFor(() => expect(document.activeElement === (target === 'search' ? search : restored)).toBe(true))
})

it('keeps the resource columns choice over a visit to results', async () => {
  startCockpit([task('old', 'Checkout', 8, { archived: true })])
  open()
  const archive = () => fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="archived"]')!)
  await screen.findByRole('link', { name: /^Archive/ })
  archive()
  fireEvent.click(await screen.findByRole('button', { name: 'Columns' }))
  fireEvent.click(screen.getByRole('button', { name: 'Resource columns' }))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  const presentation = () => document.querySelector('[data-route="finished"]')?.getAttribute('data-presentation')
  await waitFor(() => expect(presentation()).toBe('resources'))
  fireEvent.click(document.querySelector('[data-slot="hangar-view-link"][data-view="active"]')!)
  await waitFor(() => expect(presentation()).toBe('results'))
  archive()
  await waitFor(() => expect(presentation()).toBe('resources'))
})
