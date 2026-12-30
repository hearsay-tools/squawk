import * as React from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { createRunDraftStore, pageDraftStore } from '@/routes/task-thread/run-draft-store'

/** An action that the server refused because the task was past the result on the screen. */
interface RefusedNote {
  id: number
  /** The result that the text was written for: host, project, task and finish. */
  identity: readonly (string | undefined)[]
  /** The host, the project and the code of the task: two projects can have a task of one title. */
  place: string
  /** The refusal. It names the task. */
  reason: string
  /** What the user typed, as it was. */
  text: string
  takesFocus: boolean
}

const hasText = (text: string) => text.trim() !== ''
const NONE: readonly RefusedNote[] = []
const useStore = pageDraftStore(() => createRunDraftStore(NONE, notes => notes.some(note => hasText(note.text))))
let lastId = 0

/** Where the task is: the host when it is not this one, the project and the code of the task. */
export const placeOf = (parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(' · ')

/**
 * Keeps a refusal and its text until the user dismisses it. The refusal reads the task again, and
 * that read takes the form away: its row leaves, is stale, or belongs to a newer result. `form` is
 * the form of the action. The notice takes the focus from it, never from another place.
 */
export function useRefuseNote() {
  const store = useStore()
  return (note: Omit<RefusedNote, 'id' | 'takesFocus'>, form: Element | null) => {
    const active = document.activeElement
    const takesFocus = form?.isConnected === true && (active === document.body || form.contains(active))
    const next = { ...note, id: ++lastId, takesFocus }
    // A second press on the same old form says the same thing about the same text.
    const same = (old: RefusedNote) => old.text === next.text && JSON.stringify(old.identity) === JSON.stringify(next.identity)
    store.write('page', 'refused', notes => [...notes.filter(old => !same(old)), next])
  }
}

function RefusedNoteCard({ note: { place, reason, text }, takesFocus, onDismiss }: { note: RefusedNote; takesFocus: boolean; onDismiss: () => void }) {
  const root = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (takesFocus) root.current?.focus({ preventScroll: true })
  }, [takesFocus])
  return <div ref={root} tabIndex={-1} data-slot="refused-note"
    className="flex min-w-0 flex-col items-start gap-2 rounded-xl border border-border p-3 text-sm focus-visible:outline-2 focus-visible:outline-ring">
    <p role="alert" className="wrap-anywhere text-semantic-red">{reason}</p>
    <p data-slot="refused-note-place" className="text-xs wrap-anywhere text-muted-foreground">{place}</p>
    {hasText(text) ? <>
      <p>Your note was not sent. It stays here until you dismiss it.</p>
      <Textarea aria-label="Unsent note" readOnly rows={2} value={text} className="bg-background text-base md:text-[13px]" />
    </> : null}
    <Button size="sm" variant="outline" onClick={onDismiss}>Dismiss</Button>
  </div>
}

/** The refusals that the user has not dismissed, for the top of Tower and Hangar. */
export function RefusedNotes() {
  const store = useStore()
  const read = () => store.read('page', 'refused')
  const notes = React.useSyncExternalStore(store.subscribe, read, read)
  // A notice from before this page opened does not move the focus.
  const [before] = React.useState(lastId)
  return notes.map(note => <RefusedNoteCard key={note.id} note={note} takesFocus={note.takesFocus && note.id > before}
    onDismiss={() => store.write('page', 'refused', current => current.filter(({ id }) => id !== note.id))} />)
}
