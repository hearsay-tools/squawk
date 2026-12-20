import { useRef, useState } from 'react'

import { workflowSlug, workflowYaml } from '@/lib/workflow-builder'
import { useUnsentDraft } from '@/lib/version-reload'

import type { Draft } from './workflows-builder-sections'

/** What the canvas started from: its YAML, and the workflow's name when one was loaded or saved.
 *  The canvas holds unsaved edits while its YAML differs (hearsay-tools/squawk#4381). */
export interface Baseline {
  yaml: string
  loadedName: string | undefined
}

/** The canvas a save sent, and which canvas it was. */
interface SentCanvas {
  baseline: Baseline
  replacement: number
}

function baselineOf(draft: Draft, loadedName: string | undefined): Baseline {
  return { yaml: workflowYaml(draft.name, draft.description, draft.steps, draft), loadedName }
}

/**
 * The builder's canvas draft and the starting point it is compared with. A Load or New that would
 * replace unsaved edits waits for the discard confirmation; the reload guard hears about them too.
 */
export function useWorkflowDraft(extraDirty = false, onReplace?: () => void) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [baseline, setBaseline] = useState<Baseline | null>(null)
  const [pending, setPending] = useState<{ draft: Draft; loadedName: string | undefined } | null>(null)
  // Counts canvas replacements: a save that finishes after Load or New must not set the
  // replaced canvas's starting point on the new one.
  const replacements = useRef(0)

  const dirty = extraDirty || (draft !== null && baseline !== null && baselineOf(draft, undefined).yaml !== baseline.yaml)
  useUnsentDraft(dirty)

  /** Puts a loaded or new workflow on the canvas as its new starting point. */
  const replace = (next: Draft, loadedName: string | undefined) => {
    replacements.current += 1
    onReplace?.()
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
    sending: (): SentCanvas | null =>
      draft === null ? null : { baseline: baselineOf(draft, draft.name.trim()), replacement: replacements.current },
    saved: (sent: SentCanvas | null | undefined) => {
      if (sent && sent.replacement === replacements.current) setBaseline(sent.baseline)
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
