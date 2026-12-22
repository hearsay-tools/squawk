import type { ActivityRequest, ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { jsonResponse } from '@/test/fetch-routes'

import { buildFlow } from './activity-flow-model'
import { clockOf } from './activity-format'
import { ActivityPulse } from './activity-pulse'
import { ActivitySupervisionView } from './activity-supervision-view'
import { ACTIVITY_WAIT_KIND, NOW, RUN_STATUS, TOOL_STATUS, iso, project, rate, run, worker } from './activity.testkit'

// Rule: Activity view rules in `activity-flow-model.ts` (sections by who holds the work).

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => jsonResponse({ error: 'not found' }, 404)))
  // jsdom has no scrollIntoView; the link rows call it.
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const peers = (...peerRunIds: string[]) => ({ kind: ACTIVITY_WAIT_KIND.peers, since: iso(-11 * 60_000), deadline: iso(600_000), detail: { peerRunIds } })
const waiting = (runId: string, title: string, over: Partial<ActivityRun> = {}): ActivityRun => run({ runId, title, status: RUN_STATUS.waiting, rung: 'waiting-on-workers', ...over })

const TASKS: ActivityRun[] = [
  waiting('ask', 'Move plugin homes', { rung: 'needs-you', wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-60_000), detail: { reason: 'question', question: 'Move at once?' } } }),
  waiting('docs-ask', 'Plugin loader docs', { wait: peers('ask') }),
  waiting('pr', 'Rename the tab', { rung: 'waiting-for-ci', wait: { kind: ACTIVITY_WAIT_KIND.pr, since: iso(-26 * 60_000), deadline: iso(600_000), detail: { number: 4943, target: 'checks' } } }),
  waiting('changelog', 'Changelog entry', { wait: peers('pr') }),
  run({ runId: 'solo', title: 'Audit the docs', rate: rate(2, 1), tool: { title: 'npm run lint', toolKind: 'execute', status: TOOL_STATUS.running, startedAt: iso(-3_000) } }),
  waiting('epic', 'Fix the epic', { wait: peers('coord') }),
  waiting('coord', 'Coordinate the slices', {
    wait: peers('wave'),
    workers: [worker({ runId: 's3', title: 'Rename the tools' }), worker({ runId: 'old1', status: RUN_STATUS.done, rung: 'done' }), worker({ runId: 'old2', status: RUN_STATUS.failed, rung: 'failed' })],
  }),
  waiting('notes', 'Release notes', { wait: peers('wave') }),
  waiting('wave', 'Test cleanup wave', { workers: Array.from({ length: 8 }, (_, at) => worker({ runId: `slice-${at}`, title: `Slice ${at}` })) }),
]

function renderView(tasks: readonly ActivityRun[] = TASKS, global = false, requests: readonly ActivityRequest[] = []) {
  const projects = [project({ projectId: 'acme', name: 'acme', tasks: [...tasks], requests: [...requests] })]
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[global ? '/activity' : '/p/acme/activity']}>
        <ActivityPulse flow={buildFlow(projects)} openRequests={0} inReview={0} tasksTo="/" />
        <ActivitySupervisionView projects={projects} now={NOW} global={global} grouped={false} projectOrder={['acme']} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const slot = (name: string) => document.querySelector(`[data-slot="${name}"]`) as HTMLElement
const cardOf = (headId: string) => document.querySelector(`[data-flow-card="${headId}"]`) as HTMLElement
const chip = (label: string) => document.querySelector(`[data-chip="${label}"]`)?.textContent

