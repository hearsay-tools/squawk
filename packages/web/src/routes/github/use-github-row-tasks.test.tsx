import { focusManager, QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys, useProjectRuns, workspaceQueryKeys } from '@/api/queries'
import { BesideProjectScope } from '@/api/project-scope-context'
import { newTaskContentKey, resetNewTaskContent, updateNewTaskContent } from '@/lib/new-task-content'
import { newTaskDraftId, type NewTaskItem } from '@/lib/new-task-item'
import { runStatusPresentation } from '@/lib/status-semantics'
import { installApiRoutes, jsonResponse, pendingResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { summaryOf } from '@/test/run-summary-fixture'

import { canStartTask, useGithubPageTasks, useGithubTasks, useItemTask } from './use-github-row-tasks'

const REPO = 'https://github.com/acme/shop'
const ISSUE: NewTaskItem = { kind: 'issue', number: 7, title: 'Header jumps', url: `${REPO}/issues/7` }
const PR: NewTaskItem = { ...ISSUE, kind: githubItemSchema.shape.kind.enum.pr, url: `${REPO}/pull/7` }
const LIST = ['default', 'runs', 'list']

const run = (id: string, over: Partial<RunRecord> = {}): RunRecord => ({
  id, title: id, task: id, workflow: 'quick-task', status: RUN_STATUS.running, createdAt: new Date(Date.UTC(2026, 9, 1)).toISOString(),
  tokensUsed: 0, archived: false, steps: [], ...over,
})
const ofIssue = (id: string, over: Partial<RunRecord> = {}) => run(id, { issueNumber: 7, ...over })
const shown = (record: RunRecord, finished: boolean) => ({ runId: record.id, status: runStatusPresentation(record), finished, readFailed: false })
const queued = { runId: 'new', status: null, finished: false }

let client: QueryClient
let routes: InstalledApiRoutes
beforeEach(() => {
  client = createQueryClient()
  routes = installApiRoutes([], { unmatched: pendingResponse })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  resetNewTaskContent()
  routes.restore()
})

const list = (...runs: RunRecord[]) => act(async () => {
  client.setQueryData(LIST, runs.map(summaryOf))
  // bound: the query cache tells its readers in a timer of 0 ms.
  await new Promise((resolve) => setTimeout(resolve, 0))
})
const started = (item: NewTaskItem, listed: boolean) => act(() => updateNewTaskContent(newTaskContentKey(newTaskDraftId('default', item)), { started: { runId: 'new', listed } }))
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
const show = (item: NewTaskItem, except?: string) => renderHook(() => useItemTask(item, useGithubTasks(REPO, except)), { wrapper }).result

it.each(['default', 'other'])('uses the repository name only after the address is known to be absent in %s', projectId => {
  const active = run('active', { referencedIssueUrl: 'https://git.example.com/Acme/Shop/issues/7' })
  const foreign = run('foreign', { pullRequestUrl: 'https://git.example.com/acme/elsewhere/pull/7' })
  client.setQueryData([projectId, 'runs', 'list'], [summaryOf(active), summaryOf(foreign)])
  client.setQueryData(queryKeys.health, { bootProject: 'default', repo: { remote: 'git@git.example.com:acme/shop.git' } })
  client.setQueryData(workspaceQueryKeys.projects, { projects: [{ id: projectId }] })
  const { result } = renderHook(() => {
    const { tasks } = useGithubPageTasks('acme/shop')
    return { issue: useItemTask(ISSUE, tasks), pr: useItemTask(PR, tasks), retry: tasks.retry }
  }, { wrapper: ({ children }) => (
    <QueryClientProvider client={client}><BesideProjectScope projectId={projectId}>{children}</BesideProjectScope></QueryClientProvider>
  ) })
  expect(result.current.issue).toEqual(shown(active, false))
  expect(result.current.pr).toBeNull()
  expect(result.current.retry).toBeNull()
})

it('does not treat a late registry probe as proof that the project has no address', async () => {
  await list(run('active', { referencedIssueUrl: ISSUE.url }))
  client.setQueryData(queryKeys.health, { bootProject: 'default' })
  client.setQueryData(workspaceQueryKeys.projects, { projects: [{ id: 'default', detailsPending: true }] })
  const { result } = renderHook(() => useItemTask(ISSUE, useGithubPageTasks('acme/shop').tasks), { wrapper })
  expect(result.current).toBe('unknown')
})

it('prefers an unfinished task even when a newer issue task finished', async () => {
  const old = ofIssue('old')
  const done = ofIssue('done', { status: RUN_STATUS.done, createdAt: new Date(Date.UTC(2026, 9, 2)).toISOString() })
  await list(old, done, ofIssue('archived', { archived: true, createdAt: new Date(Date.UTC(2026, 9, 3)).toISOString() }))
  const task = show(ISSUE)
  expect(task.current).toEqual(shown(old, false))
  await list(done)
  expect(task.current).toEqual(shown(done, true))
})

it('does not count the task whose page shows the issue', async () => {
  const other = ofIssue('other')
  await list(ofIssue('own', { createdAt: new Date(Date.UTC(2026, 9, 2)).toISOString() }), other)
  expect(show(ISSUE, 'own').current).toEqual(shown(other, false))
})

it('is unknown for an issue until the list of tasks is read', async () => {
  const task = show(ISSUE)
  expect(task.current).toBe('unknown')
  expect(show(PR).current).toBe('unknown')
  expect(canStartTask(task.current)).toBe(false)
  await list()
  expect(task.current).toBeNull()
  expect(show(PR).current).toBeNull()
})

it.each([403, 503])('a summary patch after a %s cannot reopen starts before a full read succeeds', async code => {
  vi.useFakeTimers()
  // Observe each state without a second mount starting another request of its own.
  client.setQueryDefaults(LIST, { refetchOnMount: false })
  const done = ofIssue('done', { status: RUN_STATUS.done })
  const success = () => jsonResponse([summaryOf(done)])
  const failure = () => jsonResponse({ error: 'down' }, code)
  let respond: () => Response | Promise<Response> = success
  routes.prepend({ path: /\/run-summaries(\?|$)/, respond: () => respond() })
  const reader = () => renderHook(() => {
    const tasks = useGithubTasks(REPO)
    return { task: useItemTask(ISSUE, tasks), empty: useItemTask(PR, tasks), retry: tasks.retry, retrying: tasks.retrying }
  }, { wrapper })
  const { result } = reader()
  const check = (state: 'unknown' | 'read' | 'failed', busy = false) => {
    const other = reader()
    const failed = state === 'failed'
    for (const { current } of [result, other.result]) {
      expect(current.task).toEqual(state === 'unknown' ? 'unknown' : { ...shown(done, true), readFailed: failed })
      expect(current.empty).toBe(state === 'read' ? null : 'unknown')
      expect(canStartTask(current.task)).toBe(state === 'read')
      expect(!!current.retry).toBe(failed)
      expect(current.retrying).toBe(busy)
    }
    other.unmount()
  }
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  check('unknown', true)
  await advance(10)
  check('read')
  respond = failure
  void client.invalidateQueries({ queryKey: LIST })
  await advance(1_500)
  check('failed')
  const patch = () => client.setQueryData(LIST, [summaryOf(done), summaryOf(run('other'))])
  patch()
  await advance(10)
  check('failed')
  // The transient error still recovers automatically. A refusal needs a click.
  let finish!: (response: Response) => void
  respond = () => new Promise(resolve => { finish = resolve })
  if (code === 403) result.current.retry!()
  await advance(code === 403 ? 10 : 5_000)
  check('failed', true)
  patch()
  await advance(10)
  check('failed', true)
  respond = failure
  finish(failure())
  await advance(1_500)
  check('failed')
  respond = success
  result.current.retry!()
  await advance(10)
  check('read')
})

it('reads a list that failed again by itself, but not one that the server refused', async () => {
  vi.useFakeTimers()
  const runsPath = /\/run-summaries(\?|$)/
  const answers = [jsonResponse({ error: 'down' }, 500), jsonResponse({ error: 'down' }, 500), jsonResponse([])]
  const reads = () => routes.requests.filter(({ url }) => runsPath.test(url)).length
  routes.prepend({ path: runsPath, respond: () => answers.shift() ?? jsonResponse({ error: 'no' }, 403) })
  const task = show(ISSUE)
  // The client tries a failed read once more after a second.
  await act(() => vi.advanceTimersByTimeAsync(1_500))
  expect(client.getQueryState(LIST)?.status).toBe('error')
  expect(task.current).toBe('unknown')
  await act(() => vi.advanceTimersByTimeAsync(5_000))
  expect(task.current).toBeNull()
  expect(reads()).toBe(3)
  await act(() => client.invalidateQueries({ queryKey: LIST }))
  expect(client.getQueryState(LIST)?.status).toBe('error')
  await act(() => vi.advanceTimersByTimeAsync(20_000))
  expect(reads()).toBe(4)
})

it.each<[string, () => unknown, boolean]>([
  ['a page that only shows the list', () => useProjectRuns('default'), true],
  ['a GitHub page in a hidden tab', () => useGithubTasks(REPO), false],
])('does not read a failed list again for %s', async (_name, read, shownTab) => {
  vi.useFakeTimers()
  focusManager.setFocused(shownTab)
  onTestFinished(() => focusManager.setFocused(undefined))
  routes.prepend({ path: /\/run-summaries(\?|$)/, respond: () => jsonResponse({ error: 'down' }, 500) })
  renderHook(read, { wrapper })
  const reads = () => routes.requests.filter(({ url }) => url.includes('/run-summaries')).length
  await act(() => vi.advanceTimersByTimeAsync(1_500))
  const first = reads()
  expect(first).toBeGreaterThan(0)
  await act(() => vi.advanceTimersByTimeAsync(20_000))
  expect(reads()).toBe(first)
})

it.each([['an issue', ISSUE], ['a pull request', PR]])('is the task that just started from %s, until the list decides', async (_name, item) => {
  const task = show(item)
  started(item, false)
  expect(task.current).toEqual(queued)
  await list()
  expect(task.current).toEqual(queued)
  // A live event brings the task. The list decides from here, also about its end and its removal.
  const listed = item === ISSUE ? ofIssue('new') : run('new')
  await list(listed)
  started(item, true)
  expect(task.current).toEqual(shown(listed, false))
  const done = { ...listed, status: RUN_STATUS.done }
  await list(done)
  expect(task.current).toEqual(shown(done, true))
  await list({ ...done, archived: true })
  expect(task.current).toBeNull()
  await list()
  expect(task.current).toBeNull()
})

it('keeps the link to the task that just started while the list of tasks does not load', async () => {
  const task = show(ISSUE)
  started(ISSUE, false)
  await act(async () => { await client.cancelQueries({ queryKey: LIST }) })
  await act(async () => { await client.prefetchQuery({ queryKey: LIST, queryFn: () => Promise.reject(new Error('offline')), retry: false }) })
  expect(client.getQueryState(LIST)?.status).toBe('error')
  expect(task.current).toEqual(queued)
})

it('is not the task that started from another item', async () => {
  await list()
  started(PR, false)
  expect(show(ISSUE).current).toBeNull()
})

it('opens the newest unfinished PR task even after an earlier start in this window', async () => {
  started(PR, true)
  const older = run('new', { prNumber: 7 })
  const latest = run('another', { pullRequestUrl: PR.url, createdAt: new Date(Date.UTC(2026, 9, 2)).toISOString() })
  const finished = run('done', { prNumber: 7, createdAt: new Date(Date.UTC(2026, 9, 3)).toISOString(), status: RUN_STATUS.done })
  await list(older, latest, finished)
  const task = show(PR)
  expect(task.current).toEqual(shown(latest, false))
  await list(finished, older)
  expect(task.current).toEqual(shown(older, false))
  await list(finished)
  expect(task.current).toEqual(shown(finished, true))
})

it('ignores a foreign PR, an archived task and an owned worker', async () => {
  await list(run('foreign', { pullRequestUrl: 'https://github.com/acme/other/pull/7' }),
    run('old', { prNumber: 7, archived: true }), run('child', { prNumber: 7, delegation: { role: 'worker', parentRunId: 'old' } as RunRecord['delegation'] }))
  expect(show(PR).current).toBeNull()
})

it.each([
  [RUN_STATUS.queued, false], [RUN_STATUS.running, false], [RUN_STATUS.waiting, false], [RUN_STATUS.review, false],
  [RUN_STATUS.done, true], [RUN_STATUS.failed, true], [RUN_STATUS.cancelled, true],
] as const)('shows the task list state for an issue with a %s task', async (status, finished) => {
  const record = ofIssue('one', { status })
  await list(record)
  const task = show(ISSUE).current
  expect(task).toEqual(shown(record, finished))
  expect(canStartTask(task)).toBe(finished)
})
