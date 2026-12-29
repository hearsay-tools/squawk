import { useSyncExternalStore } from 'react'

export type BrowserChoice = 'open' | 'closed' | null

/** Call once per key, outside React. All mounts in this tab share a failed write too. */
export function browserDisclosure(storageKey: string) {
  const listeners = new Set<() => void>()
  /** The newest choice of this page while the browser refuses to store it. The stored value is older. */
  let unsaved: BrowserChoice = null

  function readChoice(): BrowserChoice {
    if (unsaved) return unsaved
    try {
      const stored = localStorage.getItem(storageKey)
      return stored === 'open' || stored === 'closed' ? stored : null
    } catch {
      return null
    }
  }

  function saveChoice(choice: NonNullable<BrowserChoice>): void {
    unsaved = null
    try {
      localStorage.setItem(storageKey, choice)
    } catch {
      unsaved = choice
    }
    for (const listener of listeners) listener()
  }

  // Another tab made a newer choice, or cleared the storage (no key). It counts on every page, also
  // where the control is hidden.
  if (typeof window !== 'undefined') window.addEventListener('storage', ({ key }) => {
    if (key !== null && key !== storageKey) return
    unsaved = null
    for (const listener of listeners) listener()
  })

  function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  function useChoice() {
    return useSyncExternalStore(subscribe, readChoice)
  }
  return { useChoice, saveChoice }
}
