import { useCallback, useSyncExternalStore } from 'react'

import { createRunDraftStore, pageDraftStore } from './run-draft-store'

const TEXT_KEY = 'text'

const useComposerDraftStore = pageDraftStore(() => createRunDraftStore<string>('', (text) => text.trim() !== ''))

/**
 * The task's composer text: one per run, kept in memory while the page lives. Session's composer
 * and the Question view's `Write a reply` field bind to it, so text typed in either is in the
 * other afterwards, also after Session unmounts. A reload loses it, as before.
 */
export function useComposerDraft(runId: string) {
  const store = useComposerDraftStore()
  const snapshot = () => store.read(runId, TEXT_KEY)
  const text = useSyncExternalStore(store.subscribe, snapshot, snapshot)
  const setText = useCallback((next: string) => store.write(runId, TEXT_KEY, () => next), [store, runId])
  /** After a send succeeds: clear the text unless it changed meanwhile. The composer does this
   *  itself only while it is mounted; Session may unmount while the send is in flight. */
  const clearSent = useCallback((sent: string) => {
    store.write(runId, TEXT_KEY, (current) => (current.trim() === sent.trim() ? '' : current))
  }, [store, runId])
  return { text, setText, clearSent }
}
