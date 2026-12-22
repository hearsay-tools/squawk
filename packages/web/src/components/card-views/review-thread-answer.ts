import {
  isReviewThreadSettled,
  reviewThreadFieldId,
  reviewThreadSeen,
  type ReviewThreadChange,
  type ReviewThreadProposal,
  type ReviewThreadRead,
} from '@open-mercato/cezar-api-client/contract/review-threads'
import type { CardViewProps } from './types'

type Answer = Pick<CardViewProps, 'values' | 'setValue'>

export const reviewThreadValue = (values: Answer['values'], name: 'choice' | 'note' | 'seen', threadId: string): string => {
  const value = values[reviewThreadFieldId(name, threadId)]
  return typeof value === 'string' ? value : ''
}

/**
 * Keep one answer on the thread that is on the screen. The first read sets what the person sees. A
 * later one that differs takes the choice back and keeps the note; `seen` stays on the old thread
 * until the person chooses again. A settled thread needs nobody's choice, so it gets `leave`.
 */
export function followThread(thread: ReviewThreadRead, { values, setValue }: Answer): void {
  const now = reviewThreadSeen(thread)
  if (!now) return
  const { threadId } = thread
  const seen = reviewThreadValue(values, 'seen', threadId)
  const choice = reviewThreadValue(values, 'choice', threadId)
  const settled = isReviewThreadSettled(thread)
  const changed = seen !== '' && seen !== now
  let next = choice
  if (settled && (changed || !seen || choice !== 'return')) next = 'leave'
  else if (changed) next = ''
  if (!seen) setValue(reviewThreadFieldId('seen', threadId), now, 'view')
  if (next !== choice) setValue(reviewThreadFieldId('choice', threadId), next, 'view')
}

/** A choice is about the thread as it is on the screen now. */
export function chooseForThread({ threadId }: ReviewThreadProposal, thread: ReviewThreadRead | undefined, choice: string, { setValue }: Pick<Answer, 'setValue'>): void {
  const now = thread && reviewThreadSeen(thread)
  if (now) setValue(reviewThreadFieldId('seen', threadId), now)
  setValue(reviewThreadFieldId('choice', threadId), choice)
}

/** What the person reads after "This thread" or "thread 2". */
export const REVIEW_THREAD_CHANGE_TEXT: Record<ReviewThreadChange, string> = {
  new_comment: 'got a new comment',
  edited: 'got an edited comment',
  comment_deleted: 'lost a comment',
  resolved: 'was resolved',
  reopened: 'was opened again',
  deleted: 'was deleted',
}
