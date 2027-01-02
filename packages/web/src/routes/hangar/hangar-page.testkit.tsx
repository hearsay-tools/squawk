import type { ApiRun, HostRunsIndexState, RunSummary } from '@open-mercato/cezar-api-client'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, STEP_KIND, STEP_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { useSyncExternalStore, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, vi } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { hostRunDetailKey, queryKeys, workspaceQueryKeys } from '@/api/query-keys'
import { createQueryClient } from '@/api/query-client'
import { ReferenceStatusRegistry } from '@/components/reference-status'
import { StationPageContext } from '@/components/shell-contexts'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { stationData } from '@/lib/station-data'
import { hasUnsentInput } from '@/lib/version-reload'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import {
  makeHealthResponse, makeHostProjectsEntry, makeHostsProjectsResponse, makeHostsRunsIndexResponse, makeProject, makeProjectsResponse,
} from '@/test/multi-host.testkit'
import { WorkspaceFinishedRoute } from '../global-tasks'
import { ProjectFinishedRoute } from '../tasks-overview'

/** The unread results of Hangar over a cockpit that keeps the writes it receives. */

export const SEEN = '2026-12-27T13:00:00.000Z'
export type Task = ApiRun & { hostId?: string }
export const task = (id: string, title: string, hour: number, extra: Partial<Task> = {}): Task => ({
  ...makeRunRecord({
    id, title, createdAt: '2026-12-27T01:00:00.000Z', finishedAt: `2026-12-27T${String(hour).padStart(2, '0')}:00:00.000Z`,
    steps: [{ ...step('s', 'Work', STEP_STATUS.done), sessionId: `session-${id}` }],
  }),
  ...extra,
})
export const step = (id: string, name: string, status: ApiRun['steps'][number]['status']): ApiRun['steps'][number] =>
  ({ id, name, kind: STEP_KIND.agent, status, iterations: 1, tokensUsed: 0 })
export const failed = (extra: Partial<Task> = {}) => task('bad', 'Migrate the table', 9, { status: RUN_STATUS.failed, error: 'Type check failed\nin two files', ...extra })
export const three = () => [failed(), task('new', 'Checkout fix', 11), task('old', 'Nightly health', 10)]

const ACME = makeProject('acme', 'Acme', { repoUrl: 'https://github.com/acme/app' })

export let api: InstalledApiRoutes
const clients: QueryClient[] = []
/** What the cockpit holds and how it answers. A test changes it. */
interface Cockpit {
  tasks: Task[]
  host: HostRunsIndexState | undefined
  unreadProjects: string[]
  eventSeq: number
  /** Answers a write, or lets the cockpit do it. */
  gate: ((url: string) => Response | Promise<Response> | undefined) | undefined
  readList: (() => Response | Promise<Response>) | undefined
  readProjects: (() => Response) | undefined
}
export const cockpit: Cockpit = {
  tasks: [], host: undefined, unreadProjects: [], eventSeq: 1, gate: undefined, readList: undefined, readProjects: undefined,
}

