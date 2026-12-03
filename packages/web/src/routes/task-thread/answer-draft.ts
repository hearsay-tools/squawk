import { useCallback, useEffect, useSyncExternalStore } from 'react'

import { dropDraftsWhenAnswered } from './answered-draft-drop'
import { createRunDraftStore, pageDraftStore, type RunDraftStore } from './run-draft-store'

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

/** Drop the run's draft, whichever question it belongs to. */
function dropRun(store: RunDraftStore<AnswerDraft>, runId: string) {
  const askId = store.key(runId)
  if (askId !== undefined) store.drop(runId, askId)
}

/**
 * The store also follows the page's run lists, so a question answered or closed while no view of
 * its run is mounted drops its draft and the reload guard's hold (`dropDraftsWhenAnswered`, the
 * list form of `questionWaits`). The cache subscription lives as long as the query client.
 */
const useAnswerDraftStore = pageDraftStore((client) => {
  const store = createRunDraftStore(EMPTY_ANSWER_DRAFT, answerDraftUnsent)
  dropDraftsWhenAnswered(client, (runId) => dropRun(store, runId))
  return store
})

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
 * authoritative state (the pinned ask, or `questionWaits`: the run's open wait on a card), not from
 * the loaded history, which may not hold the question. A later gate without a card does not keep
 * the draft.
 * This covers a reply sent from the composer and an answer given in another browser.
 */
export function useDropAnsweredDraft(runId: string, pending: boolean) {
  const store = useAnswerDraftStore()
  useEffect(() => {
    if (!pending) dropRun(store, runId)
  }, [store, runId, pending])
}

/** Drop the draft of a question that is answered or closed. */
export function useDropAnswerDraft(runId: string, askId: string, answered: boolean) {
  const store = useAnswerDraftStore()
  useEffect(() => {
    if (answered) store.drop(runId, askId)
  }, [store, runId, askId, answered])
}
