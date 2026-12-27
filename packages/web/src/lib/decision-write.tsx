import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react'
import { createRunDraftStore, pageDraftStore } from '@/routes/task-thread/run-draft-store'

// A send is not a draft: successful run reads may prune the draft before its POST settles.
const useWrites = pageDraftStore(() => createRunDraftStore(false, () => false))
type Start = () => (() => void) | undefined
const WriteContext = createContext<{ start: Start; busy: boolean } | null>(null)

/** Only Tower provides this boundary. Closed quick actions and open forms use the same key. */
export function DecisionWrite({ identity, children }: { identity: string[]; children: ReactNode }) {
  const writes = useWrites()
  const key = JSON.stringify(identity)
  const pending = () => writes.read('tower', key)
  const busy = useSyncExternalStore(writes.subscribe, pending, pending)
  const start = () => {
    if (pending()) return undefined
    writes.write('tower', key, () => true)
    return () => writes.drop('tower', key)
  }
  return <WriteContext.Provider value={{ start, busy }}>
    <fieldset className="min-w-0 empty:hidden" disabled={busy} aria-busy={busy}>
      {busy ? <span role="status" className="text-xs text-muted-foreground">Sending…</span> : null}
      {children}
    </fieldset>
  </WriteContext.Provider>
}

export function useDecisionBusy() {
  return useContext(WriteContext)?.busy ?? false
}

const unlocked = () => () => {}
export function useStartDecisionWrite() {
  return useContext(WriteContext)?.start ?? unlocked
}

/** Preserve the normal mutation path outside Tower. The mutation's onError owns its refusal. */
export function useDecisionMutation() {
  const start = useContext(WriteContext)?.start
  return <T,>(mutation: { mutate: (input: T) => void; mutateAsync: (input: T) => Promise<unknown> }, input: T) => {
    if (!start) return mutation.mutate(input)
    const release = start()
    if (release) void mutation.mutateAsync(input).then(release, release)
  }
}
