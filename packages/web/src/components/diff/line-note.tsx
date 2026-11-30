import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { isSubmitShortcut } from '@/lib/use-submit-shortcut'
import { cn } from '@/lib/utils'

import type { Hunk, HunkLine } from './parse-patch'
import type { DiffNoteAnchor, DiffProps } from './types'

/**
 * Diff line notes (hearsay-tools/squawk#4375): the anchors a line number or hunk header points
 * at, and the note box that opens under its row. The open boxes and their text live in
 * {@link DiffView}, keyed by anchor, not in the row: virtualization unmounts off-screen cards and
 * a refetch rebuilds the rows, and a half-written note must survive both.
 */

export interface LineNoteDraft {
  anchor: DiffNoteAnchor
  text: string
}

/** What the rows need to show line-note buttons and boxes. Absent ⇒ no notes on this diff. */
export interface LineNotes {
  drafts: ReadonlyMap<string, LineNoteDraft>
  open: (anchor: DiffNoteAnchor) => void
  change: (key: string, text: string) => void
  close: (key: string) => void
  save: (key: string) => void
  /** True once for the box the reader just opened, so only that box takes focus. */
  takeFocus: (key: string) => boolean
}

export function noteAnchorKey({ path, side, line, hunk }: DiffNoteAnchor): string {
  const span = typeof line === 'number' ? String(line) : `${line.start}-${line.end}`
  return `${hunk ? 'hunk' : 'line'}:${side}:${span}:${path}`
}

/** A line's note points at its new-side number; only a deleted line has none and takes its old one. */
export function lineNoteAnchor(path: string, line: HunkLine): DiffNoteAnchor {
  return line.kind === 'del' || line.newLine === undefined
    ? { path, side: 'old', line: line.oldLine ?? 0, hunk: false }
    : { path, side: 'new', line: line.newLine, hunk: false }
}

/** A hunk's span on the new side, or on the old side when the hunk only deletes. */
export function hunkNoteAnchor(path: string, hunk: Hunk): DiffNoteAnchor {
  const [start, count, side] = hunk.newCount === 0
    ? [hunk.oldStart, hunk.oldCount, 'old' as const]
    : [hunk.newStart, hunk.newCount, 'new' as const]
  return { path, side, line: { start, end: start + Math.max(count, 1) - 1 }, hunk: true }
}

export function noteButtonLabel(anchor: DiffNoteAnchor): string {
  if (anchor.hunk) return 'Add a note on this hunk'
  return `Add a note on ${anchor.side === 'old' ? 'old ' : ''}line ${String(anchor.line)}`
}

function editorLabel(anchor: DiffNoteAnchor): string {
  if (typeof anchor.line !== 'number') return `Note on lines ${anchor.line.start}–${anchor.line.end} of ${anchor.path}`
  return `Note on ${anchor.side === 'old' ? 'old ' : ''}line ${anchor.line} of ${anchor.path}`
}

/** The open note boxes and their actions, or `undefined` when the diff takes no notes. */
export function useLineNotes(onNote: DiffProps['onNote']): LineNotes | undefined {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, LineNoteDraft>>(() => new Map())
  const focusRequest = useRef<string | null>(null)
  if (!onNote) return undefined
  const close = (key: string) =>
    setDrafts((previous) => {
      const next = new Map(previous)
      next.delete(key)
      return next
    })
  return {
    drafts,
    open: (anchor) => {
      const key = noteAnchorKey(anchor)
      focusRequest.current = key
      setDrafts((previous) => new Map(previous).set(key, previous.get(key) ?? { anchor, text: '' }))
    },
    change: (key, text) =>
      setDrafts((previous) => {
        const draft = previous.get(key)
        return draft ? new Map(previous).set(key, { ...draft, text }) : previous
      }),
    close,
    save: (key) => {
      const draft = drafts.get(key)
      if (!draft || draft.text.trim() === '') return
      onNote(draft.anchor, draft.text)
      close(key)
    },
    takeFocus: (key) => {
      if (focusRequest.current !== key) return false
      focusRequest.current = null
      return true
    },
  }
}

/** The classes a note button adds: a full touch target on a coarse pointer, and a ring. */
export const NOTE_BUTTON_CLASS = cn(
  'cursor-pointer pointer-coarse:min-h-11 pointer-coarse:min-w-11 hover:text-foreground hover:underline',
  'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring',
)

/** The note box under a row: Save hands the note to the diff's consumer, Cancel drops it. */
export function LineNoteEditor({ noteKey, draft, notes }: { noteKey: string; draft: LineNoteDraft; notes: LineNotes }) {
  const field = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    if (notes.takeFocus(noteKey)) field.current?.focus()
  })
  const empty = draft.text.trim() === ''
  return (
    <div
      data-slot="diff-note-editor"
      // The rows can be wider than the card (no wrap): the box keeps to the visible width of the
      // file body, its query container, and stays at its left edge while the rows scroll.
      className="sticky left-0 flex w-full max-w-[100cqi] flex-col gap-2 border-y border-border bg-card px-3 py-2 font-sans"
    >
      <Textarea
        ref={field}
        data-slot="diff-note-text"
        aria-label={editorLabel(draft.anchor)}
        placeholder="What should change here?"
        rows={2}
        value={draft.text}
        onChange={(event) => notes.change(noteKey, event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            notes.close(noteKey)
            return
          }
          const submits = isSubmitShortcut({
            key: event.key,
            shiftKey: event.shiftKey,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            repeat: event.repeat,
            isComposing: event.nativeEvent.isComposing,
          })
          // Plain Enter stays a newline: a note is prose, as in the Send back box.
          if (submits && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            notes.save(noteKey)
          }
        }}
        className="min-h-11 text-base md:text-[13px]"
      />
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-slot="diff-note-cancel"
          className="max-md:h-11 no-hover:h-11"
          onClick={() => notes.close(noteKey)}
        >
          Cancel
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="diff-note-save"
          className="max-md:h-11 no-hover:h-11"
          disabled={empty}
          onClick={() => notes.save(noteKey)}
        >
          Save
        </Button>
      </div>
    </div>
  )
}
