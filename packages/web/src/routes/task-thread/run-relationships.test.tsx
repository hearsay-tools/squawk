import { workerInspectionSchema } from '@open-mercato/cezar-api-client/contract/delegation'
import { useState } from 'react'
import { QueryClientProvider, onlineManager } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { createQueryClient } from '@/api/query-client'
import type { ApiRun, WorkerInspection } from '@open-mercato/cezar-api-client'
import {
  RUN_STATUS,
} from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import {
  makeHumanWait,
  makeTimerWait,
  makeWorkerWait,
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  WAIT_VIA,
} from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import { clockOf, fullTimeOf } from '@/routes/activity/activity-format'
import { WorkerActivitySection, WorkerWaitDetails, hasWorkerWaitDetails, shownWorkerStatus, useWorkersVerdict, workerStatusLabel, workerStatusTone } from './run-relationships'

const parentId = '10000000-0000-4000-8000-000000000001'
const workerId = '10000000-0000-4000-8000-000000000002'
const at = '2026-09-06T00:00:00.000Z'
const workspace = { ownerRunId: workerId, resourceId: workerId, kind: 'owned-isolated' as const, path: '/managed/worker', branch: 'cez/worker', baselineSha: 'a'.repeat(40) }
const worker: WorkerInspection = { workerId, parentRunId: parentId, settled: true, status: workerInspectionSchema.shape.status.enum.failed, workspace, destroy: { requestedAt: at, phase: 'incomplete', remaining: ['branch'], error: 'Branch is checked out' } }
const ordinary: ApiRun = { id: parentId, title: 'Parent', task: 'Do task', workflow: 'quick-task', status: RUN_STATUS.running, createdAt: at, tokensUsed: 0, archived: false, steps: [] }
const root: ApiRun = { ...ordinary, delegation: { role: 'root', permissions: [], receipts: [{ requestId: workerId, workerId, requestHash: 'b'.repeat(64) }] } }
const child: ApiRun = { ...ordinary, id: workerId, delegation: { role: 'worker', permissions: [], parentRunId: parentId, workspace } }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
function Workers({ run }: { run: ApiRun }) {
  const [open, setOpen] = useState(true)
  return <WorkerActivitySection run={run} open={open} onToggle={() => setOpen(value => !value)} />
}
function setup(run: ApiRun, response: () => Promise<Response> = async () => json({ workers: [] }),
  destroyResponse: () => Promise<Response> = async () => json({ workerId, state: 'complete', remaining: [] })) {
  const requests: string[] = []
  const destroyBodies: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url).replace('?archived=recent', ''); requests.push(path)
    if (path.endsWith('/relationships')) return response()
    if (path.endsWith('/worker-destroy')) { destroyBodies.push(JSON.parse(String(init?.body ?? '{}'))); return destroyResponse() }
    if (path.endsWith('/run-summaries')) return json([])
    if (path.endsWith('/providers/status')) return json({ providers: [] })
    if (path.endsWith(`/runs/${parentId}`)) return json({ error: 'not found' }, 404)
    return json({})
  }))
  const client = createQueryClient(); client.setDefaultOptions({ queries: { retry: false } })
  const view = render(
    <QueryClientProvider client={client}>
      <ProjectScopeProvider projectId="sample">
        <MemoryRouter initialEntries={[`/p/sample/tasks/${run.id}`]}>
          <Workers run={run} />
        </MemoryRouter>
      </ProjectScopeProvider>
    </QueryClientProvider>,
  )
  return { ...view, requests, destroyBodies, client }
}
afterEach(() => { cleanup(); onlineManager.setOnline(true); vi.unstubAllGlobals() })

const inActivity = (id: string) => `/p/sample/tasks/${parentId}/overview/task/${id}`

