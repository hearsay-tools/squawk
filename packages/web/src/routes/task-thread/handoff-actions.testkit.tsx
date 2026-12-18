import type { CockpitTaskAction } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import type { ComponentProps } from 'react'
import { vi } from 'vitest'

export const loadHandoff = vi.fn<() => Promise<Record<string, unknown>>>()

// Replace the browser's entry.mjs import only. Exercise the host and the real Webhooks form.
vi.mock('@/routes/plugin-screens/plugin-component-host', async importOriginal => {
  const { PluginComponentHost } = await importOriginal<typeof import('@/routes/plugin-screens/plugin-component-host')>()
  return { PluginComponentHost: (props: ComponentProps<typeof PluginComponentHost>) => <PluginComponentHost {...props} load={loadHandoff} /> }
})

export const handoffComponents = [{
  id: 'webhooks-handoff', place: 'task-dialog', title: 'Hand off', exportName: 'HandoffDialog',
  entryUrl: '/api/v1/cockpit/components/webhooks-handoff/entry.mjs',
}]

export const stopPath = '/runs/r1/cockpit-actions/stop-notify'
export type HandoffState = 'none' | 'handoff' | 'note' | 'several' | 'removed' | 'legacy'

/** Server fixtures, independent of the project's badge data. */
export function handoffItems(state: HandoffState) {
  const actions: CockpitTaskAction[] = []
  if (state === 'handoff' || state === 'note' || state === 'several') {
    const note = state !== 'handoff'
    const multiple = state === 'several'
    const meta = multiple ? 'Team bot and Ops pager' : 'Team bot'
    const destinations = 'Team bot: bot.example/hooks/cez' + (multiple ? '\nOps pager: ops.example/page' : '')
    actions.push({
      id: note ? 'handoff-note' : 'handoff', order: 10, icon: 'send', meta, metaTitle: destinations.replace('\n', '; '),
      label: note ? 'Send a note…' : 'Hand off to webhook…',
      action: {
        kind: 'dialog', providerId: 'webhooks', componentId: 'webhooks-handoff', dialogSlot: 'handoff-dialog',
        title: note ? `Send a note to the webhook${multiple ? 's' : ''}` : 'Hand off to webhook',
        payload: { mode: note ? 'note' : 'handoff', names: meta, multiple, destinations },
      },
    })
  }
  if (state !== 'none' && state !== 'handoff') actions.push({
    id: 'handoff-stop', order: 20, label: 'Stop notifying', icon: 'bell-off',
    action: { kind: 'request', actionId: 'stop-notify', providerId: 'webhooks', successToast: 'Stopped notifying the webhook' },
  })
  const names = state === 'legacy' ? 'Task webhook' : actions[0]?.meta
  const title = state === 'legacy' ? 'Task webhook: bot.example/hooks/cez' : actions[0]?.metaTitle
  const badges = state === 'none' || state === 'handoff' ? [] : [{
    id: 'notifying-status', order: 10, icon: 'send', tone: 'success', label: names ? `Notifying ${names}` : 'Notifying', title,
  }]
  return { lines: [], tabGroups: [], actions, badges }
}
