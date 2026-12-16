import type { DiffNoteAnchor } from '@/components/diff'

import { reviewDraftKey, reviewNotesDraft, updateReviewNotesDraft } from './review-notes-drafts'

/**
 * Diff line notes as Send back text (hearsay-tools/squawk#4375). A note is one Markdown list
 * item that names its place: ``- `path:42` — note``, ``- `path:40-52` — note`` for a hunk, and
 * ``- `path (old 17)` — note`` for a line only the old file has. The text stays plain in the
 * Send back box, so the reviewer can edit or delete it before sending.
 */
export function formatLineNote(anchor: DiffNoteAnchor, note: string): string {
  const [first = '', ...rest] = note.trim().split('\n')
  const body = [first, ...rest.map((line) => (line.trim() === '' ? '' : `  ${line.trimEnd()}`))].join('\n')
  return `- \`${anchorLabel(anchor)}\` — ${body}`
}

function anchorLabel({ path, side, line }: DiffNoteAnchor): string {
  const span = typeof line === 'number' || line.start === line.end
    ? String(typeof line === 'number' ? line : line.start)
    : `${line.start}-${line.end}`
  return side === 'old' ? `${path} (old ${span})` : `${path}:${span}`
}

/** Adds the note to the task's Send back draft, on a line of its own, and opens the box. */
export function addLineNote(runId: string, anchor: DiffNoteAnchor, note: string, projectId?: string | null): void {
  const key = reviewDraftKey(runId, projectId)
  const existing = reviewNotesDraft(key).notes
  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
  updateReviewNotesDraft(key, { open: true, notes: `${existing}${separator}${formatLineNote(anchor, note)}` })
}