it('renders complete worker status and incomplete cleanup in accessible scoped links', async () => {
  setup(root, async () => json({ workers: [worker] }))
  const group = await screen.findByRole('group', { name: 'Task relationships' })
  await within(group).findByText('Failed')
  expect(within(group).getByRole('link', { name: `Worker task ${workerId}` }).getAttribute('href')).toBe(inActivity(workerId))
  expect(within(group).getByText(/Cleanup incomplete/)).toBeTruthy()
  expect(within(group).getByText(/branch/)).toBeTruthy()
  expect(group.querySelector('a a')).toBeNull()
})
it('says nothing about a cleanup that completed with nothing left behind', async () => {
  // Every destroyed worker carried a "Cleanup complete" line, on every row, forever. A
  // cleanup that left nothing behind is the expected end of a worker's life, so the line
  // only ever told the reader what they already assumed (#402 feedback).
  const tidy: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'complete', remaining: [] } }
  setup(root, async () => json({ workers: [tidy] }))
  const group = await screen.findByRole('group', { name: 'Task relationships' })
  await within(group).findByText('Done')
  expect(within(group).queryByText(/Cleanup/)).toBeNull()
})
it('still reports a cleanup that completed with something left behind', async () => {
  const leftovers: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'complete', remaining: ['worktree'] } }
  setup(root, async () => json({ workers: [leftovers] }))
  const group = await screen.findByRole('group', { name: 'Task relationships' })
  expect(await within(group).findByText(/Cleanup complete/)).toBeTruthy()
  expect(within(group).getByText(/worktree/)).toBeTruthy()
})
it('still reports a cleanup that is only part-way through', async () => {
  const midway: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'cleaning', remaining: [] } }
  setup(root, async () => json({ workers: [midway] }))
  const group = await screen.findByRole('group', { name: 'Task relationships' })
  expect(await within(group).findByText(/Cleanup cleaning/)).toBeTruthy()
})
it('keeps durable IDs while loading, failing and retrying instead of inventing an empty list', async () => {
  let finish!: (r: Response) => void
  let attempts = 0
  setup(root, () => ++attempts === 1 ? new Promise(resolve => { finish = resolve }) : Promise.resolve(json({ workers: [worker] })))
  expect(screen.getByRole('link', { name: `Worker task ${workerId}` })).toBeTruthy()
  expect(screen.getByText(/Loading relationships/)).toBeTruthy()
  await act(async () => finish(json({ error: 'offline' }, 503)))
  expect(await screen.findByText(/Could not load relationships/)).toBeTruthy()
  expect(screen.queryByText('No workers')).toBeNull()
  expect(screen.getByRole('link', { name: `Worker task ${workerId}` })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Retry relationships' }))
  expect(await screen.findByText('Failed')).toBeTruthy()
})
it('keeps IDs offline and marks unavailable worker records separately from no workers', async () => {
  onlineManager.setOnline(false)
  const view = setup(root)
  expect(screen.getByRole('link', { name: `Worker task ${workerId}` })).toBeTruthy()
  expect(screen.getByText(/Offline/)).toBeTruthy()
  act(() => onlineManager.setOnline(true))
  expect(await screen.findByText(/Record unavailable or deleted/)).toBeTruthy()
  expect(screen.queryByText('No workers')).toBeNull()
  view.unmount()
})
it('shows empty only after a successful root lookup', async () => {
  setup({ ...root, delegation: { role: 'root', permissions: [], receipts: [] } })
  expect(await within(screen.getByRole('group', { name: 'Task relationships' })).findByText('No workers')).toBeTruthy()
})

it('keeps last fetched worker status on a failed refresh and rejects malformed relationship responses', async () => {
  let attempts = 0
  const { client } = setup(root, async () => ++attempts === 1 ? json({ workers: [worker] }) : json({ workers: 'invalid' }))
  expect(await screen.findByText('Failed')).toBeTruthy()
  await act(async () => { await client.invalidateQueries({ queryKey: ['sample', 'runs', 'relationships', parentId] }) })
  expect(await screen.findByText(/Could not load relationships/)).toBeTruthy()
  expect(screen.getByText('Failed')).toBeTruthy()
  expect(screen.getByRole('link', { name: `Worker task ${workerId}` })).toBeTruthy()
  expect(screen.queryByText('No workers')).toBeNull()
})

it.each([true, false])('keeps every one of 32 worker links newest first (receipts: %s)', async withReceipts => {
  const workers = Array.from({ length: 32 }, (_, index) => ({
    ...worker, workerId: `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
  }))
  const receipts = withReceipts ? workers.map(worker => ({ requestId: worker.workerId, workerId: worker.workerId, requestHash: 'b'.repeat(64) })) : []
  setup({ ...root, delegation: { role: 'root', permissions: [], receipts } }, async () => json({ workers: [...workers].reverse() }))
  // Receipts list the rows before the answer arrives; the answer sends each into Activity.
  await waitFor(() => expect(screen.getAllByRole('link', { name: /^Worker task/ }).map(link => link.getAttribute('href'))).toEqual(
    [...workers].reverse().map(worker => inActivity(worker.workerId)),
  ))
})

it.each([root, child])('shows request waiting for either participant ($id)', run => {
  if (!run.delegation || run.delegation.role === 'invalid') throw Error('fixture');
  // A request wait is a request entry in the wait list.
  setup({ ...run, status: RUN_STATUS.waiting, waits: [{
    kind: WAIT_KIND.request, id: '10000000-0000-4000-8000-000000000003', source: WAIT_SOURCE.agent, via: WAIT_VIA['cez-worker-wait'], registeredAt: at,
    deadline: at, phase: WAIT_PHASE.open, turnId: 'turn-1', timeoutSeconds: 600, requestIds: [workerId], requestOutcomes: [],
  }] });
  expect(screen.getByText(run.delegation.role === 'worker' ? /Waiting for parent reply/ : /Waiting for worker replies/)).toBeTruthy();
});

// Squawk's completion wait has no deadline (hearsay-tools/cezarion#1301): the parent still reads as
// waiting on its workers, and the note says nothing ends the wait but their settlement.
it('shows a parent parked on Cezar\'s completion wait, which has no deadline', () => {
  setup({ ...root, status: RUN_STATUS.waiting, waits: [{
    kind: WAIT_KIND.task, id: '10000000-0000-4000-8000-000000000003', source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, registeredAt: at,
    phase: WAIT_PHASE.open, turnId: 'turn-1', mode: 'all', for: ['settled'], relation: 'supervised', ids: [workerId], revisions: [], outcomes: [],
  }] });
  expect(screen.getByText(`Waiting for 1 worker. No deadline: Squawk wakes this task when they have all settled.`)).toBeTruthy();
  expect(screen.queryByText(/Deadline:/)).toBeNull();
});

// hearsay-tools/squawk#3819: a worker that started a worker parks on the same wait and shows the same note.
it('shows a supervising worker parked on the completion wait', () => {
  setup({ ...child, status: RUN_STATUS.waiting, delegation: { ...child.delegation!, spawnGrant: { kinds: ['shared'], live: 1 } } as ApiRun['delegation'], waits: [{
    kind: WAIT_KIND.task, id: '10000000-0000-4000-8000-000000000003', source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, registeredAt: at,
    phase: WAIT_PHASE.open, turnId: 'turn-1', mode: 'all', for: ['settled'], relation: 'supervised', ids: [parentId], revisions: [], outcomes: [],
  }] });
  expect(screen.getByText(/^Waiting for 1 worker\. No deadline: Squawk wakes this task when they have all settled\.$/)).toBeTruthy();
});

// hearsay-tools/cezarion#2588: waits [A, B] and [A] are two pending workers, as the Activity row says.
it('counts each pending worker once across overlapping open waits', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.parse(at) })
  try {
    const otherWorker = '10000000-0000-4000-8000-000000000009'
    const newestDeadline = '2026-09-06T00:20:00.000Z'
    const wait = (id: string, ids: string[], deadline: string) => ({
      kind: WAIT_KIND.task, id, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: at,
      deadline, phase: WAIT_PHASE.open, turnId: 'turn-1', timeoutSeconds: 600, ids, mode: 'any' as const, for: ['settled' as const], relation: 'supervised' as const, revisions: [], outcomes: [],
    })
    setup({ ...root, status: RUN_STATUS.waiting, waits: [
      wait('10000000-0000-4000-8000-000000000003', [workerId, otherWorker], '2026-09-06T00:10:00.000Z'),
      wait('10000000-0000-4000-8000-000000000004', [workerId], newestDeadline),
    ] })
    // The newest wait's deadline stays the one the note names, formatted for humans with ISO preserved in dateTime.
    const note = screen.getByText(/^Waiting for 2 workers\. Deadline:/)
    const time = note.querySelector('time')
    expect(time?.textContent).toBe(`${clockOf(newestDeadline)} (in 20m)`)
    expect(time?.getAttribute('datetime')).toBe(newestDeadline)
    expect(time?.getAttribute('title')).toBe(fullTimeOf(newestDeadline))
    expect(note.textContent).not.toContain(newestDeadline)
  } finally { vi.useRealTimers() }
})

it('formats wait deadlines as local time + countdown, marks overdue deadlines, and falls back on invalid timestamps (hearsay-tools/squawk#4854)', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.parse(at) })
  try {
    const futureDeadline = '2026-09-06T00:15:00.000Z'
    const view = setup({ ...root, status: RUN_STATUS.waiting, waits: [waitEntry({ deadline: futureDeadline })] })
    const futureNote = screen.getByText(/^Waiting for 1 worker\. Deadline:/)
    const futureTime = futureNote.querySelector('time')
    expect(futureTime?.textContent).toBe(`${clockOf(futureDeadline)} (in 15m)`)
    expect(futureTime?.getAttribute('datetime')).toBe(futureDeadline)
    expect(futureTime?.getAttribute('title')).toBe(fullTimeOf(futureDeadline))
    // Advancing past the deadline flips the countdown to overdue on the slow clock.
    act(() => { vi.advanceTimersByTime(16 * 60_000) })
    expect(futureTime?.textContent).toBe(`${clockOf(futureDeadline)} (overdue)`)
    view.unmount()

    const pastDeadline = '2026-09-05T23:55:00.000Z'
    const pastView = setup({ ...root, status: RUN_STATUS.waiting, waits: [requestWaitEntry({ deadline: pastDeadline })] })
    const pastNote = screen.getByText(/^Waiting for worker replies\. Deadline:/)
    const pastTime = pastNote.querySelector('time')
    expect(pastTime?.textContent).toBe(`${clockOf(pastDeadline)} (overdue)`)
    expect(pastTime?.getAttribute('datetime')).toBe(pastDeadline)
    expect(pastTime?.getAttribute('title')).toBe(fullTimeOf(pastDeadline))
    pastView.unmount()

    const invalidDeadline = 'not-a-timestamp'
    setup({ ...root, status: RUN_STATUS.waiting, waits: [waitEntry({ deadline: invalidDeadline })] })
    const invalidNote = screen.getByText(/^Waiting for 1 worker\. Deadline:/)
    const invalidTime = invalidNote.querySelector('time')
    expect(invalidTime?.textContent).toBe(invalidDeadline)
    expect(invalidTime?.getAttribute('datetime')).toBe(invalidDeadline)
    expect(invalidTime?.getAttribute('title')).toBe(invalidDeadline)
    expect(invalidTime?.textContent).not.toContain('Invalid Date')
  } finally { vi.useRealTimers() }
})

it('collapses worker navigation on phones and preserves its scoped links when reopened', async () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })))
  setup(root, async () => json({ workers: [worker] }))
  const switcher = await screen.findByRole('button', { name: /Workers.*1 linked/ })
  expect(switcher.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(switcher)
  expect(switcher.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('link', { name: `Worker task ${workerId}` })).toBeNull()
  fireEvent.click(switcher)
  expect(switcher.getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByRole('link', { name: `Worker task ${workerId}` }).getAttribute('href')).toBe(inActivity(workerId))
  fireEvent.click(switcher)
  expect(screen.queryByRole('link', { name: `Worker task ${workerId}` })).toBeNull()
})

// hearsay-tools/squawk#4713: a supervised task opens inside Activity; a sub-worker, which another
// worker supervises, and a receipt the answer does not list keep their link to their own page.
it('sends a supervised task\'s row into Activity and keeps a sub-worker\'s and an unlisted receipt\'s own links', async () => {
  const subWorkerId = '10000000-0000-4000-8000-000000000005'
  const goneId = '10000000-0000-4000-8000-000000000006'
  const subWorker: WorkerInspection = { ...worker, workerId: subWorkerId, supervisorRunId: workerId }
  const receipts = [workerId, subWorkerId, goneId].map(id => ({ requestId: id, workerId: id, requestHash: 'b'.repeat(64) }))
  const onOpenTask = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => String(url).endsWith('/relationships') ? json({ workers: [worker, subWorker] }) : json([])))
  const client = createQueryClient(); client.setDefaultOptions({ queries: { retry: false } })
  render(
    <QueryClientProvider client={client}>
      <ProjectScopeProvider projectId="sample">
        <MemoryRouter initialEntries={[`/p/sample/tasks/${parentId}`]}>
          <WorkerActivitySection run={{ ...root, delegation: { role: 'root', permissions: [], receipts } }} open onToggle={() => {}} onOpenTask={onOpenTask} />
        </MemoryRouter>
      </ProjectScopeProvider>
    </QueryClientProvider>,
  )
  await screen.findByText(/Started by/)
  const link = (id: string) => screen.getByRole('link', { name: `Worker task ${id}` })
  expect(link(workerId).getAttribute('href')).toBe(inActivity(workerId))
  expect(link(subWorkerId).getAttribute('href')).toBe(`/p/sample/tasks/${subWorkerId}`)
  expect(link(goneId).getAttribute('href')).toBe(`/p/sample/tasks/${goneId}`)
  // The jump glyph marks only a row that leaves the task.
  expect(link(workerId).lastElementChild?.tagName.toLowerCase()).toBe('span')
  expect(link(subWorkerId).lastElementChild?.tagName.toLowerCase()).toBe('svg')
  fireEvent.click(link(subWorkerId))
  expect(onOpenTask).not.toHaveBeenCalled()
  fireEvent.click(link(workerId))
  expect(onOpenTask).toHaveBeenCalledTimes(1)
})

// hearsay-tools/squawk#5223: the rows render from the run's receipts before the answer arrives. A
// supervised task's link must point into Activity from the first render, or a click while the
// answer loads leaves for the task's own page.
it('points a supervised task\'s row into Activity while the relationships answer loads', async () => {
  const subWorkerId = '10000000-0000-4000-8000-000000000005'
  const deletedId = '10000000-0000-4000-8000-000000000007'
  const receipts = [
    { requestId: workerId, workerId, requestHash: 'b'.repeat(64) },
    { requestId: subWorkerId, workerId: subWorkerId, requestHash: 'b'.repeat(64), supervisorRunId: workerId },
    { requestId: deletedId, workerId: deletedId, requestHash: 'b'.repeat(64), deletion: { phase: 'complete' as const, revision: 1, resourceId: deletedId, generation: deletedId } },
  ]
  let finish!: (r: Response) => void
  setup({ ...root, delegation: { role: 'root', permissions: [], receipts } }, () => new Promise(resolve => { finish = resolve }))
  const link = (id: string) => screen.getByRole('link', { name: `Worker task ${id}` })
  expect(screen.getByText(/Loading relationships/)).toBeTruthy()
  expect(link(workerId).getAttribute('href')).toBe(inActivity(workerId))
  expect(link(subWorkerId).getAttribute('href')).toBe(`/p/sample/tasks/${subWorkerId}`)
  // A deleted task's history is not in the answer, so its row keeps its own page.
  expect(link(deletedId).getAttribute('href')).toBe(`/p/sample/tasks/${deletedId}`)
  await act(async () => finish(json({ error: 'offline' }, 503)))
  expect(await screen.findByText(/Could not load relationships/)).toBeTruthy()
  // A failed answer names no task inside Activity, so the row keeps its own page.
  expect(link(workerId).getAttribute('href')).toBe(`/p/sample/tasks/${workerId}`)
})

// #816: capacity is reclaimable, so history beyond the old 32 is listed in full.
const workerAt = (n: number): WorkerInspection => {
  const id = `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  return { workerId: id, parentRunId: parentId, settled: true, status: workerInspectionSchema.shape.status.enum.done, workspace: { ...workspace, ownerRunId: id, resourceId: id }, destroy: { requestedAt: at, phase: 'complete', remaining: [] } }
}
const rootOf = (workers: WorkerInspection[]): ApiRun => ({ ...ordinary, delegation: { role: 'root', permissions: [], receipts: workers.map(w => ({ requestId: w.workerId, workerId: w.workerId, requestHash: 'b'.repeat(64) })) } })
const capacityOf = (outstanding: number, created = outstanding) => ({ outstanding, limit: 32, created, creationLimit: 1024 })
const section = () => screen.findByRole('group', { name: 'Task relationships' })
const cleanUp = (id: string) => ({ name: `Clean up worker ${id.slice(0, 8)}` })
const settled: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: undefined }

it('lists every historical worker beyond 32 without slicing (#816)', async () => {
  const many = Array.from({ length: 33 }, (_, n) => workerAt(n))
  setup(rootOf(many), async () => json({ workers: many, capacity: capacityOf(0, 33) }))
  const group = await section()
  await waitFor(() => expect(within(group).getAllByRole('link', { name: /^Worker task / })).toHaveLength(33))
})
it('shows how much worker capacity the parent uses (#816)', async () => {
  setup(root, async () => json({ workers: [worker], capacity: capacityOf(12, 40) }))
  await section()
  expect(await screen.findByText('12 of 32 in use')).toBeTruthy()
  expect(screen.queryByText(/All worker slots are in use/)).toBeNull()
})
it('explains exhausted capacity and its recovery (#816)', async () => {
  setup(root, async () => json({ workers: [worker], capacity: capacityOf(32) }))
  await section()
  expect(await screen.findByText('All worker slots are in use. Clean up finished workers to free a slot.')).toBeTruthy()
})
it('offers Clean up only for settled workers that are not verifiably destroyed (#816)', async () => {
  const live = { ...workerAt(1), status: workerInspectionSchema.shape.status.enum.running, destroy: undefined }
  const gone = workerAt(2)
  setup(rootOf([settled, live, gone]), async () => json({ workers: [settled, live, gone], capacity: capacityOf(2, 3) }))
  const group = await section()
  await within(group).findByRole('button', cleanUp(workerId))
  expect(within(group).getAllByRole('button', { name: /^Clean up worker/ })).toHaveLength(1)
})
it('asks for confirmation before removing the worktree and branch, and cancel posts nothing (#816)', async () => {
  const { requests } = setup(rootOf([settled]), async () => json({ workers: [settled], capacity: capacityOf(1) }))
  const group = await section()
  fireEvent.click(await within(group).findByRole('button', cleanUp(workerId)))
  expect(within(group).getByText(/Removes this worker's worktree and branch/)).toBeTruthy()
  fireEvent.click(within(group).getByRole('button', { name: 'Cancel' }))
  expect(requests.some(path => path.endsWith('/worker-destroy'))).toBe(false)
  fireEvent.click(within(group).getByRole('button', cleanUp(workerId)))
  const confirm = within(group).getByRole('button', { name: `Confirm clean up of worker ${workerId.slice(0, 8)}` })
  fireEvent.click(confirm)
  await waitFor(() => expect(requests).toContain(`/api/v1/p/sample/runs/${workerId}/worker-destroy`))
})
it('promises no worktree or branch removal for a worker that runs in the parent\'s worktree (hearsay-tools/squawk#3819)', async () => {
  const shared: WorkerInspection = { ...settled, workspace: { ownerRunId: workerId, resourceId: workerId, kind: 'shared', path: '/repo/.ai/squawk/worktrees/parent', hostRunId: parentId, baselineSha: 'a'.repeat(40) } }
  const { requests } = setup(rootOf([shared]), async () => json({ workers: [shared], capacity: capacityOf(1) }))
  const group = await section()
  fireEvent.click(await within(group).findByRole('button', cleanUp(workerId)))
  expect(within(group).getByText('Stops this worker and frees its slot. It runs in this task\'s worktree, so no worktree or branch is removed. Its result is saved first.')).toBeTruthy()
  expect(within(group).queryByText(/Removes this worker's worktree and branch/)).toBeNull()
  fireEvent.click(within(group).getByRole('button', { name: `Confirm clean up of worker ${workerId.slice(0, 8)}` }))
  await waitFor(() => expect(requests).toContain(`/api/v1/p/sample/runs/${workerId}/worker-destroy`))
})
it('reports an incomplete cleanup in the server\'s words and keeps Clean up available (#816)', async () => {
  setup(rootOf([settled]), async () => json({ workers: [settled], capacity: capacityOf(1) }),
    async () => json({ workerId, state: 'incomplete', remaining: ['branch'], error: 'Branch is checked out' }, 409))
  const group = await section()
  fireEvent.click(await within(group).findByRole('button', cleanUp(workerId)))
  fireEvent.click(within(group).getByRole('button', { name: `Confirm clean up of worker ${workerId.slice(0, 8)}` }))
  expect(await within(group).findByText('Cleanup did not finish: Branch is checked out')).toBeTruthy()
  expect((within(group).getByRole('button', cleanUp(workerId)) as HTMLButtonElement).disabled).toBe(false)
})
it('names the work a cleanup refused to delete and discards it only on a second click (hearsay-tools/squawk#3553)', async () => {
  let answers = 0
  const { destroyBodies } = setup(rootOf([settled]), async () => json({ workers: [settled], capacity: capacityOf(1) }),
    async () => (answers++ === 0
      ? json({ workerId, state: 'incomplete', remaining: ['process', 'worktree', 'branch'], work: { uncommittedFiles: 2, commits: 1 },
        error: 'Worker 10000000 holds work destroy would delete' }, 409)
      : json({ workerId, state: 'complete', remaining: [] })))
  const group = await section()
  fireEvent.click(await within(group).findByRole('button', cleanUp(workerId)))
  fireEvent.click(within(group).getByRole('button', { name: `Confirm clean up of worker ${workerId.slice(0, 8)}` }))
  expect(await within(group).findByText('Cleanup stopped: this worker holds 2 uncommitted files and 1 commit no other branch reaches. Land or commit what you need first, or discard it.')).toBeTruthy()
  expect(destroyBodies).toEqual([{}])
  fireEvent.click(within(group).getByRole('button', { name: `Discard work and clean up worker ${workerId.slice(0, 8)}` }))
  await waitFor(() => expect(destroyBodies).toEqual([{}, { discardWork: true }]))
  await waitFor(() => expect(within(group).queryByRole('button', { name: /^Discard work and clean up/ })).toBeNull())
})
it('offers no discard for a refusal that names no work (hearsay-tools/squawk#3553)', async () => {
  setup(rootOf([settled]), async () => json({ workers: [settled], capacity: capacityOf(1) }),
    async () => json({ workerId, state: 'incomplete', remaining: ['branch'], error: 'Branch is checked out' }, 409))
  const group = await section()
  fireEvent.click(await within(group).findByRole('button', cleanUp(workerId)))
  fireEvent.click(within(group).getByRole('button', { name: `Confirm clean up of worker ${workerId.slice(0, 8)}` }))
  await within(group).findByText('Cleanup did not finish: Branch is checked out')
  expect(within(group).queryByRole('button', { name: /^Discard work and clean up/ })).toBeNull()
})
it('surfaces a refusal the user cannot fix by retrying Clean up (#816)', async () => {
  setup(rootOf([settled]), async () => json({ workers: [settled], capacity: capacityOf(1) }),
    async () => json({ code: 'incompatible_state', error: 'Worker history deletion has begun; retry history deletion' }, 409))
  const group = await section()
  fireEvent.click(await within(group).findByRole('button', cleanUp(workerId)))
  fireEvent.click(within(group).getByRole('button', { name: `Confirm clean up of worker ${workerId.slice(0, 8)}` }))
  expect(await within(group).findByText('Cleanup did not finish: Worker history deletion has begun; retry history deletion')).toBeTruthy()
  expect(within(group).queryByText(/Retry Clean up/)).toBeNull()
})

it('names an archived worker the run list no longer carries from the relationships titles (#864)', async () => {
  const archivedWorker: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: undefined }
  setup(root, async () => json({ workers: [archivedWorker], titles: [{ id: workerId, title: 'Old worker', titleSummary: 'Fixed the parser', squawkCode: '0814.2' }] }))
  const group = await screen.findByRole('group', { name: 'Task relationships' })
  expect((await within(group).findByText('0814.2')).closest('a')?.textContent).toContain('0814.2 Fixed the parser')
})

// hearsay-tools/squawk#3819: a root lists its whole family and marks a worker that another worker started.
it('marks a worker that another worker started with its supervisor, and lists a worker\'s own workers on its page', async () => {
  const [first, second] = [workerAt(1), { ...workerAt(2), supervisorRunId: workerAt(1).workerId }]
  const titles = [{ id: first.workerId, title: 'Build the parser' }, { id: second.workerId, title: 'Review the parser' }]
  const view = setup(rootOf([first, second]), async () => json({ workers: [first, second], titles, capacity: capacityOf(2) }))
  const items = within(await section()).getAllByRole('listitem')
  expect((await within(items[0]!).findByText('Started by Build the parser')).getAttribute('data-slot')).toBe('worker-supervisor')
  expect(within(items[1]!).queryByText(/Started by/)).toBeNull()
  view.unmount()

  const supervisor: ApiRun = { ...ordinary, id: first.workerId, delegation: { role: 'worker', permissions: [], parentRunId: parentId, workspace: first.workspace, spawnGrant: { kinds: ['shared'], live: 1 } } }
  setup(supervisor, async () => json({ parentRunId: parentId, workers: [second], titles }))
  expect((await within(await section()).findByRole('link', { name: `Worker task ${second.workerId}` })).textContent).toContain('Review the parser')
  expect(within(await section()).queryByText(/Started by/)).toBeNull()
  cleanup()
  setup(supervisor)
  expect(await within(await section()).findByText('No workers')).toBeTruthy()
})

// The dock's verdict reads the same list the section shows, for every run that shows one.
it('judges a worker that started a worker by that worker, and an ordinary worker as complete', async () => {
  const failed = { ...workerAt(2), status: workerInspectionSchema.shape.status.enum.failed, supervisorRunId: workerAt(1).workerId }
  const supervisor: ApiRun = { ...ordinary, id: workerAt(1).workerId, delegation: { role: 'worker', permissions: [], parentRunId: parentId, workspace, spawnGrant: { kinds: ['shared'], live: 1 } } }
  const Verdict = ({ run }: { run: ApiRun }) => <output>{useWorkersVerdict(run)}</output>
  const show = (run: ApiRun) => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ parentRunId: parentId, workers: [failed] })))
    const client = createQueryClient(); client.setDefaultOptions({ queries: { retry: false } })
    return render(<QueryClientProvider client={client}><ProjectScopeProvider projectId="sample"><Verdict run={run} /></ProjectScopeProvider></QueryClientProvider>)
  }
  const view = show(supervisor)
  await waitFor(() => expect(view.container.textContent).toBe('issue'))
  view.unmount()
  expect(show(child).container.textContent).toBe('complete')
})

it('says when a stuck cleanup needs attention, when it checks next, and how to try now (hearsay-tools/cezarion#879)', async () => {
  const nextAt = new Date(Date.now() + 42 * 60_000 + 30_000).toISOString()
  const stuck: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'incomplete', remaining: ['worktree', 'branch'],
    error: "Worker termination is not proven: process 42 still holds the worker's worktree or scratch; retry cleanup later",
    retry: { attempts: 10, nextAt, needsAttention: true } } }
  setup(root, async () => json({ workers: [stuck] }))
  const group = await screen.findByRole('group', { name: 'Task relationships' })
  const row = await within(group).findByText(/Cleanup needs attention/)
  expect(row.textContent).toBe("Cleanup needs attention — remaining: worktree, branch — Worker termination is not proven: process 42 still holds the worker's worktree or scratch; retry cleanup later. "
    + 'Nothing changed after 10 automatic attempts; checking hourly, next check in 42m. Retry clean up to try now.')
  expect(row.querySelector('time')?.getAttribute('dateTime')).toBe(nextAt)
})
it('says an incomplete cleanup is retrying on its own, and when (hearsay-tools/cezarion#879)', async () => {
  const retrying: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'incomplete', remaining: ['branch'], error: 'Branch is checked out.',
    retry: { attempts: 2, nextAt: new Date(Date.now() + 3 * 60_000 + 30_000).toISOString() } } }
  setup(root, async () => json({ workers: [retrying] }))
  const group = await screen.findByRole('group', { name: 'Task relationships' })
  const row = await within(group).findByText(/Cleanup incomplete/)
  expect(row.textContent).toBe('Cleanup incomplete — remaining: branch — Branch is checked out. Retrying automatically, next attempt in 3m.')
})
it('keeps the next-check countdown true while the cockpit sits open (hearsay-tools/cezarion#879)', async () => {
  // Only the clock and intervals are fake: queries and findBy keep their real timeouts.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.now() })
  try {
    const nextAt = new Date(Date.now() + 42 * 60_000 + 30_000).toISOString()
    const stuck: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'incomplete', remaining: ['worktree'],
      retry: { attempts: 10, nextAt, needsAttention: true } } }
    setup(root, async () => json({ workers: [stuck] }))
    const group = await screen.findByRole('group', { name: 'Task relationships' })
    const row = await within(group).findByText(/Cleanup needs attention/)
    expect(row.querySelector('time')?.textContent).toBe('in 42m')
    // No new data arrives for ten minutes: the countdown still moves.
    act(() => { vi.advanceTimersByTime(10 * 60_000) })
    expect(row.querySelector('time')?.textContent).toBe('in 32m')
  } finally { vi.useRealTimers() }
})
it('runs a countdown clock only for a cleanup that is retrying (hearsay-tools/cezarion#879)', async () => {
  const intervals = vi.spyOn(globalThis, 'setInterval')
  const countdowns = () => intervals.mock.calls.filter(([, ms]) => ms === 30_000).length
  // A family of finished, tidy and incomplete-without-retry workers: no row has a next check.
  const quiet = [
    { ...workerAt(1), status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'complete' as const, remaining: [] } },
    { ...workerAt(2), status: workerInspectionSchema.shape.status.enum.done, destroy: undefined },
    { ...workerAt(3), status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'incomplete' as const, remaining: ['branch' as const] } },
  ]
  setup(rootOf(quiet), async () => json({ workers: quiet, capacity: capacityOf(2, 3) }))
  await waitFor(async () => expect((await section()).querySelectorAll('[aria-label^="Worker task"]').length).toBe(3))
  expect(countdowns()).toBe(0)
  cleanup(); intervals.mockClear()
  const retrying = { ...workerAt(4), status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'incomplete' as const, remaining: ['branch' as const],
    retry: { attempts: 2, nextAt: new Date(Date.now() + 120_000).toISOString() } } }
  setup(rootOf([...quiet, retrying]), async () => json({ workers: [...quiet, retrying], capacity: capacityOf(3, 4) }))
  await within(await section()).findByText(/Retrying automatically/)
  expect(countdowns()).toBe(1)
})

