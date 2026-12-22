import { TOOL_STATUSES, PLAN_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import { workerInspectionSchema } from '@open-mercato/cezar-api-client/contract/delegation'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, makePluginWait } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { createQueryClient } from '@/api/query-client'
import { seedRunners } from '@/test/runners.testkit'
import type { ApiRun, RunEvent, StepState, WorkerInspection } from '@open-mercato/cezar-api-client'

import { ActivityBoard } from './activity-board'
import { resetActivityDisclosureForTests } from './run-activity-dock'
import { reduceThread } from './thread-state'

const TOOL_STATUS = Object.fromEntries(TOOL_STATUSES.map(status => [status, status])) as { [Status in (typeof TOOL_STATUSES)[number]]: Status }
const PLAN_STATUS = Object.fromEntries(PLAN_STATUSES.map(status => [status, status])) as { [Status in (typeof PLAN_STATUSES)[number]]: Status }

/**
 * The Activity tab's board: the status card over the run's work and the session's facts. The
 * roster's own rules are in `worker-roster.test.tsx`; the values the card shares with the header
 * popover (`useSessionActivity`) are in `run-activity-dock.test.tsx`.
 */

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetActivityDisclosureForTests()
})

const at = '2026-09-06T10:00:00.000Z'
const parentId = '10000000-0000-4000-8000-000000000001'
const workerId = '10000000-0000-4000-8000-000000000002'
const workspace = { ownerRunId: workerId, resourceId: workerId, kind: 'owned-isolated' as const, path: '/managed/worker', branch: 'cez/worker', baselineSha: 'a'.repeat(40) }
const linked: WorkerInspection[] = [{ workerId, parentRunId: parentId, settled: false, status: workerInspectionSchema.shape.status.enum.running, workspace }]

const step = (id: string, status: StepState['status'], extra: Partial<StepState> = {}): StepState =>
  ({ id, name: `Step ${id}`, kind: STEP_KIND.agent, status, iterations: 1, tokensUsed: 0, ...extra })
const steps: StepState[] = [
  step('plan', STEP_STATUS.done, { startedAt: at, finishedAt: '2026-09-06T10:05:00.000Z' }),
  step('task', STEP_STATUS.running, { iterations: 2 }),
  step('verify', STEP_STATUS.pending, { kind: STEP_KIND.check }),
]

const run = (extra: Partial<ApiRun> = {}): ApiRun => ({
  id: parentId, title: 'Parent', task: 'Do task', workflow: 'quick-task', status: RUN_STATUS.running, createdAt: at, tokensUsed: 0, archived: false, steps, ...extra,
}) as ApiRun
const root = (extra: Partial<ApiRun> = {}) => run({
  delegation: { role: 'root', permissions: [], receipts: [{ requestId: workerId, workerId, requestHash: 'b'.repeat(64) }] },
  ...extra,
})

const line = (seq: number, type: string, rest: Record<string, unknown> = {}): RunEvent => ({ seq, ts: at, type, ...rest }) as RunEvent
/** One running sub-agent and a two-item plan. */
const EVENTS: RunEvent[] = [
  line(1, 'turn.started', { turnId: 'turn_1' }),
  line(2, 'item.completed', { item: { kind: 'tool', id: 'task_1', name: 'Task', toolKind: 'task', title: 'Audit the auth flow', status: TOOL_STATUS.running } }),
  line(3, 'plan.updated', { entries: [{ content: 'Read the docs', status: 'completed' }, { content: 'Reply', status: PLAN_STATUS.pending }] }),
]

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })

function renderBoard(record: ApiRun, events: RunEvent[] = EVENTS) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input).replace('?archived=recent', '')
    if (path === `/api/v1/p/sample/runs/${record.id}/cockpit-items`) return json({ lines: [
      { id: 'report', text: 'Read the', link: { label: 'Report', target: { kind: 'page', path: '/reports' } } },
    ] })
    if (path.endsWith('/relationships')) return json({ workers: record.delegation ? linked : [] })
    if (path.endsWith('/run-summaries')) return json([])
    return json({})
  }))
  const client = createQueryClient()
  seedRunners(client)
  client.setDefaultOptions({ queries: { retry: false } })
  const thread = reduceThread(events)
  return render(
    <QueryClientProvider client={client}>
      <ProjectScopeProvider projectId="sample">
        <MemoryRouter initialEntries={[`/p/sample/tasks/${record.id}/overview`]}>
          <ActivityBoard run={record} thread={thread} currentThread={thread} currentComplete />
        </MemoryRouter>
      </ProjectScopeProvider>
    </QueryClientProvider>,
  )
}

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const section = (key: string) => slot(`run-activity-${key}`)
const head = (key: string) => section(key)!.querySelector<HTMLButtonElement>(':scope > button')!
const hero = () => within(slot('run-activity-status-row')!)

