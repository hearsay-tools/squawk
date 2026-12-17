import { workerInspectionSchema } from '@open-mercato/cezar-api-client/contract/delegation'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, makeTimerWait, makeWorkerWait } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { useState } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { createQueryClient } from '@/api/query-client'
import type { ApiRun, WorkerInspection } from '@open-mercato/cezar-api-client'

import { workerStatusLabel } from './run-relationships'
import { FINISHED_FOLD, WorkerRoster, bulkResultText } from './worker-roster'

const STATUS = workerInspectionSchema.shape.status.enum
const parentId = '10000000-0000-4000-8000-000000000001'
// real-clock: the timestamp is fixture data of a cleanup record; no test here reads the clock.
const at = '2026-09-06T00:00:00.000Z'
const idOf = (index: number) => `10000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`
const workspaceOf = (id: string) => ({ ownerRunId: id, resourceId: id, kind: 'owned-isolated' as const, path: `/managed/${id}`, branch: `cez/${id.slice(-4)}`, baselineSha: 'a'.repeat(40) })
const cleaned = { requestedAt: at, phase: 'complete' as const, remaining: [] }

/** A worker of the family. A finished one has had its cleanup proven unless `owesCleanUp`. */
function worker(index: number, status: WorkerInspection['status'], extra: Partial<WorkerInspection> & { owesCleanUp?: boolean } = {}): WorkerInspection {
  const { owesCleanUp = false, ...rest } = extra
  const id = idOf(index)
  const finished = status === STATUS.done || status === STATUS.failed || status === STATUS.cancelled
  return {
    workerId: id, parentRunId: parentId, settled: finished || status === STATUS.review, status, workspace: workspaceOf(id),
    ...(finished && !owesCleanUp ? { destroy: cleaned } : {}),
    ...rest,
  }
}

const rootOf = (workers: WorkerInspection[]): ApiRun => ({
  id: parentId, title: 'Parent', task: 'Do task', workflow: 'quick-task', status: RUN_STATUS.running, createdAt: at, tokensUsed: 0, archived: false, steps: [],
  delegation: { role: 'root', permissions: [], receipts: workers.map(item => ({ requestId: item.workerId, workerId: item.workerId, requestHash: 'b'.repeat(64) })) },
}) as ApiRun

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function Roster({ run }: { run: ApiRun }) {
  const [open, setOpen] = useState(true)
  return <WorkerRoster run={run} open={open} onToggle={() => setOpen(value => !value)} />
}

function setup(
  initial: WorkerInspection[],
  destroyResponse: (workerId: string) => Response | Promise<Response> = workerId => json({ workerId, state: 'complete', remaining: [] }),
  summaries: ApiRun[] = [],
  runOver: Partial<ApiRun> = {},
) {
  const destroyed: string[] = []
  // The family the next relationships answer lists; a test changes it to move a worker on.
  let workers = initial
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    const path = String(url).replace('?archived=recent', '')
    if (path.endsWith('/relationships')) return json({ workers, capacity: { outstanding: 3, limit: 32, created: 3, creationLimit: 1024 } })
    if (path.endsWith('/worker-destroy')) {
      const workerId = /\/runs\/([^/]+)\/worker-destroy$/.exec(path)![1]!
      destroyed.push(workerId)
      return destroyResponse(workerId)
    }
    if (path.endsWith('/run-summaries')) {
      return json(summaries.map(summary => 'workflowLabel' in summary ? summary : { ...toRunSummary(summary), ...('waitingOn' in summary ? { waitingOn: summary.waitingOn } : {}) }))
    }
    return json({})
  }))
  const client = createQueryClient(); client.setDefaultOptions({ queries: { retry: false } })
  render(
    <QueryClientProvider client={client}>
      <ProjectScopeProvider projectId="sample">
        <MemoryRouter initialEntries={[`/p/sample/tasks/${parentId}/overview`]}>
          <Roster run={{ ...rootOf(initial), ...runOver }} />
        </MemoryRouter>
      </ProjectScopeProvider>
    </QueryClientProvider>,
  )
  return { destroyed, client, relist: (next: WorkerInspection[]) => { workers = next } }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const items = () => [...document.querySelectorAll('[data-slot="worker-item"]')]
