import { useId, useState } from 'react'
import {
  Button, InfoIcon, SendIcon, Textarea, pluginApiRequest, toast, useInvalidateCockpitQueries, type PluginComponentProps,
} from '@hearsay-tools/squawk/cockpit-kit'
import { HANDOFF_MESSAGE_MAX_LENGTH } from '../constants.ts'

/** Each opening mounts a fresh form. The task page owns the title, dismissal and focus. */
export function HandoffDialog({ runId, payload, refreshing, onClose }: PluginComponentProps) {
  const noteId = useId()
  const hintId = useId()
  const [note, setNote] = useState('')
  const [pending, setPending] = useState(false)
  const invalidate = useInvalidateCockpitQueries()
  if (!runId || typeof payload?.names !== 'string' || typeof payload.destinations !== 'string'
    || (payload.mode !== 'handoff' && payload.mode !== 'note')) throw new Error('Invalid hand-off action')
  const isNote = payload.mode === 'note'
  const message = note.trim()
  const disabled = refreshing || pending || (isNote && !message)
  const send = async () => {
    if (disabled) return
    setPending(true)
    try {
      await pluginApiRequest(`/runs/${encodeURIComponent(runId)}/notify`, {
        method: 'POST', body: { notify: true, ...(message ? { message } : {}) },
      })
      void invalidate('runs')
      onClose?.()
      toast(isNote ? 'Note sent to the webhook' : 'Handed off to the webhook')
    } catch (error) {
      setPending(false)
      toast(`Could not hand off. ${error instanceof Error ? error.message : String(error)}`, { tone: 'danger' })
    }
  }
  return (
    <form className="grid min-w-0 gap-4" onSubmit={event => { event.preventDefault(); void send() }}>
      <p data-slot="dialog-description" className="wrap-anywhere text-sm text-muted-foreground">
        {refreshing ? 'Checking webhook destinations…' : (
          <span data-webhook-destination="" title={payload.destinations}>
            {isNote
              ? `${payload.names} ${payload.multiple ? 'get' : 'gets'} this note with the task's current status.`
              : `${payload.names} will start receiving this task's status updates. Add a note (optional).`}
          </span>
        )}
      </p>
      <div className="grid gap-1.5">
        <label htmlFor={noteId} className="text-[13px] font-medium">Note</label>
        <Textarea id={noteId} data-slot="handoff-note" aria-describedby={hintId} rows={4} maxLength={HANDOFF_MESSAGE_MAX_LENGTH}
          className="min-h-24" placeholder="e.g. Take over from here, ping me when the PR is green"
          value={note} onChange={event => setNote(event.target.value)} />
        <p id={hintId} className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
          <InfoIcon aria-hidden="true" className="size-3.5 shrink-0" />
          The note goes to the webhook only, not to the agent.
        </p>
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="contrast" data-action="handoff-submit" disabled={disabled}>
          <SendIcon aria-hidden="true" />
          {isNote ? 'Send note' : 'Hand off'}
        </Button>
      </div>
    </form>
  )
}
