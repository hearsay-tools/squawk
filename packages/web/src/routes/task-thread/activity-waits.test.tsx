import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun } from '@open-mercato/cezar-api-client'

import { ActivityWaits, WAIT_FOLD } from './activity-waits'

/**
 * The status card's wait list: every open wait on one line, owed results first and then the
 * nearest deadline, and the last settled result apart from them. The words of each line are the
 * popover's (`run-waits.test.tsx`).
 */

type Entry<Kind extends string> = Extract<NonNullable<ApiRun['waits']>[number], { kind: Kind }>
type CiResult = NonNullable<Entry<'pr'>['result']>
const OUTCOME = { merged: 'merged', failed: 'failed', passed: 'passed' } as const satisfies Partial<Record<CiResult['outcome'], CiResult['outcome']>>

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const base = { source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, turnId: 'turn-1', registeredAt: '2026-09-22T12:00:00.000Z', phase: WAIT_PHASE.open } as const
const minute = (n: number) => `2026-09-22T12:${String(n).padStart(2, '0')}:00.000Z`

const ci = (n: number, extra: Partial<Entry<'pr'>> = {}): Entry<'pr'> => ({
  ...base, id: uuid(n), kind: WAIT_KIND.pr, generation: 'session-1', timeoutSeconds: 1800, until: 'checks', wakeOnConflict: true,
  prUrl: `https://github.com/owner/repo/pull/${n}`, repository: 'owner/repo', prNumber: n, headSha: '123456789abcdef', deadline: minute(30), ...extra,
})
const timer = (n: number, extra: Partial<Entry<'timer'>> = {}): Entry<'timer'> => ({ ...base, id: uuid(n), kind: WAIT_KIND.timer, seconds: 300, deadline: minute(5), ...extra })
const workers = (n: number, extra: Partial<Entry<'task'>> = {}): Entry<'task'> => ({
  ...base, via: WAIT_VIA['cez-worker-wait'], id: uuid(n), kind: WAIT_KIND.task, timeoutSeconds: 600, mode: 'any', deadline: minute(10),
  ids: [uuid(901)], for: ['settled'], relation: 'supervised', revisions: [{ taskId: uuid(901), revision: 0 }], outcomes: [], ...extra,
})
const observed = (outcome: CiResult['outcome']): CiResult => ({
  outcome, headSha: '123456789abcdef', observedHeadSha: '123456789abcdef', observedAt: minute(2), checks: [], totalChecks: 0, truncated: false,
})

const run = (extra: Partial<ApiRun>): ApiRun => ({
  id: uuid(1), title: 'Task', task: 'Do task', workflow: 'quick-task', status: RUN_STATUS.waiting, createdAt: minute(0), tokensUsed: 0, archived: false, steps: [], ...extra,
}) as ApiRun

const groups = () => [...document.querySelectorAll<HTMLElement>('[data-slot="activity-wait-group"]')]
const lines = (group: HTMLElement) => [...group.querySelectorAll<HTMLElement>('li[data-wait-kind]')]
const toggle = () => document.querySelector<HTMLButtonElement>('[data-slot="activity-waits-toggle"]')