const groupLabels = () => [...document.querySelectorAll('[data-slot="worker-group"] h4')].map(head => head.textContent)
const filters = () => within(screen.getByRole('group', { name: 'Filter workers by status' }))

// hearsay-tools/squawk#5223: the roster lists the receipts before the answer arrives. A supervised
// task's link points into Activity from the first render; a sub-worker keeps its own page.
it('points a supervised task\'s row into Activity while the relationships answer loads', () => {
  const supervised = idOf(0)
  const sub = idOf(1)
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/relationships') ? new Promise<Response>(() => {}) : json([])))
  const client = createQueryClient(); client.setDefaultOptions({ queries: { retry: false } })
  const run = { ...rootOf([]), delegation: { role: 'root', permissions: [], receipts: [
    { requestId: supervised, workerId: supervised, requestHash: 'b'.repeat(64) },
    { requestId: sub, workerId: sub, requestHash: 'b'.repeat(64), supervisorRunId: supervised },
  ] } } as ApiRun
  render(
    <QueryClientProvider client={client}>
      <ProjectScopeProvider projectId="sample">
        <MemoryRouter initialEntries={[`/p/sample/tasks/${parentId}/overview`]}>
          <Roster run={run} />
        </MemoryRouter>
      </ProjectScopeProvider>
    </QueryClientProvider>,
  )
  expect(screen.getByText(/Loading relationships/)).toBeTruthy()
  const hrefs = items().map(item => item.querySelector('a')?.getAttribute('href'))
  expect(hrefs).toEqual([`/p/sample/tasks/${sub}`, `/p/sample/tasks/${parentId}/overview/task/${supervised}`])
})

it('leaves the worker wait to the Overview status card that lists it, instead of saying it twice (hearsay-tools/squawk#5130)', async () => {
  const waiting = worker(0, STATUS.running)
  const wait = makeWorkerWait({ ids: [waiting.workerId] })
  setup([waiting], undefined, [], {
    status: RUN_STATUS.waiting,
    waits: [wait],
    waitDisplay: {
      open: [{
        id: `${wait.id}:${waiting.workerId}`, waitId: wait.id, icon: wait.kind,
        slot: 'worker-wait-status', kind: wait.kind, label: 'Worker 0',
      }],
      settled: [],
    },
  })
  await waitFor(() => expect(items()).toHaveLength(1))
  const group = screen.getByRole('group', { name: 'Task relationships' })
  expect(group.textContent).not.toContain('Deadline:')
  expect(group.textContent).not.toContain('Waiting for')
})

it('shows the family as a proportion bar, with workers in progress before finished ones', async () => {
  // The receipts list newest first, so the done worker would lead; the groups put what still moves on top.
  setup([worker(0, STATUS.running), worker(1, STATUS.review), worker(2, STATUS.done), worker(3, STATUS.done), worker(4, STATUS.cancelled)])
  const label = (status: WorkerInspection['status']) => workerStatusLabel(status)
  const bar = await screen.findByRole('img', { name: `Workers by status: 1 ${label(STATUS.running)}, 1 ${label(STATUS.review)}, 2 ${label(STATUS.done)}, 1 ${label(STATUS.cancelled)}` })
  expect([...bar.children].map(segment => [segment.getAttribute('data-status'), (segment as HTMLElement).style.flexGrow])).toEqual([
    ['running', '1'], ['review', '1'], ['done', '2'], ['cancelled', '1'],
  ])
  expect(groupLabels()).toEqual(['In progress 2', 'Finished 3'])
  expect(items().map(item => item.getAttribute('data-status'))).toEqual(['review', 'running', 'cancelled', 'done', 'done'])
  expect(screen.getByRole('status', { name: 'Worker capacity: 3 of 32 in use' })).toBeTruthy()
})

/** A worker's own run as the run list holds it. */
const workerRun = (index: number, extra: Partial<ApiRun>): ApiRun => ({
  id: idOf(index), title: `Worker ${index}`, task: 'Do part', workflow: 'quick-task', status: RUN_STATUS.waiting, createdAt: at, tokensUsed: 0, archived: false, steps: [],
  delegation: { role: 'worker', permissions: [], parentRunId: parentId, workspace: workspaceOf(idOf(index)) },
  ...extra,
}) as ApiRun

