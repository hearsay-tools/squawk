import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun, PrWaitEntry, RunStatus } from '@open-mercato/cezar-api-client'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeHumanWait, makePluginWait, makeWorkerWait, makeTimerWait, makePrWait, WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import * as apiClient from '@/api/client'
import { WatchingPrPill } from './standing-pr-watch'
import { RunWaitDetails } from './run-waits'
import { WaitHeader } from './wait-header'

const WATCH_ID = '00000000-0000-4000-8000-000000005191'
const WAIT_ID = '00000000-0000-4000-8000-000000005192'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function standingWatchWait(extra: Partial<PrWaitEntry> = {}): PrWaitEntry {
  return {
    id: WAIT_ID,
    kind: WAIT_KIND.pr,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    generation: 'session-1',
    turnId: 'turn-1',
    timeoutSeconds: 1800,
    until: 'merge',
    wakeOnConflict: true,
    prUrl: 'https://github.com/hearsay-tools/squawk/pull/5191',
    repository: 'hearsay-tools/squawk',
    prNumber: 5191,
    headSha: 'abc1234567890',
    registeredAt: new Date(0).toISOString(),
    deadline: new Date(3_600_000).toISOString(),
    phase: WAIT_PHASE.open,
    watchId: WATCH_ID,
    watchExpiresAt: new Date(7_200_000).toISOString(),
    wakeOn: ['feedback', 'check_failed'],
    lastObservationSummary: {
      state: 'OPEN',
      isDraft: false,
      headSha: 'abc1234567890',
      baseRefName: 'main',
      observedAt: new Date(1_000).toISOString(),
      reviewDecision: 'APPROVED',
      unresolvedThreads: 0,
      outdatedThreads: 0,
      answeredThreads: 1,
      isInMergeQueue: true,
      autoMergeEnabled: false,
      checks: { total: 4, passed: 4, failed: 0, pending: 0, skipped: 0, cancelled: 0 },
    },
    ...extra,
  }
}

function makeRun(status: RunStatus, extra: Partial<ApiRun> = {}): ApiRun {
  return {
    id: 'run-5191',
    title: 'Standing PR watch UI',
    workflow: 'quick-task',
    task: 'Render standing PR watch status',
    status,
    createdAt: new Date(0).toISOString(),
    tokensUsed: 0,
    archived: false,
    steps: [{
      id: 'task',
      name: 'Implement',
      kind: STEP_KIND.agent,
      status: STEP_STATUS.running,
      iterations: 1,
      tokensUsed: 0,
    }],
    ...extra,
  }
}

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

describe('WatchingPrPill', () => {
  it('renders a quiet Watching PR #N pill while running with an active standing watch', () => {
    render(<WatchingPrPill run={makeRun(RUN_STATUS.running, { waits: [standingWatchWait()] })} />)
    const pill = document.querySelector('[data-slot="watching-pr-pill"]')
    expect(pill).not.toBeNull()
    expect(pill?.textContent).toContain('Watching PR #5191')
  })

  it('renders nothing when parked or without a standing watch', () => {
    const { container: waitingContainer } = render(
      <WatchingPrPill run={makeRun(RUN_STATUS.waiting, { waits: [standingWatchWait()] })} />,
    )
    expect(waitingContainer.innerHTML).toBe('')

    const { container: runningNoWatch } = render(
      <WatchingPrPill run={makeRun(RUN_STATUS.running, { waits: [] })} />,
    )
    expect(runningNoWatch.innerHTML).toBe('')
  })
})

describe('WaitHeader', () => {
  it('renders Will finish on merge, live snapshot facts, and invokes withdrawPrWatch on click', async () => {
    const withdrawSpy = vi.spyOn(apiClient, 'withdrawPrWatch').mockResolvedValue({
      withdrawn: true,
      watchId: WATCH_ID,
      clearedPendingFinish: true,
    })
    const record = makeRun(RUN_STATUS.waiting, {
      pendingFinish: {
        watchId: WATCH_ID,
        prKey: 'hearsay-tools/squawk#5191',
        acceptedAt: new Date(1_000).toISOString(),
        stepId: 'task',
      },
      waits: [standingWatchWait()],
    })

    renderWithQuery(<WaitHeader run={record} />)

    expect(screen.getByText('Will finish on merge')).not.toBeNull()
    expect(screen.getByText('PR #5191')).not.toBeNull()
    expect(screen.queryByText(/In merge/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Will finish on merge/ }))
    expect(screen.getByText(/In merge queue · 4\/4 checks passed · Approved · 1 answered/)).not.toBeNull()
    const live = screen.getByRole('status')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.getAttribute('aria-atomic')).toBe('true')
    const withdrawBtn = await openActions()
    expect(live.contains(withdrawBtn)).toBe(false)

    fireEvent.click(withdrawBtn)

    await waitFor(() => {
      expect(withdrawSpy).toHaveBeenCalledWith('run-5191', WATCH_ID, { projectId: undefined, hostId: undefined })
    })
  })

  it('shows a clear inline error alert and preserves current task state when withdraw fails', async () => {
    vi.spyOn(apiClient, 'withdrawPrWatch').mockRejectedValue(
      new apiClient.ApiError(409, 'Standing PR watch already ended.'),
    )
    const record = makeRun(RUN_STATUS.waiting, {
      pendingFinish: {
        watchId: WATCH_ID,
        prKey: 'hearsay-tools/squawk#5191',
        acceptedAt: new Date(1_000).toISOString(),
        stepId: 'task',
      },
      waits: [standingWatchWait()],
    })

    renderWithQuery(<WaitHeader run={record} />)
    fireEvent.click(await openActions())

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Try again')
    expect(alert.textContent).toContain('Standing PR watch already ended.')
    // Task state indicator remains intact until authoritative refresh changes it.
    expect(screen.getByText('Will finish on merge')).not.toBeNull()
  })
})

