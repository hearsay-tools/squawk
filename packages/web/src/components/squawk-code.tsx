import { toast } from '@/components/ui/toaster'
import type { StatusDotTone } from '@/components/status-dot'
import { SEMANTIC_TEXT_CLASS } from '@/lib/status-semantics'
import { cn } from '@/lib/utils'

async function copyCode(code: string) {
  try {
    await navigator.clipboard.writeText(`@${code}`)
    toast(`Copied @${code}`)
  } catch {
    toast(`Could not copy @${code}`, { tone: 'danger' })
  }
}

/**
 * Keep the code separate from editable titles. Only a heading and an open `panel` own a copy action.
 *
 * `tone` is the form for a row that also shows the task's status indicator: digits without a
 * chip, in the tone's small-text ink (`SEMANTIC_TEXT_CLASS`), so the code and the indicator read
 * as one fact. Every such list passes the tone its indicator takes. Without a status beside it (a
 * heading, a mention, a link to another task) the code keeps the teal chip.
 *
 * `stacked` is the sidebar task row's form of it: centred in the row's status column, above the
 * indicator. A worker's code breaks after its parent's part, so neither line is wider than a
 * four-digit code.
 */
export function SquawkCode({ code, heading, panel, mention, tone, stacked, className }: {
  code: string | undefined
  heading?: boolean
  panel?: boolean
  mention?: boolean
  tone?: StatusDotTone | undefined
  stacked?: boolean
  className?: string
}) {
  if (!code) return null
  if (tone && stacked) return <GutterCode code={code} tone={tone} className={className} />
  if (tone) return (
    <span data-slot="squawk-code" data-tone={tone} className={cn('shrink-0 font-mono text-xs font-medium whitespace-nowrap tabular-nums', SEMANTIC_TEXT_CLASS[tone], className)}>
      {code}
    </span>
  )
  const base = 'shrink-0 font-mono font-medium tracking-[0.035em] whitespace-nowrap text-accent-text tabular-nums'
  if (!heading && !panel) return (
    <span
      data-slot="squawk-code"
      className={cn(
        base,
        mention
          ? 'rounded-[4px] bg-accent-text/10 px-1 text-[13px]'
          : 'inline-flex items-center rounded-[4px] bg-task-brand-selected px-1 text-xs leading-[15px] inset-ring inset-ring-accent-text/25',
        className,
      )}
    >
      {mention ? `@${code}` : code}
    </span>
  )
  return (
    <button
      type="button"
      data-slot="squawk-code"
      title={`Copy @${code}`}
      aria-label={`Copy @${code}`}
      onClick={() => void copyCode(code)}
      className={cn(base, 'group/code inline-flex cursor-pointer items-center justify-center rounded-md leading-tight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring touch:min-h-tap touch:min-w-tap',
        // The negative margin keeps the touch target from making the line of a panel taller.
        panel ? 'text-[13px] touch:-my-2.5' : 'text-[17px] max-md:min-h-tap max-md:min-w-tap max-md:text-[13px]', className)}
    >
      <span className={cn('rounded-md bg-accent-text/10 inset-ring inset-ring-accent-text/25 group-active/code:bg-accent-text/20 max-md:max-w-[26vw] max-md:whitespace-normal max-md:wrap-anywhere', panel ? 'px-1.5 py-0.5' : 'px-2 py-1 max-md:px-1')}>
        {code}
      </span>
    </button>
  )
}

function GutterCode({ code, tone, className }: {
  code: string
  tone: StatusDotTone
  className: string | undefined
}) {
  const dot = code.indexOf('.')
  const own = dot < 0 ? code : code.slice(0, dot)
  const worker = dot < 0 ? null : code.slice(dot)
  return (
    <span className={cn('flex shrink-0 justify-center', SEMANTIC_TEXT_CLASS[tone], className)}>
      <span
        data-slot="squawk-code"
        data-tone={tone}
        className={cn(
          'flex flex-col items-center font-mono text-xs leading-[13px] font-medium tracking-tight whitespace-nowrap tabular-nums',
        )}
      >
        <span>{own}</span>
        {worker ? <span>{worker}</span> : null}
      </span>
    </span>
  )
}

export function CodedTitle({ code, title, tone }: { code: string | undefined; title: string; tone?: StatusDotTone | undefined }) {
  return code ? <><SquawkCode code={code} tone={tone} /> {title}</> : title
}
