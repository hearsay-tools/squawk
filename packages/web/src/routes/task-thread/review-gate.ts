import type { ApiRun, DiffStat } from '@open-mercato/cezar-api-client'
import { asksQuestion } from '@open-mercato/cezar-api-client/contract/waits'

/**
 * Whether the task shows its review gate now (hearsay-tools/squawk#4375): the run rests at
 * `review` and no question waits for the owner. The task layout's review strip and the Session
 * decision zone both ask this, so an ask that arrives during review hides the strip on every tab
 * and the zone shows the ask instead. The run's own waits are the signal every tab can read;
 * Session adds the transcript's pending ask as `transcriptAsk`.
 */
export function showsReviewGate(run: Pick<ApiRun, 'status' | 'waits'>, transcriptAsk = false): boolean {
  return run.status === 'review' && !transcriptAsk && !asksQuestion(run)
}

export interface ReviewEvidence {
  /** The worktree's diff at turn end; absent when the run has none recorded. */
  diff?: DiffStat | undefined
  /** `2 checks passed`, `1 check failed`, `1 check failed, 2 passed`; absent with no finished check step. */
  checks?: { label: string; failed: boolean } | undefined
}

const checkCount = (count: number) => `${count} ${count === 1 ? 'check' : 'checks'}`

/** The review strip's evidence: the diff size and the workflow's finished check steps. A part with no data is absent. */
export function reviewEvidence(run: Pick<ApiRun, 'diffStat' | 'steps'>): ReviewEvidence {
  const checks = run.steps.filter((step) => step.kind === 'check')
  const passed = checks.filter((step) => step.status === 'done').length
  const failed = checks.filter((step) => step.status === 'failed').length
  const label = failed > 0
    ? `${checkCount(failed)} failed${passed > 0 ? `, ${passed} passed` : ''}`
    : passed > 0 ? `${checkCount(passed)} passed` : undefined
  return {
    ...(run.diffStat && run.diffStat.files > 0 ? { diff: run.diffStat } : {}),
    ...(label === undefined ? {} : { checks: { label, failed: failed > 0 } }),
  }
}
