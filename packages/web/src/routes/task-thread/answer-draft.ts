import { useCallback, useEffect, useSyncExternalStore } from 'react'

import type { QueryClient } from '@tanstack/react-query'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import type { UiAskQuestion } from '@open-mercato/cezar-api-client'
import type { PendingAttachment } from '@/components/composer/composer-attachments'

import { useProjectScope } from '@/api/project-scope-context'
import { observeDecisionRuns } from '@/lib/decision-drafts'
import { freshDecisionRun } from '@/lib/fresh-decision-run'
import { dropDraftsWhenAnswered, rowQuestionWaits } from './answered-draft-drop'
import { createRunDraftStore, pageDraftStore, type RunDraftStore } from './run-draft-store'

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

/**
 * Where each question of `now` was in `drawn`, or -1. Each old question counts once, so one answer
 * never lands under two questions: first by an id that is unique in both lists, then by the
 * question's text, then by its place when only its words changed.
 */
function drawnIndexes(drawn: readonly UiAskQuestion[], now: readonly UiAskQuestion[]): number[] {
  const from = now.map(() => -1)
  const match = (same: (was: UiAskQuestion, question: UiAskQuestion, at: number, index: number) => boolean) =>
    now.forEach((question, index) => {
      if (from[index] === -1) from[index] = drawn.findIndex((was, at) => !from.includes(at) && same(was, question, at, index))
    })
  const uniqueId = (questions: readonly UiAskQuestion[], id: string) => questions.filter((question) => question.id === id).length === 1
  match((was, question) => was.id !== undefined && was.id === question.id && uniqueId(drawn, was.id) && uniqueId(now, was.id))
  match((was, question) => was.question === question.question)
  if (drawn.length === now.length) match((was, question, at, index) => at === index && was.id === question.id)
  return from
}

/**
 * The draft as it still answers `questions`: an agent can replace an open question card. An answer
 * follows its question. A chosen option stays only for a question that is the same; typed text
 * stays while its question takes text.
 */
export function draftForQuestions(draft: AnswerDraft, questions: readonly UiAskQuestion[]): AnswerDraft {
  const drawn = draft.questions
  if (!drawn || JSON.stringify(drawn) === JSON.stringify(questions)) return draft
  const from = drawnIndexes(drawn, questions)
  const keep = <T>(answers: Readonly<Record<number, T>>, kept: (now: UiAskQuestion, was: UiAskQuestion) => boolean) => {
    const next: Record<number, T> = {}
    questions.forEach((question, index) => {
      const at = from[index]!
      const was = drawn[at]
      const answer = answers[at]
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

/** The slot of the drafts for tasks of other hosts. A run id holds no such character. */
const OTHER_HOSTS = '@hosts'

/**
 * Where a draft is: under its task, as always, or for a task of another host under one shared slot.
 * Two hosts can have the same task and question ids, so that key names the host and the project.
 */
function useDraftPlace<Id extends string | undefined>(runId: string, askId: Id): readonly [string, Id | string] {
  const { hostId, projectId } = useProjectScope()
  return hostId === undefined || askId === undefined
    ? [runId, askId]
    : [OTHER_HOSTS, JSON.stringify([hostId, projectId, runId, askId])]
}

/**
 * Drops the draft of a question of another host that was answered elsewhere. The index can be older
 * than the draft, so it is only the reason to ask that host, and a draft that changed since stays.
 */
function dropAnsweredElsewhere(client: QueryClient, store: RunDraftStore<AnswerDraft>) {
  const asking = new Set<string>()
  observeDecisionRuns(client, lookup => {
    for (const key of store.keys(OTHER_HOSTS)) {
      const [hostId, projectId, runId, askId] = JSON.parse(key) as [string, string, string, string]
      const run = lookup(projectId, runId, hostId)
      if (asking.has(key) || run === undefined || (run && rowQuestionWaits(run, askId))) continue
      asking.add(key)
      const draft = store.read(OTHER_HOSTS, key)
      void freshDecisionRun({ projectId, runId, hostId }).then(task => {
        asking.delete(key)
        const open = task === undefined || (task && rowQuestionWaits(toRunSummary(task), askId))
        if (!open && store.read(OTHER_HOSTS, key) === draft) store.drop(OTHER_HOSTS, key)
      })
    }
  })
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
  dropAnsweredElsewhere(client, store)
  return store
})

/**
 * The draft of one open question card (keyed by card id, or ask id for a legacy standalone ask).
 * Several open question cards in one run keep independent drafts.
 */
export function useAnswerDraft(runId: string, askId: string | undefined) {
  const store = useAnswerDraftStore()
  const [owner, key] = useDraftPlace(runId, askId)
  const snapshot = () => (key === undefined ? EMPTY_ANSWER_DRAFT : store.read(owner, key))
  const draft = useSyncExternalStore(store.subscribe, snapshot, snapshot)
  const update = useCallback((next: (previous: AnswerDraft) => AnswerDraft) => {
    if (key !== undefined) store.write(owner, key, next)
  }, [store, owner, key])
  const clear = useCallback(() => {
    if (key !== undefined) store.drop(owner, key)
  }, [store, owner, key])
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
  const [owner, key] = useDraftPlace(runId, askId)
  useEffect(() => {
    if (answered) store.drop(owner, key)
  }, [store, owner, key, answered])
}
