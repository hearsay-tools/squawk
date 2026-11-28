import { useState } from 'react'

import { workflowSlug, workflowYaml } from '@/lib/workflow-builder'
import { useUnsentDraft } from '@/lib/version-reload'

import type { Draft } from './workflows-builder-sections'

/** What the canvas started from: its YAML, and the workflow's name when one was loaded or saved.
 *  The canvas holds unsaved edits while its YAML differs (hearsay-tools/squawk#4381). */
export interface Baseline {
  yaml: string
  loadedName: string | undefined
}

function baselineOf(draft: Draft, loadedName: string | undefined): Baseline {
  return { yaml: workflowYaml(draft.name, draft.description, draft.steps), loadedName }
}

/**
 * The builder's canvas draft and the starting point it is compared with. A Load or New that would
 * replace unsaved edits waits for the discard confirmation; the reload guard hears about them too.
 */
export function useWorkflowDraft() {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [baseline, setBaseline] = useState<Baseline | null>(null)
  const [pending, setPending] = useState<{ draft: Draft; loadedName: string | undefined } | null>(null)

  const dirty = draft !== null && baseline !== null && baselineOf(draft, undefined).yaml !== baseline.yaml
  useUnsentDraft(dirty)

  /** Puts a loaded or new workflow on the canvas as its new starting point. */
  const replace = (next: Draft, loadedName: string | undefined) => {
    setDraft(next)
    setBaseline(baselineOf(next, loadedName))
  }

  return {
    draft,
    setDraft,
    dirty,
    replace,
    /** Load or New: asks first while the canvas holds unsaved edits. */
    guardedReplace: (next: Draft, loadedName: string | undefined) => {
      if (dirty) setPending({ draft: next, loadedName })
      else replace(next, loadedName)
    },
    /** The canvas as a save sends it, so edits made while the save runs stay unsaved. */
    sending: (): Baseline | null => (draft === null ? null : baselineOf(draft, draft.name.trim())),
    saved: (sent: Baseline | null | undefined) => {
      if (sent) setBaseline(sent)
    },
    /** The loaded workflow's name while the name field names another file: Save then makes a new
     *  one. A name with the same slug, such as "Ship It" for "ship-it", saves over the same file. */
    renamedFrom: (trimmedName: string): string | undefined => {
      const loaded = baseline?.loadedName
      if (loaded === undefined || trimmedName === '') return undefined
      return workflowSlug(trimmedName) === workflowSlug(loaded) ? undefined : loaded
    },
    discardOpen: pending !== null,
    keepEditing: () => setPending(null),
    discard: () => {
      if (pending) replace(pending.draft, pending.loadedName)
      setPending(null)
    },
  }
}
