import { useRef, useState, type ReactNode } from 'react'
import { PencilIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'

/**
 * Phone: one preview row for a long text; the editor opens in a bottom sheet
 * (`hearsay-tools/squawk#5197`). `children` is the editor, drawn only while the sheet is open.
 */
export function CardDetailSheet({
  sheetTitle,
  label,
  value,
  placeholder,
  missing,
  disabled,
  children,
}: {
  sheetTitle: string
  label: string
  value: string
  placeholder: string | undefined
  missing: boolean
  disabled: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const previewRef = useRef<HTMLButtonElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const preview = value.trim().length > 0 ? value : undefined
  return (
    <>
      <button
        type="button"
        ref={previewRef}
        data-slot="card-detail-preview"
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className="flex min-h-tap w-full min-w-0 items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-start focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-xs leading-tight font-normal text-muted-foreground">
            {label}
            {missing ? <span className="text-semantic-amber" aria-hidden="true"> *</span> : null}
          </span>
          <span className={cn('line-clamp-2 text-xs leading-snug font-normal break-words', preview ? 'text-foreground' : 'text-muted-foreground')}>
            {preview ?? placeholder ?? 'Empty'}
          </span>
        </span>
        <PencilIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            // Move focus into the dialog without opening the phone keyboard on the editor.
            event.preventDefault()
            titleRef.current?.focus()
          }}
          onCloseAutoFocus={(event) => {
            // The preview row is a plain button, not a SheetTrigger: Radix has no trigger to refocus.
            if (previewRef.current?.isConnected) {
              event.preventDefault()
              previewRef.current.focus()
            }
          }}
          className="max-h-[88dvh] gap-0 rounded-t-2xl pt-2"
        >
          <div className="px-4 pt-2 pb-3">
            <SheetTitle ref={titleRef} tabIndex={-1} className="text-[15px]">{sheetTitle}</SheetTitle>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 pb-3">
            {children}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
            <Button type="button" size="sm" variant="outline" onClick={() => setOpen(false)}>Done</Button>
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}
