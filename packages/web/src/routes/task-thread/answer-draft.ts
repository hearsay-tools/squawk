import type { ApiRun } from '@open-mercato/cezar-api-client'
import { useCallback, useEffect, useSyncExternalStore } from 'react'

import { createRunDraftStore, pageDraftStore } from './run-draft-store'

export type AskMode = 'options' | 'reply'

/**
 * The answer draft of one pending question. It belongs to the question id, not to the card that
 * shows it: Session's pinned card and the Question view read one draft. The reply text is not
 * here; it stays the task's composer draft (`useComposerDraft`).
 */
export interface AnswerDraft {
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
  additionalComment: string
  /** The comment field of a single question is open. */
  commentOpen: boolean
  mode: AskMode
  stepIndex: number
}

export const EMPTY_ANSWER_DRAFT: AnswerDraft = {
  selections: {},
  otherAnswers: {},
  additionalComment: '',
  commentOpen: false,
  mode: 'options',
  stepIndex: 0,
}

/** A reload would lose input: a chosen option, a typed other answer or a comment. */
export function answerDraftUnsent(draft: AnswerDraft): boolean {
  return (
    Object.values(draft.selections).some((labels) => labels.length > 0) ||
    Object.values(draft.otherAnswers).some((text) => text.trim() !== '') ||
    draft.additionalComment.trim() !== ''
  )
}

const useAnswerDraftStore = pageDraftStore(() => createRunDraftStore(EMPTY_ANSWER_DRAFT, answerDraftUnsent))

/**
 * The draft of one pending question. A run waits on one question at a time, so a card for a
 * new question drops the draft of the question before it.
 */
export function useAnswerDraft(runId: string, askId: string | undefined) {
  const store = useAnswerDraftStore()
  const snapshot = () => (askId === undefined ? EMPTY_ANSWER_DRAFT : store.read(runId, askId))
  const draft = useSyncExternalStore(store.subscribe, snapshot, snapshot)
  useEffect(() => {
    if (askId !== undefined) store.dropOther(runId, askId)
  }, [store, runId, askId])
  const update = useCallback((next: (previous: AnswerDraft) => AnswerDraft) => {
    if (askId !== undefined) store.write(runId, askId, next)
  }, [store, runId, askId])
  const clear = useCallback(() => {
    if (askId !== undefined) store.drop(runId, askId)
  }, [store, runId, askId])
  return { draft, update, clear }
}

/**
 * Drop the run's draft once the run has no pending question card. `pending` must come from the
 * authoritative state (the pinned ask, or the run's open wait on a card), not from the loaded
 * history, which may not hold the question. A later gate without a card does not keep the draft.
 * This covers a reply sent from the composer and an answer given in another browser.
 */
export function useDropAnsweredDraft(runId: string, pending: boolean) {
  const store = useAnswerDraftStore()
  useEffect(() => {
    const askId = store.key(runId)
    if (!pending && askId !== undefined) store.drop(runId, askId)
  }, [store, runId, pending])
}

/** The run waits on an answer card: an open human wait with questions. A gate without a card,
 *  such as a plain "your turn", does not count. */
export function waitsOnQuestionCard(run: Pick<ApiRun, 'waits'>): boolean {
  return run.waits?.some((wait) => wait.kind === 'human' && wait.phase === 'open' && (wait.questions?.length ?? 0) > 0) ?? false
}

/** Drop the draft of a question that is answered or closed. */
export function useDropAnswerDraft(runId: string, askId: string, answered: boolean) {
  const store = useAnswerDraftStore()
  useEffect(() => {
    if (answered) store.drop(runId, askId)
  }, [store, runId, askId, answered])
}
