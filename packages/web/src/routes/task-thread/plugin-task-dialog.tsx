import type { RefObject } from 'react'
import type { CockpitTaskAction } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { PluginComponentHost } from '@/routes/plugin-screens/plugin-component-host'

export type DialogAction = Extract<CockpitTaskAction['action'], { kind: 'dialog' }>

export function PluginTaskDialog({ action, available, refreshing, retry, projectId, runId, triggerRef, onClose }: {
  action: DialogAction
  available: boolean
  refreshing: boolean
  retry: () => void
  projectId: string
  runId: string
  triggerRef: RefObject<HTMLButtonElement | null>
  onClose: () => void
}) {
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent
        data-slot={action.dialogSlot ?? 'plugin-task-dialog'}
        aria-describedby={undefined}
        onCloseAutoFocus={event => { event.preventDefault(); triggerRef.current?.focus() }}
        className="[&>[data-slot=dialog-close]]:grid [&>[data-slot=dialog-close]]:place-items-center max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-xl max-sm:border-x-0 max-sm:border-b-0 max-sm:pb-[max(1.5rem,env(safe-area-inset-bottom))] max-sm:data-[state=open]:slide-in-from-bottom max-sm:data-[state=open]:zoom-in-100 max-sm:data-[state=closed]:slide-out-to-bottom max-sm:data-[state=closed]:zoom-out-100"
      >
        <DialogTitle className="min-w-0 pe-6 wrap-anywhere">{available ? action.title : 'Task action'}</DialogTitle>
        {!available && (
          <div data-slot="task-action-unavailable" role="status" className="flex items-center justify-between gap-2 text-sm">
            {refreshing ? 'Checking availability…' : 'This action is unavailable.'}
            <Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={retry}>Retry</Button>
          </div>
        )}
        <div hidden={!available} inert={!available} className={available ? 'contents' : undefined}
          onSubmitCapture={event => {
            if (!available || refreshing) { event.preventDefault(); event.stopPropagation() }
          }}>
          <PluginComponentHost componentId={action.componentId} place="task-dialog" projectId={projectId}
            runId={runId} refreshing={refreshing || !available} {...(action.payload && { payload: action.payload })} onClose={onClose} />
        </div>
      </DialogContent>
    </Dialog>
  )
}
