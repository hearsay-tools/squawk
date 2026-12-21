import type { CockpitTaskAction } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { useId, useState, type ComponentProps } from 'react'
import { vi } from 'vitest'
import { toast } from '@/components/ui/toaster'

export interface TestPluginDialogProps {
  projectId: string | null
  runId?: string
  payload?: Record<string, unknown>
  refreshing?: boolean
  onClose?: () => void
}

/** Small inline test plugin component for task-dialog place tests. */
export function TestPluginDialog({ runId, payload, refreshing, onClose }: TestPluginDialogProps) {
  const noteId = useId()
  const [note, setNote] = useState('')
  const mode = payload?.mode === 'note' ? 'note' : 'review'
  const names = typeof payload?.names === 'string' ? payload.names : 'Reviewers'
  const destinations = typeof payload?.destinations === 'string' ? payload.destinations : ''
  const trimmed = note.trim()
  const disabled = Boolean(refreshing) || (mode === 'note' && !trimmed)

  const submit = async () => {
    if (disabled) return
    const response = await fetch(`/api/v1/p/demo/runs/${runId ?? 'r1'}/review-submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode, ...(trimmed ? { message: trimmed } : {}) }),
    })
    if (!response.ok) {
      toast('Could not submit review', { tone: 'danger' })
      return
    }
    onClose?.()
    toast(mode === 'note' ? 'Review note sent' : 'Submitted for review')
  }

  return (
    <form onSubmit={event => { event.preventDefault(); void submit() }}>
      <p data-slot="dialog-description">
        {refreshing ? 'Checking review targets…' : (
          <span data-plugin-destination="" title={destinations}>
            {`${names} ${payload?.multiple ? 'receive' : 'receives'} this update.`}
          </span>
        )}
      </p>
      <label htmlFor={noteId}>Note</label>
      <textarea id={noteId} value={note} onChange={event => setNote(event.target.value)} />
      <button type="submit" disabled={disabled}>{mode === 'note' ? 'Send note' : 'Submit review'}</button>
    </form>
  )
}

export const loadTestPlugin = vi.fn<() => Promise<Record<string, unknown>>>(async () => ({ TestPluginDialog }))

// Replace browser module loading only; exercise PluginComponentHost with the inline test plugin.
vi.mock('@/routes/plugin-screens/plugin-component-host', async importOriginal => {
  const { PluginComponentHost } = await importOriginal<typeof import('@/routes/plugin-screens/plugin-component-host')>()
  return { PluginComponentHost: (props: ComponentProps<typeof PluginComponentHost>) => <PluginComponentHost {...props} load={loadTestPlugin} /> }
})

export const pluginComponents = [{
  id: 'review-dialog', place: 'task-dialog', title: 'Review', exportName: 'TestPluginDialog',
  entryUrl: '/api/v1/cockpit/components/review-dialog/entry.mjs',
}]

export const approvePath = '/runs/r1/cockpit-actions/approve'
export type PluginPlaceState = 'none' | 'dialog' | 'active' | 'several' | 'request-only'

/** Server fixtures for generic cockpit task actions and badges. */
export function pluginItems(state: PluginPlaceState) {
  const actions: CockpitTaskAction[] = []
  if (state === 'dialog' || state === 'active' || state === 'several') {
    const note = state !== 'dialog'
    const multiple = state === 'several'
    const meta = multiple ? 'Alice and Bob' : 'Alice'
    const destinations = 'Alice: review.example/a' + (multiple ? '\nBob: review.example/b' : '')
    actions.push({
      id: note ? 'review-note' : 'review-request', order: 10, icon: 'send', meta, metaTitle: destinations.replace('\n', '; '),
      label: note ? 'Add review note…' : 'Request review…',
      action: {
        kind: 'dialog', providerId: 'reviews', componentId: 'review-dialog', dialogSlot: 'review-dialog-content',
        title: note ? `Add review note${multiple ? 's' : ''}` : 'Request review',
        payload: { mode: note ? 'note' : 'review', names: meta, multiple, destinations },
      },
    })
  }
  if (state !== 'none' && state !== 'dialog') actions.push({
    id: 'review-approve', order: 20, label: 'Approve review', icon: 'bell-off',
    action: { kind: 'request', actionId: 'approve', providerId: 'reviews', successToast: 'Review approved' },
  })
  const names = actions[0]?.meta
  const title = actions[0]?.metaTitle
  const badges = state === 'none' || state === 'dialog' ? [] : [{
    id: 'review-status', order: 10, icon: 'send', tone: 'success', label: names ? `In review: ${names}` : 'In review', title,
  }]
  return { lines: [], tabGroups: [], actions, badges }
}
