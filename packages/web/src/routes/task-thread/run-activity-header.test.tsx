import { TOOL_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun, RunEvent } from '@open-mercato/cezar-api-client'
import { createQueryClient } from '@/api/query-client'
import { seedRunners } from '@/test/runners.testkit'

import {
  DesktopActivityHeaderControl,
  MobileActivityHeaderControl,
  TaskHeaderActivity,
  statusCountsWorkers,
} from './run-activity-header'
import { THREAD_FACTS_ID, THREAD_FACTS_KEY, ThreadRightContext, threadRight } from './preview/thread-right'
import { SessionHeaderContext, useSessionHeaderSlots } from './session-header'
import { reduceThread } from './thread-state'

const mockHistory = {
  visibleEvents: [] as RunEvent[],
  currentEvents: [] as RunEvent[],
  currentComplete: true,
}

vi.mock('@/api/run-history', () => ({
  useRunHistory: () => ({
    ...mockHistory,
    isPending: false,
    contextPending: false,
    fallback: false,
    hasOlder: false,
    isFetchingOlder: false,
    olderError: undefined,
    loadOlder: async () => {},
    jumpToLatest: async () => {},
    retainedPages: 1,
  }),
}))

vi.mock('@/api/queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/queries')>()
  return {
    ...actual,
    useHealth: () => ({ data: { capabilities: {} } }),
    useRuns: () => ({ data: [] }),
    useRunRelationships: () => ({ data: { workers: [], titles: {} } }),
  }
})

const FIXED_TIME = '2026-01-15T12:00:00.000Z'

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(FIXED_TIME) })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.unstubAllGlobals()
})

const makeRun = (overrides: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r-activity',
  title: 'Activity header test',
  workflow: 'quick-task',
  task: 'Activity header test',
  status: RUN_STATUS.running,
  createdAt: FIXED_TIME,
  tokensUsed: 1200,
  costUsd: 0.42,
  archived: false,
  runner: 'claude',
  steps: [
    { id: 'task', name: 'Implement changes', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 1200 },
  ],
  currentStepId: 'task',
  ...overrides,
})

const subagentEvents: RunEvent[] = [
  {
    seq: 1,
    ts: FIXED_TIME,
    runId: 'r-activity',
    type: 'item.completed',
    stepId: 'task',
    item: { kind: 'tool', id: 'agent_1', name: 'Task', toolKind: 'task', title: 'Task: Scan routes', status: TOOL_STATUSES[0] },
  },
] as RunEvent[]

function wrap(ui: React.ReactElement) {
  return (
    <QueryClientProvider client={seedRunners(createQueryClient())}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>
  )
}

