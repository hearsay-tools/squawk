import { toast } from '@/components/ui/toaster'
import { statusToneInk, type StatusDotTone } from '@/components/status-dot'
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
 * Keep the code separate from editable titles. Only a heading owns a copy action.
 *
 * `tone` is the form for a row that also shows the task's status indicator: digits without a
 * chip, in the status ink, so the code and the indicator read as one fact. Every such list passes
 * the tone its indicator takes. Without a status beside it (a heading, a mention, a link to
 * another task) the code keeps the teal chip.
 *
 * `stacked` is the sidebar task row's form of it: centred in the row's status column, above the
 * indicator. A worker's code breaks after its parent's part, so neither line is wider than a
 * four-digit code. The ink steps toward the foreground on a hovered row and, with `active`, on
 * the selected fill, as the row's title does.
 */
export function SquawkCode({ code, heading, mention, tone, stacked, active, className }: {
  code: string | undefined
  heading?: boolean
  mention?: boolean
  tone?: StatusDotTone | undefined
  stacked?: boolean
  active?: boolean
  className?: string
}) {
  if (!code) return null
  if (tone && stacked) return <GutterCode code={code} tone={tone} active={active} className={className} />
  if (tone) return (
    <span data-slot="squawk-code" data-tone={tone} className={cn('shrink-0 font-mono text-xs font-medium whitespace-nowrap tabular-nums', statusToneInk[tone], className)}>
      {code}
    </span>
  )
  const base = 'shrink-0 font-mono font-medium tracking-[0.035em] whitespace-nowrap text-accent-text tabular-nums'
  if (!heading) return (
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
      className={cn(base, 'group/code inline-flex cursor-pointer items-center justify-center rounded-md text-[17px] leading-tight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring touch:min-h-tap touch:min-w-tap max-md:min-h-tap max-md:min-w-tap max-md:text-[13px]')}
    >
      <span className="rounded-md bg-accent-text/10 px-2 py-1 inset-ring inset-ring-accent-text/25 group-active/code:bg-accent-text/20 max-md:max-w-[26vw] max-md:px-1 max-md:whitespace-normal max-md:wrap-anywhere">
        {code}
      </span>
    </button>
  )
}

function GutterCode({ code, tone, active, className }: {
  code: string
  tone: StatusDotTone
  active: boolean | undefined
  className: string | undefined
}) {
  const dot = code.indexOf('.')
  const own = dot < 0 ? code : code.slice(0, dot)
  const worker = dot < 0 ? null : code.slice(dot)
  return (
    <span className={cn('flex shrink-0 justify-center', statusToneInk[tone], className)}>
      <span
        data-slot="squawk-code"
        data-tone={tone}
        className={cn(
          'flex flex-col items-center font-mono text-xs leading-[13px] font-medium tracking-tight whitespace-nowrap tabular-nums',
          // `--danger` is under 4.5:1 on the hover and selected fills.
          'group-hover/task-row:text-[color-mix(in_oklab,currentColor_70%,var(--foreground))]',
          active && 'text-[color-mix(in_oklab,currentColor_70%,var(--foreground))]',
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
