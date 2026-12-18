import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'

import { Button } from '@/components/ui/button'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { useUnsentDraft } from '@/lib/version-reload'
import { useSavedCue } from './save-cue'

/**
 * The Settings persistence contract (hearsay-tools/squawk#4380). Pickers and toggles save on
 * change and show a quiet `Saved` cue (`save-cue.tsx`). Every typed field — numbers, paths,
 * commands, prompts, config files — registers its draft here instead, and ONE sticky bar per page
 * offers "Unsaved changes — Discard / Save" for all of them.
 *
 * A field registers `{ dirty, invalid, save, discard }` through `useSettingsDraft`. Save runs every
 * dirty field's `save` in turn; a field whose write fails keeps its draft, so it stays dirty and
 * its own error note or toast says why. Discard calls every dirty field's `discard`.
 */

export interface SettingsDraft {
  /** The field holds text that differs from the saved value. */
  dirty: boolean
  /** The draft cannot be saved as it is; the field shows its own red note. */
  invalid?: boolean
  /** Write the draft. A rejection keeps the field dirty. */
  save: () => Promise<unknown>
  /** Drop the draft and show the saved value again. */
  discard: () => void
  /** The field is writing on its own, outside the bar (an "Overwrite it" after a conflict): the
   *  bar shows Saving… and turns Save and Discard off until that write ends. */
  busy?: boolean
  /** Whether the draft holds back a version reload; defaults to `dirty`. A change the page
   *  offers but the user did not type (replacing an invalid value on disk) holds nothing. */
  holdsReload?: boolean
}

interface DraftState {
  /** Typed fields registered on the page, dirty or not. */
  fields: number
  dirty: number
  invalid: number
  busy: number
}

interface DraftFlags {
  dirty: boolean
  invalid: boolean
  busy: boolean
}

const CLEAN: DraftState = { fields: 0, dirty: 0, invalid: 0, busy: 0 }

class DraftStore {
  private entries = new Map<string, DraftFlags & { draft: { current: SettingsDraft } }>()
  private listeners = new Set<() => void>()
  private snapshot: DraftState = CLEAN

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = () => this.snapshot

  set(key: string, flags: DraftFlags, draft: { current: SettingsDraft }) {
    this.entries.set(key, { ...flags, draft })
    this.publish()
  }

  delete(key: string) {
    if (this.entries.delete(key)) this.publish()
  }

  dirtyDrafts(): SettingsDraft[] {
    return [...this.entries.values()].filter((entry) => entry.dirty).map((entry) => entry.draft.current)
  }

  private publish() {
    let dirty = 0
    let invalid = 0
    let busy = 0
    for (const entry of this.entries.values()) {
      // Only a field with a draft counts: an instant save on a clean page shows no bar.
      if (!entry.dirty) continue
      dirty += 1
      if (entry.invalid) invalid += 1
      if (entry.busy) busy += 1
    }
    const fields = this.entries.size
    const { snapshot } = this
    if (fields === snapshot.fields && dirty === snapshot.dirty && invalid === snapshot.invalid && busy === snapshot.busy) return
    this.snapshot = { fields, dirty, invalid, busy }
    for (const listener of this.listeners) listener()
  }
}

/** Component controls live inside a disabled fieldset, but the shared Save button is outside it. */
export const ComponentDraftGate = createContext<{ allowed: boolean; rejected: (error: unknown) => void } | null>(null)
const DraftStoreContext = createContext<DraftStore | null>(null)

/** Register one typed field with the page's save bar, for as long as the field is mounted. */
export function useSettingsDraft(draft: SettingsDraft): void {
  const store = useContext(DraftStoreContext)
  if (!store) throw new Error('useSettingsDraft needs a SettingsDraftScope above it')
  const key = useId()
  const gate = useContext(ComponentDraftGate)
  // A save batch snapshots the values, but not permission or field lifetime.
  const active = useRef<typeof gate | undefined>(undefined)
  const latest = useRef(draft)
  useLayoutEffect(() => {
    active.current = gate
    latest.current = {
      ...draft,
      async save() {
        const current = active.current
        if (current === undefined) return
        if (current?.allowed === false) throw new Error('These settings are read only.')
        try { return await draft.save() } catch (error) { current?.rejected(error); throw error }
      },
    }
    return () => { active.current = undefined }
  })
  const dirty = draft.dirty
  const invalid = draft.invalid === true || gate?.allowed === false
  const busy = draft.busy === true
  useLayoutEffect(() => {
    store.set(key, { dirty, invalid, busy }, latest)
  }, [store, key, dirty, invalid, busy])
  useLayoutEffect(() => () => store.delete(key), [store, key])
  useUnsentDraft(draft.holdsReload ?? dirty)
}

