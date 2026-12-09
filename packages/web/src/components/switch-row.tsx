import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

/**
 * One labelled on/off row: a label stack on the left, the shared `Switch` on the right.
 *
 * Every labelled on/off row uses this component. The row is a `<label>`, so a click on its text
 * flips the switch, and the `Switch` is the only element with `role="switch"`. Never put
 * `role="switch"` on a row: the touch rules in `styles/accessibility.css` size every switch to the
 * track, so a row with that role collapses to 40 × 24 px.
 */
export function SwitchRow({
  slot,
  label,
  hint,
  title,
  on,
  disabled,
  onChange,
  hintSlot,
  truncateHint,
  dense,
}: {
  slot?: string
  label: string
  hint?: string | undefined
  title?: string | undefined
  on: boolean
  disabled?: boolean | undefined
  onChange: (on: boolean) => void
  hintSlot?: string
  truncateHint?: boolean
  /** Tighter vertical padding, for a row inside a card. */
  dense?: boolean
}) {
  return (
    <label
      title={title}
      className={cn(
        'flex min-h-tap items-center justify-between gap-3 px-0 text-left',
        dense ? 'py-2' : 'py-3',
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
      )}
    >
      <span className="min-w-0">
        <span className="block text-[13px] font-medium">{label}</span>
        {hint ? (
          <span data-slot={hintSlot} className={cn('block text-[12px] text-muted-foreground', truncateHint && 'truncate')}>{hint}</span>
        ) : null}
      </span>
      <Switch data-slot={slot} aria-label={label} checked={on} disabled={disabled} onCheckedChange={onChange} />
    </label>
  )
}
