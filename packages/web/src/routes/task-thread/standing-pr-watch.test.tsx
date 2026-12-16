import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun, PrWaitEntry, RunStatus } from '@open-mercato/cezar-api-client'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { WatchingPrPill } from './standing-pr-watch'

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

describe('WatchingPrPill', () => {
  it('renders a quiet Watching PR #N pill while running with an active standing watch', () => {
    render(<WatchingPrPill run={makeRun(RUN_STATUS.running, { waits: [standingWatchWait()] })} />)
    const pill = document.querySelector('[data-slot="watching-pr-pill"]')
    expect(pill).not.toBeNull()
    expect(pill?.textContent).toContain('Watching PR #5191')
  })

  it('titles the pill with the watch facts of its last observation', () => {
    render(<WatchingPrPill run={makeRun(RUN_STATUS.running, { waits: [standingWatchWait()] })} />)
    expect(document.querySelector('[data-slot="watching-pr-pill"]')?.getAttribute('title'))
      .toBe('Watching PR #5191 · In merge queue · 4/4 checks passed · Approved · 1 answered')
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
