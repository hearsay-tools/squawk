import {
  isReviewThreadSettled,
  reviewThreadFieldId,
  reviewThreadSeen,
  type PullRequestReviewThreads,
  type ReviewThreadChange,
  type ReviewThreadChoice,
  type ReviewThreadFieldName,
  type ReviewThreadProposal,
  type ReviewThreadRead,
  type ReviewThreadsCardInput,
} from '@open-mercato/cezar-api-client/contract/review-threads'
import type { CardViewProps } from './types'

type Answer = Pick<CardViewProps, 'values' | 'setValue'>

export const reviewThreadValue = (values: Answer['values'], name: ReviewThreadFieldName, threadId: string): string => {
  const value = values[reviewThreadFieldId(name, threadId)]
  return typeof value === 'string' ? value : ''
}

/** Keep drafts when switching choices. Only send the text visible for the final choice. */
export function reviewThreadSubmission({ threads }: ReviewThreadsCardInput, values: Answer['values']) {
  const submitted: Record<string, string> = {}
  for (const { threadId, retryResolution } of threads) {
    const choice = reviewThreadValue(values, 'choice', threadId)
    submitted[reviewThreadFieldId('choice', threadId)] = choice
    submitted[reviewThreadFieldId('seen', threadId)] = reviewThreadValue(values, 'seen', threadId)
    if (choice === 'return') submitted[reviewThreadFieldId('note', threadId)] = reviewThreadValue(values, 'note', threadId)
    if (choice === 'resolve') {
      const reply = reviewThreadValue(values, 'reply', threadId)
      submitted[reviewThreadFieldId('actor', threadId)] = reviewThreadValue(values, 'actor', threadId)
      submitted[reviewThreadFieldId('reply', threadId)] = retryResolution || !reply.trim() ? '' : reply
    }
  }
  return submitted
}

function resolveProblem(pull: PullRequestReviewThreads, expected: string, thread: ReviewThreadRead): string | undefined {
  if (thread.state !== 'read') return 'Read this thread before resolving it.'
  if (thread.isResolved) return 'This thread is already resolved.'
  if (pull.state !== 'open') return 'Resolve is unavailable because the pull request is not open.'
  if (pull.headSha.toLowerCase() !== expected) return 'Ask the agent for a new card to resolve at the current head.'
  if (!pull.viewerLogin?.trim()) return 'Squawk could not verify the GitHub account for Resolve.'
  if (!thread.viewerCanResolve) return `Squawk cannot resolve this thread as @${pull.viewerLogin}.`
}

function currentChoice(thread: ReviewThreadRead | undefined, choice: string, seen: string, now: string | undefined) {
  const changed = seen !== '' && seen !== now
  if (thread && isReviewThreadSettled(thread) && (changed || !seen || choice !== 'return')) return 'leave'
  return changed ? '' : choice
}

export function threadAnswer(proposal: ReviewThreadProposal, pull: PullRequestReviewThreads | undefined, expected: string, values: Answer['values']) {
  const { threadId } = proposal
  const thread = pull?.threads.find(item => item.threadId === threadId)
  const problem = pull && thread ? resolveProblem(pull, expected, thread) : undefined
  const login = pull?.viewerLogin
  const actor = reviewThreadValue(values, 'actor', threadId)
  const choice = reviewThreadValue(values, 'choice', threadId)
  const seen = reviewThreadValue(values, 'seen', threadId)
  const now = thread && reviewThreadSeen(thread)
  const cannotReply = thread?.state === 'read' && thread.viewerCanReply === false
  const hasReply = !proposal.retryResolution && Boolean(reviewThreadValue(values, 'reply', threadId).trim())
  const invalidResolve = choice === 'resolve' && (problem || !actor || actor !== login || (cannotReply && hasReply))
  const next = currentChoice(thread, invalidResolve ? '' : choice, seen, now)
  return { proposal, thread, problem, login, actor, choice, seen, now, next, cannotReply, hasReply }
}

export type ThreadAnswer = ReturnType<typeof threadAnswer>

/** Remember what the person saw. A changed thread or account needs a new choice, not a new draft. */
export function followThread({ proposal: { threadId }, choice, seen, now, next }: ThreadAnswer, setValue: Answer['setValue']): void {
  if (!now) return
  if (!seen) setValue(reviewThreadFieldId('seen', threadId), now, 'view')
  if (next !== choice) setValue(reviewThreadFieldId('choice', threadId), next, 'view')
}

/** Bind a write only on an explicit click. Never replace the authorized login on refresh. */
export function chooseForThread({ proposal: { threadId }, now, login, cannotReply }: ThreadAnswer, choice: ReviewThreadChoice, setValue: Answer['setValue']): void {
  if (now) setValue(reviewThreadFieldId('seen', threadId), now)
  if (choice === 'resolve' && cannotReply) setValue(reviewThreadFieldId('reply', threadId), '')
  setValue(reviewThreadFieldId('actor', threadId), choice === 'resolve' ? login : '')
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
