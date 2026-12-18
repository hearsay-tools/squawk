import type { RunSummary } from '@open-mercato/cezar-api-client'
import { hasBlockingOpenCard } from '@open-mercato/cezar-api-client/contract/cards'
import { isLiveStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { deriveAttention, rungNeedsYou } from './attention'
import { isOwnedWorker } from './task-groups'

/**
 * Pure filtering and run-joining rules for the Working pages (`/p/:projectId/working` and
 * `/working`).
 *
 * A run belongs on Working when it is an unarchived root task in a live status (`running`,
 * `queued`, `waiting`) and does not require a blocking human decision (`needs-you`,
 * `needs-permission`, `review`, `failed`, or an open blocking card). A live task with only
 * non-blocking cards stays on Working (with its actions badge), matching `hiddenFromActivity`.
 */
export function isWorkingRun(run: RunSummary): boolean {
  if (run.archived || isOwnedWorker(run)) return false
  if (!isLiveStatus(run.status)) return false
  if (hasBlockingOpenCard(run)) return false
  const { rung } = deriveAttention(run)
  return !rungNeedsYou(rung) && rung !== 'needs-review' && rung !== 'failed'
}