beforeEach(() => { vi.useFakeTimers({ now: new Date(minute(1)), toFake: ['Date'] }) })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('ActivityWaits', () => {
  it('renders nothing for a run with no wait', () => {
    const { container } = render(<ActivityWaits run={run({ waits: [] })} />)
    expect(container.firstChild).toBeNull()
  })

  it('lists every open wait on one line, the nearest deadline first', () => {
    render(<ActivityWaits run={run({ waits: [ci(474), workers(61), timer(5, { note: 'Re-check the threads' })] })} />)
    const [open] = groups()
    expect(groups()).toHaveLength(1)
    expect(open!.closest('[role="status"]')!.getAttribute('aria-live')).toBe('polite')
    expect(open!.querySelector('h4')!.textContent).toBe('Waiting on3')
    expect(lines(open!).map(line => line.dataset.waitKind)).toEqual([WAIT_KIND.timer, WAIT_KIND.task, WAIT_KIND.pr])
    expect(lines(open!).map(line => line.dataset.slot)).toEqual(['monitoring-schedule', 'worker-wait-status', 'ci-wait-status'])
    expect(lines(open!)[0]!.textContent).toContain('Next automatic check — Re-check the threads')
    expect(lines(open!)[1]!.textContent).toContain('Waiting for 1 worker')
    expect(lines(open!)[1]!.querySelector('time')!.getAttribute('datetime')).toBe(minute(10))
    expect(lines(open!)[1]!.querySelector('time')!.textContent).toMatch(/\(in 9m\)$/)
    const link = lines(open!)[2]!.querySelector('a')!
    expect(link.textContent).toBe('owner/repo#474')
    expect(link.getAttribute('href')).toBe('https://github.com/owner/repo/pull/474')
    expect(toggle()).toBeNull()
  })

  it('shows only the deadline of a wait whose words are the card heading (hearsay-tools/squawk#5142)', () => {
    render(<ActivityWaits run={run({ waits: [workers(61), timer(5)] })} heading="Waiting for 1 worker" />)
    const [next, echoed] = lines(groups()[0]!)
    expect(next!.textContent).toContain('Next automatic check')
    expect(echoed!.querySelector('[data-slot="activity-wait-echo"]')!.textContent).toBe('Deadline')
    expect(echoed!.querySelector('.sr-only')!.textContent).toBe('Waiting for 1 worker')
    expect(echoed!.querySelector('time')!.getAttribute('datetime')).toBe(minute(10))
    const drawn = [...echoed!.querySelectorAll('span')].filter(span => !span.closest('.sr-only') && span.children.length === 0).map(span => span.textContent)
    expect(drawn).not.toContain('Waiting for 1 worker')
  })

  it('puts a result the agent has not read first, with no time', () => {
    render(<ActivityWaits run={run({ waits: [timer(5), ci(474, { phase: WAIT_PHASE.resolved, result: observed(OUTCOME.passed) })] })} />)
    const [first, second] = lines(groups()[0]!)
    expect(first!.dataset.owed).toBe('true')
    expect(first!.textContent).toContain('CI result ready — waiting for capacity')
    expect(first!.querySelector('time')).toBeNull()
    expect(second!.dataset.owed).toBeUndefined()
  })

  it('folds the waits after the first ones behind one button', () => {
    const waits = Array.from({ length: WAIT_FOLD + 2 }, (_, index) => timer(10 + index, { deadline: minute(10 + index) }))
    render(<ActivityWaits run={run({ waits })} />)
    expect(lines(groups()[0]!)).toHaveLength(WAIT_FOLD)
    expect(toggle()!.textContent).toBe(`Show all ${WAIT_FOLD + 2}`)
    expect(toggle()!.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle()!)
    expect(lines(groups()[0]!)).toHaveLength(WAIT_FOLD + 2)
    expect(toggle()!.textContent).toBe('Show fewer')
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true')
  })

  it('keeps the last settled result apart from the open waits', () => {
    render(<ActivityWaits run={run({
      waits: [workers(61)],
      lastWaits: [ci(474, { phase: WAIT_PHASE.delivered, until: 'merge', result: observed(OUTCOME.merged) })],
    })} />)
    const [open, last] = groups()
    expect(open!.querySelector('h4')!.textContent).toBe('Waiting on')
    expect(lines(open!)).toHaveLength(1)
    expect(last!.querySelector('h4')!.textContent).toBe('Last result')
    expect(lines(last!)).toHaveLength(1)
    expect(lines(last!)[0]!.textContent).toContain('PR merged owner/repo#474')
    expect(lines(last!)[0]!.querySelector('time')!.getAttribute('datetime')).toBe(minute(2))
    expect(lines(last!)[0]!.querySelector('svg')!.getAttribute('class')).toContain('text-success')
  })

  it('marks a failed last result in the danger ink', () => {
    render(<ActivityWaits run={run({ status: RUN_STATUS.running, lastWaits: [ci(474, { phase: WAIT_PHASE.delivered, result: observed(OUTCOME.failed) })] })} />)
    expect(lines(groups()[0]!)[0]!.querySelector('svg')!.getAttribute('class')).toContain('text-danger')
  })

  it('a cancelled last result keeps the kind icon, whatever it observed before', () => {
    render(<ActivityWaits run={run({
      status: RUN_STATUS.running,
      lastWaits: [ci(474, { phase: WAIT_PHASE.cancelled, cancelledAt: minute(3), result: observed(OUTCOME.passed) })],
    })} />)
    const [line] = lines(groups()[0]!)
    expect(line!.textContent).toContain('CI wait cancelled')
    expect(line!.querySelector('svg')!.getAttribute('class')).toContain('text-soft-foreground')
  })

  it('gives the pull request link a touch target on a touch screen', () => {
    render(<ActivityWaits run={run({ waits: [ci(474)] })} />)
    expect(document.querySelector('[data-slot="ci-wait-status"] a')!.className).toContain('touch:min-h-tap')
  })

  it('shows the lead and the children in the same box, with or without waits', () => {
    render(<ActivityWaits run={run({ waits: [] })} lead={<p>failed step</p>}><p>worker note</p></ActivityWaits>)
    const box = document.querySelector('[data-slot="activity-hero-note"]')!
    expect(box.textContent).toBe('failed stepworker note')
    expect(box.querySelector('[data-slot="open-waits"]')).toBeNull()
  })
})
