import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun, WaitDisplay, WaitDisplayRow } from '@open-mercato/cezar-api-client'
import { ProjectScopeProvider } from '@/api/project-scope-context'

import { ActivityWaits, WAIT_FOLD } from './activity-waits'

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
    expect(lines(open!)[0]!.textContent).toContain('Next automatic check — Re-check the threads')

    const workerLink = lines(open!)[1]!.querySelector('a')!
    expect(workerLink.textContent).toBe('Fix review for #5382')
    expect(workerLink.getAttribute('href')).toBe(`/p/sample/tasks/${uuid(1)}/overview/task/${uuid(901)}`)
    expect(workerLink.className).toContain('touch:min-h-tap')
    expect(lines(open!)[1]!.querySelector('time')!.getAttribute('datetime')).toBe(minute(10))
    expect(lines(open!)[1]!.querySelector('time')!.textContent).toMatch(/\(in 9m\)$/)

    const peerLink = lines(open!)[2]!.querySelector('a')!
    expect(peerLink.textContent).toBe('5014: emptying layer-import baseline')
    expect(peerLink.getAttribute('href')).toBe(`/p/sample/tasks/${uuid(902)}`)
    expect(toggle()).toBeNull()
  })

  it('never substitutes Deadline for any projected wait label', () => {
    renderWaits(run({ open: [workerRow(61), workerRow(62, uuid(903), { label: 'Independent review for #5382' })], settled: [] }))
    const open = groups()[0]!
    expect(open.textContent).not.toContain('Deadline')
    expect(open.querySelector('[data-slot="activity-wait-echo"]')).toBeNull()
    expect(lines(open).map(line => line.querySelector('a')?.textContent)).toEqual([
      'Fix review for #5382',
      'Independent review for #5382',
    ])
  })

  it('renders an owed row with data-owed and no time, and renders no-deadline when at is absent', () => {
    renderWaits(run({
      open: [
        prRow(474, { label: 'CI result ready — waiting for capacity', owed: true, at: undefined }),
        workerRow(61, uuid(901), { at: undefined }),
      ],
      settled: [],
    }))
    const [owedLine, noDeadlineLine] = lines(groups()[0]!)
    expect(owedLine!.dataset.owed).toBe('true')
    expect(owedLine!.textContent).toContain('CI result ready — waiting for capacity')
    expect(owedLine!.querySelector('time')).toBeNull()
    expect(noDeadlineLine!.textContent).toContain('no deadline')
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