it('offers Retry clean up while a destroy is pending, and plain Clean up otherwise (hearsay-tools/cezarion#879)', async () => {
  const pending: WorkerInspection = { ...worker, status: workerInspectionSchema.shape.status.enum.done, destroy: { requestedAt: at, phase: 'incomplete', remaining: ['branch'] } }
  const fresh: WorkerInspection = { ...workerAt(3), status: workerInspectionSchema.shape.status.enum.done, destroy: undefined }
  setup(rootOf([pending, fresh]), async () => json({ workers: [pending, fresh], capacity: capacityOf(2) }))
  const group = await section()
  const retry = await within(group).findByRole('button', { name: `Retry clean up of worker ${workerId.slice(0, 8)}` })
  expect(retry.textContent).toBe('Retry clean up')
  expect(within(group).getByRole('button', cleanUp(fresh.workerId)).textContent).toBe('Clean up')
})


it.each([
  ['running', 'Running', 1],
  ['waiting', 'Waiting', 0],
  ['review', 'Needs review', 0],
  ['queued', 'Queued', 0],
  ['done', 'Done', 0],
  ['failed', 'Failed', 0],
  ['cancelled', 'Cancelled', 0],
] as const)(
  'shows the %s worker status and uses a running indicator only while running', async (status, label, runningCount) => {
    setup(root, async () => json({ workers: [{ ...worker, status, destroy: undefined }] }))
    const group = await section()
    await within(group).findByText(label)
    expect(within(group).queryAllByRole('status', { name: 'Worker running' })).toHaveLength(runningCount)
  },
)

