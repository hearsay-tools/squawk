import { useRef } from 'react'
import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { productCommand } from '@/lib/product-name'

/** Asks before a plugin goes. The status line of the page shows the progress and the result. */
export function RemovePluginDialog({ plugin, onClose, onRemove, returnFocus }: {
  /** Null while the dialog is closed. */
  plugin: InstalledPlugin | null
  onClose: () => void
  onRemove: (id: string) => void
  returnFocus: (removed: boolean) => void
}) {
  const removed = useRef(false)
  const confirm = () => {
    if (!plugin) return
    removed.current = true
    onRemove(plugin.id)
  }
  return (
    <AlertDialog open={plugin !== null} onOpenChange={open => { if (!open) onClose() }}>
      <AlertDialogContent data-slot="plugin-remove-dialog"
        onOpenAutoFocus={() => { removed.current = false }}
        onCloseAutoFocus={event => { event.preventDefault(); returnFocus(removed.current) }}>
        <AlertDialogHeader>
          <AlertDialogTitle className="leading-snug [overflow-wrap:anywhere]">Remove {plugin?.id}?</AlertDialogTitle>
          <AlertDialogDescription className="[overflow-wrap:anywhere]">
            Squawk deletes the files of {plugin?.packageName ?? plugin?.id} {plugin?.version} from the host. The data that the plugin saved stays.
            {plugin?.loadedVersion == null ? null : <> This cockpit runs the plugin until you restart <code>{productCommand()} serve</code>.</>}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction data-action="plugin-confirm-remove" className="border border-danger/40 bg-transparent text-danger pointer-hover:bg-danger/10" onClick={confirm}>Remove plugin</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
