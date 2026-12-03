import { TOOL_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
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
} from './run-activity-header'
import { reduceThread } from './thread-state'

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

  it('opens the popover at every desktop width: the trigger has no sidebar mode (hearsay-tools/squawk#4726)', () => {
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
    expect(row.getAttribute('href')).toBe('/tasks/r-activity/activity/agent/agent_1')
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
})
