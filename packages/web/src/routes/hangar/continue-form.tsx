import { useId, type ReactNode } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import type { ProjectAddress } from '@/api/run-address'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import type { useDecisionDraft } from '@/lib/decision-drafts'
import { useDecisionDelivery } from '@/routes/needs-you/decision-delivery'

const RETRY_PROMPT = 'Continue and resolve the failure.'

interface ContinueFormProps {
  run: ApiRun
  address: ProjectAddress
  draft: ReturnType<typeof useDecisionDraft>
  /** The words of the button. */
  action: string
  /** The host of the task cannot take a message now. */
  offline?: boolean
  onText?: () => void
  /** The message is on its way. The answer runs when the server has taken or refused it. */
  onSend?: () => () => void
  /** The server took the message. */
  onSent: () => void
  /** `stale`: the task was past the result of this form. */
  onRefused?: (reason: string, stale: boolean) => void
  /** Other actions in the row of the button. */
  children?: ReactNode
}

/** The message field that continues a finished or failed task. A failed task needs no text. */
export function ContinueForm({ run, address, draft: { draft, update }, action, offline = false, onText, onSend, onSent, onRefused, children }: ContinueFormProps) {
  const id = useId()
  const delivery = useDecisionDelivery(run, address.projectId, address.hostId)
  const failed = run.status === 'failed'
  const off = offline || delivery.isPending || delivery.blockedBy !== undefined
  const send = async () => {
    const settled = onSend?.()
    try {
      const error = await delivery.send(draft.text.trim() || RETRY_PROMPT)
      if (error === undefined) onSent()
      else onRefused?.(error, delivery.isStaleRefusal?.() ?? false)
    } finally {
      settled?.()
    }
  }
  if (delivery.mode === 'unavailable') {
    return <>
      <p data-slot="continue-unavailable" className="text-xs text-muted-foreground">This task cannot be continued, because it has no saved session.</p>
      {children ? <div className="flex flex-wrap gap-2">{children}</div> : null}
    </>
  }
  return <div data-slot="continue-form" className="flex flex-col gap-2">
    <label htmlFor={id} className="text-xs font-medium text-foreground">{failed ? 'Retry instruction (optional)' : 'Message to continue the task'}</label>
    <div className="flex flex-wrap items-end gap-2">
      <Textarea id={id} rows={1} placeholder={failed ? 'Leave blank to continue and resolve the failure…' : 'Say what to do next…'}
        value={draft.text} disabled={off}
        onChange={(event) => {
          const text = event.target.value
          onText?.()
          update(previous => ({ ...previous, text }))
        }}
        className="min-h-9 min-w-0 flex-[1_1_16rem] bg-background text-base md:text-[13px]" />
      <Button type="button" variant="primary" disabled={off || (!failed && draft.text.trim() === '')} onClick={() => void send()}>{action}</Button>
      {children}
    </div>
    {delivery.reason ? <p className="text-xs text-muted-foreground">{delivery.reason}</p> : null}
    {delivery.error ? <p role="alert" className="text-xs text-semantic-red">{delivery.error}</p> : null}
  </div>
}
