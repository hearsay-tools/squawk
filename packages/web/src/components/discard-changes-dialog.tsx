import type { ReactNode } from 'react'

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

/**
 * Asks before an editor replaces unsaved edits with other content (hearsay-tools/squawk#4381).
 * Focus starts on Keep editing, so Enter or Escape keeps the draft.
 */
export function DiscardChangesDialog({
  open,
  subject,
  onKeep,
  onDiscard,
}: {
  open: boolean
  /** What holds the edits, such as a workflow or a file name. */
  subject: ReactNode
  onKeep: () => void
  onDiscard: () => void
}) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onKeep()}>
      <AlertDialogContent data-slot="discard-changes-dialog" className="sm:max-w-[560px]">
        <AlertDialogHeader>
          <AlertDialogTitle>Discard unsaved changes?</AlertDialogTitle>
          <AlertDialogDescription>
            Your edits to <span className="font-medium text-foreground">{subject}</span> are not saved. They are lost if you continue.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-slot="discard-changes-keep">Keep editing</AlertDialogCancel>
          <AlertDialogAction
            data-slot="discard-changes-confirm"
            className="bg-danger text-danger-foreground hover:brightness-[0.96]"
            onClick={onDiscard}
          >
            Discard changes
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
