import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { workerInspectionSchema } from '@open-mercato/cezar-api-client/contract/delegation'
import type { ApiRun, RunEvent, RunRelationships, WorkerInspection } from '@open-mercato/cezar-api-client'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/api/client'
import { createQueryClient } from '@/api/query-client'
import type { RunHistoryState } from '@/api/run-history'
import { openQuestionWait } from '@/test/run-summary-fixture'
import { seedRunners } from '@/test/runners.testkit'

/** What the view reads: run records by id, one task's history, and the supervisor's relationships. */
const fixture = vi.hoisted(() => ({
  runs: {} as Record<string, unknown>,
  missing: new Set<string>(),
  events: [] as unknown[],
  hasOlder: false,
  relationships: undefined as unknown,
  relationshipsRead: 'success' as 'pending' | 'success' | 'error',
  relationshipReads: [] as Array<{ runId: string; enabled: boolean }>,
}))
vi.mock('@/api/queries', async (original) => ({
  ...(await original<typeof import('@/api/queries')>()),
  // The host can preview, so only the view decides whether a preview card offers an action.
  useHealth: () => ({ data: { capabilities: { preview: true } }, isError: false }),
  useRun: (id: string) => {
    const gone = fixture.missing.has(id)
    return { data: gone ? undefined : fixture.runs[id], isError: gone, isPending: false, error: gone ? new ApiError(404, 'not found') : null }
  },
  useRunRelationships: (runId: string, options: { enabled?: boolean } = {}) => {
    const enabled = options.enabled ?? true
    fixture.relationshipReads.push({ runId, enabled })
    const answered = enabled && fixture.relationshipsRead === 'success'
    return { data: answered ? fixture.relationships : undefined, isSuccess: answered, isError: enabled && fixture.relationshipsRead === 'error' }
  },
}))
vi.mock('@/api/run-history', async (original) => ({
  ...(await original<typeof import('@/api/run-history')>()),
  useRunHistory: () => history(fixture.events as RunEvent[]),
}))
vi.mock('./thread-task-metadata', () => ({ useThreadTaskMetadata: () => ({ taskTitles: {}, recipientBackends: {} }) }))

import { ActivityTaskView, useActivityTask } from './activity-task-view'
import { PreviewPaneContext } from './preview/preview-state'

function history(events: RunEvent[]): RunHistoryState {
  return {
    visibleEvents: events, currentEvents: events, currentComplete: true, isPending: false, contextPending: false, fallback: false,
    hasOlder: fixture.hasOlder, isFetchingOlder: false, olderError: undefined, loadOlder: async () => {}, jumpToLatest: async () => {}, retainedPages: 1,
  }
}

const event = (seq: number, type: string, rest: Record<string, unknown> = {}) =>
  ({ seq, ts: '2026-12-03T12:00:00.000Z', type, ...rest }) as RunEvent

const PARENT = '10000000-0000-4000-8000-000000000001'
const TASK = '10000000-0000-4000-8000-000000000002'
const SUB = '10000000-0000-4000-8000-000000000003'
const workspace = { ownerRunId: TASK, resourceId: TASK, kind: 'owned-isolated' as const, path: '/managed/worker', branch: 'cez/worker', baselineSha: 'a'.repeat(40) }
const STATUS = workerInspectionSchema.shape.status.enum
const worker = (extra: Partial<WorkerInspection> = {}): WorkerInspection =>
  ({ workerId: TASK, parentRunId: PARENT, settled: false, status: STATUS.running, workspace, ...extra })
const relationships = (workers: WorkerInspection[]): RunRelationships => ({ workers, titles: [{ id: TASK, title: 'Audit the parser' }] })

// real-clock: createdAt is a fixed label; no check reads the date.
const record = (extra: Partial<ApiRun> = {}): ApiRun => ({
  id: TASK, title: 'Audit the parser', workflow: 'quick-task', task: 'Audit the parser', status: RUN_STATUS.running,
  createdAt: '2026-12-03T12:00:00.000Z', tokensUsed: 0, archived: false, runner: 'claude', steps: [], ...extra,
}) as ApiRun
const supervisor = (extra: Partial<ApiRun> = {}): ApiRun =>
  record({ id: PARENT, title: 'Ship the parser', delegation: { role: 'root', permissions: [], receipts: [] }, ...extra })

