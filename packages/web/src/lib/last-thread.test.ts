// @vitest-environment jsdom -- uses localStorage
import { afterEach, expect, it, vi } from 'vitest'
import { runsIndexResponseSchema } from '@open-mercato/cezar-api-client/contract/workspace-events'
import { initHostContext } from './host-context'
import { lastThread, rememberThread, returnTask, pruneIndexThreads, pruneThreads } from './last-thread'
import { makeHostRunSummary } from '@/test/multi-host.testkit'

const run = makeHostRunSummary('first')
const other = makeHostRunSummary('second')
const one = { id: 'one', runs: [run] }
const two = { id: 'two', runs: [other] }
afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  initHostContext({ pathname: '/' })
})

it('remembers only opened threads across reloads, scoped to project and host', () => {
  expect(returnTask([one])).toBeUndefined()
  rememberThread(one.id, run)
  expect(returnTask([one])?.run).toBe(run)
  expect(returnTask([two])).toBeUndefined()
  rememberThread(two.id, other)
  expect(returnTask([one, two])?.run).toBe(other)
  expect(returnTask([one])?.run).toBe(run)
  initHostContext({ pathname: '/h/remote/p/one' })
  expect(returnTask([one])).toBeUndefined()
  rememberThread(one.id, other)
  expect(lastThread(['one'])?.runId).toBe(other.id)
  initHostContext({ pathname: '/' })
  expect(lastThread(['one'])?.runId).toBe(run.id)
})

it('hides the answered task for this visit only, matching both ids', () => {
  rememberThread(one.id, run)
  expect(returnTask([one], { projectId: 'one', runId: run.id })).toBeUndefined()
  expect(returnTask([one], { projectId: 'two', runId: run.id })?.run).toBe(run)
  expect(returnTask([one])?.run).toBe(run)
})

it('keeps an absent worker and does not substitute an older project on All projects', () => {
  rememberThread(two.id, other)
  rememberThread(one.id, { id: run.id, delegation: { role: 'worker' } })
  const all = [two, { id: 'one', runs: [] }]
  pruneThreads(all)
  expect(returnTask(all)).toBeUndefined()
  expect(returnTask([one])?.run).toBe(run)
  pruneThreads([{ ...one, runs: [{ ...run, archived: true }] }])
  expect(lastThread(['one'])).toBeUndefined()
})

it('keeps a missing root on a truncated read and drops it on complete absence or archive', () => {
  rememberThread(one.id, run)
  const missing = { ...one, runs: [] }
  pruneThreads([{ ...missing, truncated: true }])
  expect(returnTask([one])?.run).toBe(run)
  pruneThreads([missing])
  expect(lastThread(['one'])).toBeUndefined()
  rememberThread(one.id, run)
  const archived = { ...one, truncated: true, runs: [{ ...run, archived: true }] }
  expect(returnTask([archived])).toBeUndefined()
  pruneThreads([archived])
  expect(lastThread(['one'])).toBeUndefined()
})

it('ignores malformed and inaccessible storage', () => {
  for (const raw of ['{', '{}', '[{"projectId":"one","runId":"first","worker":"false"}]']) {
    localStorage.setItem('cez-last-threads', raw)
    expect(returnTask([one])).toBeUndefined()
  }
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
  rememberThread(one.id, run)
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
  expect(returnTask([one])).toBeUndefined()
})

it('does not drop a thread opened during an index request or on an undated shared absence', () => {
  const index = runsIndexResponseSchema.parse({ runs: [], perProjectLimit: 200, truncated: [], referenceStatuses: {}, generation: 'g', eventSeq: 1 })
  const ids = new Set([one.id])
  rememberThread(one.id, run)
  const opened = lastThread([one.id])!.opened
  pruneIndexThreads(index, ids, opened - 1)
  pruneIndexThreads(index, ids)
  pruneIndexThreads({ ...index, unread: [one.id] }, ids, opened + 1)
  expect(returnTask([one])?.run).toBe(run)
  pruneIndexThreads(index, ids, opened + 1)
  expect(lastThread([one.id])).toBeUndefined()
})

it('prunes stored tasks by project in a complete All projects index', () => {
  rememberThread(one.id, run)
  rememberThread(two.id, other)
  const ids = new Set([one.id, two.id])
  const index = {
    runs: [{ ...run, projectId: one.id }, { ...other, projectId: two.id, archived: true }],
    perProjectLimit: 200, truncated: [], referenceStatuses: {}, generation: 'g', eventSeq: 1,
  }
  pruneIndexThreads(index, ids, Date.now())
  expect(lastThread([one.id])?.runId).toBe(run.id)
  expect(lastThread([two.id])).toBeUndefined()

  rememberThread(two.id, run)
  pruneIndexThreads(index, ids, Date.now())
  expect(lastThread([two.id])).toBeUndefined()
  expect(lastThread([one.id])?.runId).toBe(run.id)
})
