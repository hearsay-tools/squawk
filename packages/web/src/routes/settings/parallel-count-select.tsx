import { useRef, useState } from 'react'
import { MAX_PARALLEL_MAX, MAX_PARALLEL_MIN } from '@open-mercato/cezar-api-client/contract/resource-limits'
import { OptionSelect } from '@/components/option-select'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

/** Offer common limits without mounting a thousand menu items for every project. */
function countOptions(current: number | '', workspaceMax?: number) {
  const counts = new Set<number>()
  for (let n = MAX_PARALLEL_MIN; n <= Math.min(32, MAX_PARALLEL_MAX); n++) counts.add(n)
  for (let n = 64; n <= MAX_PARALLEL_MAX; n *= 2) counts.add(n)
  if (current !== '') counts.add(current)
  return [
    ...(workspaceMax === undefined ? [] : [{ value: '', label: `Inherit workspace (${workspaceMax})` }]),
    { value: 'custom', label: 'Custom…' },
    ...[...counts].sort((a, b) => a - b).map((n) => ({ value: String(n), label: String(n) })),
  ]
}

/** Presets save immediately. Only Apply commits a custom limit; the trigger always shows the server value. */
export function ParallelCountSelect({
  value, workspaceMax, onValueChange, disabled, ...trigger
}: {
  value: number | ''
  workspaceMax?: number
  onValueChange: (value: string) => void
  disabled: boolean
  'aria-label': string
  'data-slot': string
  className: string
}) {
  const button = useRef<HTMLButtonElement>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const count = Number(draft)
  const valid = Number.isInteger(count) && count >= MAX_PARALLEL_MIN && count <= MAX_PARALLEL_MAX
  return (
    <>
      <OptionSelect
        {...trigger}
        ref={button}
        value={value}
        disabled={disabled}
        options={countOptions(value, workspaceMax)}
        onValueChange={(next) => {
          if (next === 'custom') setDraft(String(value))
          else onValueChange(next)
        }}
      />
      <Dialog open={draft !== null} onOpenChange={(open) => { if (!open) setDraft(null) }}>
        <DialogContent className="sm:max-w-sm" onCloseAutoFocus={(event) => {
          event.preventDefault()
          button.current?.focus()
        }}>
          <DialogHeader>
            <DialogTitle className="wrap-anywhere pe-5">{trigger['aria-label']}</DialogTitle>
            <DialogDescription>Enter a whole number from {MAX_PARALLEL_MIN} to {MAX_PARALLEL_MAX}.</DialogDescription>
          </DialogHeader>
          <form className="grid gap-4" onSubmit={(event) => {
            event.preventDefault()
            if (!valid || disabled) return
            setDraft(null)
            if (count !== value) onValueChange(String(count))
          }}>
            <Input
              aria-label="Custom task limit"
              type="number"
              min={MAX_PARALLEL_MIN}
              max={MAX_PARALLEL_MAX}
              required
              value={draft ?? ''}
              onChange={(event) => setDraft(event.target.value)}
              aria-invalid={draft !== '' && !valid}
            />
            <DialogFooter>
              <DialogClose asChild><Button type="button" variant="outline">Cancel</Button></DialogClose>
              <Button type="submit" disabled={disabled || !valid}>Apply</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