const started = [event(1, 'turn.started', { turnId: 'turn_1' })]
const said = (seq: number, text: string) => event(seq, 'item.completed', { item: { kind: 'message', id: `m${seq}`, role: 'assistant', text } })
const ask = (seq: number) => event(seq, 'ask.requested', {
  requestId: 'ask_rows', context: 'The import found 212 duplicate rows.',
  questions: [{ header: 'Rows', question: 'Which rows should the import keep?', options: [{ label: 'Keep the newest' }, { label: 'Keep the first' }] }],
})

beforeEach(() => {
  fixture.runs = { [TASK]: record(), [PARENT]: supervisor() }
  fixture.missing = new Set()
  fixture.events = [...started, said(2, 'Reading the grammar.')]
  fixture.hasOlder = false
  fixture.relationships = relationships([worker()])
  fixture.relationshipsRead = 'success'
  fixture.relationshipReads = []
})
afterEach(cleanup)

function wrap(ui: ReactNode) {
  return (
    <QueryClientProvider client={seedRunners(createQueryClient())}>
      <MemoryRouter initialEntries={[`/p/acme/tasks/${PARENT}/overview/task/${TASK}`]}>{ui}</MemoryRouter>
    </QueryClientProvider>
  )
}
const view = (task = worker()) => wrap(<ActivityTaskView supervisorId={PARENT} task={task} relationships={relationships([task])} />)
const openTask = () => screen.queryByRole('link', { name: 'Open task' })

describe('which supervised task a route names (hearsay-tools/squawk#4713)', () => {
  const lookup = (run: ApiRun | undefined, taskId: string | undefined) =>
    renderHook(() => useActivityTask(run, taskId)).result.current

  it('finds a task that RunRelationships lists as supervised by this task', () => {
    expect(lookup(supervisor(), TASK)).toMatchObject({ state: 'found', supervisorId: PARENT, task: { workerId: TASK } })
  })

  it('Open /tasks/:id/activity/task/:taskId; RunRelationships does not list the task as supervised by this task: the Activity list', () => {
    expect(lookup(supervisor(), '10000000-0000-4000-8000-000000000009')).toEqual({ state: 'missing' })
    // A sub-worker: the root's answer lists the whole family, but another worker supervises it.
    fixture.relationships = relationships([worker(), worker({ workerId: SUB, supervisorRunId: TASK })])
    expect(lookup(supervisor(), SUB)).toEqual({ state: 'missing' })
  })

  it('waits for the relationships, and reads none for a task that lists no workers', () => {
    fixture.relationshipsRead = 'pending'
    expect(lookup(supervisor(), TASK)).toEqual({ state: 'loading' })
    expect(lookup(undefined, TASK)).toEqual({ state: 'loading' })
    fixture.relationshipReads = []
    expect(lookup(record({ id: PARENT }), TASK)).toEqual({ state: 'missing' })
    expect(fixture.relationshipReads.every(read => !read.enabled)).toBe(true)
  })

  it('a failed read names no task: the list shows the failure and its retry', () => {
    fixture.relationshipsRead = 'error'
    expect(lookup(supervisor(), TASK)).toEqual({ state: 'missing' })
  })

  it('a route that names no task is the list', () => {
    expect(lookup(supervisor(), undefined)).toEqual({ state: 'missing' })
  })
})