describe('Activity sections', () => {
  it('orders the sections by who holds the work and counts each in the band', () => {
    renderView()
    expect(Array.from(document.querySelectorAll('[data-slot="activity-stage"] > section')).map((section) => section.getAttribute('aria-label')))
      .toEqual(['Waiting outside', 'Agents at work'])
    expect(chip('Needs you')).toBe('1Needs you1 task waits behind')
    expect(chip('Waiting outside')).toBe('2Waiting outside')
    // The solo task, the coordinator's one live worker and the wave's eight.
    expect(chip('Agents working')).toBe('10Agents workingon 3 lines of work')
    // The section counts the lines of work it draws; the band counts the agents.
    expect(slot('activity-working-count').textContent).toBe('3')
    expect(within(slot('activity-pulse-bars')).getByRole('img').getAttribute('aria-label')).toBe('3 tool calls by all agents in the last 30 s')
  })

  it('never shows 0 above a drawn line of work when no agent runs a turn', () => {
    // The parent waits for a worker that waits for review: one line, no agent working.
    renderView([waiting('lead', 'Lead the review', { workers: [worker({ runId: 'rev', title: 'Review me', status: RUN_STATUS.review, rung: 'needs-review' })] })])
    // The band counts the line it draws below, and says no turn runs on it.
    expect(chip('Agents working')).toBe('1Active line0 running turns')
    expect(document.querySelector('[data-chip="Agents working"] strong')?.classList.contains('text-muted-foreground')).toBe(false)
    expect(document.querySelectorAll('[data-slot="activity-flow-card"]')).toHaveLength(1)
    expect(slot('activity-working-count').textContent).toBe('1')
  })

  it('counts every active line when no agent runs a turn', () => {
    renderView([
      waiting('lead', 'Lead the review', { workers: [worker({ runId: 'rev', title: 'Review me', status: RUN_STATUS.review, rung: 'needs-review' })] }),
      waiting('wave', 'Wave', { workers: [worker({ runId: 'rev2', title: 'Review too', status: RUN_STATUS.review, rung: 'needs-review' })] }),
    ])
    expect(chip('Agents working')).toBe('2Active lines0 running turns')
    expect(slot('activity-working-count').textContent).toBe('2')
  })

  it('reads 0 and nothing running when no line of work is drawn', () => {
    renderView([waiting('notes', 'Release notes', { wait: peers('wave') })])
    expect(chip('Agents working')).toBe('0Agents workingNothing running')
    expect(document.querySelector('[data-chip="Agents working"] strong')?.classList.contains('text-muted-foreground')).toBe(true)
  })

  it('puts the report headline on every row of a root task, and no line on a task without a report', () => {
    renderView()
    expect(slot('task-report-headline')).toBeNull()
    cleanup()
    // A task that asks sits on Needs you, and a line of work names its roots, so each root here shows once.
    renderView(TASKS.map((task) => ({ ...task, reportHeadline: `Report of ${task.runId}` })))
    const shown = Array.from(document.querySelectorAll('[data-slot="task-report-headline"]')).map((line) => line.textContent)
    expect([...shown].sort()).toEqual(TASKS.filter((task) => task.runId !== 'ask').map((task) => `Report of ${task.runId}`).sort())
    const tiles = Array.from(document.querySelectorAll('[data-slot="activity-worker"]'))
    expect(tiles.length).toBeGreaterThan(0)
    expect(tiles.filter((tile) => tile.querySelector('[data-slot="task-report-headline"]'))).toEqual([])
  })

  it('lists the tasks that wait behind a question and behind an outside wait, each with what it waits for', () => {
    renderView()
    expect(document.querySelector('[data-activity-card="ask"]')).toBeNull()
    const waiter = document.querySelector('[data-slot="activity-outside-row"][data-activity-card="docs-ask"]') as HTMLElement
    expect(within(waiter).getByRole('link', { name: 'Plugin loader docs' }).getAttribute('href')).toMatch(/\/tasks\/docs-ask$/)
    expect(waiter.querySelector('[data-slot="activity-verb"]')?.textContent).toBe('Waiting for a peer')
    expect(waiter.querySelector('[data-slot="activity-age"]')?.textContent).toBe('11m')

    const outside = document.querySelector('[data-slot="activity-outside-row"][data-activity-card="pr"]') as HTMLElement
    expect(outside.querySelector('[data-slot="activity-verb"]')?.textContent).toBe('Waiting for CI')
    expect(outside.querySelector('[data-behind="pr"] [data-activity-card="changelog"]')).not.toBeNull()
    expect(document.querySelectorAll('[data-activity-card="docs-ask"], [data-activity-card="changelog"]')).toHaveLength(2)
  })

  it('draws a running task with no workers as one tile: its tool, its heartbeat and its time in state', () => {
    renderView()
    const tile = within(cardOf('solo')).getByRole('heading', { level: 3, name: 'Audit the docs' }).closest('[data-slot="activity-flow-tile"]') as HTMLElement
    expect(tile.getAttribute('data-activity-card')).toBe('solo')
    expect(tile.querySelector('[data-slot="activity-verb"]')?.textContent).toBe('Running')
    expect(tile.querySelector('[data-slot="activity-main"]')?.textContent).toBe('npm run lint')
    expect(tile.querySelector('[data-slot="activity-heartbeat"]')).not.toBeNull()
    expect(tile.querySelector('[data-slot="activity-age"]')?.textContent).toBe('3s')
  })

  it('nests a chain under its one waiter, with worker tiles and the settled count on the stop', () => {
    renderView()
    const epic = cardOf('epic')
    const coord = epic.querySelector('[data-activity-card="epic"] [data-activity-card="coord"]') as HTMLElement
    expect(coord.querySelector('[data-slot="activity-worker"]')?.getAttribute('data-run')).toBe('s3')
    expect(coord.querySelector('[data-slot="activity-finished"]')?.textContent).toBe('1 done · 1 failed')
    expect(epic.querySelector('[data-slot="activity-flow-stop"] [data-slot="activity-verb"]')?.textContent).toBe('Waiting for a peer')
    // No step id and, inside one project, no project badge.
    expect(epic.textContent).not.toContain('step ')
    expect(epic.querySelector('[data-slot="activity-project-badge"]')).toBeNull()
  })

  it('draws a task with two waiters once, with a link row in each other card', () => {
    renderView()
    const wave = cardOf('wave')
    // The waiter with nothing else is a stop of the shared card; the one drawn above is a link.
    expect(wave.querySelector('[data-activity-card="notes"]')).not.toBeNull()
    const waiterLink = wave.querySelector('[data-slot="activity-flow-waiter-link"]') as HTMLElement
    expect(waiterLink.textContent).toBe('Coordinate the slicesalso waits for this · shown above')
    const awaited = cardOf('epic').querySelector('[data-slot="activity-flow-link"]') as HTMLElement
    expect(awaited.textContent).toBe('Test cleanup wave· 8 agents workingshown below')
    expect(document.querySelectorAll('[data-activity-card="wave"]')).toHaveLength(1)

    // Pointing at a link marks the full row it stands for; a click goes there.
    const home = document.querySelector('[data-flow-home="wave"]') as HTMLElement
    expect(home.className).not.toContain('outline-message-peer-accent')
    fireEvent.pointerEnter(awaited)
    expect(home.className).toContain('outline-message-peer-accent')
    fireEvent.pointerLeave(awaited)
    expect(home.className).not.toContain('outline-message-peer-accent')
    fireEvent.click(awaited)
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(within(home).getByRole('link', { name: 'Test cleanup wave' }))
  })

  it('folds the worker tiles past six behind one button', () => {
    renderView()
    const wave = cardOf('wave')
    expect(wave.querySelectorAll('[data-slot="activity-worker"]')).toHaveLength(6)
    fireEvent.click(within(wave).getByRole('button', { name: '+2 more agents' }))
    expect(wave.querySelectorAll('[data-slot="activity-worker"]')).toHaveLength(8)
    expect(within(wave).getByRole('button', { name: 'Show fewer' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('folds the tasks behind a row past three', () => {
    const many = [TASKS[2]!, ...['a', 'b', 'c', 'd'].map((id) => waiting(`behind-${id}`, `Waiter ${id}`, { wait: peers('pr') }))]
    renderView(many)
    const behind = document.querySelector('[data-behind="pr"]') as HTMLElement
    expect(behind.querySelector('[data-slot="activity-behind-count"]')?.textContent).toBe('4 tasks wait')
    expect(behind.querySelectorAll('li[data-activity-card]')).toHaveLength(3)
    fireEvent.click(within(behind).getByRole('button', { name: 'Show all 4' }))
    expect(behind.querySelectorAll('li[data-activity-card]')).toHaveLength(4)
  })

  it('names the project on each row in the global view', () => {
    renderView(TASKS, true)
    expect(cardOf('solo').querySelector('[data-slot="activity-project-badge"]')?.textContent).toBe('acme')
    expect(screen.getByRole('link', { name: 'Audit the docs' }).getAttribute('href')).toBe('/p/acme/tasks/solo')
    // A nested task and a waiter stop are full task rows too.
    expect(cardOf('epic').querySelectorAll('[data-slot="activity-flow-stop"] [data-slot="activity-project-badge"]')).toHaveLength(2)
    expect(cardOf('wave').querySelectorAll('[data-slot="activity-flow-stop"] [data-slot="activity-project-badge"]')).toHaveLength(2)
  })

  it('counts a cancelled worker as cancelled, not as done', () => {
    renderView([waiting('coord', 'Coordinate', { workers: [worker({ runId: 'live' }), worker({ runId: 'ok', status: RUN_STATUS.done, rung: 'done' }), worker({ runId: 'stopped', status: RUN_STATUS.cancelled, rung: 'cancelled' })] })])
    expect(slot('activity-finished').textContent).toBe('1 done · 1 cancelled')
  })

  it('shows a 30-second window of bars when no task is on the view', () => {
    render(<MemoryRouter><ActivityPulse flow={buildFlow([project()])} openRequests={0} inReview={1} tasksTo="/" /></MemoryRouter>)
    expect(within(slot('activity-pulse-bars')).getByRole('img').getAttribute('aria-label')).toBe('0 tool calls by all agents in the last 30 s')
  })

  it('hides an empty bar row on a narrow screen and keeps the chart on a wide one', () => {
    render(<MemoryRouter><ActivityPulse flow={buildFlow([project()])} openRequests={0} inReview={1} tasksTo="/" /></MemoryRouter>)
    expect(slot('activity-pulse-bars').classList.contains('max-md:hidden')).toBe(true)
    expect(within(slot('activity-pulse-bars')).getByRole('img').classList.contains('h-9')).toBe(true)
  })

  it('keeps the bar row on a narrow screen while agents call tools', () => {
    renderView()
    expect(slot('activity-pulse-bars').classList.contains('max-md:hidden')).toBe(false)
  })

  it.each([true, false])('keeps non-blocking actions on working, outside and done rows (global: %s)', (global) => {
    const phase = 'open' as const
    const card = { id: '00000000-0000-4000-8000-000000000091', kind: 'manual', authority: 'supervisor', blocking: false, notify: 'always', phase, title: 'Verify' } as const
    const openCards = [card]
    renderView([
      run({ runId: 'running', openCards: [card, { ...card, id: '00000000-0000-4000-8000-000000000092' }] }),
      waiting('outside', 'Outside', { openCards }),
      run({ runId: 'done', status: RUN_STATUS.done, rung: 'done', openCards }),
      run({ runId: 'blocked', openCards: [card, { ...card, blocking: true }] }),
      run({ runId: 'failed', status: RUN_STATUS.failed, rung: 'failed' }),
      run({ runId: 'failed-card', status: RUN_STATUS.failed, rung: 'failed', openCards }),
      run({ runId: 'review', status: RUN_STATUS.review, rung: 'needs-review', openCards }),
      run({ runId: 'permission', rung: 'needs-permission', openCards }),
    ], global)
    expect(chip('Needs you')).toBe('7Need you')
    expect(document.querySelectorAll('[data-activity-row]')).toHaveLength(3)
    for (const id of ['running', 'outside', 'done']) {
      const row = document.querySelector(`[data-activity-row="${id}"]`) as HTMLElement
      const badge = within(row).getByRole('link', { name: id === 'running' ? '2 actions' : '1 action' })
      expect(badge.getAttribute('href')).toBe(global ? '/needs-you' : '/p/acme/needs-you')
    }
  })

  it('separates the bar row from the counts with a top border, not a column divider, below md', () => {
    render(<MemoryRouter><ActivityPulse flow={buildFlow([project()])} openRequests={0} inReview={1} tasksTo="/" /></MemoryRouter>)
    expect(slot('activity-pulse-bars').className).toMatch(/(^| )border-t( |$)/)
    expect(slot('activity-pulse-bars').className).toContain('md:border-t-0')
    expect(document.querySelector('[data-chip="Agents working"]')?.classList.contains('max-md:border-e-0')).toBe(true)
  })

  it('shares subgrid columns across Waiting outside rows and shows command running time once', () => {
    renderView([
      waiting('timer-row', 'Coordinate Spec 018 Fifth Slice', {
        rung: 'monitoring',
        wait: { kind: ACTIVITY_WAIT_KIND.timer, since: iso(-5 * 60_000), deadline: iso(14 * 60_000 + 30_000), detail: { wakeAt: iso(14 * 60_000 + 30_000), note: 'Candidate CI' } },
      }),
      waiting('cmd-long', 'Coordinating TS fix for remote batch sizing', {
        rung: 'waiting-for-command',
        wait: { kind: ACTIVITY_WAIT_KIND.process, since: iso(-(110 * 60_000 + 49_000)), deadline: iso(600_000), detail: { pid: 4242, note: 'Read paired benchmark results' } },
      }),
      waiting('cmd-short', 'Evaluating reusable squeal github action', {
        rung: 'waiting-for-command',
        wait: { kind: ACTIVITY_WAIT_KIND.process, since: iso(-(4 * 60_000 + 58_000)), deadline: iso(1_800_000), detail: { pid: 4243, note: 'Check run on commit' } },
      }),
      waiting('limit-row', 'Paused on limit', {
        rung: 'usage-limit',
        wait: { kind: ACTIVITY_WAIT_KIND['usage-limit'], detail: { resumeAt: iso(480_000) } },
      }),
    ])

    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="activity-outside-row"]'))
    expect(rows).toHaveLength(4)
    const list = rows[0]?.parentElement
    expect(list?.className).toContain('md:grid')
    expect(list?.className).toContain('md:grid-cols-[calc(14px+var(--spacing)*3.5)_minmax(0,5fr)_minmax(0,6fr)_auto_auto]')
    for (const row of rows) {
      expect(row.className).toContain('md:grid-cols-subgrid')
      expect(row.firstElementChild?.className).toContain('md:grid-cols-subgrid')
    }

    const longCmd = document.querySelector<HTMLElement>('[data-activity-row="cmd-long"]')!
    expect(longCmd.querySelector('[data-slot="activity-detail"]')?.textContent).toBe(`Deadline ${clockOf(iso(600_000))}`)
    expect(longCmd.querySelector('[data-slot="activity-age"]')?.textContent).toBe('1h 50m')

    const shortCmd = document.querySelector<HTMLElement>('[data-activity-row="cmd-short"]')!
    expect(shortCmd.querySelector('[data-slot="activity-detail"]')?.textContent).toBe(`Deadline ${clockOf(iso(1_800_000))}`)
    expect(shortCmd.querySelector('[data-slot="activity-age"]')?.textContent).toBe('4m')

    const limitRow = document.querySelector<HTMLElement>('[data-activity-row="limit-row"]')!
    expect(limitRow.querySelector('[data-slot="activity-detail"]')?.className).toContain('md:col-span-2')
    expect(limitRow.querySelector('[data-slot="activity-age"]')).toBeNull()
  })

  it('displays Squawk codes on working tiles, workers, waiting-outside rows, behind rows, and open requests', () => {
    renderView([
      waiting('parent', 'Coordinating epic', {
        squawkCode: '3867',
        rung: 'waiting-on-workers',
        wait: { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-60_000), deadline: iso(600_000), detail: { owed: 1, total: 1, settled: 0, mode: 'all', recipientRunIds: ['w1'] } },
        workers: [worker({ runId: 'w1', title: 'Audit sidebar', squawkCode: '3867.1' })],
      }),
      waiting('ci-row', 'Waiting on checks', {
        squawkCode: '4812',
        rung: 'waiting-for-ci',
        wait: { kind: ACTIVITY_WAIT_KIND.pr, since: iso(-30_000), deadline: iso(600_000), detail: { number: 1, target: 'checks' } },
      }),
      waiting('behind-ci', 'Queued behind checks', {
        squawkCode: '7605',
        wait: peers('ci-row'),
      }),
    ], false, [{
      requestId: '00000000-0000-4000-8000-000000000001',
      relationship: 'family',
      senderRunId: 'w1',
      recipientRunId: 'parent',
      senderTitle: 'Audit sidebar',
      recipientTitle: 'Coordinating epic',
      senderSquawkCode: '3867.1',
      recipientSquawkCode: '3867',
      text: 'Ready for review?',
      createdAt: iso(-10_000),
    }, {
      requestId: '00000000-0000-4000-8000-000000000002',
      relationship: 'peer',
      senderRunId: 'parent',
      recipientRunId: 'ci-row',
      senderTitle: 'Coordinating epic',
      recipientTitle: 'Waiting on checks',
      senderSquawkCode: '3867',
      recipientSquawkCode: '4812',
      text: 'Checks ready?',
      createdAt: iso(-5_000),
    }])

    expect(document.querySelector('[data-activity-row="parent"] [data-slot="squawk-code"]')?.textContent).toBe('3867')
    const workerLink = document.querySelector('[data-slot="activity-worker"][data-run="w1"] a')
    expect(workerLink?.querySelector('[data-slot="squawk-code"]')?.textContent).toBe('3867.1')
    expect(workerLink?.childElementCount).toBe(1)
    expect(workerLink?.firstElementChild?.tagName).toBe('SPAN')
    expect(document.querySelector('[data-activity-row="ci-row"] [data-slot="squawk-code"]')?.textContent).toBe('4812')
    expect(document.querySelector('[data-activity-row="behind-ci"] [data-slot="squawk-code"]')?.textContent).toBe('7605')
    const peerLink = document.querySelector('[data-slot="activity-peer-links"] a')
    expect(peerLink?.querySelector('[data-slot="squawk-code"]')?.textContent).toBe('4812')
    expect(peerLink?.childElementCount).toBe(1)
    expect(peerLink?.firstElementChild?.tagName).toBe('SPAN')
    expect([...document.querySelectorAll('[data-slot="activity-request"] [data-slot="squawk-code"]')].map(el => el.textContent)).toEqual(['3867.1', '3867', '3867', '4812'])
  })
})
