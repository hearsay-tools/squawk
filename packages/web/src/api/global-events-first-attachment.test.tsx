import { QueryClientProvider, useQuery, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createUsageStore } from './events'
import { useGlobalEvents } from './global-events'
import {
  queryKeys, useAgentAccountStatus, useAgentProfiles, useArchivedRuns, useArtifacts, useCockpitTaskItems, useProjectRun,
  useProjects, useProviderStatus, useRepoBranches, useRun, useRunRelationships, useWorktrees, workspaceQueryKeys,
} from './queries'
import { createQueryClient } from './query-client'
import { useProjectRepoBranchCounts } from './repo-branch-counts'
import { setApiTransport } from './transport'

const source = vi.hoisted(() => ({ current: new EventTarget() }))
vi.mock('./live-workspace-source', () => ({ LiveWorkspaceSource: class extends EventTarget {
  readyState = 1
  constructor() { super(); source.current = this }
  close() { this.readyState = 2 }
} }))

let client: QueryClient
beforeEach(() => { client = createQueryClient() })
afterEach(() => { cleanup(); client.clear() })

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
  { kind: 'worktrees', path: '/worktrees', read: () => useWorktrees() },
  { kind: 'branches', path: '/repo/branches', read: () => useRepoBranches() },
  { kind: 'branch counts', path: '/repo/branches/counts', read: () => useProjectRepoBranchCounts('default') },
]

/** One body that every reader accepts: `version` is in a field that each reader keeps. */
const body = (version: string) => JSON.stringify({
  version,
  providers: [{ provider: 'claude', status: 'connected', enabled: true, hint: version }],
  projects: [{ id: 'web', name: version }],
  runs: [], nextCursor: version, total: 0,
  workers: [], titles: [{ id: 'r2', title: version }],
  lines: [{ id: 'line', text: version }],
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
      queryKeys.runs.cockpitItems('r1'), queryKeys.worktrees, queryKeys.repoBranches,
    ]
    for (const key of cached) client.setQueryData(key, {})
    const changes = queryKeys.runs.changes('r1')
    client.setQueryData(changes, {})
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
    expect(client.getQueryState(changes)?.isInvalidated).toBe(false)
    expect(client.getQueryData(queryKeys.runs.relationships('never-asked'))).toBeUndefined()
  })
})