async function openActions() {
  fireEvent.keyDown(screen.getByRole('button', { name: /Actions for PR #5191/ }), { key: 'Enter' })
  return screen.findByRole('menuitem', { name: 'Stop watching PR' })
}

it('groups overlapping workers ahead of other waits and exposes secondary watch actions', async () => {
  const worker = makeWorkerWait()
  const waits = [standingWatchWait(), worker, makeWorkerWait({ ids: worker.ids }), makeTimerWait()]
  renderWithQuery(<WaitHeader run={makeRun(RUN_STATUS.waiting, { waits })} />)
  const summary = screen.getByRole('button', { name: /Waiting for 1 worker/ })
  expect(summary.textContent).toContain('+2 more')
  expect(screen.queryByRole('link', { name: 'PR #5191' })).toBeNull()
  fireEvent.click(summary)
  expect(screen.getByText('Next automatic check')).not.toBeNull()
  expect((await openActions()).getAttribute('data-watch-id')).toBe(WATCH_ID)
})

it('shows a one-shot wait without offering watch actions', () => {
  const waits = [makePrWait({ until: 'checks' })]
  renderWithQuery(<WaitHeader run={makeRun(RUN_STATUS.waiting, { waits })} />)
  expect(screen.getByText('Waiting for CI')).not.toBeNull()
  expect(screen.queryByRole('button', { name: /Actions/ })).toBeNull()
})

it('does not replace a question or show controls on a plain plugin summary', () => {
  const waits = [makePluginWait({ summary: 'Waiting for preview' })]
  const { rerender } = render(<WaitHeader run={makeRun(RUN_STATUS.waiting, { waits })} />)
  expect(screen.getByText('Waiting for preview')).not.toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<WaitHeader run={makeRun(RUN_STATUS.waiting, { waits: [...waits, makeHumanWait()] })} />)
  expect(screen.queryByText('Waiting for preview')).toBeNull()
})

it('uses the earliest watch expiry and stops only the selected secondary watch', async () => {
  const withdraw = vi.spyOn(apiClient, 'withdrawPrWatch').mockResolvedValue({ withdrawn: true, watchId: WATCH_ID, clearedPendingFinish: false })
  const earlier = standingWatchWait({
    id: '00000000-0000-4000-8000-000000005193', prNumber: 5193,
    watchId: '00000000-0000-4000-8000-000000005194', watchExpiresAt: new Date(5000).toISOString(),
    prUrl: 'https://github.com/hearsay-tools/squawk/pull/5193',
  })
  const run = makeRun(RUN_STATUS.waiting, { waits: [standingWatchWait(), earlier] })
  renderWithQuery(<WaitHeader run={run} />)
  expect(screen.getByRole('link', { name: 'PR #5193' })).not.toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /1 more/ }))
  fireEvent.click(await openActions())
  await waitFor(() => expect(withdraw).toHaveBeenCalledWith(run.id, WATCH_ID, { projectId: undefined, hostId: undefined }))
  expect(withdraw).toHaveBeenCalledTimes(1)
})

it('keeps a failed secondary action available for retry after collapse', async () => {
  vi.spyOn(apiClient, 'withdrawPrWatch').mockRejectedValue(new apiClient.ApiError(500, 'Unavailable'))
  const waits = [makeWorkerWait(), standingWatchWait()]
  renderWithQuery(<WaitHeader run={makeRun(RUN_STATUS.waiting, { waits })} />)
  const summary = screen.getByRole('button', { name: /1 more/ })
  fireEvent.click(summary)
  fireEvent.click(await openActions())
  await screen.findByRole('alert')
  fireEvent.click(summary)
  expect(screen.queryByRole('alert')).toBeNull()
  fireEvent.click(summary)
  expect(screen.getByRole('alert').textContent).toContain('Try again')
})

it.each([RUN_STATUS.running, RUN_STATUS.waiting])('offers the watch menu in details only without a header row: %s', status => {
  renderWithQuery(<RunWaitDetails run={makeRun(status, { waits: [standingWatchWait()] })} />)
  expect(Boolean(screen.queryByRole('button', { name: /Actions for PR/ }))).toBe(status === RUN_STATUS.running)
})
