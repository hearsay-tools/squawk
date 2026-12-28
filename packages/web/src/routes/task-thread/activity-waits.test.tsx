import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun, WaitDisplay, WaitDisplayRow } from '@open-mercato/cezar-api-client'
import * as apiClient from '@/api/client'
import { ProjectScopeProvider } from '@/api/project-scope-context'

import { ActivityWaits, WAIT_FOLD, WaitList, hasWaitRows } from './activity-waits'

/**
 * The status card's wait list: a dumb renderer over server-projected `run.waitDisplay` rows
 * (hearsay-tools/squawk#5421). It renders each row's icon, label or link, optional detail, and
 * time without branching on wait kind or substituting "Deadline" for any label.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const minute = (n: number) => `2026-09-22T12:${String(n).padStart(2, '0')}:00.000Z`

const timerRow = (n: number, extra: Partial<WaitDisplayRow> = {}): WaitDisplayRow => ({
  id: uuid(n), waitId: uuid(n), icon: WAIT_KIND.timer, slot: 'monitoring-schedule', kind: WAIT_KIND.timer,
  label: 'Next automatic check', at: minute(5), ...extra,
})

const workerRow = (n: number, targetId = uuid(901), extra: Partial<WaitDisplayRow> = {}): WaitDisplayRow => ({
  id: `${uuid(n)}:${targetId}`, waitId: uuid(n), icon: WAIT_KIND.task, slot: 'worker-wait-status', kind: WAIT_KIND.task,
  label: 'Fix review for #5382', link: { kind: 'run', runId: targetId, inActivity: true }, at: minute(10), ...extra,
})

const peerRow = (n: number, targetId = uuid(902), extra: Partial<WaitDisplayRow> = {}): WaitDisplayRow => ({
  id: `${uuid(n)}:${targetId}`, waitId: uuid(n), icon: WAIT_KIND.task, slot: 'peer-wait-status', kind: WAIT_KIND.task,
  label: '5014: emptying layer-import baseline', link: { kind: 'run', runId: targetId }, at: minute(58), ...extra,
})

const prRow = (n: number, extra: Partial<WaitDisplayRow> = {}): WaitDisplayRow => ({
  id: uuid(n), waitId: uuid(n), icon: WAIT_KIND.pr, slot: 'ci-wait-status', kind: WAIT_KIND.pr,
  label: 'Waiting for CI', link: { kind: 'external', label: `owner/repo#${n}`, url: `https://github.com/owner/repo/pull/${n}` },
  at: minute(30), ...extra,
})

const STOP = { id: 'stop-watching', label: 'Stop watching PR' }

const run = (waitDisplay?: WaitDisplay, extra: Partial<ApiRun> = {}): ApiRun => ({
  id: uuid(1), title: 'Task', task: 'Do task', workflow: 'quick-task', status: RUN_STATUS.waiting,
  createdAt: minute(0), tokensUsed: 0, archived: false, steps: [],
  ...(waitDisplay ? { waitDisplay } : {}),
  ...extra,
}) as ApiRun

const renderWaits = (record: ApiRun, extra?: { lead?: React.ReactNode; children?: React.ReactNode }) => render(
  <ProjectScopeProvider projectId="sample">
    <MemoryRouter initialEntries={[`/p/sample/tasks/${record.id}/overview`]}>
      <ActivityWaits run={record} lead={extra?.lead}>{extra?.children}</ActivityWaits>
    </MemoryRouter>
  </ProjectScopeProvider>,
)

const renderWithQuery = (ui: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={client}><ProjectScopeProvider projectId="sample"><MemoryRouter>{ui}</MemoryRouter></ProjectScopeProvider></QueryClientProvider>)
}

const groups = () => [...document.querySelectorAll<HTMLElement>('[data-slot="activity-wait-group"]')]
const lines = (group: HTMLElement) => [...group.querySelectorAll<HTMLElement>('li[data-wait-kind]')]
const toggle = () => document.querySelector<HTMLButtonElement>('[data-slot="activity-waits-toggle"]')

beforeEach(() => { vi.useFakeTimers({ now: new Date(minute(1)), toFake: ['Date'] }) })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('ActivityWaits', () => {
  it('renders nothing for a run with no projected waitDisplay', () => {
    const { container } = renderWaits(run(undefined))
    expect(container.firstChild).toBeNull()
  })

  it('renders open rows with internal activity/task links, external PR links, details, and deadlines', () => {
    renderWaits(run({
      open: [
        timerRow(5, { detail: 'Re-check the threads' }),
        workerRow(61, uuid(901)),
        peerRow(62, uuid(902)),
      ],
      settled: [],
    }))
    const [open] = groups()
    expect(groups()).toHaveLength(1)
    expect(open!.closest('[role="status"]')!.getAttribute('aria-live')).toBe('polite')
    expect(open!.querySelector('h4')!.textContent).toBe('Waiting on3')
    expect(lines(open!).map(line => line.dataset.waitKind)).toEqual([WAIT_KIND.timer, WAIT_KIND.task, WAIT_KIND.task])
    expect(lines(open!).map(line => line.dataset.slot)).toEqual(['monitoring-schedule', 'worker-wait-status', 'peer-wait-status'])
    expect(lines(open!)[0]!.textContent).toContain('Next automatic check')
    expect(lines(open!)[0]!.querySelector('[data-slot="activity-wait-detail"]')!.textContent).toBe('Re-check the threads')

    const workerLink = lines(open!)[1]!.querySelector('a')!
    expect(workerLink.textContent).toBe('Fix review for #5382')
    expect(workerLink.getAttribute('href')).toBe(`/p/sample/tasks/${uuid(901)}`)
    expect(workerLink.className).toContain('touch:min-h-tap')
    expect(lines(open!)[1]!.querySelector('time')!.getAttribute('datetime')).toBe(minute(10))
    expect(lines(open!)[1]!.querySelector('time')!.textContent).toMatch(/\(in 9m\)$/)

    const peerLink = lines(open!)[2]!.querySelector('a')!
    expect(peerLink.textContent).toBe('5014: emptying layer-import baseline')
    expect(peerLink.getAttribute('href')).toBe(`/p/sample/tasks/${uuid(902)}`)
    expect(toggle()).toBeNull()
  })

  it('shows Squawk codes before run-linked wait labels while keeping link text clean', () => {
    renderWaits(run({
      open: [
        workerRow(61, uuid(901), { link: { kind: 'run', runId: uuid(901), inActivity: true, squawkCode: '3867.1' } }),
        peerRow(62, uuid(902), { link: { kind: 'run', runId: uuid(902), squawkCode: '5014' } }),
      ],
      settled: [],
    }))
    const [open] = groups()
    const [workerLine, peerLine] = lines(open!)
    expect(workerLine!.querySelector('[data-slot="squawk-code"]')?.textContent).toBe('3867.1')
    expect(workerLine!.querySelector('a')?.textContent).toBe('Fix review for #5382')
    expect(peerLine!.querySelector('[data-slot="squawk-code"]')?.textContent).toBe('5014')
    expect(peerLine!.querySelector('a')?.textContent).toBe('5014: emptying layer-import baseline')
  })

  it('keeps each projected worker label linked to its own task', () => {
    renderWaits(run({ open: [workerRow(61), workerRow(62, uuid(903), { label: 'Independent review for #5382' })], settled: [] }))
    const links = within(screen.getByRole('status')).getAllByRole('link')
    expect(links.map(link => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Fix review for #5382', `/p/sample/tasks/${uuid(901)}`],
      ['Independent review for #5382', `/p/sample/tasks/${uuid(903)}`],
    ])
  })

  it('marks results ready when no open wait is still pending', () => {
    renderWaits(run({ open: [prRow(474, { owed: true, at: undefined })], settled: [] }))
    expect(groups()[0]!.querySelector('h4')!.textContent).toBe('Ready')
  })

  it('renders an owed row with data-owed and no time, and renders no-deadline when at is absent', () => {
    renderWaits(run({
      open: [
        prRow(474, { label: 'CI result ready — resuming', owed: true, at: undefined }),
        workerRow(61, uuid(901), { at: undefined }),
      ],
      settled: [],
    }))
    const [owedLine, noDeadlineLine] = lines(groups()[0]!)
    expect(owedLine!.dataset.owed).toBe('true')
    expect(owedLine!.textContent).toContain('CI result ready — resuming')
    expect(owedLine!.querySelector('time')).toBeNull()
    expect(noDeadlineLine!.textContent).toContain('no deadline')
  })

  it('shows the date of a deadline on another day (hearsay-tools/squawk#188)', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(minute(1)) })
    try {
      const inSevenDays = '2026-09-29T12:05:00.000Z'
      renderWaits(run({ open: [timerRow(5, { at: inSevenDays }), timerRow(6, { at: minute(5) })], settled: [] }))
      const [far, near] = lines(groups()[0]!).map(line => line.querySelector('time')!.textContent)
      const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(Date.parse(inSevenDays))
      const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      expect(far!.startsWith(`${date}, ${clock.format(Date.parse(inSevenDays))} (`)).toBe(true)
      expect(near!.startsWith(`${clock.format(Date.parse(minute(5)))} (`)).toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('folds open waits after WAIT_FOLD behind one toggle button', () => {
    const open = Array.from({ length: WAIT_FOLD + 2 }, (_, index) => timerRow(10 + index, { at: minute(10 + index) }))
    renderWaits(run({ open, settled: [] }))
    expect(lines(groups()[0]!)).toHaveLength(WAIT_FOLD)
    expect(toggle()!.textContent).toBe(`Show all ${WAIT_FOLD + 2}`)
    expect(toggle()!.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle()!)
    expect(lines(groups()[0]!)).toHaveLength(WAIT_FOLD + 2)
    expect(toggle()!.textContent).toBe('Show fewer')
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true')
  })

  it('keeps settled results under Last result with success, danger, and neutral icon tones', () => {
    renderWaits(run({
      open: [workerRow(61)],
      settled: [
        prRow(474, { label: 'PR merged', at: minute(2), tone: 'success' }),
        prRow(475, { label: 'CI checks failed', at: minute(3), tone: 'danger' }),
        prRow(476, { label: 'CI wait cancelled', at: minute(4) }),
      ],
    }))
    const [open, last] = groups()
    expect(open!.querySelector('h4')!.textContent).toBe('Waiting on')
    expect(last!.querySelector('h4')!.textContent).toBe('Last result')
    const [merged, failed, cancelled] = lines(last!)
    expect(merged!.textContent).toContain('PR merged owner/repo#474')
    expect(merged!.querySelector('svg')!.getAttribute('class')).toContain('text-success')
    expect(merged!.querySelector('time')!.getAttribute('datetime')).toBe(minute(2))
    expect(failed!.querySelector('svg')!.getAttribute('class')).toContain('text-danger')
    expect(cancelled!.querySelector('svg')!.getAttribute('class')).toContain('text-soft-foreground')
  })

  it('renders external links with touch targets and guards non-HTTP URLs', () => {
    renderWaits(run({
      open: [
        prRow(474),
        {
          id: uuid(70), waitId: uuid(70), icon: WAIT_KIND.plugin, slot: 'plugin-wait-status', kind: WAIT_KIND.plugin,
          label: 'GitHub Actions run 42', link: { kind: 'external', url: 'https://github.com/owner/repo/actions/runs/42' },
          at: minute(20),
        },
        {
          id: uuid(71), waitId: uuid(71), icon: WAIT_KIND.plugin, slot: 'plugin-wait-status', kind: WAIT_KIND.plugin,
          label: 'Unsafe link', link: { kind: 'external', url: 'javascript:void(0)' }, at: minute(25),
        },
      ],
      settled: [],
    }))
    const [prLine, pluginLine, unsafeLine] = lines(groups()[0]!)
    const prLink = prLine!.querySelector('a')!
    expect(prLink.textContent).toBe('owner/repo#474')
    expect(prLink.className).toContain('touch:min-h-tap')
    const pluginLink = pluginLine!.querySelector('a')!
    expect(pluginLink.textContent).toBe('GitHub Actions run 42')
    expect(pluginLink.getAttribute('href')).toBe('https://github.com/owner/repo/actions/runs/42')
    expect(unsafeLine!.querySelector('a')).toBeNull()
    expect(unsafeLine!.textContent).toContain('Unsafe link')
  })

  it('shows total open count and overflow note when openTruncated is set', () => {
    const open = Array.from({ length: WAIT_FOLD + 1 }, (_, index) => timerRow(20 + index, { at: minute(10 + index) }))
    renderWaits(run({ open, openTruncated: 7, settled: [] }))
    expect(groups()[0]!.querySelector('h4')!.textContent).toBe(`Waiting on${open.length + 7}`)
    expect(toggle()!.textContent).toBe(`Show all ${open.length + 7}`)
    expect(document.querySelector('[data-slot="activity-waits-truncated"]')).toBeNull()
    fireEvent.click(toggle()!)
    expect(document.querySelector('[data-slot="activity-waits-truncated"]')!.textContent).toBe('+7 more not shown')
  })

  it('renders retained error and shows lead and children with or without waits', () => {
    renderWaits(run({ open: [], settled: [], error: 'GitHub rate limited' }), { lead: <p>failed step</p>, children: <p>worker note</p> })
    const box = document.querySelector('[data-slot="activity-hero-note"]')!
    expect(box.textContent).toContain('failed step')
    expect(box.textContent).toContain('GitHub rate limited')
    expect(box.textContent).toContain('worker note')
  })
})

describe('hasWaitRows and WaitList', () => {
  it('say a run has wait rows when it has an open row, a settled row or a retained error', () => {
    expect(hasWaitRows(run(undefined))).toBe(false)
    expect(hasWaitRows(run({ open: [timerRow(5)], settled: [] }))).toBe(true)
    expect(hasWaitRows(run({ open: [], settled: [prRow(474, { label: 'PR merged' })] }))).toBe(true)
    expect(hasWaitRows(run({ open: [], settled: [], error: 'GitHub rate limited' }))).toBe(true)
  })

  it('draws the Waiting on and Last result groups without the Overview box', () => {
    const record = run({ open: [timerRow(5)], settled: [prRow(474, { label: 'PR merged', tone: 'success' })] })
    const { container } = render(<ProjectScopeProvider projectId="sample"><MemoryRouter><WaitList run={record} /></MemoryRouter></ProjectScopeProvider>)
    expect(container.querySelector('[data-slot="activity-hero-note"]')).toBeNull()
    expect(container.querySelector('[data-slot="open-waits"]')).not.toBeNull()
    expect(groups().map(group => group.querySelector('h4')!.textContent)).toEqual(['Waiting on', 'Last result'])
    expect(render(<WaitList run={run(undefined)} />).container.firstChild).toBeNull()
  })

  it('keeps detail after the PR link and before the deadline and actions in the same row', () => {
    renderWithQuery(<WaitList run={run({ open: [prRow(474, { detail: 'In merge queue · 3/4 checks', actions: [STOP] })], settled: [] })} />)
    const line = lines(groups()[0]!)[0]!
    const row = within(line)
    const link = row.getByRole('link', { name: 'owner/repo#474' })
    const detail = row.getByText('In merge queue · 3/4 checks')
    const time = row.getByRole('time')
    const actions = row.getByRole('button', { name: 'Actions for owner/repo#474' })
    expect(time.getAttribute('datetime')).toBe(minute(30))
    expect(link.compareDocumentPosition(detail)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(detail.compareDocumentPosition(time)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(time.compareDocumentPosition(actions)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })
})

describe('wait row actions', () => {
  afterEach(() => { vi.restoreAllMocks() })

  const open = async (name: RegExp | string) => {
    fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'Enter' })
    return screen.findByRole('menuitem', { name: STOP.label })
  }

  it('draws one menu on a row that has actions and none on a row without', () => {
    renderWithQuery(<WaitList run={run({ open: [prRow(474, { actions: [STOP] }), timerRow(5)], settled: [] })} />)
    const [pr, timer] = lines(groups()[0]!)
    expect(pr!.querySelectorAll('[data-action="wait-actions"]')).toHaveLength(1)
    expect(pr!.querySelector('[data-action="wait-actions"]')!.getAttribute('aria-label')).toBe('Actions for owner/repo#474')
    expect(timer!.querySelector('[data-action="wait-actions"]')).toBeNull()
  })

  it('draws no menu without a query client', () => {
    renderWaits(run({ open: [prRow(474, { actions: [STOP] })], settled: [] }))
    expect(document.querySelector('[data-action="wait-actions"]')).toBeNull()
  })

  it('offers every action of the row as a menu item that names its action and row', async () => {
    renderWithQuery(<WaitList run={run({ open: [prRow(474, { actions: [STOP, { id: 'pause', label: 'Pause' }] })], settled: [] })} />)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for owner/repo#474' }), { key: 'Enter' })
    const items = await screen.findAllByRole('menuitem')
    expect(items.map(item => [item.textContent, item.dataset.action, item.dataset.actionId, item.dataset.rowId])).toEqual([
      ['Stop watching PR', 'wait-row-action', 'stop-watching', uuid(474)],
      ['Pause', 'wait-row-action', 'pause', uuid(474)],
    ])
  })

  it('sends the wait, the row and the action of the row the menu belongs to', async () => {
    const perform = vi.spyOn(apiClient, 'performWaitRowAction').mockResolvedValue({ performed: true })
    const second = workerRow(62, uuid(902), { actions: [STOP] })
    renderWithQuery(<WaitList run={run({ open: [prRow(474, { actions: [STOP] }), second], settled: [] })} />)
    fireEvent.click(await open('Actions for Fix review for #5382'))
    await waitFor(() => expect(perform).toHaveBeenCalledTimes(1))
    expect(perform).toHaveBeenCalledWith(uuid(1), { waitId: uuid(62), rowId: second.id, actionId: 'stop-watching' }, { projectId: undefined, hostId: undefined })
    cleanup()
    perform.mockClear()
    renderWithQuery(<WaitList run={run({ open: [prRow(474, { actions: [STOP] }), second], settled: [] })} />)
    fireEvent.click(await open('Actions for owner/repo#474'))
    await waitFor(() => expect(perform).toHaveBeenCalledTimes(1))
    expect(perform).toHaveBeenCalledWith(uuid(1), { waitId: uuid(474), rowId: uuid(474), actionId: 'stop-watching' }, { projectId: undefined, hostId: undefined })
  })

  it('disables the menu while its action runs', async () => {
    let finish!: (value: { performed: true }) => void
    vi.spyOn(apiClient, 'performWaitRowAction').mockReturnValue(new Promise(resolve => { finish = resolve }))
    renderWithQuery(<WaitList run={run({ open: [prRow(474, { actions: [STOP] })], settled: [] })} />)
    fireEvent.click(await open('Actions for owner/repo#474'))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Actions for owner/repo#474' }) as HTMLButtonElement).disabled).toBe(true))
    finish({ performed: true })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Actions for owner/repo#474' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('shows what failed in an alert under the row and keeps the menu for a retry', async () => {
    vi.spyOn(apiClient, 'performWaitRowAction').mockRejectedValue(new apiClient.ApiError(409, 'This action is no longer available.'))
    renderWithQuery(<WaitList run={run({ open: [prRow(474, { actions: [STOP] })], settled: [] })} />)
    fireEvent.click(await open('Actions for owner/repo#474'))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not stop watching PR for owner/repo#474')
    expect(alert.textContent).toContain('This action is no longer available.')
    expect(alert.textContent).toContain('Try again from the menu.')
    expect((screen.getByRole('button', { name: 'Actions for owner/repo#474' }) as HTMLButtonElement).disabled).toBe(false)
  })
})
