import { ChevronDownIcon, TerminalIcon } from '@/components/design-icons'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

import { useState, type ComponentProps } from 'react'
import { RunnerIcon } from '@/components/runner-icon'
import { DefaultAgentPicker, type AgentPickerRow } from '@/components/default-agent-picker'

/** A row's label with the runner part in its display name from `GET /api/v1/runners`
 *  ("Claude Code", never "claude"), keeping any " · <account>" suffix. */
function canonicalRow(row: AgentPickerRow): AgentPickerRow {
  const suffix = row.label.startsWith(row.runner.pickerLabel) ? row.label.slice(row.runner.pickerLabel.length) : ''
  return { ...row, label: `${row.runner.displayName}${suffix}` }
}

/** Settings presents the shared authenticated account choices as a dropdown: a select-shaped
 * trigger with the caret at its right edge, like `Default model` beside it and the New Task
 * runner pill (hearsay-tools/squawk#5109). Selection still goes through the shared picker,
 * including its per-account write guards. */
export function SettingsAgentPicker(props: ComponentProps<typeof DefaultAgentPicker>) {
  const [open, setOpen] = useState(false)
  const rows = props.rows.map(canonicalRow)
  const selected = rows.find((row) => row.runner.id === props.runner && row.account === props.accountFor(row.runner.id))
  const fallback = rows.find((row) => row.runner.id === props.runner)?.runner
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger data-slot="settings-agent-picker-trigger" className="settings-agent-picker">
        {fallback?.logo ? <RunnerIcon logo={fallback.logo} className="me-0 size-4 text-accent-text" /> : <TerminalIcon aria-hidden="true" className="size-4 shrink-0 text-accent-text" />}
        <span data-slot="settings-agent-picker-value" className="min-w-0 flex-1 truncate text-left">{selected?.label ?? fallback?.displayName ?? props.runner}</span>
        <ChevronDownIcon aria-hidden="true" data-slot="settings-agent-picker-caret" className="size-4 shrink-0 text-muted-foreground opacity-50" />
      </PopoverTrigger>
      <PopoverContent aria-label="Default runner" align="start" className="settings-agent-picker-menu max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) overflow-y-auto p-0">
        <DefaultAgentPicker {...props} rows={rows} onPick={(...args) => {
          props.onPick(...args)
          setOpen(false)
        }} />
      </PopoverContent>
    </Popover>
  )
}
