// @vitest-environment node
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeHumanWait } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import type { ApiRun, StepState } from '@open-mercato/cezar-api-client'
import { describe, expect, it } from 'vitest'

import { reviewEvidence, showsReviewGate } from './review-gate'

const OPEN_ASK = makeHumanWait()

const step = (kind: StepState['kind'], status: StepState['status']): StepState =>
  ({ id: `${kind}-${status}`, name: kind, kind, status, iterations: 1, tokensUsed: 0 }) as StepState

describe('showsReviewGate', () => {
  it.each([
    ['review with no ask', { status: RUN_STATUS.review }, false, true],
    ['review with an open human wait', { status: RUN_STATUS.review, waits: [OPEN_ASK] }, false, false],
    ['review with a pending transcript ask', { status: RUN_STATUS.review }, true, false],
    ['waiting', { status: RUN_STATUS.waiting }, false, false],
    ['done', { status: RUN_STATUS.done }, false, false],
  ] as const)('%s', (_name, run, transcriptAsk, shown) => {
    expect(showsReviewGate(run as Pick<ApiRun, 'status' | 'waits'>, transcriptAsk)).toBe(shown)
  })
})

describe('reviewEvidence', () => {
  it('gives the diff and the passed checks', () => {
    const evidence = reviewEvidence({
      diffStat: { files: 3, adds: 12, dels: 4 },
      steps: [step(STEP_KIND.agent, STEP_STATUS.done), step(STEP_KIND.check, STEP_STATUS.done), { ...step(STEP_KIND.check, STEP_STATUS.done), id: 'lint' }],
    })
    expect(evidence).toEqual({ diff: { files: 3, adds: 12, dels: 4 }, checks: { label: '2 checks passed', failed: false } })
  })

  it.each([
    [[STEP_STATUS.failed], '1 check failed'],
    [[STEP_STATUS.failed, STEP_STATUS.done, STEP_STATUS.done], '1 check failed, 2 passed'],
    [[STEP_STATUS.done], '1 check passed'],
  ])('labels check results %j as %s', (statuses, label) => {
    const steps = statuses.map((status, index) => ({ ...step(STEP_KIND.check, status), id: `c${index}` }))
    expect(reviewEvidence({ diffStat: undefined, steps }).checks?.label).toBe(label)
  })

  it('omits a part with no data: no diff, no finished check, an empty diff', () => {
    expect(reviewEvidence({ diffStat: undefined, steps: [step(STEP_KIND.agent, STEP_STATUS.done)] })).toEqual({})
    expect(reviewEvidence({ diffStat: { files: 0, adds: 0, dels: 0 }, steps: [step(STEP_KIND.check, STEP_STATUS.pending), step(STEP_KIND.check, STEP_STATUS.skipped)] })).toEqual({})
  })
})
