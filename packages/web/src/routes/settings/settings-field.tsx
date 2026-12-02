import type { ReactNode } from 'react'

import { cn } from '@/lib/utils'
import { SavedCue } from './save-cue'

/** The label over one control inside a settings form: the same small medium-weight foreground
 *  type on every Settings page, so Prompt templates, Resources and Projects read like Workflows. */
export const SETTINGS_LABEL_CLASS = 'text-xs font-medium text-foreground'

/**
 * One labelled settings row — title, one-line hint, control(s).
 *
 * Extracted when step 3.5 split Resources into a global pane (parallel + memory) and a project
 * pane (worktrees): both halves are the same rhythm, and two private copies of it would be two
 * things to keep in step. Settings reads as ONE surface across the project/global boundary
 * precisely because every section renders through the same chassis.
 *
 * From `md` up the row is the Settings two-column grid (hearsay-tools/squawk#4380): title and hint
 * on the left, controls on the right. A `wide` field — a list, a table, a multi-line editor —
 * keeps its controls under the title at full width. Below `md` every field stacks.
 */
export function SettingsField({
  title,
  hint,
  saved,
  wide = false,
  reportsDirty = false,
  controlId,
  hintId,
  slot,
  children,
}: {
  title: string
  hint: string
  /** Instant-save fields pass their `useSavedCue().saved`, shown after the hint. */
  saved?: boolean | undefined
  /** Keep the controls under the title at full width instead of in the right column. */
  wide?: boolean
  /** Mark the field for the version-reload guard's typed-input scan. */
  reportsDirty?: boolean
  /** The id of the field's one control: the title becomes its `<label>`. */
  controlId?: string | undefined
  /** An id for the hint, for the control's `aria-describedby`. */
  hintId?: string | undefined
  /** The field's `data-slot`. */
  slot?: string | undefined
  children: ReactNode
}) {
  return (
    <section
      data-slot={slot}
      data-layout={wide ? 'wide' : 'grid'}
      data-reports-dirty={reportsDirty ? '' : undefined}
      className={cn(
        'settings-field flex flex-col gap-2',
        !wide && 'md:grid md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] md:items-start md:gap-x-8',
      )}
    >
      <div>
        <h2 className="text-sm font-semibold text-foreground">
          {controlId === undefined ? title : <label htmlFor={controlId}>{title}</label>}
        </h2>
        <p id={hintId} className="text-[13px] text-muted-foreground">
          {hint}
          {saved === undefined ? null : <> <SavedCue saved={saved} /></>}
        </p>
      </div>
      <div className="settings-field-control flex min-w-0 flex-col gap-2">{children}</div>
    </section>
  )
}