describe('run-activity-header (hearsay-tools/squawk#4374)', () => {
  it('renders desktop header trigger with status, active step, subagent badge and opens popover', () => {
    const onOpenChange = vi.fn()
    const thread = reduceThread(subagentEvents)
    const { container } = render(wrap(
      <DesktopActivityHeaderControl
        run={makeRun()}
        thread={thread}
        currentThread={thread}
        currentComplete
        open={false}
        onOpenChange={onOpenChange}
      />,
    ))
    const trigger = screen.getByRole('button', { name: /^Session activity: Running/ })
    expect(trigger.dataset.slot).toBe('run-activity-trigger')
    expect(trigger.querySelector('[data-slot="run-activity-status"]')?.textContent).toBe('Running')
    expect(trigger.querySelector('[data-slot="activity-subagents-badge"]')?.textContent).toBe('0/1 agents')
    expect(trigger.querySelector('[data-slot="run-activity-step"]')?.textContent).toBe('Implement changes')
    // The header's status slot is the summary's room (hearsay-tools/squawk#4695): Session portals
    // the trigger into it, so the control renders the trigger alone, with no wrapper of its own.
    expect(trigger.parentElement).toBe(container)
    expect(container.children).toHaveLength(1)
    expect(document.querySelector('[data-slot="run-status-slot"]')).toBeNull()
    fireEvent.click(trigger)
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })

  it('keeps the popover where Session facts cannot stand beside the thread (hearsay-tools/squawk#4726)', () => {
    const onOpenChange = vi.fn()
    const thread = reduceThread([])
    const { container } = render(wrap(
      <DesktopActivityHeaderControl
        run={makeRun({ status: RUN_STATUS.done, steps: [{ id: 'task', name: 'Done', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 }] })}
        thread={thread}
        currentThread={thread}
        currentComplete
        open
        onOpenChange={onOpenChange}
      />,
    ))
    const trigger = screen.getByRole('button', { name: /^Session activity: All complete/ })
    expect(trigger.getAttribute('aria-label')).not.toContain('sidebar')
    expect(trigger.hasAttribute('data-activity-mode')).toBe(false)
    // A finished step adds nothing beside "All complete"; the accessible name keeps it.
    expect(trigger.querySelector('[data-slot="run-activity-step"]')).toBeNull()
    expect(trigger.getAttribute('aria-label')).toContain('step Done')
    expect(trigger.parentElement).toBe(container)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('[data-slot="run-activity-popover"] [data-slot="run-activity-dock"]')).not.toBeNull()
    fireEvent.click(trigger)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('hides only step, workers and cost while the control points to the facts, and toggles without a popover', () => {
    const run = makeRun({ delegation: { role: 'root', permissions: [], receipts: [{ workerId: 'w', requestId: 'req', requestHash: 'hash' }] } })
    const thread = reduceThread(subagentEvents)
    const changePopover = vi.fn()
    const view = (facts: boolean) => wrap(
      <ThreadRightContext.Provider value={threadRight({ route: 'session', side: null, width: 1188, choice: facts ? 'open' : 'closed' })}>
        <DesktopActivityHeaderControl run={run} thread={thread} currentThread={thread} currentComplete open={false} onOpenChange={changePopover} />
      </ThreadRightContext.Provider>,
    )
    const { rerender } = render(view(true))
    const trigger = screen.getByRole('button', { name: 'Session activity: Running; 0/1 subagents' })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(trigger.getAttribute('aria-controls')).toBe(THREAD_FACTS_ID)
    expect([...trigger.querySelectorAll('[data-summary-item]')].map(node => node.getAttribute('data-summary-item'))).toEqual(['subagents'])
    fireEvent.click(trigger)
    expect(localStorage.getItem(THREAD_FACTS_KEY)).toBe('closed')
    rerender(view(false))
    const hidden = screen.getByRole('button', { name: /Running; step Implement changes; 1 worker; 0\/1 subagents; cost \$0.42/ })
    expect(hidden.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(hidden)
    expect(localStorage.getItem(THREAD_FACTS_KEY)).toBe('open')
    expect(changePopover).not.toHaveBeenCalled()
    localStorage.removeItem(THREAD_FACTS_KEY)
  })

  it('keeps focus on Activity through both mode changes, but never takes it from another control', () => {
    const run = makeRun()
    const thread = reduceThread([])
    const view = (width: number) => wrap(
      <ThreadRightContext.Provider value={threadRight({ route: 'session', side: null, width, choice: 'closed' })}>
        <input aria-label="Reply" />
        <DesktopActivityHeaderControl run={run} thread={thread} currentThread={thread} currentComplete open={false} onOpenChange={vi.fn()} />
      </ThreadRightContext.Provider>,
    )
    const { rerender } = render(view(1187))
    const trigger = () => screen.getByRole('button', { name: /Session activity/ })
    trigger().focus()
    rerender(view(1188))
    expect(document.activeElement).toBe(trigger())
    rerender(view(1187))
    expect(document.activeElement).toBe(trigger())
    const reply = screen.getByRole('textbox')
    reply.focus()
    rerender(view(1188))
    expect(document.activeElement).toBe(reply)
  })

  it('reports Incomplete on a done run with a failed step', () => {
    const thread = reduceThread([])
    render(wrap(
      <DesktopActivityHeaderControl
        run={makeRun({
          status: RUN_STATUS.done,
          steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.failed, iterations: 1, tokensUsed: 0 }],
        })}
        thread={thread}
        currentThread={thread}
        currentComplete
        open={false}
        onOpenChange={() => {}}
      />,
    ))
    expect(document.querySelector('[data-slot="run-activity-status"]')?.textContent).toBe('Incomplete')
    expect(document.querySelector('[data-slot="run-activity-step"]')?.textContent).toBe('Do the task')
  })

  it("a subagent row goes to the agent's view inside Activity and closes the popover (hearsay-tools/squawk#4712)", () => {
    const onOpenChange = vi.fn()
    const thread = reduceThread(subagentEvents)
    render(wrap(
      <DesktopActivityHeaderControl
        run={makeRun()}
        thread={thread}
        currentThread={thread}
        currentComplete
        open
        onOpenChange={onOpenChange}
      />,
    ))
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="run-activity-subagents"] > button')!)
    const row = document.querySelector<HTMLAnchorElement>('[data-slot="run-activity-popover"] a[data-agent-id="agent_1"]')!
    expect(row.getAttribute('href')).toBe('/tasks/r-activity/overview/agent/agent_1')
    fireEvent.click(row)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('closes the popover on Escape', () => {
    const onOpenChange = vi.fn()
    const thread = reduceThread(subagentEvents)
    render(wrap(<DesktopActivityHeaderControl run={makeRun()} thread={thread} currentThread={thread} currentComplete open onOpenChange={onOpenChange} />))
    fireEvent.keyDown(document.querySelector('[data-slot="run-activity-popover"]')!, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('renders the phone status line: the status pill, the short facts by priority, a chevron (hearsay-tools/squawk#4581)', () => {
    const thread = reduceThread(subagentEvents)
    const onOpenChange = vi.fn()
    render(wrap(
      <MobileActivityHeaderControl
        run={makeRun()}
        thread={thread}
        currentThread={thread}
        currentComplete
        open={false}
        onOpenChange={onOpenChange}
      />,
    ))
    const trigger = screen.getByRole('button', { name: /^Session activity: Running/ })
    expect(trigger.dataset.slot).toBe('run-activity-trigger-mobile')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    // The status pill comes first, as the static pill it replaces; the facts follow in a summary.
    const pill = trigger.querySelector('[data-slot="mobile-run-status"]')
    expect(pill?.textContent).toBe('Running')
    const facts = [...trigger.querySelectorAll('[data-summary-item]')].map((item) => item.getAttribute('data-summary-item'))
    expect(facts).toEqual(['step', 'subagents', 'cost'])
    // Counts are short on the line; the name spells them out.
    expect(trigger.querySelector('[data-slot="activity-subagents-badge"]')?.textContent).toBe('0/1')
    expect(trigger.getAttribute('aria-label')).toContain('0/1 subagents')
    expect(trigger.lastElementChild?.tagName.toLowerCase()).toBe('svg')
    fireEvent.click(trigger)
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })

  it('renders desktop inert chip without button, chevron, or popover when Activity is already open', () => {
    const onOpenChange = vi.fn()
    const thread = reduceThread(subagentEvents)
    const { container } = render(wrap(
      <DesktopActivityHeaderControl
        run={makeRun({ status: RUN_STATUS.done, steps: [{ id: 'task', name: 'Done', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 }] })}
        thread={thread}
        currentThread={thread}
        currentComplete
        interactive={false}
        open={false}
        onOpenChange={onOpenChange}
      />,
    ))
    expect(screen.queryByRole('button')).toBeNull()
    expect(container.querySelector('[data-slot="run-activity-trigger"]')).toBeNull()
    expect(container.querySelector('[data-slot="run-status-chevron-room"]')).toBeNull()
    const chip = container.querySelector('[data-slot="run-activity-chip"]')!
    expect(chip).not.toBeNull()
    expect(chip.tagName).toBe('SPAN')
    expect(chip.querySelector('[data-slot="run-activity-status"]')?.textContent).toBe('Incomplete')
    expect(chip.querySelector('[data-slot="activity-subagents-badge"]')?.textContent).toBe('0/1 agents')
    expect(chip.querySelector('[data-slot="run-activity-cost"]')?.textContent).toBe('$0.42')
    // No trailing chevron icon on the inert chip.
    expect(chip.lastElementChild?.tagName.toLowerCase()).not.toBe('svg')
    expect(document.querySelector('[data-slot="run-activity-popover"]')).toBeNull()
  })

  it('renders mobile inert status line without button, chevron, or popover when Activity is already open', () => {
    const thread = reduceThread(subagentEvents)
    const { container } = render(wrap(
      <MobileActivityHeaderControl
        run={makeRun()}
        thread={thread}
        currentThread={thread}
        currentComplete
        interactive={false}
        open={false}
        onOpenChange={() => {}}
      />,
    ))
    expect(screen.queryByRole('button')).toBeNull()
    expect(container.querySelector('[data-slot="run-activity-trigger-mobile"]')).toBeNull()
    const chip = container.querySelector('[data-slot="run-activity-chip-mobile"]')!
    expect(chip).not.toBeNull()
    expect(chip.tagName).toBe('SPAN')
    expect(chip.querySelector('[data-slot="mobile-run-status"]')?.textContent).toBe('Running')
    expect(chip.querySelector('[data-slot="activity-subagents-badge"]')?.textContent).toBe('0/1')
    expect(chip.querySelector('[data-slot="run-activity-cost"]')?.textContent).toBe('$0.42')
    expect(chip.lastElementChild?.tagName.toLowerCase()).not.toBe('svg')
  })

  it('TaskHeaderActivity portals the control into desktop or mobile slots and closes the popover when Activity opens', () => {
    mockHistory.visibleEvents = []
    mockHistory.currentEvents = []
    mockHistory.currentComplete = true

    function Harness({ run, interactive, mobile = false }: { run: ApiRun; interactive: boolean; mobile?: boolean }) {
      const slots = useSessionHeaderSlots()
      return (
        <SessionHeaderContext.Provider value={slots.value}>
          {mobile ? (
            <span data-slot="mobile-status-room">
              <span ref={slots.register.mobile} />
            </span>
          ) : (
            <span data-slot="run-status-slot" ref={slots.register.desktop} />
          )}
          <TaskHeaderActivity run={run} interactive={interactive} />
        </SessionHeaderContext.Provider>
      )
    }

    const doneRun = makeRun({
      status: RUN_STATUS.done,
      costUsd: 5.03,
      steps: [{ id: 'task', name: 'Done', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 }],
    })
    const { rerender } = render(wrap(<Harness run={doneRun} interactive />))
    const trigger = document.querySelector<HTMLButtonElement>('[data-slot="run-status-slot"] [data-slot="run-activity-trigger"]')!
    expect(trigger).not.toBeNull()
    expect(trigger.querySelector('[data-slot="run-activity-status"]')?.textContent).toBe('All complete')
    expect(trigger.querySelector('[data-slot="run-activity-cost"]')?.textContent).toBe('$5.03')

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(document.querySelector('[data-slot="run-activity-popover"]')).not.toBeNull()

    // Switching to Activity makes the slot inert and closes the popover.
    rerender(wrap(<Harness run={doneRun} interactive={false} />))
    expect(document.querySelector('[data-slot="run-activity-popover"]')).toBeNull()
    expect(document.querySelector('[data-slot="run-activity-trigger"]')).toBeNull()
    const chip = document.querySelector('[data-slot="run-status-slot"] [data-slot="run-activity-chip"]')!
    expect(chip.querySelector('[data-slot="run-activity-status"]')?.textContent).toBe('All complete')
    expect(chip.querySelector('[data-slot="run-activity-cost"]')?.textContent).toBe('$5.03')

    // Leaving Activity restores the trigger closed (does not reopen the stale popover).
    rerender(wrap(<Harness run={doneRun} interactive />))
    const restored = document.querySelector<HTMLButtonElement>('[data-slot="run-status-slot"] [data-slot="run-activity-trigger"]')!
    expect(restored.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('[data-slot="run-activity-popover"]')).toBeNull()

    // Mobile slot switches cleanly between interactive trigger and inert chip too.
    rerender(wrap(<Harness run={doneRun} interactive mobile />))
    expect(document.querySelector('[data-slot="mobile-status-room"] [data-slot="run-activity-trigger-mobile"]')).not.toBeNull()
    rerender(wrap(<Harness run={doneRun} interactive={false} mobile />))
    expect(document.querySelector('[data-slot="mobile-status-room"] [data-slot="run-activity-trigger-mobile"]')).toBeNull()
    expect(document.querySelector('[data-slot="mobile-status-room"] [data-slot="run-activity-chip-mobile"]')).not.toBeNull()
  })
})

describe('the workers fact beside the status (hearsay-tools/squawk#5107)', () => {
  const workerA = '10000000-0000-4000-8000-00000000000a'
  const workerB = '10000000-0000-4000-8000-00000000000b'
  const receipt = (workerId: string) => ({ requestId: workerId, workerId, requestHash: 'b'.repeat(64) })
  const root = (workerIds: string[]): Partial<ApiRun> => ({ delegation: { role: 'root', permissions: [], receipts: workerIds.map(receipt) } })
  // A root parked on Squawk's completion wait for one worker: its status reads "Waiting for 1 worker".
  const waitingOnOne: Partial<ApiRun> = {
    ...root([workerA]),
    status: RUN_STATUS.waiting,
    waits: [{
      kind: WAIT_KIND.task, id: '10000000-0000-4000-8000-000000000003', source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, registeredAt: FIXED_TIME,
      phase: WAIT_PHASE.open, turnId: 'turn-1', mode: 'all', for: ['settled'], relation: 'supervised', ids: [workerA], revisions: [], outcomes: [],
    }],
  }
  const props = (overrides: Partial<ApiRun>) => {
    const thread = reduceThread([])
    return { run: makeRun(overrides), thread, currentThread: thread, currentComplete: true, open: false, onOpenChange: vi.fn() }
  }

  it('names a worker count only in a status that counts workers', () => {
    expect(statusCountsWorkers('Waiting for 1 worker')).toBe(true)
    expect(statusCountsWorkers('Waiting for 12 workers')).toBe(true)
    expect(statusCountsWorkers('Waiting for worker replies')).toBe(false)
    expect(statusCountsWorkers('Waiting for parent reply')).toBe(false)
    expect(statusCountsWorkers('Running')).toBe(false)
  })

  it('leaves the workers fact out on desktop when the status already says "Waiting for 1 worker"', () => {
    render(wrap(<DesktopActivityHeaderControl {...props(waitingOnOne)} />))
    const trigger = screen.getByRole('button', { name: /^Session activity: Waiting for 1 worker/ })
    expect(trigger.querySelector('[data-slot="run-activity-status-label"]')?.textContent).toBe('Waiting for 1 worker')
    expect(trigger.querySelector('[data-slot="activity-workers-badge"]')).toBeNull()
    expect(trigger.textContent?.match(/1 worker/g)).toHaveLength(1)
  })

  it('leaves the workers fact out on the phone line when the status already counts the workers', () => {
    render(wrap(<MobileActivityHeaderControl {...props(waitingOnOne)} />))
    const trigger = screen.getByRole('button', { name: /^Session activity: Waiting for 1 worker/ })
    expect(trigger.querySelector('[data-slot="activity-workers-badge"]')).toBeNull()
    expect(trigger.textContent).not.toMatch(/\dw\b/)
  })

  it('keeps the workers fact when the status does not count them, spelled out on desktop', () => {
    render(wrap(<DesktopActivityHeaderControl {...props(root([workerA, workerB]))} />))
    const trigger = screen.getByRole('button', { name: /^Session activity: Running/ })
    expect(trigger.querySelector('[data-slot="activity-workers-badge"]')?.textContent).toBe('2 workers')
  })

  it('writes the phone count as the branch glyph and the number, never the "1w" shorthand that reads as a week', () => {
    render(wrap(<MobileActivityHeaderControl {...props(root([workerA]))} />))
    const trigger = screen.getByRole('button', { name: /^Session activity: Running/ })
    const badge = trigger.querySelector('[data-slot="activity-workers-badge"]')
    expect(badge?.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    // The visible text is the bare count; the accessible text adds the noun.
    expect(badge?.textContent).toBe('1 worker')
    expect(badge?.querySelector('.sr-only')?.textContent).toBe(' worker')
    expect(trigger.textContent).not.toMatch(/\dw\b/)
    expect(trigger.getAttribute('aria-label')).toContain('1 worker')
  })
})