describe('a supervised task inside the Activity tab (hearsay-tools/squawk#4713)', () => {
  it('shows the back row: Activity back to the list, the task\'s name and state, and Open task to its own page', () => {
    render(view())
    expect(screen.getByRole('link', { name: 'Overview' }).getAttribute('href')).toBe(`/p/acme/tasks/${PARENT}/overview`)
    expect(document.querySelector('[data-slot="activity-agent-name"]')?.textContent).toBe('Audit the parser')
    expect(document.querySelector('[data-slot="activity-agent-state"]')?.textContent).toBe('task · running')
    expect(openTask()?.getAttribute('href')).toBe(`/p/acme/tasks/${TASK}`)
  })

  it('shows the task\'s own transcript read only: no composer, no answer controls and no run actions', () => {
    render(view())
    expect(screen.getByText('Reading the grammar.')).toBeTruthy()
    expect(document.querySelector('[data-slot="transcript-viewport"]')?.textContent).toContain('Audit the parser')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: /Stop|Finish|Continue|Send/ })).toBeNull()
  })

  it('withholds the opening task bubble while supervised history has older pages', () => {
    fixture.hasOlder = true
    const rendered = render(view())
    expect(document.querySelector('[data-row-key="task"]')).toBeNull()
    fixture.hasOlder = false
    rendered.rerender(view())
    expect(document.querySelector('[data-row-key="task"]')?.textContent).toContain('Audit the parser')
  })

  it('updates while the supervised task runs: a new event of its history shows', () => {
    const { rerender } = render(view())
    expect(screen.queryByText('Writing the fix.')).toBeNull()
    fixture.events = [...(fixture.events as RunEvent[]), said(3, 'Writing the fix.')]
    rerender(view())
    expect(screen.getByText('Writing the fix.')).toBeTruthy()
  })

  it('a supervised question stays read-only inside the Activity tab with Supervisor notified, and Open task goes to its Question tab', () => {
    fixture.runs[TASK] = record({ status: RUN_STATUS.waiting, waits: [openQuestionWait(2)] })
    fixture.events = [...started, ask(2), event(3, 'supervisor-question-notified', { askSeq: 2, supervisorRunId: PARENT, noticeId: 'n1' })]
    render(view(worker({ status: STATUS.waiting })))
    const card = document.querySelector('[data-slot="ask-card"]')
    expect(card?.getAttribute('data-read-only')).toBe('true')
    expect(document.querySelector('[data-slot="ask-supervisor-notified"]')?.textContent).toBe('Supervisor notified')
    expect(screen.getByText('Which rows should the import keep?')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'task\'s own page' }).getAttribute('href')).toBe(`/p/acme/tasks/${TASK}`)
    expect(screen.getByRole('region', { name: 'Context' }).textContent).toContain('212 duplicate rows')
    expect(screen.queryByRole('button', { name: /Keep the/ })).toBeNull()
    expect(openTask()?.getAttribute('href')).toBe(`/p/acme/tasks/${TASK}/question`)
  })

  it('a question for the user shows read only, with a link to the task\'s own page', () => {
    fixture.events = [...started, ask(2)]
    render(view())
    expect(document.querySelector('[data-slot="ask-card"]')?.getAttribute('data-read-only')).toBe('true')
    expect(screen.queryByRole('button', { name: /Keep the/ })).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('a pending permission request shows read only', () => {
    fixture.events = [...started, event(2, 'permission.requested', {
      requestId: 'p1', title: 'Run this command?', options: [{ id: 'once', label: 'Allow once', kind: 'allow_once' }],
    })]
    render(view())
    expect(screen.getByRole('heading', { name: 'Run this command?' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull()
    expect(screen.getByText('Decided on the task\'s own page.')).toBeTruthy()
  })

  // The supervisor's page hosts the supervisor's preview pane: the task's card must not drive it.
  it('a preview server the task registered shows with no action, though the supervisor hosts a pane', async () => {
    fixture.events = [...started, event(2, 'preview.server-registered', {
      server: { port: 5173, command: 'npm run dev', label: 'web', registeredAt: '2026-12-03T12:00:00.000Z', answeredAtRegistration: false },
    })]
    const openPane = vi.fn()
    render(<PreviewPaneContext.Provider value={{ open: false, live: false, openPane }}>{view()}</PreviewPaneContext.Provider>)
    expect(await screen.findByText('registered · not started')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Run and open' })).toBeNull()
    expect(document.querySelectorAll('[data-slot="preview-server-card"] button')).toHaveLength(0)
    expect(openPane).not.toHaveBeenCalled()
  })

  it('Open /tasks/:id/activity/task/:taskId; the supervised task\'s history was deleted: the back row hides Open task, and a line says the history is gone', () => {
    fixture.missing.add(TASK)
    render(view())
    expect(openTask()).toBeNull()
    expect(screen.getByRole('link', { name: 'Overview' })).toBeTruthy()
    expect(document.querySelector('[data-slot="activity-agent-name"]')?.textContent).toBe('Audit the parser')
    expect(document.querySelector('[data-slot="activity-task-state"]')?.textContent).toBe('This task\'s history is gone.')
  })
})
