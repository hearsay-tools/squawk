import { useRef, type MouseEvent } from 'react'
import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { sharedHome, usePackageTarget } from '@/api/package-target'
import { productCommand } from '@/lib/product-name'
import { cn } from '@/lib/utils'
import { OFF_REASON_ID, OFF_STYLE, OffReason } from './change-button'
import { offReason, type Blocked } from './operation-text'

/** Asks before a plugin goes. The status line of the page shows the progress and the result. */
export function RemovePluginDialog({ plugin, busy, blocked, onClose, onRemove, returnFocus }: {
  /** Null while the dialog is closed. */
  plugin: InstalledPlugin | null
  busy: boolean
  blocked: Blocked
  onClose: () => void
  onRemove: (id: string) => void
  returnFocus: (removed: boolean) => void
}) {
  const target = usePackageTarget()
  const removed = useRef(false)
  const reason = offReason('Remove plugin', blocked)
  const confirm = (event: MouseEvent) => {
    // Without this the click closes the dialog.
    if (busy) event.preventDefault()
    if (busy || !plugin) return
    removed.current = true
    onRemove(plugin.id)
  }
  return (
    <AlertDialog open={plugin !== null} onOpenChange={open => { if (!open) onClose() }}>
      <AlertDialogContent data-slot="plugin-remove-dialog"
        onOpenAutoFocus={() => { removed.current = false }}
        onCloseAutoFocus={event => { event.preventDefault(); returnFocus(removed.current) }}>
        <AlertDialogHeader>
          <AlertDialogTitle className="leading-snug [overflow-wrap:anywhere]">Remove {plugin?.id}{target && ` from ${target.name}`}?</AlertDialogTitle>
          <AlertDialogDescription className="[overflow-wrap:anywhere]">
            Squawk deletes the files of {plugin?.packageName ?? plugin?.id} {plugin?.version} from the host. The data that the plugin saved stays.
            {target && ` ${sharedHome}`}
            {plugin?.loadedVersion == null ? null : <> {target?.name ?? 'This cockpit'} runs the plugin until you restart <code>{productCommand()} serve</code>.</>}
          </AlertDialogDescription>
          <OffReason text={reason} />
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction data-action="plugin-confirm-remove" aria-disabled={busy} aria-describedby={reason === null ? undefined : OFF_REASON_ID}
            className={cn('border border-danger/40 bg-transparent text-danger', busy ? OFF_STYLE : 'pointer-hover:bg-danger/10')} onClick={confirm}>Remove plugin</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