describe('ActivityBoard — layout', () => {
  it('draws the status card, then the work and the facts, every section open', async () => {
    renderBoard(root({ branch: 'cez/parent' }))
    const board = slot('run-activity-dock')!
    expect(board.dataset.presentation).toBe('board')
    expect(board.getAttribute('aria-label')).toBe('Task overview')
    expect([...slot('activity-work')!.children].map(child => (child as HTMLElement).dataset.slot)).toEqual(['run-activity-workers', 'run-activity-subagents', 'run-activity-plan'])
    expect([...slot('activity-facts')!.children].map(child => (child as HTMLElement).dataset.slot)).toEqual(['run-activity-usage', 'run-activity-workspace'])
    for (const key of ['workers', 'subagents', 'plan', 'usage', 'workspace']) expect(head(key).getAttribute('aria-expanded')).toBe('true')
    expect(await screen.findByRole('link', { name: `Worker task ${workerId}` })).toBeTruthy()
    expect(within(section('subagents')!).getByText('Audit the auth flow')).toBeTruthy()
    expect(within(section('plan')!).getByText('Read the docs')).toBeTruthy()
    expect(section('plan')!.querySelector<HTMLElement>('[data-slot="plan-progress"] > span')!.style.width).toBe('50%')
  })

  it('puts the report first and changes nothing below it', () => {
    const cards = () => [...slot('run-activity-dock')!.firstElementChild!.children] as HTMLElement[]
    const below = () => cards().slice(1).map(card => card.dataset.slot)
    const bare = renderBoard(root({ branch: 'cez/parent' }))
    expect(cards()[0]!.textContent).toBe('No report yet')
    const present = below()
    expect(present.slice(1)).toEqual(['activity-work', 'activity-facts'])
    bare.unmount()
    renderBoard(root({ branch: 'cez/parent', report: { headline: 'Half done', updatedAt: at, fingerprint: { pullRequests: [], workers: [] } } }))
    expect(cards()[0]!.dataset.slot).toBe('task-report')
    expect(within(cards()[0]!).getByRole('heading', { name: 'Half done' })).toBeTruthy()
    expect(below()).toEqual(present)
  })

  it('folds a section from its head and remembers the choice for the task', () => {
    const first = renderBoard(run())
    fireEvent.click(head('plan'))
    expect(head('plan').getAttribute('aria-expanded')).toBe('false')
    expect(section('plan')!.querySelector('[data-slot="plan-list"]')).toBeNull()
    first.unmount()
    renderBoard(run())
    expect(head('plan').getAttribute('aria-expanded')).toBe('false')
    expect(head('subagents').getAttribute('aria-expanded')).toBe('true')
  })

  it('renders no section that has nothing to show, and no work column without work', () => {
    renderBoard(run(), [])
    expect(slot('activity-work')).toBeNull()
    expect(section('workers')).toBeNull()
    expect(section('workspace')).toBeNull()
    expect(section('usage')).not.toBeNull()
  })

  it('shows cost and tokens once, in the tiles, not in the Agent section', () => {
    renderBoard(run({ costUsd: 1.26, inputTokens: 1200, outputTokens: 340 }))
    expect(slot('activity-tiles')!.querySelector('[data-slot="run-activity-cost"]')?.textContent).toBe('$1.26')
    expect(slot('activity-tiles')!.querySelector('[data-slot="directional-usage"]')).not.toBeNull()
    const agent = within(section('usage')!)
    expect(agent.queryByText('Cost')).toBeNull()
    expect(agent.queryByText('Tokens')).toBeNull()
    expect(agent.getByText('Runner')).toBeTruthy()
  })
})