it('shows a root without receipts as linking, unavailable and then empty after retry', async () => {
  let finish!: (response: Response) => void
  let attempts = 0
  setup(rootOf([]), () => ++attempts === 1 ? new Promise(resolve => { finish = resolve }) : Promise.resolve(json({ workers: [] })))
  expect(screen.getByRole('button', { name: /Workers.*Linking/ })).toBeTruthy()
  await act(async () => finish(json({ error: 'offline' }, 503)))
  expect(await screen.findByRole('button', { name: /Workers.*Unavailable/ })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Retry relationships' }))
  expect(await screen.findByRole('button', { name: /Workers.*No workers/ })).toBeTruthy()
})

it('does not claim an ordinary task has no workers while its lookup is empty', async () => {
  setup(ordinary)
  await waitFor(() => expect(screen.queryByText(/Loading relationships/)).toBeNull())
  expect(within(screen.getByRole('group', { name: 'Task relationships' })).queryByText('No workers')).toBeNull()
})

type TaskEntry = Extract<NonNullable<ApiRun['waits']>[number], { kind: 'task' }>
type RequestEntry = Extract<NonNullable<ApiRun['waits']>[number], { kind: 'request' }>
const waitEntry = (extra: Partial<TaskEntry> = {}): TaskEntry => makeWorkerWait({
  id: workerId, registeredAt: at, deadline: at, turnId: 'turn-1', timeoutSeconds: 600,
  ids: [workerId], revisions: [], outcomes: [], ...extra,
})
const requestWaitEntry = (extra: Partial<RequestEntry> = {}): RequestEntry => ({
  kind: WAIT_KIND.request, id: workerId, source: WAIT_SOURCE.agent, via: WAIT_VIA['cez-worker-wait'],
  registeredAt: at, deadline: at, phase: WAIT_PHASE.open, turnId: 'turn-1', timeoutSeconds: 600,
  requestIds: [workerId], requestOutcomes: [], ...extra,
})

it.each([
  ['running', 'open', false, 'Worker wait registered — the agent is finishing its turn'],
  ['running', 'resolved', false, 'Worker update queued for the parent'],
  ['running', 'open', true, 'Request wait registered — the agent is finishing its turn'],
  ['running', 'resolved', true, 'Conversation update queued for this task'],
] as const)('shows the %s %s wait note (requests: %s)', (status, phase, requests, text) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.parse(at) - 10 * 60_000 })
  try {
    setup({ ...root, status, waits: [requests ? requestWaitEntry({ phase }) : waitEntry({ phase })] })
    const note = screen.getByText(new RegExp(text))
    expect(note.textContent).toBe(`${text}. Deadline: ${clockOf(at)} (in 10m)`)
    const time = note.querySelector('time')
    expect(time?.getAttribute('datetime')).toBe(at)
    expect(time?.getAttribute('title')).toBe(fullTimeOf(at))
  } finally { vi.useRealTimers() }
})

