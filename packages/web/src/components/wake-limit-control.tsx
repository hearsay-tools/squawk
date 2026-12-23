import { useId, type ReactNode } from 'react'
import type { WakeLimit } from '@open-mercato/cezar-api-client/contract/task-options'

import { CardNotice } from '@/components/card-views/card-notice'
import { OptionSelect } from '@/components/option-select'
import { cn } from '@/lib/utils'
import './completion-controls.css'
import './wake-limit-control.css'

export const WAKE_LIMIT_TITLE = 'Timer wake-up limit'
export const WAKE_LIMIT_HELP = 'How many times a timer can wake the task before it waits for you. Your message starts the count again.'
const CHOICES = [40, 100, 500] as const
const WARNING = 'No limit: timers can wake this task again and again, and each wake-up uses tokens. It ends when the agent finishes or you stop it.'

const limitText = (limit: WakeLimit) => (limit === 'none' ? 'No limit' : String(limit))

/** The limit as a collapsed summary names it. */
export function wakeLimitSummary(limit: WakeLimit): string {
  return limit === 'none' ? 'No timer limit' : `Timer limit ${limit}`
}

/** A saved number outside the fixed choices gets its own option, so the select never shows blank. */
function limitOptions(value: WakeLimit | null, inherited: WakeLimit | undefined) {
  const numbers = new Set<number>(CHOICES)
  if (typeof value === 'number') numbers.add(value)
  const limits: WakeLimit[] = [...[...numbers].sort((a, b) => a - b), 'none']
  return [
    ...(inherited === undefined ? [] : [{ value: '', label: `Default (${limitText(inherited)})` }]),
    ...limits.map((limit) => ({ value: String(limit), label: limitText(limit) })),
  ]
}

const parseLimit = (next: string): WakeLimit | null => (next === '' ? null : next === 'none' ? 'none' : Number(next))

interface WakeLimitSelectProps {
  /** `null` inherits. */
  value: WakeLimit | null
  /** What the task gets when nothing is set here. Omit it where a value cannot be cleared: the
   *  select then has no Default option. */
  inherited?: WakeLimit | undefined
  onChange: (value: WakeLimit | null) => void
  disabled?: boolean
  warningNote?: string
  triggerClassName?: string
}

/** The select and its No limit warning, for a host that shows `WAKE_LIMIT_TITLE` and
 *  `WAKE_LIMIT_HELP` itself. `help.id` names that help text; `help.node` renders between the two. */
export function WakeLimitSelect({
  value,
  inherited,
  onChange,
  disabled = false,
  warningNote,
  triggerClassName,
  id,
  help,
}: WakeLimitSelectProps & { id?: string; help?: { id: string; node?: ReactNode } }) {
  const warningId = useId()
  const warns = (value ?? inherited) === 'none'
  return (
    <>
      <OptionSelect
        id={id}
        aria-label={WAKE_LIMIT_TITLE}
        aria-describedby={cn(help?.id, warns && warningId) || undefined}
        value={value ?? ''}
        options={limitOptions(value, inherited)}
        disabled={disabled}
        onValueChange={(next) => onChange(parseLimit(next))}
        className={triggerClassName}
      />
      {help?.node}
      {warns ? (
        <div id={warningId} className="col-span-full min-w-0 font-normal">
          <CardNotice slot="wake-limit-warning">
            {WARNING}
            {warningNote ? ` ${warningNote}` : null}
          </CardNotice>
        </div>
      ) : null}
    </>
  )
}

/**
 * The timer wake-up limit of a task (hearsay-tools/squawk#188), with its name and help: New task,
 * Task settings and the workflow builder render it. Project settings puts `WakeLimitSelect` in a
 * settings row.
 */
export function WakeLimitControl({
  embedded = false,
  helpNote,
  triggerClassName,
  ...select
}: WakeLimitSelectProps & {
  /** A row of the host's settings card, with the select at the end of the label. */
  embedded?: boolean
  helpNote?: ReactNode
}) {
  const id = useId()
  const helpId = `${id}-help`
  const help = (
    <p
      id={helpId}
      className={cn('col-span-full break-words', embedded ? 'completion-control-help' : 'text-xs text-muted-foreground')}
    >
      {WAKE_LIMIT_HELP}
      {helpNote ? <> {helpNote}</> : null}
    </p>
  )
  return (
    <div
      data-slot="wake-limit-control"
      data-embedded={embedded || undefined}
      className={cn('grid min-w-0 gap-x-3 gap-y-1.5', embedded ? 'grid-cols-[minmax(0,1fr)_auto] items-center' : 'grid-cols-1')}
    >
      <label htmlFor={id} className={cn('min-w-0 break-words', !embedded && 'text-xs font-medium text-foreground')}>
        {WAKE_LIMIT_TITLE}
      </label>
      <WakeLimitSelect {...select} id={id} help={{ id: helpId, node: help }} triggerClassName={cn(!embedded && 'w-full', triggerClassName)} />
    </div>
  )
}
