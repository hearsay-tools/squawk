import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { newTaskContentKey, resetNewTaskContent, updateNewTaskContent } from '@/lib/new-task-content'
import { newTaskDraftId, type NewTaskItem } from '@/lib/new-task-item'
import { runStatusPresentation } from '@/lib/status-semantics'
import { installApiRoutes, pendingResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { summaryOf } from '@/test/run-summary-fixture'

import { canStartTask, useGithubTasks, useItemTask } from './use-github-row-tasks'

const REPO = 'acme/shop'
const ISSUE: NewTaskItem = { kind: 'issue', number: 7, title: 'Header jumps', url: `https://github.com/${REPO}/issues/7` }
const PR: NewTaskItem = { ...ISSUE, kind: githubItemSchema.shape.kind.enum.pr, url: `https://github.com/${REPO}/pull/7` }
const LIST = ['default', 'runs', 'list']

const run = (id: string, over: Partial<RunRecord> = {}): RunRecord => ({
  id, title: id, task: id, workflow: 'quick-task', status: RUN_STATUS.running, createdAt: new Date(Date.UTC(2026, 9, 1)).toISOString(),
  tokensUsed: 0, archived: false, steps: [], ...over,
})
const ofIssue = (id: string, over: Partial<RunRecord> = {}) => run(id, { issueNumber: 7, ...over })
const shown = (record: RunRecord, finished: boolean) => ({ runId: record.id, status: runStatusPresentation(record), finished })
const queued = { runId: 'new', status: null, finished: false }

let client: QueryClient
let routes: InstalledApiRoutes
beforeEach(() => {
  client = createQueryClient()
  routes = installApiRoutes([], { unmatched: pendingResponse })
})
afterEach(() => {
  cleanup()
  resetNewTaskContent()
  routes.restore()
})

const list = (...runs: RunRecord[]) => act(async () => {
  client.setQueryData(LIST, runs.map(summaryOf))
  // bound: the query cache tells its readers in a timer of 0 ms.
  await new Promise((resolve) => setTimeout(resolve, 0))
})
const started = (item: NewTaskItem, listed: boolean) => act(() => updateNewTaskContent(newTaskContentKey(newTaskDraftId('default', item)), { started: { runId: 'new', listed } }))
const show = (item: NewTaskItem, except?: string) => renderHook(() => useItemTask(item, useGithubTasks(REPO, except)), {
  wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
}).result

it('is the newest live task of an issue, and can start the next one when it is over', async () => {
  const old = ofIssue('old')
  const done = ofIssue('done', { status: RUN_STATUS.done, createdAt: new Date(Date.UTC(2026, 9, 2)).toISOString() })
  await list(old, done, ofIssue('archived', { archived: true, createdAt: new Date(Date.UTC(2026, 9, 3)).toISOString() }))
  const task = show(ISSUE)
  expect(task.current).toEqual(shown(done, true))
  await list(old)
  expect(task.current).toEqual(shown(old, false))
})

it('does not count the task whose page shows the issue', async () => {
  const other = ofIssue('other')
  await list(ofIssue('own', { createdAt: new Date(Date.UTC(2026, 9, 2)).toISOString() }), other)
  expect(show(ISSUE, 'own').current).toEqual(shown(other, false))
})

it('is unknown for an issue until the list of tasks is read', async () => {
  const task = show(ISSUE)
  expect(task.current).toBe('unknown')
  expect(canStartTask(task.current)).toBe(false)
  await list()
  expect(task.current).toBeNull()
  expect(show(PR).current).toBeNull()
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