// hearsay-tools/squawk#5107: amber is the colour of Needs you. A worker parked on a timer waits in
// the working violet, as Live Activity paints it; only a worker whose run asks for a person is amber.
it('colours a worker parked on a timer violet, and keeps amber for a worker that needs a person', async () => {
  setup(
    [worker(0, STATUS.waiting), worker(1, STATUS.waiting), worker(2, STATUS.waiting)],
    undefined,
    // Worker 1's turn ended on a person; worker 2 asked its parent a question, which the run
    // list carries as a shown human wait.
    [workerRun(0, { waits: [makeTimerWait()] }), workerRun(1, {}), workerRun(2, { waitingOn: { kind: WAIT_KIND.human, shown: true } } as Partial<ApiRun>)],
  )
  const bar = await screen.findByRole('img', { name: 'Workers by status: 2 Needs you, 1 Waiting' })
  expect([...bar.children].map(segment => [segment.getAttribute('data-status'), segment.className])).toEqual([
    ['needs-you', expect.stringContaining('bg-pending-strong')],
    ['waiting', expect.stringContaining('bg-status-running')],
  ])
  const dot = (name: string) => filters().getByRole('button', { name }).querySelector('[data-slot="status-dot"]')
  expect(dot('1 Waiting')?.outerHTML).not.toMatch(/pending|amber/)
  expect(dot('2 Needs you')?.outerHTML).toMatch(/pending|amber/)
  const statusWord = (index: number, text: string) => within(screen.getByRole('link', { name: `Worker task ${idOf(index)}` })).getByText(text)
  expect(statusWord(0, 'Waiting').className).toContain('text-semantic-violet')
  expect(statusWord(1, 'Needs you').className).toContain('text-semantic-amber')
  expect(statusWord(2, 'Needs you').className).toContain('text-semantic-amber')
  // The server status stays `waiting` on every row; only the presentation splits.
  expect(items().map(item => item.getAttribute('data-status'))).toEqual(['waiting', 'waiting', 'waiting'])
  fireEvent.click(filters().getByRole('button', { name: '1 Waiting' }))
  expect(items()).toHaveLength(1)
  expect(screen.getByRole('link', { name: `Worker task ${idOf(0)}` })).toBeTruthy()
})

it('keeps a waiting worker out of amber when its run is not in the run list', async () => {
  setup([worker(0, STATUS.waiting)])
  await screen.findByRole('img', { name: 'Workers by status: 1 Waiting' })
  expect(within(screen.getByRole('link', { name: `Worker task ${idOf(0)}` })).getByText('Waiting').className).toContain('text-semantic-violet')
})

