import { QueryClientProvider, useQuery, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createUsageStore } from './events'
import { useGlobalEvents } from './global-events'
import * as live from './live-coordinator'
import {
  queryKeys, useAgentAccountStatus, useAgentProfiles, useArchivedRuns, useArtifacts, useCockpitTaskItems, useProjectRun,
  useProjects, useProviderStatus, useRepoBranches, useRun, useRunChanges, useRunCommits, useRunRelationships, useWorktrees, workspaceQueryKeys,
} from './queries'
import { createQueryClient } from './query-client'
import { useProjectRepoBranchCounts } from './repo-branch-counts'
import { setApiTransport } from './transport'
import { TaskChangesRoute } from '@/routes/task-git/task-changes'
import { TaskCommitsRoute } from '@/routes/task-git/task-commits'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'

const source = vi.hoisted(() => ({ current: new EventTarget() }))
vi.mock('./live-workspace-source', () => ({ LiveWorkspaceSource: class extends EventTarget {
  readyState = 1
  constructor() { super(); source.current = this }
  close() { this.readyState = 2 }
} }))

let client: QueryClient
beforeEach(() => { vi.setSystemTime('2026-12-30T10:00:00.000Z'); client = createQueryClient() })
afterEach(() => { cleanup(); client.clear(); vi.useRealTimers() })

const emit = (name: string) => act(async () => {
  source.current.dispatchEvent(name === 'open' ? new Event(name) : new MessageEvent(name, { data: '' }))
})
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>

/** Every kind of data the page reads before its stream attaches, by the reader that asks for it. */
const KINDS = [
  { kind: 'provider status', path: '/providers/status', read: () => useProviderStatus() },
  { kind: 'accounts', path: '/agent-profiles', read: () => useAgentProfiles() },
  { kind: 'account status', path: '/agent-profiles/work/status', read: () => useAgentAccountStatus('work', true) },
  { kind: 'projects', path: '/projects', read: () => useProjects() },
  { kind: 'task detail', path: '/runs/r1', read: () => useRun('r1') },
  { kind: 'task detail of another project', path: '/p/other/runs/r1', read: () => useProjectRun('other', 'r1') },
  { kind: 'relationships', path: '/runs/r1/relationships', read: () => useRunRelationships('r1') },
  { kind: 'archived list', path: '/run-summaries/archived', read: () => useArchivedRuns('', true) },
  { kind: 'cockpit items', path: '/runs/r1/cockpit-items', read: () => useCockpitTaskItems('r1') },
  { kind: 'artifacts', path: '/runs/r1/artifacts', read: () => useArtifacts('r1') },
  { kind: 'commits', path: '/runs/r1/commits', read: () => useRunCommits('r1') },
  { kind: 'changes', path: '/runs/r1/changes', read: () => useRunChanges('r1') },
  { kind: 'worktrees', path: '/worktrees', read: () => useWorktrees() },
  { kind: 'branches', path: '/repo/branches', read: () => useRepoBranches() },
  { kind: 'branch counts', path: '/repo/branches/counts', read: () => useProjectRepoBranchCounts('default') },
]

const commitsAndChanges = (version: string) => ({
  commits: [{ sha: 'a'.repeat(40), subject: version, author: 'Agent', when: 'now' }],
  files: [{ path: `${version}.txt`, status: 'added', adds: 1, dels: 0, binary: false, patch: '' }],
  stat: { adds: 1, dels: 0, files: 1 },
})

/** One body that every reader accepts: `version` is in a field that each reader keeps. */
const body = (version: string) => JSON.stringify({
  version,
  providers: [{ provider: 'claude', status: 'connected', enabled: true, hint: version }],
  projects: [{ id: 'web', name: version }],
  runs: [], nextCursor: version, total: 0,
  workers: [], titles: [{ id: 'r2', title: version }],
  lines: [{ id: 'line', text: version }],
  ...commitsAndChanges(version),
})

/** A server whose data changes on demand. A read answers with the data of the moment it was asked;
 *  `hold` keeps the first answer on the wire. */
function serve(path: string, hold = false) {
  let version = 'before'
  let reads = 0
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  setApiTransport(async (url) => {
    const asked = new URL(url, 'http://cockpit').pathname
    if (!asked.endsWith(path)) return new Promise<Response>(() => {})
    reads += 1
    const answer = body(version)
    if (hold && reads === 1) await held
    return new Response(answer, { headers: { 'content-type': 'application/json' } })
  })
  return { change: () => { version = 'after' }, release: () => act(async () => release()), reads: () => reads }
}

function mount(read: () => { data: unknown }) {
  const usage = createUsageStore()
  const view = renderHook(() => { useGlobalEvents(usage); return read().data }, { wrapper })
  return () => JSON.stringify(view.result.current) ?? ''
}

