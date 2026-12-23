// @vitest-environment node
import { describe, expect, it } from 'vitest'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_PHASE, makePrWait, makeTimerWait } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'

import { ciWaitReferences } from './ci-wait-references'

const run = (status: ApiRun['status'], waits: ApiRun['waits']): ApiRun => ({
  id: 'run-1', title: 'Task', task: 'Do task', workflow: 'quick-task', status, createdAt: new Date(0).toISOString(), tokensUsed: 0, archived: false, steps: [], waits,
}) as ApiRun

const OPEN = makePrWait({ prNumber: 474, prUrl: 'https://github.com/owner/repo/pull/474' })

describe('ciWaitReferences', () => {
  it('names the PR of each open CI wait of a run in flight and no other wait', () => {
    expect(ciWaitReferences(run(RUN_STATUS.waiting, [OPEN, makeTimerWait()]))).toEqual([{ kind: 'PR', number: 474, url: 'https://github.com/owner/repo/pull/474' }])
  })

  it('keeps a resolved result the failed run still owes, and drops settled and finished ones', () => {
    const resolved = makePrWait({ prNumber: 475, prUrl: 'https://github.com/owner/repo/pull/475', phase: WAIT_PHASE.resolved })
    expect(ciWaitReferences(run(RUN_STATUS.failed, [resolved])).map(reference => reference.number)).toEqual([475])
    expect(ciWaitReferences(run(RUN_STATUS.done, [OPEN, resolved]))).toEqual([])
    expect(ciWaitReferences(run(RUN_STATUS.waiting, [{ ...OPEN, phase: WAIT_PHASE.delivered }, { ...OPEN, phase: WAIT_PHASE.cancelled }]))).toEqual([])
  })

  it('reads a run with no wait list', () => {
    expect(ciWaitReferences(run(RUN_STATUS.waiting, undefined))).toEqual([])
  })
})