it('filters the list with a status pill, and All shows every worker again', async () => {
  setup([worker(0, STATUS.running), worker(1, STATUS.done), worker(2, STATUS.done)])
  await screen.findByRole('img', { name: /^Workers by status/ })
  expect(filters().getByRole('button', { name: 'All 3' }).getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(filters().getByRole('button', { name: '2 Done' }))
  expect(filters().getByRole('button', { name: '2 Done' }).getAttribute('aria-pressed')).toBe('true')
  expect(filters().getByRole('button', { name: 'All 3' }).getAttribute('aria-pressed')).toBe('false')
  expect(items().map(item => item.getAttribute('data-status'))).toEqual(['done', 'done'])
  expect(groupLabels()).toEqual(['Finished 2'])
  fireEvent.click(filters().getByRole('button', { name: 'All 3' }))
  expect(items()).toHaveLength(3)
})

it('marks the pressed pill with the accent tint and keeps the bar with the pills, under a rule', async () => {
  setup([worker(0, STATUS.running), worker(1, STATUS.done)])
  const bar = await screen.findByRole('img', { name: /^Workers by status/ })
  const pill = (name: string) => filters().getByRole('button', { name }).querySelector('[data-slot="pill"]')!
  expect(pill('All 2').className).toContain('bg-accent-strong/10')
  expect(pill('All 2').className).not.toContain('bg-contrast')
  expect(pill('1 Done').className).not.toContain('bg-accent-strong/10')
  // The bar follows the filter row inside one block, so it reads as the status breakdown and not
  // as the progress of the wait note above.
  const block = bar.closest('[data-slot="worker-status"]')!
  expect(block.className).toContain('border-t')
  expect(block.querySelector('[data-slot="worker-filters"]')!.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

it(`folds finished workers after ${FINISHED_FOLD}; workers in progress always show`, async () => {
  const family = [
    ...Array.from({ length: FINISHED_FOLD + 3 }, (_, index) => worker(index, STATUS.done)),
    ...Array.from({ length: FINISHED_FOLD + 1 }, (_, index) => worker(index + 50, STATUS.running)),
  ]
  setup(family)
  await screen.findByRole('img', { name: /^Workers by status/ })
  expect(items().filter(item => item.getAttribute('data-status') === 'running')).toHaveLength(FINISHED_FOLD + 1)
  expect(items().filter(item => item.getAttribute('data-status') === 'done')).toHaveLength(FINISHED_FOLD)
  fireEvent.click(screen.getByRole('button', { name: `Show all ${FINISHED_FOLD + 3} finished` }))
  expect(items().filter(item => item.getAttribute('data-status') === 'done')).toHaveLength(FINISHED_FOLD + 3)
  expect(screen.queryByRole('button', { name: /^Show all/ })).toBeNull()
})

it('names the agent of a worker, and that it shares the worktree', async () => {
  const shared = { ownerRunId: parentId, resourceId: idOf(1), kind: 'shared' as const, path: '/managed/parent', hostRunId: parentId, baselineSha: 'a'.repeat(40) }
  setup([
    worker(0, STATUS.running, { backend: 'codex', model: 'gpt-6.1', effort: 'high' }),
    worker(1, STATUS.running, { backend: 'claude', workspace: shared }),
    worker(2, STATUS.running),
  ])
  await screen.findByRole('img', { name: /^Workers by status/ })
  const agentOf = (index: number) => screen.getByRole('link', { name: `Worker task ${idOf(index)}` }).querySelector('[data-slot="worker-agent"]')?.textContent
  expect(agentOf(0)).toBe('codex · gpt-6.1 · high')
  expect(agentOf(1)).toBe('claude · shared worktree')
  expect(agentOf(2)).toBeUndefined()
})

it('cleans up every finished worker after one confirmation, and leaves a worker at its review gate', async () => {
  const { destroyed } = setup([
    worker(0, STATUS.done, { owesCleanUp: true }),
    worker(1, STATUS.failed, { owesCleanUp: true }),
    worker(2, STATUS.review),
    worker(3, STATUS.done),
    worker(4, STATUS.running),
  ])
  fireEvent.click(await screen.findByRole('button', { name: 'Clean up 2 finished' }))
  expect(destroyed).toEqual([])
  expect(screen.getByText(/Removes the worktree and branch of 2 finished workers/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clean up of 2 finished workers' }))
  expect(await screen.findByText('Cleaned up 2 workers.')).toBeTruthy()
  // Receipts list newest first, so the failed worker goes before the done one.
  expect(destroyed).toEqual([idOf(1), idOf(0)])
})

it('Cancel in the bulk confirmation cleans nothing up', async () => {
  const { destroyed } = setup([worker(0, STATUS.done, { owesCleanUp: true })])
  fireEvent.click(await screen.findByRole('button', { name: 'Clean up 1 finished' }))
  const bulk = within(document.querySelector<HTMLElement>('[data-slot="worker-bulk-clean-up"]')!)
  fireEvent.click(bulk.getByRole('button', { name: 'Cancel' }))
  expect(bulk.getByRole('button', { name: 'Clean up 1 finished' })).toBeTruthy()
  expect(destroyed).toEqual([])
})

it('never discards work in bulk: a worker the server refuses stays, and the result says so', async () => {
  const held = idOf(0)
  const { destroyed } = setup(
    [worker(0, STATUS.done, { owesCleanUp: true }), worker(1, STATUS.done, { owesCleanUp: true })],
    workerId => workerId === held
      ? json({ error: 'Worker holds work', code: 'incomplete_cleanup', work: { uncommittedFiles: 2, commits: 1 } }, 409)
      : json({ workerId, state: 'complete', remaining: [] }),
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Clean up 2 finished' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clean up of 2 finished workers' }))
  await waitFor(() => expect(document.querySelector('[data-slot="worker-bulk-result"]')?.textContent).toBe(bulkResultText({ cleaned: 1, held: 1, failed: 0, changed: 0 })))
  expect(destroyed).toHaveLength(2)
})

it('words the bulk result for each outcome', () => {
  expect(bulkResultText({ cleaned: 3, held: 0, failed: 0, changed: 0 })).toBe('Cleaned up 3 workers.')
  expect(bulkResultText({ cleaned: 1, held: 2, failed: 1, changed: 1 })).toBe(
    "Cleaned up 1 worker. 2 workers hold uncommitted files or unlanded commits and stay: land the work, or discard it from the worker's row. 1 worker changed state after the confirmation and stays. Cleanup did not finish for 1 worker: try again from the worker's row.",
  )
})

it('offers the single clean up as an icon button at the row end, with its confirmation on a line of its own', async () => {
  setup([worker(0, STATUS.done, { owesCleanUp: true })])
  const trigger = await screen.findByRole('button', { name: `Clean up worker ${idOf(0).slice(0, 8)}` })
  const box = trigger.closest<HTMLElement>('[data-slot="worker-clean-up"]')!
  expect(box.dataset.state).toBe('rest')
  expect(trigger.dataset.buttonSize).toBe('icon-sm')
  fireEvent.click(trigger)
  expect(box.dataset.state).toBe('open')
  expect(within(box).getByText(/Removes this worker's worktree and branch/)).toBeTruthy()
})

it('leaves a worker that was resumed while the batch ran', async () => {
  // The destroy call stops a running worker, so the batch asks again before each worker's turn.
  // Only the refetch that follows the first cleanup shows the resumed worker: the batch must read
  // that answer from the cache, because React has not rendered it when the next turn starts.
  const first = idOf(1), second = idOf(0)
  let release!: (response: Response) => void
  const family = [worker(0, STATUS.done, { owesCleanUp: true }), worker(1, STATUS.done, { owesCleanUp: true })]
  const { destroyed, relist } = setup(family, workerId => workerId === first
    ? new Promise<Response>(resolve => { release = resolve })
    : json({ workerId, state: 'complete', remaining: [] }))
  fireEvent.click(await screen.findByRole('button', { name: 'Clean up 2 finished' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clean up of 2 finished workers' }))
  await waitFor(() => expect(destroyed).toEqual([first]))
  // The parent resumes the second worker while the first cleanup is in flight; no refetch yet.
  relist([worker(0, STATUS.running), { ...family[1]!, destroy: cleaned }])
  release(json({ workerId: first, state: 'complete', remaining: [] }))
  await waitFor(() => expect(document.querySelector('[data-slot="worker-bulk-result"]')?.textContent).toBe(bulkResultText({ cleaned: 1, held: 0, failed: 0, changed: 1 })))
  expect(destroyed).toEqual([first])
  expect(destroyed).not.toContain(second)
})

it('ends the batch when the roster leaves the page', async () => {
  const first = idOf(1)
  let release!: (response: Response) => void
  const { destroyed } = setup(
    [worker(0, STATUS.done, { owesCleanUp: true }), worker(1, STATUS.done, { owesCleanUp: true })],
    workerId => workerId === first ? new Promise<Response>(resolve => { release = resolve }) : json({ workerId, state: 'complete', remaining: [] }),
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Clean up 2 finished' }))
  fireEvent.click(screen.getByRole('button', { name: 'Confirm clean up of 2 finished workers' }))
  await waitFor(() => expect(destroyed).toEqual([first]))
  cleanup()
  release(json({ workerId: first, state: 'complete', remaining: [] }))
  // bound: the batch has no signal for "did not continue"; one macrotask lets its next turn run.
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(destroyed).toEqual([first])
})
