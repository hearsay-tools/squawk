import { QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { Profiler } from 'react'
import { MemoryRouter } from 'react-router'
import { vi } from 'vitest'
import type {
  CockpitTaskFilterItem, HostProjectsEntry, HostRunIndexEntry, HostRunsIndexState, HostsRunsSearchResponse, ProjectListEntry, RunIndexEntry,
} from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { ReferenceStatusRegistry } from '@/components/reference-status'
import { Toaster } from '@/components/ui/toaster'
import { initHostContext } from '@/lib/host-context'
import {
  jsonResponse, makeHealthResponse, makeHostRunEntry as runningRunEntry, makeHostRunSummary as runningRunSummary, makeHostsProjectsResponse,
  makeHostsRunsIndexResponse, makeProject, makeProjectsResponse,
} from '@/test/multi-host.testkit'
import { WorkspaceFinishedRoute } from './global-tasks'

export { makeHostProjectsEntry, makeHostRunsIndexState, makeProject } from '@/test/multi-host.testkit'

/** The shared fixtures start as running tasks, which the Finished page does not list. */
export const makeHostRunSummary: typeof runningRunSummary = (id, over) =>
  runningRunSummary(id, { status: RUN_STATUS.done, seenAt: '2026-11-30T13:00:00Z', ...over })

export const makeHostRunEntry: typeof runningRunEntry = (hostId, projectId, id, over) =>
  runningRunEntry(hostId, projectId, id, { status: RUN_STATUS.done, seenAt: '2026-11-30T13:00:00Z', ...over })

export interface AllTasksFixture {
  localProjects?: ProjectListEntry[]
  localRuns?: RunIndexEntry[]
  hostProjects?: HostProjectsEntry[]
  hostStates?: HostRunsIndexState[]
  hostRuns?: HostRunIndexEntry[]
  hostSearchResponses?: Record<string, HostsRunsSearchResponse>
  hostSliceResponder?: (hostId: string) => { hosts: HostRunsIndexState[]; runs: HostRunIndexEntry[]; eventSeq?: number } | undefined
  archiveAnswer?: (ids: string[], url: string) => Response | Promise<Response>
  holdHostsProjects?: Promise<void>
  holdPaths?: Record<string, Promise<void>>
  failPaths?: Record<string, { status: number; body: unknown }>
  failOncePaths?: Record<string, { status: number; body: unknown }>
  automations?: boolean
  localTaskFilters?: CockpitTaskFilterItem[]
  hostTaskFilters?: Record<string, CockpitTaskFilterItem[]>
  hostPrefix?: string | null
  initialEntry?: string
}

function hostSliceResponse(fixture: AllTasksFixture, hostId: string): Response {
  const custom = fixture.hostSliceResponder?.(hostId)
  if (custom) {
    return jsonResponse(makeHostsRunsIndexResponse({ generation: 'g1', eventSeq: custom.eventSeq ?? 11, hosts: custom.hosts, runs: custom.runs }))
  }
  return jsonResponse(makeHostsRunsIndexResponse({
    generation: 'g1',
    eventSeq: 11,
    hosts: (fixture.hostStates ?? []).filter((h) => h.id === hostId),
    runs: (fixture.hostRuns ?? []).filter((r) => r.hostId === hostId),
  }))
}

function respondHostQuery(fixture: AllTasksFixture, url: string): Response | undefined {
  if (url.startsWith('/api/v1/hosts/runs-index?hostId=')) {
    return hostSliceResponse(fixture, decodeURIComponent(url.slice('/api/v1/hosts/runs-index?hostId='.length)))
  }
  if (url.startsWith('/api/v1/hosts/runs-search?')) {
    const q = new URL(url, 'http://localhost').searchParams.get('q') ?? ''
    return jsonResponse(fixture.hostSearchResponses?.[q] ?? { runs: [], truncated: [], unanswered: [] })
  }
  return undefined
}

function respondHostHealth(fixture: AllTasksFixture, url: string) {
  const hostHealthMatch = url.match(/^\/api\/v1\/hosts\/([^/]+)\/api\/v1\/health$/)
  if (hostHealthMatch && fixture.hostTaskFilters) {
    const hostId = decodeURIComponent(hostHealthMatch[1]!)
    const filters = fixture.hostTaskFilters[hostId]
    const health = makeHealthResponse(null)
    return jsonResponse({ ...health, ...(filters ? { cockpitTaskFilters: filters } : {}) })
  }
}

function respondFailure(fixture: AllTasksFixture, url: string, failedOnce: Set<string>) {
  if (fixture.failOncePaths?.[url] && !failedOnce.has(url)) {
    failedOnce.add(url)
    return jsonResponse(fixture.failOncePaths[url].body, fixture.failOncePaths[url].status)
  }
  const fail = fixture.failPaths?.[url]
  if (fail) return jsonResponse(fail.body, fail.status)
}

export function mountAllTasks(fixture: AllTasksFixture) {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => {}
  const requests: Array<{ method: string; url: string }> = []
  const failedOnce = new Set<string>()
  const localProjects = fixture.localProjects ?? [makeProject('shared', 'Shared', { repoUrl: 'https://github.com/acme/shared' })]
  if (fixture.hostPrefix) initHostContext({ pathname: `/h/${fixture.hostPrefix}/finished` })
  const exactGet: Record<string, () => unknown> = {
    '/api/v1/hosts/projects': () => makeHostsProjectsResponse({ localProjects, hosts: fixture.hostProjects ?? [] }),
    '/api/v1/hosts/runs-index': () => makeHostsRunsIndexResponse({ hosts: fixture.hostStates ?? [], runs: fixture.hostRuns ?? [] }),
  }
  const suffixGet: Array<[string, () => unknown]> = [
    ['/api/v1/projects', () => makeProjectsResponse(localProjects)],
    ['/api/v1/health', () => {
      const health = makeHealthResponse(localProjects[0]?.id ?? null)
      const filters = fixture.localTaskFilters
        ?? (fixture.automations ? [{ id: 'automations', label: 'Automations', emptyText: 'No automation started a task here.', order: 10 }] : undefined)
      return {
        ...health,
        ...(fixture.automations ? { capabilities: { ...health.capabilities, automations: true } } : {}),
        ...(filters ? { cockpitTaskFilters: filters } : {}),
      }
    }],
    ['/api/v1/runners', () => ({ runners: [] })],
    ['/api/v1/workspace/ui-state', () => ({ taskTable: { expandedColumns: {} } })],
    ['/api/v1/workspace/runs-index', () => ({ runs: fixture.localRuns ?? [], perProjectLimit: 200, truncated: [], referenceStatuses: {}, generation: 'g1', eventSeq: 1 })],
  ]
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    requests.push({ method, url })
    const holdPath = fixture.holdPaths?.[url]
    if (holdPath) await holdPath
    const failure = respondFailure(fixture, url, failedOnce)
    if (failure) return failure
    if (url === '/api/v1/hosts/projects' && fixture.holdHostsProjects) await fixture.holdHostsProjects
    if (method === 'POST' && url.endsWith('/archive-finished')) {
      const ids = (JSON.parse(String(init?.body)) as { results: { id: string }[] }).results.map(({ id }) => id)
      return fixture.archiveAnswer?.(ids, url) ?? jsonResponse({ archived: ids.length, ids, pinnedIds: [], receipts: Object.fromEntries(ids.map(id => [id, `receipt-${id}`])), skipped: [] })
    }
    const exact = exactGet[url]
    if (exact) return jsonResponse(exact())
    const hostQuery = respondHostQuery(fixture, url)
    if (hostQuery) return hostQuery
    const hostHealth = respondHostHealth(fixture, url)
    if (hostHealth) return hostHealth
    const suffix = suffixGet.find(([end]) => url.endsWith(end))
    if (suffix) return jsonResponse(suffix[1]())
    if (url.includes('/github/ref-status')) return jsonResponse({ available: true, prs: {}, issues: {}, recheckAfterMs: null })
    return jsonResponse(method === 'POST' ? { ...makeHostRunSummary('r1', { archived: true, pinned: true }), ok: true, count: 1 } : {})
  }))
  const client = createQueryClient()
  const onRender = vi.fn()
  render(
    <QueryClientProvider client={client}><ReferenceStatusRegistry><MemoryRouter initialEntries={[fixture.initialEntry ?? '/finished']}><SidebarOriginProvider>
      <Profiler id="all-tasks" onRender={onRender}><main data-slot="main"><WorkspaceFinishedRoute /></main></Profiler><Toaster />
    </SidebarOriginProvider></MemoryRouter></ReferenceStatusRegistry></QueryClientProvider>,
  )
  return { client, requests, onRender }
}
