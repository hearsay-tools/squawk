import { useCallback, useEffect, useSyncExternalStore } from 'react'

import type { UiAskQuestion } from '@open-mercato/cezar-api-client'
import type { PendingAttachment } from '@/components/composer/composer-attachments'

import { dropDraftsWhenAnswered } from './answered-draft-drop'
import { createRunDraftStore, pageDraftStore } from './run-draft-store'

export type AskMode = 'options' | 'reply'

const NO_ATTACHMENTS: readonly PendingAttachment[] = []

/**
 * The answer draft of one open question card (or standalone ask). Keyed by card/ask id inside
 * the run, so several open question cards each keep their own options, mode, step, and
 * `Write a reply` text/attachments across tab switches, and Session's dock card shares its draft
 * with the Question view for that same card (hearsay-tools/squawk#5232).
 */
export interface AnswerDraft {
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
  additionalComment: string
  /** Free-text reply typed in `Write a reply` mode for this question card. */
  replyText: string
  /** Attachments staged in `Write a reply` mode for this question card. */
  replyAttachments: readonly PendingAttachment[]
  /** The comment field of a single question is open. */
  commentOpen: boolean
  mode: AskMode
  stepIndex: number
  /** The questions as they were drawn at the last edit. */
  questions?: readonly UiAskQuestion[] | undefined
}

export const EMPTY_ANSWER_DRAFT: AnswerDraft = {
  selections: {},
  otherAnswers: {},
  additionalComment: '',
  replyText: '',
  replyAttachments: NO_ATTACHMENTS,
  commentOpen: false,
  mode: 'options',
  stepIndex: 0,
}

const questionKey = (question: UiAskQuestion) => question.id ?? question.question

/** Where `now[index]` was in `drawn`. A question with other words in the same place counts only when none was added or removed. */
function drawnIndex(drawn: readonly UiAskQuestion[], now: readonly UiAskQuestion[], index: number): number {
  const before = drawn.map(questionKey)
  const after = now.map(questionKey)
  if (before[index] === after[index]) return index
  const moved = before.indexOf(after[index]!)
  if (moved !== -1) return moved
  return before.length === after.length && !after.includes(before[index]!) ? index : -1
}

/**
 * The draft as it still answers `questions`: an agent can replace an open question card. An answer
 * follows its question. A chosen option stays only for a question that is the same; typed text
 * stays while its question takes text.
 */
export function draftForQuestions(draft: AnswerDraft, questions: readonly UiAskQuestion[]): AnswerDraft {
  const drawn = draft.questions
  if (!drawn || JSON.stringify(drawn) === JSON.stringify(questions)) return draft
  const keep = <T>(answers: Readonly<Record<number, T>>, kept: (now: UiAskQuestion, was: UiAskQuestion) => boolean) => {
    const next: Record<number, T> = {}
    questions.forEach((question, index) => {
      const from = drawnIndex(drawn, questions, index)
      const was = drawn[from]
      const answer = answers[from]
      if (was && answer !== undefined && kept(question, was)) next[index] = answer
    })
    return next
  }
  return {
    ...draft,
    selections: keep(draft.selections, (now, was) => JSON.stringify(was) === JSON.stringify(now)),
    otherAnswers: keep(draft.otherAnswers, (now) => !now.options || now.allowFreeText !== false),
    stepIndex: 0,
  }
}

/** A reload would lose input: a chosen option, a typed other answer, a comment, or a reply draft. */
export function answerDraftUnsent(draft: AnswerDraft): boolean {
  return (
    Object.values(draft.selections).some((labels) => labels.length > 0) ||
    Object.values(draft.otherAnswers).some((text) => text.trim() !== '') ||
    draft.additionalComment.trim() !== '' ||
    draft.replyText.trim() !== '' ||
    draft.replyAttachments.length > 0
  )
}

/**
 * The store also follows the page's run lists, so a task whose questions all closed while no view
 * of its run is mounted drops its drafts and the reload guard's holds (`dropDraftsWhenAnswered`,
 * the list form of `questionWaits`). The cache subscription lives as long as the query client.
 */
const useAnswerDraftStore = pageDraftStore((client) => {
  const store = createRunDraftStore(EMPTY_ANSWER_DRAFT, answerDraftUnsent)
  dropDraftsWhenAnswered(
    client,
    (runId) => store.dropAll(runId),
    (runId, closedIds) => {
      for (const id of closedIds) store.drop(runId, id)
    },
  )
  return store
})

/**
 * The draft of one open question card (keyed by card id, or ask id for a legacy standalone ask).
 * Several open question cards in one run keep independent drafts.
 */
export function useAnswerDraft(runId: string, askId: string | undefined) {
  const store = useAnswerDraftStore()
  const snapshot = () => (askId === undefined ? EMPTY_ANSWER_DRAFT : store.read(runId, askId))
  const draft = useSyncExternalStore(store.subscribe, snapshot, snapshot)
  const update = useCallback((next: (previous: AnswerDraft) => AnswerDraft) => {
    if (askId !== undefined) store.write(runId, askId, next)
  }, [store, runId, askId])
  const clear = useCallback(() => {
    if (askId !== undefined) store.drop(runId, askId)
  }, [store, runId, askId])
  return { draft, update, clear }
}

/**
 * Drop answer drafts for questions that are no longer open on `runId`.
 * Pass a set of currently open draft keys to prune only closed cards (leaving remaining open cards
 * intact), or a boolean (`false` drops all drafts for the run).
 */
export function useDropAnsweredDraft(runId: string, openOrPending: ReadonlySet<string> | boolean) {
  const store = useAnswerDraftStore()
  useEffect(() => {
    if (openOrPending === false) store.dropAll(runId)
    else if (openOrPending !== true) store.dropExcept(runId, openOrPending)
  }, [store, runId, openOrPending])
}

/** Drop the draft of a question that is answered or closed. */
export function useDropAnswerDraft(runId: string, askId: string, answered: boolean) {
  const store = useAnswerDraftStore()
  useEffect(() => {
    if (answered) store.drop(runId, askId)
  }, [store, runId, askId, answered])
}
