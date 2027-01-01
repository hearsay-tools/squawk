import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useHostScope } from '@/api/project-scope-context'
import { hostScopedKey } from '@/api/query-keys'
import { toast } from '@/components/ui/toaster'
import { createRunDraftStore, pageDraftStore } from '@/routes/task-thread/run-draft-store'

// A send is not a draft: successful run reads may prune the draft before its POST settles.
const useWrites = pageDraftStore(() => createRunDraftStore(false, () => false))
type Start = () => ((failure?: string, inline?: boolean) => void) | undefined
const WriteContext = createContext<{ start: Start; busy: boolean } | null>(null)

/** Remember the sender before disabling the fieldset. Never take focus from a later action. */
function useWriteFocus(key: string, busy: boolean) {
  const fieldset = useRef<HTMLFieldSetElement>(null)
  const sender = useRef<{ control: HTMLElement; key: string } | null>(null)
  useLayoutEffect(() => {
    if (busy) {
      const moved = () => { sender.current = null }
      document.addEventListener('focusin', moved)
      return () => document.removeEventListener('focusin', moved)
    }
    const previous = sender.current
    sender.current = null
    if (previous?.key !== key || document.activeElement !== document.body) return
    const { control } = previous
    const target = control.isConnected && !control.matches(':disabled')
      ? control : fieldset.current?.closest<HTMLElement>('[data-slot="decision-frame"]')
    target?.focus({ preventScroll: true })
  }, [busy, key])
  function remember() {
    const active = document.activeElement
    if (active instanceof HTMLElement && fieldset.current?.contains(active)) sender.current = { control: active, key }
  }
  return { fieldset, remember }
}

/** Only Tower provides this boundary. Closed quick actions and open forms use the same key. */
export function DecisionWrite({ identity, title, children, ownStatus }: { title: string; identity: string[]; ownStatus?: boolean; children: ReactNode }) {
  const [error, setError] = useState<{ key: string; message: string }>()
  const writes = useWrites()
  const key = JSON.stringify(hostScopedKey(useHostScope(), identity))
  const pending = () => writes.read('tower', key)
  const busy = useSyncExternalStore(writes.subscribe, pending, pending)
  const { fieldset, remember } = useWriteFocus(key, busy)
  const start = () => {
    if (pending()) return undefined
    const origin = fieldset.current
    setError(undefined)
    remember()
    writes.write('tower', key, () => true)
    return (failure?: string, inline = false) => {
      writes.drop('tower', key)
      if (!failure) return
      // A replacement may have the same task and a different wait or request.
      if (!origin?.isConnected) toast(failure.includes(`${title}: `) ? failure : `${title}: ${failure}`, { tone: 'danger' })
      else if (inline) setError({ key, message: failure })
    }
  }
  return <WriteContext.Provider value={{ start, busy }}>
    <fieldset key={key} ref={fieldset} className="min-w-0 empty:hidden" disabled={busy} aria-busy={busy}>
      {busy && !ownStatus ? <span role="status" className="text-xs text-muted-foreground">Sending…</span> : null}
      {children}
      {error?.key === key ? <p role="alert" className="mt-2 text-xs text-semantic-red">{error.message}</p> : null}
    </fieldset>
  </WriteContext.Provider>
}

export function useDecisionBusy() {
  return useContext(WriteContext)?.busy ?? false
}

const unlocked: Start = () => () => {}
export function useStartDecisionWrite() {
  return useContext(WriteContext)?.start ?? unlocked
}

/** Tower reports the mutation result once at the original write boundary. */
export function useMutationErrorToast() {
  const tower = useContext(WriteContext)
  return (error: Error) => {
    if (!tower) toast(error.message, { tone: 'danger' })
  }
}

export function useDecisionMutation() {
  const start = useContext(WriteContext)?.start
  return <T,>(mutation: { mutate: (input: T) => void; mutateAsync: (input: T) => Promise<unknown> }, input: T) => {
    if (!start) return mutation.mutate(input)
    const release = start()
    if (release) void mutation.mutateAsync(input).then(() => release(), (error: unknown) => {
      release(error instanceof Error ? error.message : String(error), true)
    })
  }
}
