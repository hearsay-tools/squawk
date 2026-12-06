import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RunSummary } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { normalizeExpandedColumns } from '@/lib/task-columns'
import { globalTaskToTaskModel, projectRunToTaskModel } from '@/lib/task-model'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { TaskStatePreview, TaskTable } from './task-table'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-27T10:15:00.000Z'))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function makeRun(over: Partial<RunSummary> = {}): RunSummary {
  return {
    id: 'run-1',
    title: 'Unify task lists',
    status: RUN_STATUS.waiting,
    waitingOn: { kind: WAIT_KIND.human, shown: true },
    statePreview: { kind: 'ask', text: 'Use popover or inline Usage column?' },
    createdAt: '2026-11-27T10:00:00.000Z',
    startedAt: '2026-11-27T10:00:00.000Z',
    archived: false,
    workflow: 'dev-flow',
    workflowLabel: 'dev-flow',
    runner: 'claude',
    model: 'opus-4.6',
    branch: 'feat/unified-task-table',
    diffStat: { adds: 120, dels: 30, files: 4 },
    inputTokens: 80_000,
    outputTokens: 20_000,
    costUsd: 0.35,
    tokensUsed: 100_000,
    ...over,
  }
}

function renderWithRouter(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('TaskTable', () => {
  const now = Date.parse('2026-11-27T10:15:00.000Z')

  it('renders table density with urgent 1-line preview, runner/model, no Direct task, and explicit Usage popover', () => {
    const direct = projectRunToTaskModel({ run: makeRun(), runners: RUNNERS_RESPONSE, now })
    const auto = projectRunToTaskModel({
      run: makeRun({ id: 'run-2', title: 'Nightly scan', status: RUN_STATUS.review, statePreview: { kind: 'review', text: '3 checks passed' }, automationId: 'auto-1' }),
      runners: RUNNERS_RESPONSE,
      automationName: () => 'security-scan',
      now,
    })

    const { container } = renderWithRouter(
      <TaskTable
        items={[direct, auto]}
        density="table"
        now={now}
        liveUsageSource="snapshot"
        showReferences={false}
      />,
    )

    expect(container.textContent).not.toContain('Direct task')
    expect(screen.getByText('Needs you')).toBeTruthy()
    expect(screen.getByText('Needs review')).toBeTruthy()
    expect(screen.getByText('Use popover or inline Usage column?')).toBeTruthy()
    expect(screen.getByText('3 checks passed')).toBeTruthy()
    expect(screen.getByText('security-scan')).toBeTruthy()
    expect(screen.getAllByText('Claude Code · opus-4.6')).toHaveLength(2)

    const usageBtn = screen.getByRole('button', { name: 'Usage and telemetry for Unify task lists' })
    expect(usageBtn.textContent).toContain('100.0k · $0.35')
    fireEvent.click(usageBtn)
    expect(screen.getByText('Task telemetry')).toBeTruthy()
    expect(screen.getByText('feat/unified-task-table')).toBeTruthy()
  })

  it('shows full Changes counts below 10,000 and the compact form above, with exact counts in the title', () => {
    const small = projectRunToTaskModel({ run: makeRun({ id: 'small', diffStat: { adds: 9_999, dels: 1_007, files: 3 } }), runners: RUNNERS_RESPONSE, now })
    const large = projectRunToTaskModel({ run: makeRun({ id: 'large', diffStat: { adds: 606, dels: 85_669, files: 90 } }), runners: RUNNERS_RESPONSE, now })

    const { container } = renderWithRouter(
      <TaskTable items={[small, large]} density="table" now={now} liveUsageSource="snapshot" showReferences={false} />,
    )

    const stats = [...container.querySelectorAll('[data-column-id="diff"][role="cell"] [data-slot="diff-stat"]')]
    expect(stats.map((stat) => stat.textContent)).toEqual(['+9,999 −1,007', '+606 −85k'])
    expect(stats[1]?.getAttribute('title')).toBe('+606 −85669 across 90 files')
  })

  it('respects column visibility choices (Branch, Runner, Usage) in table and compact densities', () => {
    const item = projectRunToTaskModel({ run: makeRun(), runners: RUNNERS_RESPONSE, now })
    const { container } = renderWithRouter(
      <TaskTable
        items={[item]}
        density="compact"
        now={now}
        liveUsageSource="snapshot"
        showReferences={false}
        expandedColumns={normalizeExpandedColumns({ branch: true, runner: true, usage: false })}
      />,
    )
    const headers = [...container.querySelectorAll('[role="columnheader"]')].map((el) => el.textContent)
    expect(headers).toEqual(['Task', 'Runner', 'Workflow', 'Branch', 'Changes', 'Started'])
    expect(screen.getByText('feat/unified-task-table')).toBeTruthy()
    // An unchecked Usage column hides the row's Usage control; it does not move into the Task cell.
    expect(screen.queryByRole('button', { name: 'Usage and telemetry for Unify task lists' })).toBeNull()
  })

  it('preserves horizontal scrolling with a computed minimum table width when Runner and Branch are expanded', () => {
    const item = projectRunToTaskModel({ run: makeRun(), runners: RUNNERS_RESPONSE, now })
    const { container } = renderWithRouter(
      <TaskTable
        items={[item]}
        density="table"
        now={now}
        liveUsageSource="snapshot"
        showReferences
        expandedColumns={normalizeExpandedColumns({ branch: true, runner: true })}
      />,
    )
    const scroller = container.querySelector('[data-slot="tasks-summary"]') as HTMLElement
    const table = container.querySelector('[role="table"]') as HTMLElement
    expect(scroller.className).toContain('overflow-x-auto')
    expect(table.className).not.toContain('overflow-hidden')
    expect(Number.parseFloat(table.style.minWidth)).toBeGreaterThanOrEqual(900)
  })

  it('keeps global project and tags on the desktop metadata line, below the title', () => {
    const item = globalTaskToTaskModel({
      task: {
        run: { ...makeRun(), projectId: 'squawk' },
        project: undefined,
        projectName: 'squawk',
        tags: ['frontend', 'a-long-secondary-label'],
      },
      runners: RUNNERS_RESPONSE,
      now,
    })
    const { container } = renderWithRouter(
      <TaskTable items={[item]} density="table" now={now} scopedLinks={false} showProject liveUsageSource="snapshot" />,
    )
    const meta = container.querySelector('[data-slot="task-meta-line"]')!
    const project = container.querySelector('[data-slot="task-project"]')!
    expect(meta.contains(project)).toBe(true)
    expect(meta.querySelectorAll('[data-slot="task-tag"]')).toHaveLength(2)
    expect(meta.className).toContain('flex-nowrap')
    expect(meta.className).toContain('whitespace-nowrap')
    expect(meta.className).toContain('overflow-x-auto')
    expect(meta.getAttribute('tabindex')).toBe('0')
    expect(meta.getAttribute('aria-label')).toBe('Metadata for Unify task lists')
    expect(container.querySelector('[data-task-control="title"]')!.parentElement!.contains(project)).toBe(false)
  })

  it('renders card density with project badge and pinning for Global Tasks', () => {
    const onTogglePin = vi.fn()
    const globalItem = globalTaskToTaskModel({
      task: {
        run: { ...makeRun({ id: 'g1', pinned: false }), projectId: 'squawk' },
        project: undefined,
        projectName: 'squawk',
        tags: [],
      },
      runners: RUNNERS_RESPONSE,
      now,
    })

    const { container } = renderWithRouter(
      <TaskTable
        items={[globalItem]}
        density="card"
        now={now}
        scopedLinks={false}
        showProject
        liveUsageSource="snapshot"
        onTogglePin={onTogglePin}
      />,
    )

    expect(container.querySelector('[data-density="card"]')).not.toBeNull()
    expect(screen.getByText('squawk')).toBeTruthy()
    expect(screen.getByText('Use popover or inline Usage column?')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Pin task' }))
    expect(onTogglePin).toHaveBeenCalledWith(globalItem, true)
  })

  it('keeps the card usage pill compact and grows only its touch target (hearsay-tools/squawk#5028)', () => {
    const item = projectRunToTaskModel({ run: makeRun(), runners: RUNNERS_RESPONSE, now })
    renderWithRouter(<TaskTable items={[item]} density="card" now={now} liveUsageSource="snapshot" />)
    // The button is the touch target; the pill inside it is the 28px visual, chevron included.
    const trigger = screen.getByRole('button', { name: /^Usage and telemetry for / })
    expect(trigger.className).not.toContain('min-h-tap')
    const pill = trigger.querySelector('[data-slot="task-usage-pill"]') as HTMLElement
    expect(pill.className.split(' ')).toContain('h-7')
    expect(pill.querySelector('svg')).not.toBeNull()
  })

  it('names the full runner and model on hover when the single-line meta line truncates it (hearsay-tools/squawk#5028)', () => {
    const item = projectRunToTaskModel({ run: makeRun(), runners: RUNNERS_RESPONSE, now })
    const { container } = renderWithRouter(<TaskTable items={[item]} density="table" now={now} liveUsageSource="snapshot" />)
    const model = container.querySelector('[data-slot="task-runner-model"]') as HTMLElement
    expect(model.getAttribute('title')).toBe(model.textContent)
    expect(model.textContent).toContain('opus-4.6')
  })

  it('marks an unread finished row with one neutral mark, never a second status dot (hearsay-tools/squawk#5028)', () => {
    const item = projectRunToTaskModel({
      run: makeRun({ status: RUN_STATUS.done, waitingOn: undefined, statePreview: undefined, finishedAt: '2026-11-27T10:10:00.000Z' }),
      runners: RUNNERS_RESPONSE,
      now,
    })
    expect(item.unread).toBe(true)
    const { container } = renderWithRouter(<TaskTable items={[item]} density="table" now={now} liveUsageSource="snapshot" />)
    const marker = container.querySelector('[data-slot="unread-marker"]') as HTMLElement
    expect(marker.getAttribute('aria-label')).toBe('unread')
    expect(marker.hasAttribute('data-tone')).toBe(false)
    expect(container.querySelectorAll('[data-slot="status-dot"][data-tone="success"]')).toHaveLength(1)
  })
})

describe('TaskStatePreview', () => {
  const preview = { kind: 'ask' as const, text: 'Should the migration run before or after the cache warm-up completes?' }

  it('wraps the text across up to three lines on mobile cards', () => {
    render(<TaskStatePreview preview={preview} multiline />)
    const node = document.querySelector('[data-slot="task-state-preview"]') as HTMLElement
    expect(node.className).toContain('line-clamp-3')
    expect(node.className).not.toContain('truncate')
    expect(node.textContent).toBe(`Ask${preview.text}`)
  })

  it('wraps the text across up to two lines in table rows', () => {
    render(<TaskStatePreview preview={preview} />)
    const node = document.querySelector('[data-slot="task-state-preview"]') as HTMLElement
    expect(node.className).toContain('line-clamp-2')
    expect(node.getAttribute('data-preview-lines')).toBe('2')
    expect(node.querySelector('.truncate')).toBeNull()
    expect(node.textContent).toBe(`Ask${preview.text}`)
  })
})