describe('a change between the first read and the first attachment (hearsay-tools/squawk#6030)', () => {
  it.each(KINDS.flatMap(row => ['complete', 'pending'].map(state => ({ ...row, state }))))(
    '$kind: shows the change after one more read when the first read is $state', async ({ path, read, state }) => {
      const server = serve(path, state === 'pending')
      const shown = mount(read)
      await emit('open')
      if (state === 'complete') await waitFor(() => expect(shown()).toContain('before'))
      expect(server.reads()).toBe(1)

      server.change() // announced to nobody: the server's listeners are not attached yet
      await emit('ping')
      await server.release()

      await waitFor(() => expect(shown()).toContain('after'))
      expect(server.reads()).toBe(2)
      for (let beat = 0; beat < 3; beat++) await emit('ping')
      expect(server.reads()).toBe(2)
    })

  // The reconnect reads the tasks of the project on screen only, so the other project is not here.
  it.each(KINDS.filter(row => !row.path.startsWith('/p/other')))('$kind: a reconnect reads once, and its ping adds no read', async ({ path, read }) => {
    const server = serve(path)
    const shown = mount(read)
    await emit('open')
    await emit('ping')
    await waitFor(() => expect(server.reads()).toBe(2))
    await emit('error')
    server.change()
    await emit('open')
    await waitFor(() => expect(shown()).toContain('after'))
    await emit('ping')
    expect(server.reads()).toBe(3)
  })

  it('still reads again when the stream drops before its first ping', async () => {
    const server = serve('/worktrees')
    const shown = mount(useWorktrees)
    await emit('open')
    await emit('error')
    await emit('open')
    await waitFor(() => expect(server.reads()).toBe(2))
    server.change()
    await emit('ping')
    await waitFor(() => expect(shown()).toContain('after'))
    expect(server.reads()).toBe(3)
  })

  it('sends nothing for data without an active reader, and marks what is cached stale', async () => {
    const asked = vi.fn(() => new Promise<Response>(() => {}))
    setApiTransport(asked)
    const cached = [
      workspaceQueryKeys.providerStatus, workspaceQueryKeys.agentProfiles, workspaceQueryKeys.projects,
      ...['detail', 'relationships', 'archived', 'artifacts'].map(kind => ['default', 'runs', kind, 'r1']),
      queryKeys.runs.cockpitItems('r1'), queryKeys.runs.commits('r1'), queryKeys.runs.changes('r1'),
      queryKeys.worktrees, queryKeys.repoBranches,
    ]
    for (const key of cached) client.setQueryData(key, {})
    const diff = queryKeys.runs.diff('r1')
    client.setQueryData(diff, {})
    const usage = createUsageStore()
    renderHook(() => {
      useGlobalEvents(usage)
      for (const queryKey of cached) useQuery({ queryKey, queryFn: () => asked(), enabled: false })
      useRepoBranches(false)
      useArtifacts('never-asked', false)
      useRunRelationships('never-asked', { enabled: false })
    }, { wrapper })
    await emit('open')
    await emit('ping')
    expect(asked).not.toHaveBeenCalled()
    for (const key of cached) expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    expect(client.getQueryState(diff)?.isInvalidated).toBe(false)
    expect(client.getQueryData(queryKeys.runs.relationships('never-asked'))).toBeUndefined()
  })
})

