import * as React from 'react'
import { useHostScope } from '@/api/project-scope-context'
import { hostScopedKey } from '@/api/query-keys'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import type { useDecisionDraft } from '@/lib/decision-drafts'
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
}

const hasText = (text: string) => text.trim() !== ''
const NONE: readonly RefusedNote[] = []
const useStore = pageDraftStore(() => createRunDraftStore(NONE, notes => notes.some(note => hasText(note.text))))
let lastId = 0

/** Where the task is: the host when it is not this one, the project and the code of the task. */
export const placeOf = (parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(' · ')

interface Refusal {
  identity: RefusedNote['identity']
  place: string
  /** The draft that the form shows. */
  store: ReturnType<typeof useDecisionDraft>
  /** The form that replaces this one says the reason itself, so only text needs a notice. */
  onlyText?: boolean
}

/**
 * One owner for the text of a refused action. The text is in one place, and it ends with that place.
 * While the form is on the screen, its draft has the text and the user can change it. When the form
 * goes away, the text moves to the notice as it was last, and Dismiss ends it. `end` is for a form
 * that shows the refusal and lets the user go on. No read has to close the draft for either.
 *
 * `start` is a new press. It takes over from an earlier refusal, so an accepted press leaves nothing
 * to move. When it fails for another reason (`refused` without a reason), the earlier one stands.
 */
export function useRefusal({ identity: own, place, store: { draft, hold, release }, onlyText = false }: Refusal) {
  const notices = useStore()
  const identity = hostScopedKey(useHostScope(), own)
  const stands = React.useRef(false)
  const pending = React.useRef<string>(undefined)
  const earlier = React.useRef<string>(undefined)
  // A read that closes the decision must not empty the form before the notice has the text.
  React.useLayoutEffect(hold, [hold])
  const keep = (reason: string) => {
    const { text } = draft
    if (onlyText && !hasText(text)) return
    const next = { identity, place, reason, text, id: ++lastId }
    const same = (old: RefusedNote) => old.text === text && JSON.stringify(old.identity) === JSON.stringify(identity)
    notices.write('page', 'refused', notes => [...notes.filter(old => !same(old)), next])
    release(draft)
  }
  const leave = React.useEffectEvent(() => {
    if (pending.current !== undefined) keep(pending.current)
  })
  React.useLayoutEffect(() => {
    stands.current = true
    return () => {
      stands.current = false
      leave()
    }
  }, [])
  return {
    /** Also holds the draft until the answer. The caller lets go. */
    start: () => {
      earlier.current = pending.current
      pending.current = undefined
      return hold()
    },
    refused: (reason = earlier.current) => {
      earlier.current = undefined
      if (stands.current) pending.current = reason
      else if (reason !== undefined) keep(reason)
    },
    end: () => {
      if (pending.current === undefined) return
      pending.current = undefined
      release(draft)
    },
  }
}

/** `fresh`: the notice came while this page was open. It takes the focus that its form left behind,
 *  never from another place. */
function RefusedNoteCard({ note: { place, reason, text }, fresh, onDismiss }: { note: RefusedNote; fresh: boolean; onDismiss: () => void }) {
  const root = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (fresh && document.activeElement === document.body) root.current?.focus({ preventScroll: true })
  }, [fresh])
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
  const [before] = React.useState(lastId)
  return notes.map(note => <RefusedNoteCard key={note.id} note={note} fresh={note.id > before}
    onDismiss={() => store.write('page', 'refused', current => current.filter(({ id }) => id !== note.id))} />)
}