describe('ActivityBoard — status card', () => {
  it('shows task lines with project-scoped page links even without steps', async () => {
    renderBoard(run({ steps: [], workflow: '' }), [])
    const link = await hero().findByRole('link', { name: 'Report' })
    expect(link.getAttribute('href')).toBe('/p/sample/reports')
  })

  it('names the status, the current step and how long the task has run', () => {
    vi.useFakeTimers({ now: new Date('2026-09-06T11:30:00.000Z'), toFake: ['Date'] })
    try {
      renderBoard(run({ startedAt: at }))
      expect(slot('run-activity-status')!.textContent).toBe('Running')
      expect(slot('run-activity-step')!.textContent).toBe('Step 2 of 3 · Step task')
      expect(slot('activity-elapsed')!.textContent).toMatch(/^1h 30m Started /)
      expect(slot('activity-elapsed')!.querySelector('time')!.getAttribute('datetime')).toBe(at)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a finished run is All complete, with no current step and the time it took', () => {
    renderBoard(run({
      status: RUN_STATUS.done, startedAt: at, finishedAt: '2026-09-06T10:45:00.000Z',
      steps: steps.map(item => ({ ...item, status: STEP_STATUS.done })),
    }), [])
    expect(slot('run-activity-status')!.textContent).toBe('All complete')
    expect(slot('run-activity-step')).toBeNull()
    expect(slot('activity-elapsed')!.textContent).toMatch(/^45m Ended /)
    expect(slot('activity-status-halo')!.dataset.live).toBeUndefined()
    expect(hero().getByText('3 of 3 steps done')).toBeTruthy()
  })

  it('a live status sends out a ring only where motion is allowed', () => {
    renderBoard(run())
    const halo = slot('activity-status-halo')!
    expect(halo.dataset.live).toBe('true')
    expect(halo.querySelector('[class*="activity-halo"]')!.className).toContain('motion-safe:animate-[activity-halo_2.4s_ease-out_infinite]')
  })

  it('shows the failed step with its error', () => {
    renderBoard(run({
      status: RUN_STATUS.failed,
      steps: [steps[0]!, step('task', STEP_STATUS.failed, { error: '`npm run typecheck` exited 2' }), steps[2]!],
    }))
    expect(slot('activity-step-error')!.textContent).toBe('Step task: `npm run typecheck` exited 2')
    expect(slot('run-activity-step')!.textContent).toBe('Step 2 of 3 · Step task')
  })

  it('shows the error of the step that failed now, not an older one', () => {
    // Each Continue adds a step; the steps that failed before keep their errors.
    renderBoard(run({
      status: RUN_STATUS.failed,
      currentStepId: 'continue-2',
      steps: [step('task', STEP_STATUS.failed, { error: 'old failure' }), step('continue-2', STEP_STATUS.failed, { error: 'new failure' })],
    }))
    expect(slot('activity-step-error')!.textContent).toBe('Step continue-2: new failure')
  })

  it('links the Changes tile to the Changes tab, and leaves it out when no file changed', () => {
    const first = renderBoard(run({ diffStat: { adds: 12, dels: 7, files: 3 } }))
    const tile = hero().getByRole('link', { name: /Changes/ })
    expect(tile.getAttribute('href')).toBe(`/p/sample/tasks/${parentId}/changes`)
    expect(within(tile).getByText('3 files')).toBeTruthy()
    first.unmount()
    renderBoard(run({ diffStat: { adds: 0, dels: 0, files: 0 } }))
    expect(hero().queryByRole('link', { name: /Changes/ })).toBeNull()
  })

  it('keeps Waiting on in the heading and renders a clickable GitHub Actions link for workflow_run waits', () => {
    renderBoard(run({
      status: RUN_STATUS.waiting,
      waits: [makePluginWait({
        id: '00000000-0000-4000-8000-000000000099',
        pluginKind: 'workflow_run',
        summary: 'GitHub Actions · hearsay-tools/squeal · run 49751582274 attempt ≥2',
        deadline: '2026-09-06T12:00:00.000Z',
      })],
      waitDisplay: {
        open: [{
          id: '00000000-0000-4000-8000-000000000099',
          waitId: '00000000-0000-4000-8000-000000000099',
          icon: WAIT_KIND.plugin,
          slot: 'plugin-wait-status',
          kind: WAIT_KIND.plugin,
          label: 'GitHub Actions',
          link: {
            kind: 'external',
            label: 'hearsay-tools/squeal · run 49751582274 attempt ≥2',
            url: 'https://github.com/hearsay-tools/squeal/actions/runs/49751582274',
          },
          at: '2026-09-06T12:00:00.000Z',
        }],
        settled: [],
      },
    }))
    expect(slot('run-activity-status')!.textContent).toBe('Waiting on GitHub Actions · hearsay-tools/squeal · run 49751582274 attempt ≥2')
    const link = hero().getByRole('link', { name: 'hearsay-tools/squeal · run 49751582274 attempt ≥2' })
    expect(link.getAttribute('href')).toBe('https://github.com/hearsay-tools/squeal/actions/runs/49751582274')
  })
})

describe('ActivityBoard — workflow track', () => {
  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="step-rail"] [data-slot="step-row"]')]
  const lines = () => [...document.querySelectorAll<SVGElement>('[data-slot="activity-track-line"]')]

  it('joins the steps with a line that marches into the running step', () => {
    renderBoard(run())
    expect(slot('step-rail')!.dataset.layout).toBe('track')
    expect(rows().map(row => row.dataset.visual)).toEqual(['done', 'active', 'pending'])
    expect(lines().map(item => item.dataset.state)).toEqual(['entering', 'ahead'])
    const marching = lines()[0]!.querySelector('line')!
    expect(marching.getAttribute('stroke-dasharray')).toBe('6 5')
    expect(marching.getAttribute('class')).toContain('motion-safe:animate-[activity-track-march_0.9s_linear_infinite]')
    expect(lines()[1]!.querySelector('line')!.getAttribute('stroke-dasharray')).toBeNull()
  })

  it('a line behind a finished step is solid', () => {
    renderBoard(run({ steps: [step('a', STEP_STATUS.done), step('b', STEP_STATUS.done), step('c', STEP_STATUS.running)] }))
    expect(lines().map(item => item.dataset.state)).toEqual(['behind', 'entering'])
  })

  it('names each step kind, how long it ran and its iterations', () => {
    renderBoard(run())
    expect(rows().map(row => row.querySelector('[data-slot="step-meta"]')!.textContent)).toEqual(['agent · 5m', 'agent · ×2', 'check'])
  })

  it('lists seven steps downward, with no line', () => {
    renderBoard(run({ steps: Array.from({ length: 7 }, (_, index) => step(`s${index}`, STEP_STATUS.pending)) }))
    expect(slot('step-rail')!.dataset.layout).toBe('list')
    expect(lines()).toHaveLength(0)
  })

  it('draws no track for a workflow of one step: the status line names it', () => {
    renderBoard(run({ steps: [step('only', STEP_STATUS.running)] }))
    expect(slot('step-rail')).toBeNull()
    expect(slot('run-activity-step')!.textContent).toBe('Step only')
  })

  describe('a Continue is a turn of its step, not a step', () => {
    const turn = (id: string, status: StepState['status'], continues: string, extra: Partial<StepState> = {}) =>
      step(id, status, { name: 'Continue', synthetic: 'continuation', continuesStepId: continues, ...extra })

    it('a one-step workflow counts turns, with no track', () => {
      renderBoard(run({
        currentStepId: 'c2',
        steps: [step('only', STEP_STATUS.done), turn('c1', STEP_STATUS.done, 'only'), turn('c2', STEP_STATUS.running, 'only')],
      }))
      expect(slot('step-rail')).toBeNull()
      expect(slot('run-activity-step')!.textContent).toBe('Step only · turn 3')
      expect(hero().getByText('3 turns')).toBeTruthy()
    })

    it('a longer workflow keeps its steps, and the continued step is the active one', () => {
      renderBoard(run({
        currentStepId: 'c1',
        steps: [
          step('plan', STEP_STATUS.done, { startedAt: at, finishedAt: '2026-09-06T10:05:00.000Z' }),
          step('task', STEP_STATUS.done),
          turn('c1', STEP_STATUS.running, 'plan', { startedAt: '2026-09-06T10:10:00.000Z', finishedAt: '2026-09-06T10:12:00.000Z' }),
        ],
      }))
      expect(rows().map(row => row.querySelector('[data-slot="step-name"]')!.textContent)).toEqual(['Step plan', 'Step task'])
      expect(rows().map(row => row.dataset.visual)).toEqual(['active', 'done'])
      expect(rows()[0]!.querySelector('[data-slot="step-meta"]')!.textContent).toBe('agent · 7m · 2 turns')
      expect(slot('run-activity-step')!.textContent).toBe('Step 1 of 2 · Step plan · turn 2')
      expect(hero().getByText('1 of 2 steps done')).toBeTruthy()
    })
  })
})
