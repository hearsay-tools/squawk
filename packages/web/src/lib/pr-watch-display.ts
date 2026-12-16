import type { ApiRun, PrWaitEntry, RunSummary } from '@open-mercato/cezar-api-client'
import { resolveWaitingOn } from '@open-mercato/cezar-api-client/contract/waits'

/** Canonical copy for Pending Finish and active-turn standing PR watch indicators (spec §8). */
export const PENDING_FINISH_LABEL = 'Will finish on merge'

export function watchingPrLabel(prNumber: number): string {
  return `Watching PR #${prNumber}`
}

const LIVE_RUN_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'waiting'])

/** Active Standing PR Watch entry on a live run record, or undefined. */
export function activeStandingPrWatch(
  run: Pick<ApiRun, 'status' | 'waits'>,
): (PrWaitEntry & { watchId: string }) | undefined {
  if (!LIVE_RUN_STATUSES.has(run.status) || !Array.isArray(run.waits)) return undefined
  return run.waits.find(
    (wait): wait is PrWaitEntry & { watchId: string } =>
      wait?.kind === 'pr' && wait.phase === 'open' && typeof wait.watchId === 'string' && wait.watchId.length > 0,
  )
}

/** PR number of an active Standing PR Watch while a task is `running`, for quiet `Watching PR #N` pills. */
export function runningWatchingPrNumber(
  run: Pick<RunSummary, 'status' | 'waitingOn' | 'watchingPrNumber'> & Partial<Pick<ApiRun, 'waits'>>,
): number | undefined {
  if (run.status !== 'running') return undefined
  const active = activeStandingPrWatch({ status: run.status, waits: run.waits })
  if (active) return active.prNumber
  if (run.watchingPrNumber !== undefined) return run.watchingPrNumber
  const waitingOn = resolveWaitingOn(run)
  if (waitingOn?.kind === 'pr' && waitingOn.wakeOn && waitingOn.wakeOn.length > 0) {
    return waitingOn.prNumber
  }
  return undefined
}
