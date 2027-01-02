import { ATTENTION_RANK, deriveAttention } from '@open-mercato/cezar-api-client/contract/attention'
import { hasAttentionCard } from '@open-mercato/cezar-api-client/contract/cards'
import type { RunSummary } from '@open-mercato/cezar-api-client'

/**
 * The one canonical attention function (spec, "Design system" → status grammar).
 *
 * It lives in the contract (`packages/contract/src/attention.ts`) since #553/#609, so the
 * `hsq task` CLI derives "this run wants you" from the same function the cockpit renders with —
 * `wait --for attention`, and the `attention`/`attentionLabel` columns of `status`/`list`, can
 * never disagree with the quick-list dot, the table's dot, the thread header or the browser
 * notification. This module re-exports it unchanged for the cockpit's importers and keeps the
 * one helper that is web-only.
 */
export {
  ATTENTION_RANK,
  ATTENTION_RUNGS,
  deriveAttention,
  type Attention,
  type AttentionBucket,
  type AttentionInput,
  type AttentionRung,
  type AttentionShape,
  type AttentionTone,
  attentionOfRung,
  needsYou,
  rungNeedsYou,
  workerWaitLabel,
  workersWaitingLabel,
} from '@open-mercato/cezar-api-client/contract/attention'

/**
 * True when a run is asking for a human: a permission prompt, an error, or a waiting/review gate.
 * This is the predicate Phase R6's notifications gate on — the spec fires them "on
 * `waiting`/`review`/failed via the attention function", which is exactly the top three rungs.
 *
 * It is deliberately *not* the sidebar's "Needs you" rule (`needsYou`), which is narrower
 * (permission, waiting and review only): a failed run is worth a notification, but in the list it belongs under Finished with its
 * outcome rather than in the pile of things you can act on. See `lib/task-groups.ts`.
 */
export function wantsAttention(run: RunSummary): boolean {
  if (ATTENTION_RANK[deriveAttention(run).bucket] <= ATTENTION_RANK.waiting) return true
  return !run.archived && run.delegation?.role !== 'worker' && hasAttentionCard(run)
}
