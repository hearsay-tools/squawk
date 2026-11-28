import { useCallback, useSyncExternalStore } from 'react'

/**
 * The review gate's Send back notes, kept per task while this tab lives (hearsay-tools/squawk#4381).
 * The panel unmounts when the user moves between a task's Session, Changes, Commits and Files
 * tabs, so the open box and its text live here, not in component state. Every surface that shows
 * the same task's review (the thread, the activity drawer) shares one draft.
 */
export interface ReviewNotesDraft {
  open: boolean
  notes: string
}

const CLOSED: ReviewNotesDraft = { open: false, notes: '' }

const drafts = new Map<string, ReviewNotesDraft>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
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
