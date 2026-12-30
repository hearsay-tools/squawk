// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { workerInspectionSchema } from '@open-mercato/cezar-api-client/contract/delegation'
import { makeRunRecord, makeStepState, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { setApiTransport } from '@/api/transport'
import { seedRunners } from '@/test/runners.testkit'
import { resetActivityDisclosureForTests } from '@/routes/task-thread/run-activity-dock'
import { NOW, project, run as liveRun, worker as liveWorker } from './activity.testkit'
import { flightRows, projectFlights } from './flight-model'
import { FlightLock } from './flight-lock'

const taskId = '10000000-0000-4000-8000-000000000001'
const workerId = '10000000-0000-4000-8000-000000000002'
const sha = 'a'.repeat(40)
const task = {
  ...makeRunRecord({ id: taskId, title: 'Update map', status: RUN_STATUS.waiting, branch: 'update', worktreePath: '/work/one', steps: [makeStepState({ name: 'Draw', sessionId: 'old' })] }),
  delegation: { role: 'root', permissions: [], receipts: [{ requestId: workerId, workerId, requestHash: 'b'.repeat(64) }] },
  waitDisplay: { open: [{ id: 'pr', waitId: 'wait', kind: WAIT_KIND.pr, icon: 'pr', slot: 'pr-wait', label: 'Checks of the map', actions: [{ id: 'stop', label: 'Stop waiting' }] }], settled: [] },
} as unknown as ApiRun
const family = {
  workers: [workerInspectionSchema.parse({ workerId, parentRunId: taskId, settled: true, status: RUN_STATUS.done,
    workspace: { ownerRunId: workerId, resourceId: workerId, kind: 'owned-isolated', path: '/work/two', branch: 'two', baselineSha: sha } })],
  titles: [{ id: workerId, title: 'Check labels' }],
}
const source = project({ projectId: 'beta', tasks: [liveRun({ runId: taskId, workers: [liveWorker({ status: RUN_STATUS.done, rung: 'done' })] })] })
const row = {
  ...flightRows(projectFlights('beta', [toRunSummary({ ...task, status: RUN_STATUS.running })], source), NOW)[0]!,
  run: toRunSummary(task), group: 'Holding' as const,
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); resetActivityDisclosureForTests() })

/** The page stands in `alpha`. The lock shows a task of `beta`, as on All projects. */
function show(relationshipsStatus = 200) {
  const requests: string[] = []
  let answerFamily!: () => void
  const relationships = new Promise<Response>(resolve => { answerFamily = () => resolve(Response.json(family)) })
  setApiTransport(async (url, init) => {
    requests.push(`${init?.method ?? 'GET'} ${url}`)
    if (url.endsWith(`/runs/${taskId}`)) return Response.json(task)
    if (url.endsWith('/history')) return Response.json({ events: [], itemCount: 0, liveCursor: 'tail', asOfSeq: 0, hasOlder: false })
    if (url.endsWith('/history-context')) return Response.json({ contextEvents: [], asOfSeq: 0 })
    if (url.endsWith('/relationships')) return relationships.then(answer => relationshipsStatus === 200 ? answer.clone() : Response.json({}, { status: relationshipsStatus }))
    if (url.endsWith('/cockpit-items')) return Response.json({ lines: [], tabs: [], actions: [] })
    if (url.endsWith('/open-targets')) return Response.json({ targets: [{ id: 'editor', label: 'Editor', icon: 'vscode' }] })
    return Response.json(init?.method === 'POST' ? {} : [])
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seedRunners(client)
  render(<QueryClientProvider client={client}><ProjectScopeProvider projectId="alpha"><MemoryRouter initialEntries={['/p/alpha/working']}>
    <FlightLock now={NOW} projects={[source]} uncertain={false}
      selection={{ pin: row, current: row } as unknown as Parameters<typeof FlightLock>[0]['selection']} />
  </MemoryRouter></ProjectScopeProvider></QueryClientProvider>)
  return { requests, answerFamily }
}

const section = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name}`) })

it('shows the counts of the list, then unfolds the sections of the thread in place', async () => {
  const { answerFamily } = show()
  await screen.findByRole('textbox')
  expect(screen.getByText('Workers').parentElement?.textContent).toBe('Workers1 done')
  expect(screen.queryByRole('button', { name: /^Workers/ })).toBeNull()
  answerFamily()
  const workers = await section('Workers')
  expect(workers.textContent).toBe('Workers1 done')
  for (const name of ['Waits', 'Workers', 'Branch', 'Agent']) expect((await section(name)).getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('link', { name: `Worker task ${workerId}` })).toBeNull()
  fireEvent.click(workers)
  expect(screen.getByRole('link', { name: `Worker task ${workerId}` }).getAttribute('href')).toBe(`/p/beta/tasks/${workerId}`)
  expect(screen.getByRole('region', { name: 'Lock' })).toBeTruthy()
})

it('sends each action of a section to the project of the task, not of the page', async () => {
  const { requests, answerFamily } = show()
  answerFamily()
  fireEvent.click(await section('Workers'))
  fireEvent.click(screen.getByRole('button', { name: /^Clean up worker/ }))
  fireEvent.click(screen.getByRole('button', { name: /^Confirm clean up/ }))
  fireEvent.click(await section('Waits'))
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Actions for Checks of the map' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Stop waiting' }))
  const branch = (await section('Branch')).parentElement!
  fireEvent.click(await section('Branch'))
  fireEvent.pointerDown(await within(branch).findByRole('button', { name: /Open in/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: /Editor/ }))
  await waitFor(() => expect(requests.filter(request => request.startsWith('POST')).sort()).toEqual([
    `POST /api/v1/p/beta/runs/${taskId}/open-in`,
    `POST /api/v1/p/beta/runs/${taskId}/waits/wait/actions`,
    `POST /api/v1/p/beta/runs/${workerId}/worker-destroy`,
  ]))
  expect(requests.filter(request => request.includes('/p/alpha/'))).toEqual([])
})

it('keeps the rows and stops asking when the workers cannot be read', async () => {
  vi.useFakeTimers({ now: NOW })
  // React draws at the end of each act, so time passes in steps.
  const pass = async (seconds: number) => {
    for (let step = 0; step < seconds * 5; step++) await act(async () => { await vi.advanceTimersByTimeAsync(200) })
  }
  const { requests, answerFamily } = show(500)
  const reads = () => requests.filter(request => request.endsWith('/relationships')).length
  answerFamily()
  await pass(2)
  // The rows ask once more as they mount.
  expect(reads()).toBe(2)
  const workers = screen.getByRole('button', { name: /^Workers/ })
  await pass(20)
  expect(reads()).toBe(2)
  expect(workers.isConnected).toBe(true)
  expect(workers.textContent).toBe('Workers1 unavailable')
})
