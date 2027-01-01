import { useCallback, useSyncExternalStore } from 'react'

import { holdUnsentDraft } from '@/lib/version-reload'

/**
 * The review gate's Send back notes, kept per task while this tab lives (hearsay-tools/squawk#4381).
 * The panel unmounts when the user moves between a task's Session, Changes, Commits and Files
 * tabs, so the open box and its text live here, not in component state. Workspace decisions scope the draft key by
 * project so matching run IDs cannot share notes. While any task's
 * notes hold text, the reload guard holds a reload, mounted panel or not.
 */
export interface ReviewNotesDraft {
  open: boolean
  notes: string
}

const CLOSED: ReviewNotesDraft = { open: false, notes: '' }

const drafts = new Map<string, ReviewNotesDraft>()
const listeners = new Set<() => void>()

let releaseReloadHold: (() => void) | null = null

function emit(): void {
  const holdsNotes = [...drafts.values()].some((draft) => draft.notes.trim() !== '')
  if (holdsNotes && releaseReloadHold === null) releaseReloadHold = holdUnsentDraft()
  if (!holdsNotes && releaseReloadHold !== null) {
    releaseReloadHold()
    releaseReloadHold = null
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function reviewDraftKey(runId: string, projectId: string | null | undefined, hostId?: string) {
  if (hostId !== undefined) return JSON.stringify(['host', hostId, projectId, runId])
  return projectId ? JSON.stringify([projectId, runId]) : runId
}

export function reviewNotesDraft(runId: string): ReviewNotesDraft {
  return drafts.get(runId) ?? CLOSED
}

export function updateReviewNotesDraft(runId: string, patch: Partial<ReviewNotesDraft>): void {
  const next = { ...reviewNotesDraft(runId), ...patch }
  if (!next.open && next.notes === '') drafts.delete(runId)
  else drafts.set(runId, next)
  emit()
}

/** Folds the box and drops the notes: after Send back, Accept, Draft PR or Cancel. */
export function clearReviewNotesDraft(runId: string): void {
  if (!drafts.delete(runId)) return
  emit()
}

/** Test seam: every draft gone, as on a fresh page. */
export function resetReviewNotesDrafts(): void {
  drafts.clear()
  emit()
}

/** The task's draft and its setters; re-renders when any surface changes it. */
export function useReviewNotesDraft(runId: string) {
  const draft = useSyncExternalStore(subscribe, () => reviewNotesDraft(runId))
  const update = useCallback((patch: Partial<ReviewNotesDraft>) => updateReviewNotesDraft(runId, patch), [runId])
  const clear = useCallback(() => clearReviewNotesDraft(runId), [runId])
  return { ...draft, update, clear }
}