/** The Commits and Changes tabs poll only while the task detail says that the task runs. */
describe('a task that finishes between the first read and the first attachment (hearsay-tools/squawk#6030)', () => {
  type Poll = (value: unknown, error?: string) => void
  /** `total`: the first read, the one at the attachment and, for Commits, the one at the task's end. */
  const TABS = [
    { tab: 'commits', Tab: TaskCommitsRoute, total: 3 },
    { tab: 'changes', Tab: TaskChangesRoute, total: 2 },
  ] as const

  function open({ tab, Tab }: (typeof TABS)[number]) {
    const polls: Poll[] = []
    let polling = 0
    const subscribe = vi.spyOn(live, 'subscribeLive').mockImplementation((demand, handlers) => {
      if (demand.kind !== 'read' || !demand.path.endsWith(`/r1/${tab}`)) return Object.assign(() => {}, { rotateChanges() {} })
      polling += 1
      polls.push(handlers.value!)
      return Object.assign(() => { polling -= 1 }, { rotateChanges: (poll: Poll) => { polls.push(poll) } })
    })
    onTestFinished(() => subscribe.mockRestore())

    let status: string = RUN_STATUS.running
    let version = 'before'
    let refusal: string | undefined
    const waiting: Record<string, (() => void)[]> = { [tab]: [], detail: [] }
    const held = new Set<string>()
    let reads = 0
    setApiTransport(async (url) => {
      const { pathname } = new URL(url, 'http://cockpit')
      const kind = pathname.endsWith('/runs/r1') ? 'detail' : pathname.endsWith(`/runs/r1/${tab}`) ? tab : undefined
      if (pathname.endsWith('/result')) return new Response('{"error":"no stored diff"}', { status: 404 })
      if (!kind) return new Promise<Response>(() => {})
      if (kind === tab) reads += 1
      const refused = kind === tab && refusal !== undefined
      const answer = JSON.stringify(refused ? { error: refusal }
        : kind === tab ? commitsAndChanges(version)
        : { id: 'r1', title: 'Task', task: 'Task', status, steps: [], createdAt: '2026-12-30T10:00:00.000Z', tokensUsed: 0, archived: false })
      if (held.has(kind)) await new Promise<void>(resolve => waiting[kind]!.push(resolve))
      return new Response(answer, { status: refused ? 409 : 200, headers: { 'content-type': 'application/json' } })
    })

    const usage = createUsageStore()
    const Page = () => { useGlobalEvents(usage); return <Tab /> }
    const hold = (kind: string) => { held.add(kind) }
    return {
      view: () => render(
        <MemoryRouter initialEntries={['/tasks/r1']}><Routes><Route path="/tasks/:id" element={<Page />} /></Routes></MemoryRouter>, { wrapper },
      ),
      hold,
      release: (kind: string) => act(async () => { held.delete(kind); for (const go of waiting[kind]!.splice(0)) go() }),
      finish: () => { status = RUN_STATUS.done; version = 'after' },
      refuse: () => { refusal = 'reclaimed' },
      cached: () => JSON.stringify(client.getQueryData(tab === 'commits' ? queryKeys.runs.commits('r1') : queryKeys.runs.changes('r1'))) ?? '',
      reads: () => reads,
      polling: () => polling,
      poll: () => polls.at(-1)!,
    }
  }
  const old = commitsAndChanges('before')

  it.each(TABS.flatMap(row => ['complete', 'pending'].map(state => ({ ...row, state }))))(
    '$tab: shows the final state when the first read is $state', async ({ state, ...row }) => {
      const page = open(row)
      if (state === 'pending') page.hold(row.tab)
      page.view()
      await waitFor(() => expect(page.reads()).toBe(1))
      await emit('open')
      if (state === 'complete') await waitFor(() => expect(page.cached()).toContain('before'))
      expect(page.polling()).toBe(1)

      page.finish()
      await emit('ping')
      await page.release(row.tab)

      await waitFor(() => expect(page.cached()).toContain('after'))
      await waitFor(() => expect(page.polling()).toBe(0)) // the detail says finished: nothing reads later
      for (let beat = 0; beat < 3; beat++) await emit('ping')
      expect(page.reads()).toBe(row.total)
    })

  it.each(TABS.flatMap(row => ['during', 'after'].map(moment => ({ ...row, moment }))))(
    '$tab: drops a poll from before the finish that answers $moment the new read', async ({ moment, ...row }) => {
      const page = open(row)
      page.view()
      await waitFor(() => expect(page.cached()).toContain('before'))
      await emit('open')
      const late = page.poll()
      page.finish()
      page.hold('detail') // the tab still polls until the detail arrives
      page.hold(row.tab)
      await emit('ping')
      await waitFor(() => expect(page.reads()).toBe(2))
      if (moment === 'during') await act(async () => late(old))
      await page.release(row.tab)
      await waitFor(() => expect(page.cached()).toContain('after'))
      if (moment === 'after') await act(async () => late(old))
      await page.release('detail')
      await waitFor(() => expect(page.polling()).toBe(0))
      expect(page.cached()).toContain('after')
      expect(page.reads()).toBe(row.total)
    })

  it.each(TABS)('$tab: a task that still runs takes the polls that start after the new read', async (row) => {
    const page = open(row)
    page.view()
    await waitFor(() => expect(page.cached()).toContain('before'))
    await emit('open')
    for (let answer = 0; answer < 2; answer++) await act(async () => page.poll()(commitsAndChanges('first poll')))
    expect(page.cached()).toContain('first poll')
    await emit('ping')
    await waitFor(() => expect(page.cached()).toContain('before'))
    await act(async () => page.poll()(undefined, 'offline')) // one answer may predate the read
    await act(async () => page.poll()(commitsAndChanges('next poll')))
    expect(page.cached()).toContain('next poll')
    expect(page.polling()).toBe(1)
  })

  it('changes: a refusal at the first attachment stays, also when an older poll answers later', async () => {
    const page = open(TABS[1])
    const view = page.view()
    await waitFor(() => expect(page.cached()).toContain('before'))
    await emit('open')
    const late = page.poll()
    page.refuse()
    await emit('ping')
    await view.findByText('reclaimed')
    await act(async () => late(old))
    expect(view.getByText('reclaimed')).toBeTruthy()
    expect(page.reads()).toBe(2)
  })
})
