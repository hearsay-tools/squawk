import { Children, Fragment, useId, type ReactNode } from 'react'

import { Switch } from '@/components/ui/switch'
import type { FeatureAvailability } from '@/lib/capabilities'
import './completion-controls.css'

export interface TaskAccessPatch {
  allowWorkers?: boolean
  allowMessaging?: boolean
}

const ROWS = [
  {
    key: 'allowWorkers',
    slot: 'workers',
    label: `Allow Squawk workers`,
    help: `Agents in this task can start Squawk workers. Each worker is a separate paid agent session. Worker limits cap resources, not spending.`,
  },
  {
    key: 'allowMessaging',
    slot: 'messaging',
    label: 'Allow task messaging',
    help: 'Agents in this task can message other tasks in this project.',
  },
] as const

/** The per-task Squawk access switches (hearsay-tools/cezarion#2784). Both default on. */
export function TaskAccessControls({
  children,
  allowWorkers,
  allowMessaging,
  onChange,
  disabled = false,
  embedded = false,
  describedBy,
  workers = 'available',
  conversations = 'available',
}: {
  children?: ReactNode
  allowWorkers: boolean
  allowMessaging: boolean
  onChange: (patch: TaskAccessPatch) => void
  disabled?: boolean
  /** Share the host's settings card while retaining an accessible group name. */
  embedded?: boolean
  /** The id of a note that applies to both switches; each switch names it after its own help. */
  describedBy?: string | undefined
  /** `capabilities.workers` reading: hidden unless `'available'` so an absent switch never flashes. */
  workers?: FeatureAvailability
  /** `capabilities.conversations` reading: hidden unless `'available'` so an absent switch never flashes. */
  conversations?: FeatureAvailability
}) {
  const id = useId()
  const visibleRows = ROWS.filter((row) => (row.key === 'allowWorkers' ? workers : conversations) === 'available')
  if (visibleRows.length === 0 && Children.toArray(children).length === 0) return null
  const values = { allowWorkers, allowMessaging }
  return (
    <fieldset data-slot="task-access-controls" data-embedded={embedded || undefined} className="grid min-w-0 gap-3">
      <legend className={embedded ? 'sr-only' : 'text-sm font-medium [margin-block-end:0.5rem]'}>Task access</legend>
      {visibleRows.map((row) => (
        <Fragment key={row.key}>
          <label htmlFor={`${id}-${row.slot}`} data-slot={`task-access-${row.slot}`}
            className="completion-control flex min-h-tap min-w-0 items-center justify-between gap-3 rounded-md text-sm">
            <span className="min-w-0 break-words">
              <span id={`${id}-${row.slot}-label`}>{row.label}</span>
              {embedded ? <span id={`${id}-${row.slot}-help`} className="completion-control-help">{row.help}</span> : null}
            </span>
            <Switch id={`${id}-${row.slot}`} className="completion-switch shrink-0" checked={values[row.key]} disabled={disabled}
              aria-labelledby={`${id}-${row.slot}-label`} aria-describedby={describedBy ? `${id}-${row.slot}-help ${describedBy}` : `${id}-${row.slot}-help`}
              onCheckedChange={(value) => onChange({ [row.key]: value })} />
          </label>
          {!embedded ? <p id={`${id}-${row.slot}-help`} className="text-xs break-words text-muted-foreground">{row.help}</p> : null}
        </Fragment>
      ))}
      {children}
    </fieldset>
  )
}