/**
 * One Settings page's draft scope: the provider every typed field registers with, and its bar.
 *
 * The shell keys it by the active project and section, so moving to another page starts a fresh
 * scope: its drafts are dropped, as leaving any page drops them, and a save batch still running
 * for the old page stops instead of sending its later writes from the new one.
 */
export function SettingsDraftScope({ children }: { children: ReactNode }) {
  const [store] = useState(() => new DraftStore())
  return (
    <DraftStoreContext.Provider value={store}>
      <SettingsSaveStatus store={store} />
      {children}
      <SettingsSaveBar store={store} />
    </DraftStoreContext.Provider>
  )
}

function fieldCount(n: number): string {
  return n === 1 ? '1 field' : `${n} fields`
}

/**
 * The page's persistence cue above the fold (hearsay-tools/squawk#5138): a page with typed fields
 * says whether its edits are saved before anything is typed, so "save" in a hint never points at
 * a bar that is not there yet. Pages with only instant-save controls show nothing.
 *
 * The status sits in its own row, ruled off from the first control (hearsay-tools/squawk#5159). The
 * row carries no `data-slot`: the Settings panel zeroes the padding and margin of every direct
 * `[data-slot]` child, which left the status flush against the first label.
 */
function SettingsSaveStatus({ store }: { store: DraftStore }) {
  const { fields, dirty } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  if (fields === 0) return null
  return (
    <div className={SAVE_STATUS_ROW_CLASS}>
      <p data-slot="settings-save-status" data-state={dirty > 0 ? 'dirty' : 'saved'} className="text-xs text-soft-foreground data-[state=dirty]:text-foreground">
        {dirty > 0 ? 'Unsaved changes' : 'All changes saved'}
      </p>
    </div>
  )
}

/** The status row: right-aligned, a hairline under it, and the panel's own gap before the first field. */
const SAVE_STATUS_ROW_CLASS = 'flex justify-end border-b border-border/60 pbe-2.5 [.settings-panel_&]:mbe-6'

function SettingsSaveBar({ store }: { store: DraftStore }) {
  const { dirty, invalid, busy } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(0)
  const { saved: justSaved, flash: flashSaved } = useSavedCue()
  const mounted = useRef(true)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const save = async () => {
    setSaving(true)
    setFailed(0)
    // One write at a time: several fields often share one config file, and the server merges
    // each patch into what is on disk, so parallel writes could race each other.
    // Writes resolve their project from the module API scope when they start. A project switch
    // moves that scope during render, before this bar unmounts, so each write first checks that
    // the scope is still the one the click saved under.
    const scope = queryScope()
    let failures = 0
    for (const draft of store.dirtyDrafts()) {
      // The page left this scope (another project, another section): its writes stop here.
      if (!mounted.current || queryScope() !== scope) return
      try {
        await draft.save()
      } catch {
        failures += 1
      }
    }
    if (!mounted.current) return
    setSaving(false)
    if (failures > 0) setFailed(failures)
    else flashSaved()
  }
  const discard = () => {
    setFailed(0)
    for (const draft of store.dirtyDrafts()) draft.discard()
  }

  // A field's own write (busy) locks the bar the same way the bar's own batch does.
  const working = saving || busy > 0
  if (dirty === 0 && !working) {
    if (!justSaved) return null
    return (
      <div data-slot="settings-save-bar" data-state="saved" className="settings-save-bar">
        <span role="status" className="settings-save-bar-message">Saved</span>
      </div>
    )
  }
  let message = 'Unsaved changes'
  if (working) message = 'Saving…'
  else if (invalid > 0) message = `Unsaved changes — fix ${fieldCount(invalid)}`
  else if (failed > 0) message = `Unsaved changes — ${fieldCount(failed)} did not save`
  return (
    <div data-slot="settings-save-bar" data-state={working ? 'saving' : 'dirty'} className="settings-save-bar">
      <span role="status" className="settings-save-bar-message">{message}</span>
      <span className="settings-save-bar-actions">
        <Button type="button" variant="outline" size="sm" data-action="settings-discard" disabled={working} onClick={discard}>
          Discard
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          data-action="settings-save"
          disabled={working || invalid > 0}
          onClick={() => void save()}
        >
          Save
        </Button>
      </span>
    </div>
  )
}

/**
 * The hidden default button of a form whose Save lives in the page's bar. A form with several
 * typed fields and no submit button gets no implicit submission, so Enter in a field would do
 * nothing; this button keeps Enter saving the form. It takes no tab stop and no accessible name.
 */
export function ImplicitSubmit() {
  return <button type="submit" hidden tabIndex={-1} aria-hidden="true" data-slot="settings-implicit-submit" />
}
