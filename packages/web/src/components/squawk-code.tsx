import { toast } from '@/components/ui/toaster'
import { cn } from '@/lib/utils'

async function copyCode(code: string) {
  try {
    await navigator.clipboard.writeText(`@${code}`)
    toast(`Copied @${code}`)
  } catch {
    toast(`Could not copy @${code}`, { tone: 'danger' })
  }
}

/** Keep the code separate from editable titles. Only a heading owns a copy action. */
export function SquawkCode({ code, heading, mention, className }: {
  code: string | undefined
  heading?: boolean
  mention?: boolean
  className?: string
}) {
  if (!code) return null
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

export function CodedTitle({ code, title }: { code: string | undefined; title: string }) {
  return code ? <><SquawkCode code={code} /> {title}</> : title
}