export const summary = (item: Task): RunSummary => toRunSummary(item)
export const find = (id: string, hostId?: string) => cockpit.tasks.find(item => item.id === id && item.hostId === hostId)
export function patch(id: string, hostId: string | undefined, change: Partial<Task>) {
  cockpit.tasks = cockpit.tasks.map(item => item.id === id && item.hostId === hostId ? { ...item, ...change } : item)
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
export function stale(item: Task, { expectedResult, receipt }: Record<string, unknown>): Response | undefined {
  const reason = expectedResult !== undefined && expectedResult !== observedResult(item) ? 'The task has a newer result.'
    : receipt !== undefined && receipt !== item.archiveReceipt?.id ? 'The task was archived again later.' : undefined
  return reason ? jsonResponse({ code: 'stale_result', error: reason }, 409) : undefined
}
const receiptsOf = (ids: string[]) => Object.fromEntries(ids.map(id => [id, `receipt-of-${id}`]))
/** The answer to a bulk archive that took `ids`. */
export const bulkAnswer = (ids: string[], skipped: { id: string; reason: string }[] = []) =>
  jsonResponse({ archived: ids.length, ids, pinnedIds: [], receipts: receiptsOf(ids), skipped })

export function startCockpit(list: Task[]) {
  cockpit.tasks = list
  api = installApiRoutes([
    { method: 'POST', path: /\/p\/acme\/runs\/archive-finished$/, respond: ({ body, url }) => {
      const { results } = body as { results: { id: string }[] }
      return cockpit.gate?.(url) ?? bulkAnswer(results.map(({ id }) => id))
    } },
    { method: 'POST', path: /(?:\/hosts\/(\w+)\/api\/v1)?\/p\/acme\/runs\/(\w+)\/(read|unread|archive|pin|continue)$/, respond: ({ url, body }, match) => {
      const answer = cockpit.gate?.(url)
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
    { path: /\/p\/acme\/run-summaries(\?|$)/, respond: () => cockpit.readList?.() ?? jsonResponse(cockpit.tasks.filter(item => !item.hostId).map(summary)) },
    { path: /\/workspace\/runs-index(\?|$)/, respond: () => cockpit.readList?.() ?? jsonResponse({
      runs: cockpit.tasks.filter(item => !item.hostId).map(item => ({ ...summary(item), projectId: 'acme' })),
      referenceStatuses: {}, perProjectLimit: 200, truncated: [], unread: cockpit.unreadProjects, generation: 'g1', eventSeq: 1,
    }) },
    { path: /\/hosts\/projects$/, respond: () => jsonResponse(makeHostsProjectsResponse({
      localProjects: [ACME], hosts: cockpit.host ? [makeHostProjectsEntry(cockpit.host.id, cockpit.host.state, [ACME], cockpit.host.label)] : [],
    })) },
    { path: /\/hosts\/runs-index(\?|$)/, respond: () => jsonResponse(makeHostsRunsIndexResponse({
      hosts: cockpit.host ? [cockpit.host] : [], runs: cockpit.tasks.flatMap(item => item.hostId ? [{ ...summary(item), projectId: 'acme', hostId: item.hostId }] : []), eventSeq: ++cockpit.eventSeq,
    })) },
    { path: /\/health$/, respond: () => jsonResponse(makeHealthResponse('acme')) },
    { path: /\/api\/v1\/projects$/, respond: () => cockpit.readProjects?.() ?? jsonResponse(makeProjectsResponse([ACME])) },
    { path: /\/providers/, respond: () => jsonResponse({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] }) },
    { path: /\/runners$/, respond: () => jsonResponse({ runners: [] }) },
    { path: /./, respond: () => jsonResponse({ runs: [], nextCursor: null, truncated: [] }) },
  ])
}

/** The hooks of a test file of the page. The tests are in more files, because one was near the
 *  time limit of a file (docs/sdlc/ci.md, Per-file duration limits). */
export function setUpHangarPage() {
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
    cockpit.host = undefined
    cockpit.gate = undefined
    cockpit.readList = undefined
    cockpit.readProjects = undefined
    cockpit.unreadProjects = []
    vi.unstubAllGlobals()
  })
}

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
export function open(name: keyof typeof PAGES = 'project') {
  const client = createQueryClient()
  clients.push(client)
  const { path, content } = PAGES[name]
  const page = (shown: boolean, elsewhere?: string) => <QueryClientProvider client={client}><ReferenceStatusRegistry><MemoryRouter initialEntries={[path]}><SidebarOriginProvider>
    {shown ? <Shell name={name} client={client}>{content}</Shell> : elsewhere && <ProjectScopeProvider projectId={elsewhere}>{null}</ProjectScopeProvider>}<Toaster />
  </SidebarOriginProvider></MemoryRouter></ReferenceStatusRegistry></QueryClientProvider>
  const view = render(page(true))
  return { client, leave: (elsewhere?: string) => view.rerender(page(false, elsewhere)), back: () => view.rerender(page(true)), refresh: () => act(async () => { await client.invalidateQueries() }) }
}

export const frame = () => document.querySelector<HTMLElement>('[data-slot="hangar-result-frame"]')
export const openId = () => frame()?.dataset.runId
export const closedRows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="hangar-result-row"]')]
export const row = (id: string) => closedRows().find(item => item.dataset.runId === id)!
export const places = (id: string) => document.querySelectorAll(`[data-slot="hangar-unread"] [data-run-id="${id}"], [data-slot="hangar-read-row"][data-run-id="${id}"]`).length
export const readRows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="hangar-read-row"]')]
export const readRow = (id: string) => readRows().find(item => item.dataset.runId === id)!
export const openMenu = async (id: string) => {
  const trigger = within(readRow(id)).getByRole('button')
  fireEvent.keyDown(trigger, { key: 'Enter' })
  return within(await screen.findByRole('menu'))
}
export const archiveRead = async (id: string) => {
  await waitFor(() => expect(readRow(id)).toBeTruthy())
  fireEvent.click((await openMenu(id)).getByRole('menuitem', { name: 'Archive' }))
}
export const posts = () => api.requests.filter(({ method }) => method === 'POST').map(({ url }) => url.replace(/^.*?\/api\/v1/, ''))
/** The texts that Retry or Send gave to the task. */
export const retried = (id: string) => api.requests.filter(({ method, url }) => method === 'POST' && url.endsWith(`/runs/${id}/continue`)).map(({ body }) => (body as { text?: string }).text)
export const details = () => api.requests.filter(({ method, url }) => method === 'GET' && /\/p\/acme\/runs\/\w+$/.test(url)).map(({ url }) => url.split('/').at(-1))
export const press = (key: string, extra = {}) => fireEvent.keyDown(document.body, { key, ...extra })
export const button = (name: string) => within(frame()!).getByRole('button', { name })
export const focused = () => document.activeElement?.getAttribute('data-slot')
export const note = () => screen.findByLabelText<HTMLTextAreaElement>('Retry instruction (optional)')

/** Holds the answer to the matching writes until the test gives it. */
export function hold(pattern: RegExp) {
  let answer!: (response: Response) => void
  const held = new Promise<Response>(resolve => { answer = resolve })
  cockpit.gate = url => pattern.test(url) ? held : undefined
  return (response = jsonResponse({})) => act(async () => answer(response))
}
