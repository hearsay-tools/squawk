import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RunSummary } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { hostScopedKey } from '@/api/query-keys'
import { runnersQueryKey } from '@/api/runners'
import { normalizeExpandedColumns } from '@/lib/task-columns'
import { globalTaskToTaskModel, projectRunToTaskModel } from '@/lib/task-model'
import { RUNNERS_RESPONSE, UNFAMILIAR_RUNNER } from '@/test/runners.testkit'
import { TaskStatePreview, TaskTable } from './task-table'
import { UNREAD_ROW_CLASS } from './unread-mark'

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

  it.each(['table', 'card'] as const)('puts the report headline under the title at %s density, and no line without one', (density) => {
    const rows = [makeRun({ id: 'told', reportHeadline: 'The table is one component now' }), makeRun({ id: 'silent' })]
    renderWithRouter(<TaskTable density={density} items={rows.map((item) => projectRunToTaskModel({ run: item, runners: RUNNERS_RESPONSE, now }))} now={now} liveUsageSource="snapshot" showReferences={false} />)
    const line = document.querySelector('[data-slot="task-report-headline"]')!
    expect(line.closest('[data-run-id]')?.getAttribute('data-run-id')).toBe('told')
    expect(line.textContent).toBe('The table is one component now')
    expect(document.querySelectorAll('[data-slot="task-report-headline"]')).toHaveLength(1)
  })

  it('keeps the Squawk code of a card on the line below the title, above the report headline', () => {
    const run = makeRun({ squawkCode: '6712', reportHeadline: 'The table is one component now' })
    renderWithRouter(<TaskTable density="card" items={[projectRunToTaskModel({ run, runners: RUNNERS_RESPONSE, now })]} now={now} liveUsageSource="snapshot" showReferences={false} />)
    const slots = [...document.querySelectorAll('[data-slot="mobile-task-title-row"], [data-slot="squawk-code"], [data-slot="task-report-headline"]')]
    expect(slots.map((el) => el.getAttribute('data-slot'))).toEqual(['mobile-task-title-row', 'squawk-code', 'task-report-headline'])
  })

  it.each(['table', 'card'] as const)('shows a queued task its place in the queue at %s density', (density) => {
    const queued = makeRun({ status: RUN_STATUS.queued, statePreview: undefined, waitingOn: undefined })
    renderWithRouter(<TaskTable density={density} items={[projectRunToTaskModel({ run: queued, queuePosition: 2, runners: RUNNERS_RESPONSE, now })]} now={now} liveUsageSource="snapshot" showReferences={false} />)
    expect(document.querySelector('[data-slot="queue-note"]')?.textContent).toBe('#2 in queue')
  })

  it('mutes the headline with the title of a read, finished row', () => {
    const finished = { status: RUN_STATUS.done, statePreview: undefined, waitingOn: undefined, finishedAt: '2026-11-27T10:10:00.000Z', reportHeadline: 'All done' }
    const rows = [makeRun({ ...finished, id: 'read', seenAt: '2026-11-27T10:12:00.000Z' }), makeRun({ ...finished, id: 'unread' })]
    renderWithRouter(<TaskTable density="table" items={rows.map((item) => projectRunToTaskModel({ run: item, runners: RUNNERS_RESPONSE, now }))} now={now} liveUsageSource="snapshot" showReferences={false} />)
    const muted = (id: string) => document.querySelector(`[data-run-id="${id}"] [data-slot="task-report-headline"]`)!.classList.contains('text-muted-foreground')
    expect([muted('read'), muted('unread')]).toEqual([true, false])
  })

  it('renders table density with urgent 1-line preview, runner/model, no Direct task, and explicit Usage popover', () => {
    const direct = projectRunToTaskModel({ run: makeRun(), runners: RUNNERS_RESPONSE, now })
    const auto = projectRunToTaskModel({
      run: makeRun({
        id: 'run-2',
        title: 'Nightly scan',
        status: RUN_STATUS.review,
        statePreview: { kind: 'review', text: '3 checks passed' },
        cockpitRowLabels: [{ id: 'automation', text: 'security-scan', icon: 'zap', title: 'Automation: security-scan', sidebarMark: true }],
      }),
      runners: RUNNERS_RESPONSE,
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

  it('renders multiple plugin task-row labels generically with icon fallback and title fallback', () => {
    const labeled = projectRunToTaskModel({
      run: makeRun({
        id: 'run-labels',
        title: 'Release check',
        cockpitRowLabels: [
          { id: 'automation', text: 'Nightly', icon: 'zap', title: 'Automation: Nightly' },
          { id: 'tier', text: 'Gold', icon: 'unknown-icon' },
          { id: 'plain', text: 'No icon' },
          { id: 'hidden', text: 'Sidebar only', sidebarMark: true, sidebarOnly: true },
        ],
      }),
      runners: RUNNERS_RESPONSE,
      now,
    })

    const { container } = renderWithRouter(
      <TaskTable items={[labeled]} density="table" now={now} liveUsageSource="snapshot" showReferences={false} />,
    )

    const group = container.querySelector('[data-slot="task-row-labels"]') as HTMLElement
    expect(container.textContent).not.toContain('Sidebar only')
    expect(group.className).toContain('max-w-[55%]')
    expect(group.className).toContain('overflow-hidden')
    const pills = [...group.querySelectorAll('[data-slot="task-row-label"]')]
    expect(pills.every((pill) => pill.className.includes('min-w-0') && pill.className.includes('shrink'))).toBe(true)
    expect(pills.map((pill) => ({
      id: pill.getAttribute('data-label-id'),
      text: pill.textContent,
      title: pill.getAttribute('title'),
      hasIcon: pill.querySelector('svg') !== null,
    }))).toEqual([
      { id: 'automation', text: 'Nightly', title: 'Automation: Nightly', hasIcon: true },
      { id: 'tier', text: 'Gold', title: 'Gold', hasIcon: true },
      { id: 'plain', text: 'No icon', title: 'No icon', hasIcon: false },
    ])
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
    expect(headers).toEqual(['Squawk', 'Task', 'Runner', 'Workflow', 'Branch', 'Changes', 'Started'])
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

  it.each(['table', 'card'] as const)('uses the plugin mark and retains the spoken runner in a %s row', (density) => {
    const logo = { viewBox: [0, 0, 16, 16] as const, path: 'M8 0L16 8L8 16L0 8Z' }
    const runner = { ...UNFAMILIAR_RUNNER, logo }
    const item = projectRunToTaskModel({ run: makeRun({ runner: runner.id }), runners: { runners: [runner] }, now })
    const { container } = renderWithRouter(<TaskTable items={[item]} density={density} now={now} liveUsageSource="snapshot" />)
    const icon = container.querySelector('[data-slot="runner-icon"]')
    expect(icon?.querySelector('path')?.getAttribute('d')).toBe(logo.path)
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
    expect(icon?.parentElement?.title).toBe(`${runner.displayName} · opus-4.6`)
    expect(icon?.parentElement?.querySelector('.sr-only')?.textContent).toContain(runner.displayName)
  })

  it('uses the remote display name even when the task has no model', () => {
    const client = new QueryClient()
    const hostId = 'studio'
    const run = { ...makeRun({ model: '  ' }), projectId: 'squawk' }
    const task = { hostId, run, project: undefined, projectName: 'squawk', tags: [] }
    client.setQueryData(hostScopedKey(hostId, runnersQueryKey), { runners: [{ ...UNFAMILIAR_RUNNER, id: run.runner }] })
    const item = globalTaskToTaskModel({ task, runners: RUNNERS_RESPONSE, now })
    render(<QueryClientProvider client={client}><MemoryRouter>
      <TaskTable items={[item]} density="table" now={now} liveUsageSource="snapshot" />
    </MemoryRouter></QueryClientProvider>)
    expect(screen.getByText(UNFAMILIAR_RUNNER.displayName)).toBeTruthy()
  })

  it('names the full runner and model on hover when the single-line meta line truncates it (hearsay-tools/squawk#5028)', () => {
    const item = projectRunToTaskModel({ run: makeRun(), runners: RUNNERS_RESPONSE, now })
    const { container } = renderWithRouter(<TaskTable items={[item]} density="table" now={now} liveUsageSource="snapshot" />)
    const model = container.querySelector('[data-slot="task-runner-model"]') as HTMLElement
    expect(model.getAttribute('title')).toBe(model.textContent)
    expect(model.textContent).toContain('opus-4.6')
    expect(model.querySelector('svg')).toBeNull()
  })

  it.each(['table', 'card'] as const)('marks an unread finished %s row with the neutral bar, never a second status dot (hearsay-tools/squawk#5028)', (density) => {
    const finished = { status: RUN_STATUS.done, waitingOn: undefined, statePreview: undefined, finishedAt: '2026-11-27T10:10:00.000Z' } as const
    const items = [
      projectRunToTaskModel({ run: makeRun({ ...finished, id: 'unread' }), runners: RUNNERS_RESPONSE, now }),
      projectRunToTaskModel({ run: makeRun({ ...finished, id: 'read', seenAt: '2026-11-27T10:11:00.000Z' }), runners: RUNNERS_RESPONSE, now }),
    ]
    expect(items.map((item) => item.unread)).toEqual([true, false])
    const { container } = renderWithRouter(<TaskTable items={items} density={density} now={now} liveUsageSource="snapshot" />)
    const row = (id: string) => container.querySelector(`[data-task-row][data-run-id="${id}"]`) as HTMLElement
    const title = (id: string) => row(id).querySelector('[data-task-control="title"]') as HTMLElement
    expect(row('unread').className).toContain(UNREAD_ROW_CLASS)
    expect(row('unread').querySelector('[data-slot="unread-marker"]')!.getAttribute('aria-label')).toBe('unread')
    expect(title('unread').className).toContain('font-semibold text-foreground')
    // A read outcome steps back: no bar, no mark, a muted title.
    expect(row('read').className).not.toContain(UNREAD_ROW_CLASS)
    expect(row('read').querySelector('[data-slot="unread-marker"]')).toBeNull()
    expect(title('read').className).toContain('text-muted-foreground')
    expect(container.querySelectorAll('[data-slot="status-dot"][data-tone="success"]')).toHaveLength(2)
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
