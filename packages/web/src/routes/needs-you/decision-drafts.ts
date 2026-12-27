import type { QueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { EnginePick } from '@/components/engine-pills'
import type { CardFieldEdit } from '@/lib/supervisor-cards'
import { createRunDraftStore, pageDraftStore } from '@/routes/task-thread/run-draft-store'

export interface DecisionDraft {
  edits: Readonly<Record<string, CardFieldEdit>>
  enginePicks: Readonly<Record<string, EnginePick>>
  replyText: string
  retryNote: string
}

export const EMPTY_DECISION_DRAFT: DecisionDraft = {
  edits: {},
  enginePicks: {},
  replyText: '',
  retryNote: '',
}

export function decisionDraftKey(projectId: string | undefined, runId: string, decisionId: string, version: string | undefined) {
  return JSON.stringify([projectId ?? '', runId, decisionId, version ?? ''])
}

function hasUnsent(draft: DecisionDraft) {
  return Object.keys(draft.edits).length > 0 || Object.keys(draft.enginePicks).length > 0 || draft.replyText.trim() !== '' || draft.retryNote.trim() !== ''
}

export const useDecisionDraftStore = pageDraftStore((_client: QueryClient) =>
  createRunDraftStore<DecisionDraft>(EMPTY_DECISION_DRAFT, hasUnsent),
)

export function useDecisionDraft(projectId: string | undefined, runId: string, decisionId: string, version: string | undefined) {
  const store = useDecisionDraftStore()
  const key = decisionDraftKey(projectId, runId, decisionId, version)
  const draft = useSyncExternalStore(
    store.subscribe,
    () => store.read(runId, key),
    () => store.read(runId, key),
  )
  const update = useCallback((change: (previous: DecisionDraft) => DecisionDraft) => {
    store.write(runId, key, change)
  }, [key, runId, store])
  const clear = useCallback(() => store.drop(runId, key), [key, runId, store])
  return { draft, update, clear }
}

export function usePruneDecisionDrafts(runId: string, keep: ReadonlySet<string>) {
  const store = useDecisionDraftStore()
  useEffect(() => {
    store.dropExcept(runId, keep)
  }, [keep, runId, store])
}