it.each([
  [child, 'resolved', true], [child, 'open', false], [child, undefined, false],
  [root, 'resolved', false], [ordinary, 'resolved', false],
] as const)('shows worker wake details only for a worker with an owed update ($0.id, %s)', (record, phase, visible) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.parse(at) - 10 * 60_000 })
  try {
    const run = { ...record, waits: phase ? [waitEntry({ phase })] : [] }
    expect(hasWorkerWaitDetails(run)).toBe(visible)
    const { container } = render(<WorkerWaitDetails run={run} />)
    expect(container.textContent).toBe(visible ? `Worker update queued for the parent. Deadline: ${clockOf(at)} (in 10m)` : '')
  } finally { vi.useRealTimers() }
})

// hearsay-tools/squawk#5107: a waiting worker is amber only when its own run asks for a person.
it('splits a waiting worker by what it waits on, and leaves every other status as the server sent it', () => {
  const asking: ApiRun = { ...child, status: RUN_STATUS.waiting }
  const onTimer: ApiRun = { ...child, status: RUN_STATUS.waiting, waits: [makeTimerWait()] }
  // A worker's ask goes to its parent as a shown question (`askSeq`): it waits on a person.
  const askingParent: ApiRun = { ...child, status: RUN_STATUS.waiting, waits: [makeHumanWait({ askSeq: 7 })] }
  // The run list carries the same question as the summary's `waitingOn`.
  const askingParentSummary = { ...child, status: RUN_STATUS.waiting, waitingOn: { kind: WAIT_KIND.human, shown: true as const } }
  // A message request to the parent is a reply wait, as Live Activity draws it: violet.
  const requestToParent: ApiRun = { ...child, status: RUN_STATUS.waiting, waits: [{
    kind: WAIT_KIND.request, id: '10000000-0000-4000-8000-000000000003', source: WAIT_SOURCE.agent, via: WAIT_VIA['cez-worker-wait'], registeredAt: at,
    deadline: at, phase: WAIT_PHASE.open, turnId: 'turn-1', timeoutSeconds: 600, requestIds: [parentId], requestOutcomes: [],
  }] }
  expect(shownWorkerStatus('waiting', asking)).toBe('needs-you')
  expect(shownWorkerStatus('waiting', askingParent)).toBe('needs-you')
  expect(shownWorkerStatus('waiting', askingParentSummary)).toBe('needs-you')
  expect(shownWorkerStatus('waiting', requestToParent)).toBe('waiting')
  expect(shownWorkerStatus('waiting', onTimer)).toBe('waiting')
  expect(shownWorkerStatus('waiting', undefined)).toBe('waiting')
  expect(shownWorkerStatus('running', asking)).toBe('running')
  expect([workerStatusLabel('needs-you'), workerStatusTone('needs-you')]).toEqual(['Needs you', 'text-semantic-amber'])
  expect([workerStatusLabel('waiting'), workerStatusTone('waiting')]).toEqual(['Waiting', 'text-semantic-violet'])
})
