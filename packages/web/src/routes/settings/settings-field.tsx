import { Children, type ReactNode } from 'react'

import { DisclosureSummary } from '@/components/ui/disclosure'
import { cn } from '@/lib/utils'
import { SavedCue } from './save-cue'

/** The label over one control inside a settings form: the same small medium-weight foreground
 *  type on every Settings page, so Prompt templates, Resources and Projects read like Workflows. */
export const SETTINGS_LABEL_CLASS = 'text-xs font-medium text-foreground'

/** The Settings two-column grid from `md` up: an 18rem title column, then the controls. Every
 *  labelled row on every Settings page uses it, so their control columns start at one x. */
export const SETTINGS_GRID_CLASS =
  'md:grid md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] md:items-start md:gap-x-8'

/** A row with a switch: the Settings grid plus an end column, so every switch sits at the row's
 *  right edge while the row's other controls keep the shared control column. Below `md` the switch
 *  stays beside the title and the other controls go under both. */
export const SETTINGS_TOGGLE_GRID_CLASS =
  'grid grid-cols-[minmax(0,1fr)_auto] items-start md:grid-cols-[minmax(0,18rem)_minmax(0,1fr)_auto] md:gap-x-8'
export const SETTINGS_TOGGLE_HEAD_CLASS = 'col-start-1 row-start-1'
export const SETTINGS_TOGGLE_CELL_CLASS = 'col-start-2 row-start-1 flex justify-end md:col-start-3'
export const SETTINGS_TOGGLE_BODY_CLASS = 'col-span-2 md:col-span-1 md:col-start-2 md:row-start-1'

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
 * keeps its controls under the title at full width. Below `md` every field stacks. A `toggle`
 * (a switch) goes to the row's right edge; `children` then holds only what the switch governs.
 * The hint is one sentence; anything longer goes in `more`, folded under `Learn more`.
 */
export function SettingsField({
  title,
  hint,
  more,
  saved,
  wide = false,
  reportsDirty = false,
  controlId,
  hintId,
  slot,
  action,
  toggle,
  children,
}: {
  title: string
  hint: string
  /** Secondary guidance, folded under a `Learn more` disclosure after the one-line hint, so the
   *  row's controls stay high on the page (hearsay-tools/squawk#5138). */
  more?: ReactNode
  /** Instant-save fields pass their `useSavedCue().saved`, shown after the hint. */
  saved?: boolean | undefined
  /** Keep the controls under the title at full width instead of in the right column. */
  wide?: boolean
  /** The caller reports this field's unsaved input itself (`useSettingsDraft` or `useUnsentDraft`), so the typed-input scan skips it. */
  reportsDirty?: boolean
  /** The id of the field's one control: the title becomes its `<label>`. */
  controlId?: string | undefined
  /** An id for the hint, for the control's `aria-describedby`. */
  hintId?: string | undefined
  /** The field's `data-slot`. */
  slot?: string | undefined
  /** A section action (a `wide` list's Add button) at the end of the title row. */
  action?: ReactNode
  /** The row's switch, at the row's right edge. */
  toggle?: ReactNode
  children?: ReactNode
}) {
  const heading = (
    <div className={cn(action !== undefined && 'min-w-0 flex-1', toggle !== undefined && SETTINGS_TOGGLE_HEAD_CLASS)}>
      <h2 className="text-sm font-semibold text-foreground">
        {controlId === undefined ? title : <label htmlFor={controlId}>{title}</label>}
      </h2>
      <p id={hintId} className="text-[13px] text-muted-foreground">
        {hint}
        {saved === undefined ? null : <> <SavedCue saved={saved} /></>}
      </p>
      {more === undefined ? null : <LearnMore>{more}</LearnMore>}
    </div>
  )
  return (
    <section
      data-slot={slot}
      data-layout={wide ? 'wide' : 'grid'}
      data-reports-dirty={reportsDirty ? '' : undefined}
      className={cn(
        'settings-field flex flex-col gap-2',
        toggle !== undefined ? SETTINGS_TOGGLE_GRID_CLASS : !wide && SETTINGS_GRID_CLASS,
      )}
    >
      {action === undefined ? (
        heading
      ) : (
        <div data-slot="settings-field-head" className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          {heading}
          {action}
        </div>
      )}
      {toggle === undefined ? null : <div data-slot="settings-field-toggle" className={SETTINGS_TOGGLE_CELL_CLASS}>{toggle}</div>}
      {Children.toArray(children).length === 0 ? null : (
        <div className={cn('settings-field-control flex min-w-0 flex-col gap-2', toggle !== undefined && SETTINGS_TOGGLE_BODY_CLASS)}>{children}</div>
      )}
    </section>
  )
}

/** Secondary guidance under a one-line hint: folded by default, so a page leads with its controls. */
export function LearnMore({ children }: { children: ReactNode }) {
  return (
    <details data-slot="settings-learn-more" className="mbs-1 text-[13px] text-muted-foreground">
      <DisclosureSummary className="inline-flex text-xs font-medium hover:text-foreground">Learn more</DisclosureSummary>
      <div className="mbs-1 ps-5.5">{children}</div>
    </details>
  )
}
